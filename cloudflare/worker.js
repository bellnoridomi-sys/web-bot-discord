import { DurableObject } from "cloudflare:workers";

const ORIGIN = "https://aki-discord-control-6yfp.onrender.com";
const DISCORD_API = "https://discord.com/api/v10";
const INTENTS = 34435;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 2 * 1024 * 1024;

function backend(path) {
  return /^\/(?:api|auth|socket\.io)(?:\/|$)/.test(path) || path === "/invite" || path === "/health";
}
function assetPath(path) {
  if (path === "/" || ["/dashboard", "/features", "/commands", "/docs"].includes(path)) return "/index.html";
  if (path === "/activity") return "/activity.html";
  if (path === "/privacy") return "/privacy.html";
  if (path === "/terms") return "/terms.html";
  if (path === "/moderation" || /^\/moderation\/\d{17,20}$/.test(path)) return "/moderation.html";
  if (/^\/leaderboard\/\d{17,20}$/.test(path)) return "/leaderboard.html";
  return path;
}
function botStub(env) {
  return env.DISCORD_GATEWAY.get(env.DISCORD_GATEWAY.idFromName("aki-main-bot"));
}
function joinBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
function toErrorText(error) {
  const name = String(error && error.name || "Error");
  const message = String(error && error.message || error || "Unknown error");
  return (name + ": " + message).replace(/[\r\n]+/g, " ").slice(0, 220);
}
function parseHeaders(text) {
  const lines = text.split("\r\n");
  const statusLine = lines.shift() || "";
  const headers = {};
  for (const line of lines) {
    const index = line.indexOf(":");
    if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return { statusLine, headers };
}
function maskedFrame(opcode, payload) {
  const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const mask = crypto.getRandomValues(new Uint8Array(4));
  let headerLength = 2;
  if (data.length >= 126 && data.length <= 65535) headerLength += 2;
  else if (data.length > 65535) headerLength += 8;
  const header = new Uint8Array(headerLength + 4);
  header[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (data.length < 126) {
    header[1] = 0x80 | data.length;
  } else if (data.length <= 65535) {
    header[1] = 0x80 | 126;
    header[2] = (data.length >>> 8) & 255;
    header[3] = data.length & 255;
    offset = 4;
  } else {
    header[1] = 0x80 | 127;
    const n = BigInt(data.length);
    for (let i = 0; i < 8; i++) header[2 + i] = Number((n >> BigInt((7 - i) * 8)) & 255n);
    offset = 10;
  }
  header.set(mask, offset);
  const body = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) body[i] = data[i] ^ mask[i & 3];
  return joinBytes(header, body);
}
function unmaskPayload(payload, mask) {
  if (!mask) return payload;
  const out = new Uint8Array(payload.length);
  for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ mask[i & 3];
  return out;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/cloudflare/db/health" && request.method === "GET") {
      try {
        const row = await env.DB.prepare("SELECT COUNT(*) AS profiles FROM community_profiles").first();
        return Response.json({ ok: true, database: "aki-discord-db", communityProfiles: Number(row && row.profiles || 0) });
      } catch (error) {
        return Response.json({ ok: false, database: "aki-discord-db", error: toErrorText(error) }, { status: 503 });
      }
    }

    if (url.pathname === "/api/cloudflare/bot/status" && request.method === "GET") {
      return botStub(env).fetch("https://bot/ensure");
    }
    if (url.pathname === "/api/cloudflare/bot/start" && request.method === "POST") {
      return botStub(env).fetch("https://bot/ensure");
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard")) {
      ctx.waitUntil(botStub(env).fetch("https://bot/ensure").catch(() => {}));
    }

    if (backend(url.pathname)) {
      const target = new URL(url.pathname + url.search, ORIGIN);
      return fetch(new Request(target.toString(), request));
    }

    if (request.method === "GET" || request.method === "HEAD") {
      const path = assetPath(url.pathname);
      const target = new URL(path + url.search, url.origin);
      const response = await env.ASSETS.fetch(new Request(target.toString(), request));
      if (response.status !== 404) return response;
      if (!/\.[a-zA-Z0-9]{1,12}$/.test(url.pathname)) {
        return env.ASSETS.fetch(new Request(new URL("/index.html" + url.search, url.origin), request));
      }
      return response;
    }

    return fetch(new Request(new URL(url.pathname + url.search, ORIGIN).toString(), request));
  }
};

export class DiscordGateway extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.gatewaySocket = null;
    this.gatewayReader = null;
    this.gatewayWriter = null;
    this.connecting = null;
    this.reading = false;
    this.fragmentOpcode = 0;
    this.fragmentParts = [];
    this.lastStage = "startup";
  }

  async readStatus() {
    return (await this.ctx.storage.get("status")) || {
      state: "stopped", ready: false, username: null, guildCount: 0,
      lastErrorCode: null, lastErrorMessage: null, lastErrorStage: null, lastEventAt: null
    };
  }

  async saveStatus(patch) {
    const current = await this.readStatus();
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    await this.ctx.storage.put("status", next);
    return next;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/ensure" && url.pathname !== "/status") {
      return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    }
    if (!this.env.DISCORD_TOKEN) {
      const status = await this.saveStatus({
        state: "token_missing", ready: false,
        lastErrorCode: "DISCORD_TOKEN_MISSING", lastErrorStage: "secret"
      });
      return Response.json({ ok: false, bot: status });
    }
    await this.ensureStarted();
    const status = await this.readStatus();
    return Response.json({ ok: status.state === "ready", bot: status });
  }

  async ensureStarted() {
    if (this.gatewaySocket && this.gatewayWriter && this.gatewayReader) return;
    const current = await this.readStatus();
    if (current.state === "token_invalid" || current.state === "intents_not_enabled") return;
    if (this.connecting) return this.connecting;

    this.connecting = this.connectGateway().catch(async (error) => {
      const message = toErrorText(error);
      this.gatewaySocket = null;
      this.gatewayReader = null;
      this.gatewayWriter = null;
      this.reading = false;
      await this.saveStatus({
        state: "connection_error",
        ready: false,
        lastErrorCode: "GATEWAY_CONNECT_FAILED",
        lastErrorStage: this.lastStage,
        lastErrorMessage: message
      });
      await this.ctx.storage.setAlarm(Date.now() + 15000);
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async connectGateway() {
    this.lastStage = "discord_gateway_rest";
    await this.saveStatus({
      state: "connecting", ready: false, lastErrorCode: null,
      lastErrorMessage: null, lastErrorStage: this.lastStage
    });

    const gatewayResponse = await fetch(DISCORD_API + "/gateway/bot", {
      headers: { Authorization: "Bot " + this.env.DISCORD_TOKEN }
    });

    if (gatewayResponse.status === 401 || gatewayResponse.status === 403) {
      await this.saveStatus({
        state: "token_invalid", ready: false,
        lastErrorCode: "DISCORD_TOKEN_INVALID", lastErrorStage: "discord_gateway_rest",
        lastErrorMessage: "Discord rejected the bot token (HTTP " + gatewayResponse.status + ")."
      });
      return;
    }
    if (!gatewayResponse.ok) {
      await this.saveStatus({
        state: "connection_error", ready: false,
        lastErrorCode: "DISCORD_GATEWAY_LOOKUP_" + gatewayResponse.status,
        lastErrorStage: "discord_gateway_rest",
        lastErrorMessage: "Discord Gateway lookup returned HTTP " + gatewayResponse.status + "."
      });
      await this.ctx.storage.setAlarm(Date.now() + 15000);
      return;
    }

    const gateway = await gatewayResponse.json();
    const sessionId = await this.ctx.storage.get("sessionId");
    const resumeUrl = await this.ctx.storage.get("resumeUrl");
    const gatewayUrl = new URL(sessionId && resumeUrl ? resumeUrl : gateway.url);
    gatewayUrl.searchParams.set("v", "10");
    gatewayUrl.searchParams.set("encoding", "json");

    this.lastStage = "discord_gateway_websocket";
    await this.saveStatus({ lastErrorStage: this.lastStage });

    const socket = new WebSocket(gatewayUrl.toString());
    this.gatewaySocket = socket;
    this.gatewayReader = socket;
    this.gatewayWriter = socket;
    this.reading = true;

    await new Promise((resolve, reject) => {
      let opened = false;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled || opened) return;
        settled = true;
        reject(new Error("Timed out opening Discord Gateway WebSocket."));
        try { socket.close(); } catch {}
      }, 15000);

      socket.addEventListener("open", () => {
        if (settled || opened) return;
        opened = true;
        clearTimeout(timer);
        this.saveStatus({
          state: "gateway_connected", ready: false,
          lastErrorCode: null, lastErrorMessage: null, lastErrorStage: null
        }).then(resolve, reject);
      }, { once: true });

      socket.addEventListener("error", () => {
        if (opened || settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("Discord Gateway WebSocket connection failed before opening."));
        try { socket.close(); } catch {}
      }, { once: true });

      socket.addEventListener("message", (event) => {
        let payload = event.data;
        if (payload instanceof ArrayBuffer) payload = new TextDecoder().decode(payload);
        else if (payload && typeof payload.text === "function") {
          payload.text().then((value) => this.handleGatewayMessage(value)).catch(() => {});
          return;
        }
        this.handleGatewayMessage(payload).catch(async (error) => {
          if (this.gatewaySocket !== socket) return;
          const message = toErrorText(error);
          this.gatewaySocket = null;
          this.gatewayReader = null;
          this.gatewayWriter = null;
          this.reading = false;
          try { socket.close(); } catch {}
          await this.saveStatus({
            state: "reconnecting", ready: false,
            lastErrorCode: "GATEWAY_EVENT_FAILED",
            lastErrorMessage: message,
            lastErrorStage: "discord_gateway_message"
          });
          await this.ctx.storage.setAlarm(Date.now() + 5000);
        });
      });

      socket.addEventListener("close", async (event) => {
        if (this.gatewaySocket === socket) {
          this.gatewaySocket = null;
          this.gatewayReader = null;
          this.gatewayWriter = null;
          this.reading = false;
          const current = await this.readStatus();
          if (current.state !== "token_invalid" && current.state !== "intents_not_enabled") {
            const detail = event.reason ? " " + String(event.reason).slice(0, 100) : "";
            await this.saveStatus({
              state: "reconnecting", ready: false,
              lastErrorCode: "GATEWAY_CLOSED_" + event.code,
              lastErrorMessage: "Discord Gateway WebSocket closed (code " + event.code + ")." + detail,
              lastErrorStage: "discord_gateway_websocket",
              lastGatewayCloseCode: event.code,
              lastGatewayCloseReason: String(event.reason || "").slice(0, 140)
            });
            await this.ctx.storage.setAlarm(Date.now() + 5000);
          }
        }
        if (!opened && !settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("Discord Gateway WebSocket closed before opening (code " + event.code + ")."));
        }
      });
    });
  }

  async sendGateway(payload) {
    const socket = this.gatewaySocket;
    if (!socket || socket.readyState !== 1) {
      throw new Error("Discord Gateway WebSocket is not open.");
    }
    socket.send(JSON.stringify(payload));
  }

  async handleGatewayMessage(raw) {
    let packet;
    try {
      packet = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      await this.saveStatus({ lastErrorCode: "GATEWAY_INVALID_JSON", lastErrorMessage: "Could not parse a Discord Gateway payload." });
      return;
    }

    const packetName = packet.t || (packet.op === 10 ? "HELLO" : packet.op === 11 ? "HEARTBEAT_ACK" : "OP_" + packet.op);
    const packetStatus = {
      lastGatewayMessageAt: new Date().toISOString(),
      lastGatewayOpcode: packet.op,
      lastGatewayEventName: packetName
    };
    if (packet.op === 10) {
      packetStatus.state = "hello_received";
      packetStatus.ready = false;
      packetStatus.lastErrorCode = null;
      packetStatus.lastErrorMessage = null;
      packetStatus.lastErrorStage = "gateway_hello";
    }
    await this.saveStatus(packetStatus);

    if (packet.s !== null && packet.s !== undefined) await this.ctx.storage.put("sequence", packet.s);

    if (packet.op === 10) {
      const interval = Number(packet.d && packet.d.heartbeat_interval) || 41250;
      await this.ctx.storage.put("heartbeatInterval", interval);
      await this.ctx.storage.put("heartbeatAck", true);
      await this.ctx.storage.setAlarm(Date.now() + Math.floor(interval * (0.5 + Math.random() * 0.5)));

      const sessionId = await this.ctx.storage.get("sessionId");
      const resumeUrl = await this.ctx.storage.get("resumeUrl");
      if (sessionId && resumeUrl) {
        await this.sendGateway({ op: 6, d: {
          token: this.env.DISCORD_TOKEN,
          session_id: sessionId,
          seq: await this.ctx.storage.get("sequence")
        }});
      } else {
        await this.sendGateway({ op: 2, d: {
          token: this.env.DISCORD_TOKEN,
          intents: INTENTS,
          properties: { os: "linux", browser: "AkiCloudflare", device: "AkiCloudflare" },
          presence: { since: null, activities: [{ name: "Aki Dev · /help", type: 3 }], status: "online", afk: false }
        }});
        await this.saveStatus({ state: "identify_sent", ready: false, lastErrorStage: "gateway_identify" });
      }
      return;
    }

    if (packet.op === 1) {
      await this.ctx.storage.put("heartbeatAck", false);
      await this.sendGateway({ op: 1, d: await this.ctx.storage.get("sequence") });
      const interval = Number(await this.ctx.storage.get("heartbeatInterval")) || 41250;
      await this.ctx.storage.setAlarm(Date.now() + interval);
      return;
    }
    if (packet.op === 11) {
      await this.ctx.storage.put("heartbeatAck", true);
      await this.saveStatus({ lastHeartbeatAckAt: new Date().toISOString() });
      return;
    }
    if (packet.op === 7) {
      await this.gatewaySocket?.close().catch(() => {});
      return;
    }
    if (packet.op === 9) {
      if (!packet.d) {
        await this.ctx.storage.delete("sessionId");
        await this.ctx.storage.delete("resumeUrl");
        await this.ctx.storage.delete("sequence");
      }
      await this.ctx.storage.setAlarm(Date.now() + 3000 + Math.floor(Math.random() * 4000));
      await this.gatewaySocket?.close().catch(() => {});
      return;
    }
    if (packet.op !== 0) return;

    const eventName = packet.t;
    const data = packet.d || {};
    if (eventName === "READY") {
      await this.ctx.storage.put("sessionId", data.session_id);
      await this.ctx.storage.put("resumeUrl", data.resume_gateway_url);
      await this.ctx.storage.put("sequence", packet.s);
      await this.saveStatus({
        state: "ready", ready: true,
        username: data.user ? data.user.username + "#" + (data.user.discriminator || "0") : "Aki",
        userId: data.user ? data.user.id : null,
        guildCount: Array.isArray(data.guilds) ? data.guilds.length : 0,
        lastErrorCode: null, lastErrorMessage: null, lastErrorStage: null,
        lastEventAt: new Date().toISOString()
      });
      await this.sendGateway({ op: 3, d: {
        since: null, activities: [{ name: "Aki Dev · /help", type: 3 }],
        status: "online", afk: false
      }});
      return;
    }
    if (eventName === "RESUMED") {
      await this.saveStatus({ state: "ready", ready: true, lastErrorCode: null, lastErrorMessage: null, lastErrorStage: null, lastEventAt: new Date().toISOString() });
      return;
    }
    if (eventName === "GUILD_CREATE") {
      const status = await this.readStatus();
      await this.saveStatus({ guildCount: Math.max(Number(status.guildCount) || 0, 0) + 1, lastEventAt: new Date().toISOString() });
      return;
    }
    if (eventName === "MESSAGE_CREATE") {
      await this.handleMessage(data);
      return;
    }
    if (eventName === "INTERACTION_CREATE") {
      await this.handleInteraction(data);
      return;
    }
    await this.saveStatus({ lastEventAt: new Date().toISOString() });
  }

  async discordRequest(path, init) {
    const headers = new Headers(init && init.headers ? init.headers : {});
    headers.set("Authorization", "Bot " + this.env.DISCORD_TOKEN);
    if (init && init.body) headers.set("Content-Type", "application/json");
    return fetch(DISCORD_API + path, { ...init, headers });
  }

  async getCommunityProfile(guildId, userId) {
    await this.env.DB.prepare("INSERT OR IGNORE INTO community_profiles(guild_id,user_id) VALUES(?,?)").bind(String(guildId), String(userId)).run();
    return await this.env.DB.prepare("SELECT guild_id,user_id,xp,level,coins,last_daily,last_work,daily_streak,last_xp_at FROM community_profiles WHERE guild_id=? AND user_id=?").bind(String(guildId), String(userId)).first();
  }
  async claimCommunityCoins(guildId, userId, type) {
    const now = Date.now(), isDaily = type === "daily", cooldown = isDaily ? 86400000 : 3600000;
    const profile = await this.getCommunityProfile(guildId, userId);
    const last = Number(profile[isDaily ? "last_daily" : "last_work"]) || 0;
    if (now - last < cooldown) return { ok: false, coins: Number(profile.coins) || 0, streak: Number(profile.daily_streak) || 0, nextAt: last + cooldown };
    if (isDaily) {
      const dayDiff = last > 0 ? Math.floor(now / 86400000) - Math.floor(last / 86400000) : 0;
      const streak = last <= 0 ? 1 : dayDiff === 1 ? (Number(profile.daily_streak) || 0) + 1 : 1;
      const reward = 100 + Math.min(Math.max(0, streak - 1), 6) * 25;
      const updated = await this.env.DB.prepare("UPDATE community_profiles SET coins=coins+?,last_daily=?,daily_streak=?,updated_at=CURRENT_TIMESTAMP WHERE guild_id=? AND user_id=? AND last_daily<=? RETURNING coins,daily_streak").bind(reward, now, streak, String(guildId), String(userId), now - cooldown).first();
      if (updated) return { ok: true, reward, streak: Number(updated.daily_streak), coins: Number(updated.coins), nextAt: now + cooldown };
    } else {
      const reward = 15 + Math.floor(Math.random() * 46);
      const updated = await this.env.DB.prepare("UPDATE community_profiles SET coins=coins+?,last_work=?,updated_at=CURRENT_TIMESTAMP WHERE guild_id=? AND user_id=? AND last_work<=? RETURNING coins").bind(reward, now, String(guildId), String(userId), now - cooldown).first();
      if (updated) return { ok: true, reward, coins: Number(updated.coins), nextAt: now + cooldown };
    }
    const latest = await this.getCommunityProfile(guildId, userId);
    const lastNow = Number(latest[isDaily ? "last_daily" : "last_work"]) || 0;
    return { ok: false, coins: Number(latest.coins) || 0, streak: Number(latest.daily_streak) || 0, nextAt: lastNow + cooldown };
  }
  async getCommunityLeaderboard(guildId, kind = "levels") {
    const column = kind === "coins" ? "coins" : "xp";
    const result = await this.env.DB.prepare("SELECT user_id,xp,level,coins FROM community_profiles WHERE guild_id=? ORDER BY " + column + " DESC,user_id ASC LIMIT 10").bind(String(guildId)).all();
    return result.results || [];
  }
  async awardMessageXp(message) {
    if (!message || !message.guild_id || !message.author || message.author.bot || message.webhook_id) return null;
    const guildId = String(message.guild_id), userId = String(message.author.id);
    const settings = await this.env.DB.prepare("SELECT enabled,ignored_channel_ids,ignored_role_ids,role_multipliers,level_rewards FROM guild_xp_settings WHERE guild_id=?").bind(guildId).first();
    const parseJson = (value, fallback) => {
      if (value && typeof value === "object") return value;
      try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
    };
    const ignoredChannels = parseJson(settings && settings.ignored_channel_ids, []);
    const ignoredRoles = parseJson(settings && settings.ignored_role_ids, []);
    const multipliers = parseJson(settings && settings.role_multipliers, {});
    const rewards = parseJson(settings && settings.level_rewards, {});
    const roleIds = Array.isArray(message.member && message.member.roles) ? message.member.roles.map(String) : [];
    if (settings && Number(settings.enabled) === 0) return null;
    if (Array.isArray(ignoredChannels) && ignoredChannels.includes(String(message.channel_id))) return null;
    if (Array.isArray(ignoredRoles) && roleIds.some(id => ignoredRoles.includes(id))) return null;
    const before = await this.getCommunityProfile(guildId, userId), now = Date.now();
    if (now - (Number(before.last_xp_at) || 0) < 60000) return null;
    const base = 8 + Math.floor(Math.random() * 7);
    const factors = roleIds.map(id => Number(multipliers && multipliers[id])).filter(value => Number.isFinite(value) && value >= 0.5 && value <= 3);
    const gain = Math.max(1, Math.min(100, Math.round(base * (factors.length ? Math.max(...factors) : 1))));
    const updated = await this.env.DB.prepare(
      "INSERT INTO community_profiles(guild_id,user_id,xp,level,last_xp_at) VALUES(?,?,?,CAST(? / 100 AS INTEGER),?) " +
      "ON CONFLICT(guild_id,user_id) DO UPDATE SET xp=community_profiles.xp+excluded.xp,level=CAST((community_profiles.xp+excluded.xp)/100 AS INTEGER),last_xp_at=excluded.last_xp_at,updated_at=CURRENT_TIMESTAMP " +
      "WHERE community_profiles.last_xp_at<=? RETURNING xp,level"
    ).bind(guildId, userId, gain, gain, now, now - 60000).first();
    if (!updated) return null;
    const oldLevel = Number(before.level) || 0, newLevel = Number(updated.level) || 0;
    if (newLevel > oldLevel) {
      for (let level = oldLevel + 1; level <= newLevel; level++) {
        const roleId = rewards && rewards[String(level)];
        if (roleId && /^\d{17,20}$/.test(String(roleId))) await this.discordRequest("/guilds/" + guildId + "/members/" + userId + "/roles/" + roleId, { method: "PUT" }).catch(() => null);
      }
      await this.discordRequest("/channels/" + message.channel_id + "/messages", {
        method: "POST",
        body: JSON.stringify({ content: "🎉 <@" + userId + "> đã lên **Level " + newLevel + "**!", allowed_mentions: { parse: [], users: [userId] } })
      }).catch(() => null);
    }
    return { gain, xp: Number(updated.xp), level: newLevel };
  }
  async saveXpSettings(guildId, options) {
    const raw = name => {
      const item = options.find(entry => entry.name === name);
      return item && item.value !== undefined ? item.value : "";
    };
    const parseIds = value => String(value || "").split(/[,;\s]+/).filter(Boolean).map(part => part.replace(/\D/g, "")).filter(Boolean);
    const ignoredChannels = parseIds(raw("ignored_channels")), ignoredRoles = parseIds(raw("ignored_roles"));
    if ([...ignoredChannels, ...ignoredRoles].some(id => !/^\d{17,20}$/.test(id))) throw new Error("Có Discord ID không hợp lệ trong cấu hình XP.");
    if (ignoredChannels.length > 50 || ignoredRoles.length > 50) throw new Error("Mỗi danh sách chỉ được có tối đa 50 ID.");
    const roleMultipliers = {};
    for (const part of String(raw("role_multipliers") || "").split(/[,;\n]+/).filter(Boolean)) {
      const match = part.trim().match(/^(\d{17,20})\s*[=:]\s*(\d+(?:\.\d+)?)$/);
      if (!match) throw new Error("Hệ số role dùng dạng ROLE_ID=1.5.");
      const factor = Number(match[2]);
      if (!Number.isFinite(factor) || factor < 0.5 || factor > 3) throw new Error("Hệ số XP phải từ 0.5 đến 3.");
      roleMultipliers[match[1]] = factor;
    }
    const levelRewards = {};
    for (const part of String(raw("level_rewards") || "").split(/[,;\n]+/).filter(Boolean)) {
      const match = part.trim().match(/^(\d{1,4})\s*[=:]\s*(\d{17,20})$/);
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 1000) throw new Error("Role thưởng dùng dạng LEVEL=ROLE_ID.");
      levelRewards[String(Number(match[1]))] = match[2];
    }
    const enabledItem = options.find(entry => entry.name === "enabled");
    const enabled = enabledItem ? Boolean(enabledItem.value) : true;
    await this.env.DB.prepare(
      "INSERT INTO guild_xp_settings(guild_id,enabled,ignored_channel_ids,ignored_role_ids,role_multipliers,level_rewards,updated_at) VALUES(?,?,?,?,?,?,CURRENT_TIMESTAMP) " +
      "ON CONFLICT(guild_id) DO UPDATE SET enabled=excluded.enabled,ignored_channel_ids=excluded.ignored_channel_ids,ignored_role_ids=excluded.ignored_role_ids,role_multipliers=excluded.role_multipliers,level_rewards=excluded.level_rewards,updated_at=CURRENT_TIMESTAMP"
    ).bind(guildId, enabled ? 1 : 0, JSON.stringify(ignoredChannels), JSON.stringify(ignoredRoles), JSON.stringify(roleMultipliers), JSON.stringify(levelRewards)).run();
    return { enabled, ignoredChannels: ignoredChannels.length, ignoredRoles: ignoredRoles.length, roleMultipliers: Object.keys(roleMultipliers).length, levelRewards: Object.keys(levelRewards).length };
  }

  parseReminderDuration(value) {
    const match = String(value || "").trim().match(/^(\d{1,6})\s*(s|m|h|d)$/i);
    if (!match) throw new Error("Thời lượng dùng dạng 30m, 2h hoặc 1d.");
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const seconds = amount * (unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400);
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > 604800) throw new Error("Lời nhắc phải từ 5 giây đến 7 ngày.");
    return seconds;
  }

  async scheduleD1Reminder(guildId, userId, channelId, text, executeAt) {
    const safeText = String(text || "").trim().slice(0, 1000);
    if (!safeText) throw new Error("Bạn cần nhập nội dung lời nhắc.");
    for (let attempt = 0; attempt < 3; attempt++) {
      const rows = await this.env.DB.prepare("SELECT slot FROM reminders WHERE guild_id=? AND user_id=? AND done=0").bind(String(guildId), String(userId)).all();
      const occupied = new Set((rows.results || []).map(row => Number(row.slot)));
      if (occupied.size >= 10) throw new Error("Bạn chỉ được có tối đa 10 lời nhắc đang chờ trong server này.");
      let slot = 0;
      while (occupied.has(slot) && slot < 10) slot++;
      try {
        const inserted = await this.env.DB.prepare(
          "INSERT INTO reminders(guild_id,user_id,channel_id,text,execute_at,done,slot) VALUES(?,?,?,?,?,0,?) RETURNING id"
        ).bind(String(guildId), String(userId), String(channelId), safeText, Number(executeAt), slot).first();
        if (inserted) return Number(inserted.id);
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
    throw new Error("Không thể tạo lời nhắc lúc này. Hãy thử lại.");
  }

  async listD1Reminders(guildId, userId) {
    const result = await this.env.DB.prepare(
      "SELECT id,text,channel_id,execute_at FROM reminders WHERE guild_id=? AND user_id=? AND done=0 ORDER BY execute_at LIMIT 10"
    ).bind(String(guildId), String(userId)).all();
    return result.results || [];
  }

  async cancelD1Reminder(guildId, userId, reminderId) {
    const removed = await this.env.DB.prepare(
      "UPDATE reminders SET done=1 WHERE guild_id=? AND user_id=? AND id=? AND done=0 RETURNING id"
    ).bind(String(guildId), String(userId), Number(reminderId)).first();
    return Boolean(removed);
  }

  async processDueReminders() {
    const now = Date.now();
    const due = await this.env.DB.prepare(
      "SELECT id FROM reminders WHERE done=0 AND execute_at<=? ORDER BY execute_at LIMIT 20"
    ).bind(now).all();
    for (const candidate of due.results || []) {
      const item = await this.env.DB.prepare(
        "UPDATE reminders SET done=1 WHERE id=? AND done=0 AND execute_at<=? RETURNING id,guild_id,user_id,channel_id,text"
      ).bind(Number(candidate.id), now).first();
      if (!item) continue;
      await this.discordRequest("/channels/" + item.channel_id + "/messages", {
        method: "POST",
        body: JSON.stringify({
          content: "<@" + item.user_id + "> ⏰ **Nhắc bạn:** " + String(item.text || "").slice(0, 1000),
          allowed_mentions: { parse: [], users: [String(item.user_id)] }
        })
      }).catch(() => null);
    }
  }

  async handleMessage(message) {
    if (!message || !message.guild_id || !message.channel_id || !message.author || message.author.bot) return;
    try { await this.awardMessageXp(message); } catch (error) {
      await this.saveStatus({ lastDataErrorCode: "XP_AWARD_FAILED", lastDataErrorMessage: toErrorText(error) });
    }
    const text = String(message.content || "").trim();
    if (!text.startsWith("!")) return;

    const [command, ...args] = text.slice(1).split(/\s+/);
    const name = String(command || "").toLowerCase();
    let content = "";

    if (name === "ping") {
      content = "🏓 Pong! Aki đang chạy trên Cloudflare.";
    } else if (name === "help") {
      content = [
        "**AKI DEV · LỆNH ĐANG HOẠT ĐỘNG**",
        "!ping · Kiểm tra bot",
        "!server · Thông tin server",
        "!userinfo [ID] · Thông tin thành viên",
        "!avatar [ID] · Avatar thành viên",
        "!botinfo · Trạng thái bot",
        "!8ball <câu hỏi> · Quả cầu tiên tri",
        "!roll [số mặt] · Tung xúc xắc",
        "!coinflip · Tung đồng xu",
        "!rank / !balance · XP và xu",
        "!daily / !work / !leaderboard [coins]",
        "!remind 30m <nội dung> / !reminders / !reminder-cancel ID",
        "/xp-setup · Cấu hình XP và role thưởng",
        "",
        "Các tính năng quản trị và dữ liệu đang được chuyển tiếp."
      ].join("\n");
    } else if (name === "rank" || name === "balance") {
      const target = args[0] && /^\d{17,20}$/.test(args[0]) ? args[0] : message.author.id;
      const profile = await this.getCommunityProfile(message.guild_id, target);
      if (name === "rank") {
        const xp = Number(profile.xp) || 0, level = Math.floor(xp / 100), progress = xp % 100;
        content = "🏆 <@" + target + "> · **Level " + level + "**\n" + xp.toLocaleString("en-US") + " XP · " + progress + "/100 XP tới level tiếp theo.";
      } else content = "🪙 <@" + target + "> hiện có **" + (Number(profile.coins) || 0).toLocaleString("en-US") + " xu**.";
    } else if (name === "daily" || name === "work") {
      const result = await this.claimCommunityCoins(message.guild_id, message.author.id, name);
      content = result.ok
        ? (name === "daily" ? "🌞 Bạn nhận **+" + result.reward + " xu** · Streak **" + result.streak + " ngày**." : "🛠️ Bạn nhận **+" + result.reward + " xu** từ công việc.") + " Số dư: **" + result.coins.toLocaleString("en-US") + " xu**."
        : "⏳ Bạn đã dùng lệnh này rồi. Có thể nhận lại <t:" + Math.ceil(result.nextAt / 1000) + ":R>.";
    } else if (name === "leaderboard") {
      const kind = args[0] === "coins" ? "coins" : "levels";
      const rows = await this.getCommunityLeaderboard(message.guild_id, kind);
      content = rows.length ? rows.map((row, index) => kind === "coins"
        ? "**#" + (index + 1) + "** <@" + row.user_id + "> · " + Number(row.coins).toLocaleString("en-US") + " xu"
        : "**#" + (index + 1) + "** <@" + row.user_id + "> · Level " + row.level + " (" + Number(row.xp).toLocaleString("en-US") + " XP)"
      ).join("\n") : "Chưa có dữ liệu xếp hạng. Hãy trò chuyện hoặc dùng !daily để bắt đầu.";
    } else if (name === "remind") {
      const duration = args[0], reminderText = args.slice(1).join(" ");
      const seconds = this.parseReminderDuration(duration);
      const reminderId = await this.scheduleD1Reminder(message.guild_id, message.author.id, message.channel_id, reminderText, Date.now() + seconds * 1000);
      content = "⏰ Đã đặt lời nhắc **#" + reminderId + "** · sẽ nhắc bạn <t:" + Math.ceil((Date.now() + seconds * 1000) / 1000) + ":R>.";
    } else if (name === "reminders") {
      const rows = await this.listD1Reminders(message.guild_id, message.author.id);
      content = rows.length ? rows.map(row => "**#" + row.id + "** · <t:" + Math.ceil(Number(row.execute_at) / 1000) + ":R> · " + String(row.text).slice(0, 180)).join("\n") : "Bạn không có lời nhắc nào đang chờ.";
    } else if (name === "reminder-cancel") {
      const reminderId = Number(args[0]);
      if (!Number.isInteger(reminderId) || reminderId < 1) throw new Error("Dùng: !reminder-cancel <ID>.");
      const cancelled = await this.cancelD1Reminder(message.guild_id, message.author.id, reminderId);
      content = cancelled ? "✅ Đã huỷ lời nhắc #" + reminderId + "." : "Không tìm thấy lời nhắc đang chờ có ID này.";
    } else if (name === "8ball") {
      const answers = ["Có vẻ là có.", "Khả năng cao là có.", "Mình nghĩ vậy.", "Chưa thể kết luận.", "Hãy thử lại sau nhé.", "Có lẽ là không.", "Khả năng thấp.", "Chắc chắn là không."];
      content = args.length ? "🎱 " + answers[Math.floor(Math.random() * answers.length)] : "Dùng: !8ball <câu hỏi>";
    } else if (name === "roll") {
      const parsed = Number(args[0] || 6);
      const sides = Number.isInteger(parsed) ? Math.max(2, Math.min(1000, parsed)) : 6;
      content = "🎲 Kết quả: **" + (Math.floor(Math.random() * sides) + 1) + "** (1–" + sides + ")";
    } else if (name === "coinflip") {
      content = "🪙 Kết quả: **" + (Math.random() < 0.5 ? "Ngửa" : "Sấp") + "**";
    } else if (name === "botinfo") {
      const status = await this.readStatus();
      content = "🤖 **Aki Dev**\nTrạng thái: **" + status.state + "**\nServer: **" + (status.guildCount || 0) + "**\nNền tảng: **Cloudflare Workers**";
    } else if (name === "server") {
      const response = await this.discordRequest("/guilds/" + message.guild_id + "?with_counts=true");
      if (!response.ok) content = "Không lấy được thông tin server (HTTP " + response.status + ").";
      else {
        const guild = await response.json();
        content = "🏠 **" + guild.name + "**\nThành viên: **" + (guild.approximate_member_count || guild.member_count || "—") + "**\nServer ID: " + guild.id;
      }
    } else if (name === "userinfo" || name === "avatar") {
      const userId = args[0] && /^\d{17,20}$/.test(args[0]) ? args[0] : message.author.id;
      const [userResponse, memberResponse] = await Promise.all([
        this.discordRequest("/users/" + userId),
        this.discordRequest("/guilds/" + message.guild_id + "/members/" + userId)
      ]);
      if (!userResponse.ok) {
        content = "Không tìm thấy thành viên hoặc bot không có quyền xem thông tin.";
      } else {
        const user = await userResponse.json();
        const member = memberResponse.ok ? await memberResponse.json() : null;
        const avatar = user.avatar
          ? "https://cdn.discordapp.com/avatars/" + user.id + "/" + user.avatar + ".png?size=512"
          : "https://cdn.discordapp.com/embed/avatars/" + (Number(BigInt(user.id) >> 22n) % 6) + ".png";
        if (name === "avatar") {
          content = "🖼️ Avatar của **" + (user.global_name || user.username) + "**\n" + avatar;
        } else {
          content = "👤 **" + (user.global_name || user.username) + "** (@" + user.username + ")\nID: " + user.id + "\nTạo tài khoản: " + new Date(Number((BigInt(user.id) >> 22n) + 1420070400000n)).toLocaleDateString("vi-VN") + "\nVào server: " + (member && member.joined_at ? new Date(member.joined_at).toLocaleDateString("vi-VN") : "Không lấy được") + "\nAvatar: " + avatar;
        }
      }
    } else {
      return;
    }

    await this.discordRequest("/channels/" + message.channel_id + "/messages", {
      method: "POST",
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } })
    });
  }

  async handleInteraction(interaction) {
    if (!interaction || !interaction.id || !interaction.token) return;
    const commandName = interaction.data && interaction.data.name ? String(interaction.data.name) : "";
    const options = Array.isArray(interaction.data && interaction.data.options) ? interaction.data.options : [];
    const option = (name) => options.find(item => item.name === name);
    const actor = interaction.member && interaction.member.user ? interaction.member.user : interaction.user;
    let responseData = { content: "" };
    let ephemeral = false;

    try {
      if (interaction.type !== 2) {
        responseData.content = "Loại tương tác này chưa được chuyển sang Cloudflare.";
        ephemeral = true;
      } else if (commandName === "ping") {
        responseData.content = "🏓 Pong! Aki đang chạy trên Cloudflare.";
      } else if (commandName === "help") {
        responseData.content = [
          "**AKI DEV · CÁC LỆNH ĐÃ CHUYỂN SANG CLOUDFLARE**",
          "/ping · Kiểm tra bot",
          "/server · Thông tin server",
          "/userinfo · Thông tin thành viên",
          "/avatar · Avatar thành viên",
          "/botinfo · Trạng thái bot",
          "/8ball · Quả cầu tiên tri",
          "/roll · Tung xúc xắc",
          "/coinflip · Tung đồng xu",
          "",
          "Các lệnh quản trị, ticket, XP và tính năng dữ liệu đang được chuyển tiếp."
        ].join("\n");
        ephemeral = true;
      } else if (commandName === "8ball") {
        const question = option("question") && option("question").value ? String(option("question").value) : "";
        const answers = ["Có vẻ là có.", "Khả năng cao là có.", "Mình nghĩ vậy.", "Chưa thể kết luận.", "Hãy thử lại sau nhé.", "Có lẽ là không.", "Khả năng thấp.", "Chắc chắn là không."];
        responseData.content = question ? "🎱 " + answers[Math.floor(Math.random() * answers.length)] : "Vui lòng nhập câu hỏi.";
      } else if (commandName === "roll") {
        const rawSides = option("sides") && option("sides").value !== undefined ? Number(option("sides").value) : 6;
        const sides = Number.isInteger(rawSides) ? Math.max(2, Math.min(1000, rawSides)) : 6;
        responseData.content = "🎲 Kết quả: **" + (Math.floor(Math.random() * sides) + 1) + "** (1–" + sides + ")";
      } else if (commandName === "coinflip") {
        responseData.content = "🪙 Kết quả: **" + (Math.random() < 0.5 ? "Ngửa" : "Sấp") + "**";
      } else if (commandName === "rank" || commandName === "balance") {
        const userOption = option("user");
        const targetId = userOption && userOption.value ? String(userOption.value) : actor && actor.id ? actor.id : "";
        if (!/^\d{17,20}$/.test(targetId)) throw new Error("Không xác định được thành viên.");
        const profile = await this.getCommunityProfile(interaction.guild_id, targetId);
        if (commandName === "rank") {
          const xp = Number(profile.xp) || 0, level = Math.floor(xp / 100), progress = xp % 100;
          responseData.content = "🏆 <@" + targetId + "> · **Level " + level + "**\n" + xp.toLocaleString("en-US") + " XP · " + progress + "/100 XP tới level tiếp theo.";
        } else responseData.content = "🪙 <@" + targetId + "> hiện có **" + (Number(profile.coins) || 0).toLocaleString("en-US") + " xu**.";
      } else if (commandName === "daily" || commandName === "work") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        const result = await this.claimCommunityCoins(interaction.guild_id, actor.id, commandName);
        responseData.content = result.ok
          ? (commandName === "daily" ? "🌞 Bạn nhận **+" + result.reward + " xu** · Streak **" + result.streak + " ngày**." : "🛠️ Bạn nhận **+" + result.reward + " xu** từ công việc.") + " Số dư: **" + result.coins.toLocaleString("en-US") + " xu**."
          : "⏳ Bạn đã dùng lệnh này rồi. Có thể nhận lại <t:" + Math.ceil(result.nextAt / 1000) + ":R>.";
      } else if (commandName === "leaderboard") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const typeOption = option("type"), kind = typeOption && typeOption.value === "coins" ? "coins" : "levels";
        const rows = await this.getCommunityLeaderboard(interaction.guild_id, kind);
        responseData.content = rows.length ? rows.map((row, index) => kind === "coins"
          ? "**#" + (index + 1) + "** <@" + row.user_id + "> · " + Number(row.coins).toLocaleString("en-US") + " xu"
          : "**#" + (index + 1) + "** <@" + row.user_id + "> · Level " + row.level + " (" + Number(row.xp).toLocaleString("en-US") + " XP)"
        ).join("\n") : "Chưa có dữ liệu xếp hạng. Hãy trò chuyện hoặc dùng /daily để bắt đầu.";
      } else if (commandName === "xp-setup") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const saved = await this.saveXpSettings(interaction.guild_id, options);
        responseData.content = "✅ Đã lưu cấu hình XP vào Cloudflare D1.\nXP: **" + (saved.enabled ? "Bật" : "Tắt") + "** · Kênh bỏ qua: " + saved.ignoredChannels + " · Role bỏ qua: " + saved.ignoredRoles + " · Hệ số: " + saved.roleMultipliers + " · Role thưởng: " + saved.levelRewards + ".";
        ephemeral = true;
      } else if (commandName === "remind") {
        if (!interaction.guild_id || !actor || !actor.id || !interaction.channel_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const duration = option("duration") && option("duration").value ? String(option("duration").value) : "";
        const reminderText = option("text") && option("text").value ? String(option("text").value) : "";
        const seconds = this.parseReminderDuration(duration);
        const executeAt = Date.now() + seconds * 1000;
        const reminderId = await this.scheduleD1Reminder(interaction.guild_id, actor.id, interaction.channel_id, reminderText, executeAt);
        responseData.content = "⏰ Đã đặt lời nhắc **#" + reminderId + "** · sẽ nhắc bạn <t:" + Math.ceil(executeAt / 1000) + ":R>.";
        ephemeral = true;
      } else if (commandName === "reminders") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        const rows = await this.listD1Reminders(interaction.guild_id, actor.id);
        responseData.content = rows.length ? rows.map(row => "**#" + row.id + "** · <t:" + Math.ceil(Number(row.execute_at) / 1000) + ":R> · " + String(row.text).slice(0, 180)).join("\n") : "Bạn không có lời nhắc nào đang chờ.";
        ephemeral = true;
      } else if (commandName === "reminder-cancel") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        const idOption = option("reminder_id");
        const reminderId = Number(idOption && idOption.value);
        if (!Number.isInteger(reminderId) || reminderId < 1) throw new Error("ID lời nhắc không hợp lệ.");
        const cancelled = await this.cancelD1Reminder(interaction.guild_id, actor.id, reminderId);
        responseData.content = cancelled ? "✅ Đã huỷ lời nhắc #" + reminderId + "." : "Không tìm thấy lời nhắc đang chờ có ID này.";
        ephemeral = true;
      } else if (commandName === "botinfo") {
        const status = await this.readStatus();
        responseData.content = "🤖 **Aki Dev**\nTên bot: **" + (status.username || "Aki") + "**\nTrạng thái: **" + status.state + "**\nServer: **" + (status.guildCount || 0) + "**\nNền tảng: **Cloudflare Workers**";
      } else if (commandName === "server") {
        if (!interaction.guild_id) {
          responseData.content = "Lệnh này chỉ dùng trong server.";
          ephemeral = true;
        } else {
          const result = await this.discordRequest("/guilds/" + interaction.guild_id + "?with_counts=true");
          if (!result.ok) {
            responseData.content = "Không lấy được thông tin server (HTTP " + result.status + ").";
            ephemeral = true;
          } else {
            const guild = await result.json();
            const created = new Date(Number((BigInt(guild.id) >> 22n) + 1420070400000n)).toLocaleDateString("vi-VN");
            responseData.embeds = [{
              title: "🏠 " + guild.name,
              color: 0x202225,
              fields: [
                { name: "Thành viên", value: String(guild.approximate_member_count || guild.member_count || "—"), inline: true },
                { name: "Ngày tạo", value: created, inline: true },
                { name: "Server ID", value: guild.id, inline: false }
              ],
              thumbnail: guild.icon ? { url: "https://cdn.discordapp.com/icons/" + guild.id + "/" + guild.icon + ".png?size=256" } : undefined
            }];
            responseData.content = "";
          }
        }
      } else if (commandName === "userinfo" || commandName === "avatar") {
        const userOption = option("user");
        const userId = userOption && userOption.value ? String(userOption.value) : actor && actor.id ? actor.id : "";
        if (!/^\d{17,20}$/.test(userId)) {
          responseData.content = "Không xác định được thành viên.";
          ephemeral = true;
        } else {
          const [userResponse, memberResponse] = await Promise.all([
            this.discordRequest("/users/" + userId),
            interaction.guild_id ? this.discordRequest("/guilds/" + interaction.guild_id + "/members/" + userId) : Promise.resolve(null)
          ]);
          if (!userResponse.ok) {
            responseData.content = "Không tìm thấy thành viên.";
            ephemeral = true;
          } else {
            const user = await userResponse.json();
            const member = memberResponse && memberResponse.ok ? await memberResponse.json() : null;
            const avatar = user.avatar
              ? "https://cdn.discordapp.com/avatars/" + user.id + "/" + user.avatar + ".png?size=512"
              : "https://cdn.discordapp.com/embed/avatars/" + (Number(BigInt(user.id) >> 22n) % 6) + ".png";
            if (commandName === "avatar") {
              responseData.embeds = [{ title: "🖼️ Avatar · " + (user.global_name || user.username), image: { url: avatar }, color: 0x202225 }];
              responseData.content = "";
            } else {
              const created = new Date(Number((BigInt(user.id) >> 22n) + 1420070400000n)).toLocaleDateString("vi-VN");
              responseData.embeds = [{
                title: "👤 " + (user.global_name || user.username),
                color: 0x202225,
                thumbnail: { url: avatar },
                fields: [
                  { name: "Username", value: user.username || "—", inline: true },
                  { name: "User ID", value: user.id, inline: true },
                  { name: "Tạo tài khoản", value: created, inline: true },
                  { name: "Vào server", value: member && member.joined_at ? new Date(member.joined_at).toLocaleDateString("vi-VN") : "Không có dữ liệu", inline: true },
                  { name: "Vai trò", value: member && Array.isArray(member.roles) ? String(member.roles.length) : "Không có dữ liệu", inline: true }
                ]
              }];
              responseData.content = "";
            }
          }
        }
      } else {
        responseData.content = "Lệnh /" + commandName + " chưa được chuyển xong sang Cloudflare. Bro thử lại sau nhé.";
        ephemeral = true;
      }
    } catch (error) {
      responseData = { content: "Aki gặp lỗi khi xử lý lệnh này. Mã lỗi: " + toErrorText(error).slice(0, 120) };
      ephemeral = true;
    }

    if (ephemeral) responseData.flags = 64;
    responseData.allowed_mentions = { parse: [] };
    await fetch("https://discord.com/api/v10/interactions/" + interaction.id + "/" + interaction.token + "/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: 4, data: responseData })
    });
  }

  async alarm() {
    const status = await this.readStatus();
    if (status.state === "token_invalid" || status.state === "intents_not_enabled") return;
    await this.processDueReminders().catch(async (error) => {
      await this.saveStatus({ lastDataErrorCode: "REMINDER_TICK_FAILED", lastDataErrorMessage: toErrorText(error) });
    });

    if (this.gatewaySocket && this.gatewayWriter) {
      const interval = Number(await this.ctx.storage.get("heartbeatInterval")) || 41250;
      const previousAck = await this.ctx.storage.get("heartbeatAck");
      if (previousAck === false) {
        await this.gatewaySocket.close().catch(() => {});
        this.gatewaySocket = null;
        this.gatewayReader = null;
        this.gatewayWriter = null;
        this.reading = false;
        await this.saveStatus({ state: "reconnecting", ready: false, lastErrorCode: "GATEWAY_HEARTBEAT_TIMEOUT", lastErrorStage: "gateway_heartbeat" });
        await this.ctx.storage.setAlarm(Date.now() + 5000);
        return;
      }
      await this.ctx.storage.put("heartbeatAck", false);
      await this.sendGateway({ op: 1, d: await this.ctx.storage.get("sequence") });
      await this.ctx.storage.setAlarm(Date.now() + interval);
      return;
    }

    this.gatewaySocket = null;
    this.gatewayReader = null;
    this.gatewayWriter = null;
    await this.ensureStarted();
  }
}
