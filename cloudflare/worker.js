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
    this.faqCooldowns = new Map();
    this.automodCounters = new Map();
    this.afkCooldowns = new Map();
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
    if (eventName === "GUILD_MEMBER_ADD") {
      try { await this.handleVerificationMemberAdd(data); } catch (error) {
        await this.saveStatus({ lastVerificationErrorCode: "MEMBER_VERIFY_SETUP_FAILED", lastVerificationErrorMessage: toErrorText(error) }).catch(() => {});
      }
      try { await this.handleMemberAnnouncement("welcome", data); } catch (error) {
        await this.saveStatus({ lastWelcomeErrorCode: "WELCOME_SEND_FAILED", lastWelcomeErrorMessage: toErrorText(error) }).catch(() => {});
      }
      await this.saveStatus({ lastEventAt: new Date().toISOString() });
      return;
    }
    if (eventName === "GUILD_MEMBER_REMOVE") {
      await this.handleMemberAnnouncement("goodbye", data);
      await this.saveStatus({ lastEventAt: new Date().toISOString() });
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

  async addModerationCase(guildId, targetId, moderatorId, action, reason) {
    const row = await this.env.DB.prepare(
      "INSERT INTO moderation_cases(guild_id,target_user_id,moderator_id,action,reason) VALUES(?,?,?,?,?) RETURNING case_id,created_at"
    ).bind(String(guildId), String(targetId), String(moderatorId), String(action), String(reason || "No reason").slice(0, 1000)).first();
    return row;
  }

  async addWarning(guildId, targetId, moderatorId, reason) {
    const row = await this.env.DB.prepare(
      "INSERT INTO warnings(guild_id,user_id,moderator_id,reason) VALUES(?,?,?,?) RETURNING id"
    ).bind(String(guildId), String(targetId), String(moderatorId), String(reason || "No reason").slice(0, 1000)).first();
    return row;
  }

  async getWarnings(guildId, targetId) {
    const count = await this.env.DB.prepare("SELECT COUNT(*) AS total FROM warnings WHERE guild_id=? AND user_id=?").bind(String(guildId), String(targetId)).first();
    const rows = await this.env.DB.prepare("SELECT id,moderator_id,reason,created_at FROM warnings WHERE guild_id=? AND user_id=? ORDER BY created_at DESC,id DESC LIMIT 10").bind(String(guildId), String(targetId)).all();
    return { total: Number(count && count.total || 0), rows: rows.results || [] };
  }

  async deleteWarning(guildId, warningId) {
    return await this.env.DB.prepare("DELETE FROM warnings WHERE guild_id=? AND id=? RETURNING id,user_id,reason").bind(String(guildId), Number(warningId)).first();
  }

  async getModerationCase(guildId, caseId) {
    return await this.env.DB.prepare("SELECT * FROM moderation_cases WHERE guild_id=? AND case_id=?").bind(String(guildId), Number(caseId)).first();
  }

  async getModerationLog(guildId, targetId = null) {
    const result = await this.env.DB.prepare(
      "SELECT case_id,target_user_id,moderator_id,action,reason,created_at FROM moderation_cases WHERE guild_id=? AND (? IS NULL OR target_user_id=?) ORDER BY case_id DESC LIMIT 10"
    ).bind(String(guildId), targetId ? String(targetId) : null, targetId ? String(targetId) : null).all();
    return result.results || [];
  }

  async addScamFlag(guildId, targetId, addedBy, reason) {
    return await this.env.DB.prepare(
      "INSERT INTO scam_blacklist(guild_id,user_id,added_by,reason) VALUES(?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET added_by=excluded.added_by,reason=excluded.reason,created_at=CURRENT_TIMESTAMP RETURNING user_id,added_by,reason,created_at"
    ).bind(String(guildId), String(targetId), String(addedBy), String(reason || "No note").slice(0, 500)).first();
  }

  async checkScamFlag(guildId, targetId) {
    return await this.env.DB.prepare("SELECT user_id,added_by,reason,created_at FROM scam_blacklist WHERE guild_id=? AND user_id=?").bind(String(guildId), String(targetId)).first();
  }

  async addVouch(guildId, authorId, targetId, message) {
    if (String(authorId) === String(targetId)) throw new Error("Bạn không thể tự vouch cho chính mình.");
    const result = await this.env.DB.prepare(
      "INSERT OR IGNORE INTO vouches(guild_id,author_id,target_id,message) VALUES(?,?,?,?)"
    ).bind(String(guildId), String(authorId), String(targetId), String(message || "").slice(0, 500)).run();
    return Boolean(result.meta && result.meta.changes);
  }

  async getVouches(guildId, targetId) {
    const count = await this.env.DB.prepare("SELECT COUNT(*) AS total FROM vouches WHERE guild_id=? AND target_id=?").bind(String(guildId), String(targetId)).first();
    const rows = await this.env.DB.prepare("SELECT author_id,message,created_at FROM vouches WHERE guild_id=? AND target_id=? ORDER BY created_at DESC LIMIT 10").bind(String(guildId), String(targetId)).all();
    return { total: Number(count && count.total || 0), rows: rows.results || [] };
  }

  async scheduleTempBan(guildId, targetId, moderatorId, reason, expiresAt) {
    await this.env.DB.prepare(
      "INSERT INTO temp_bans(guild_id,user_id,moderator_id,reason,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET moderator_id=excluded.moderator_id,reason=excluded.reason,expires_at=excluded.expires_at,created_at=CURRENT_TIMESTAMP"
    ).bind(String(guildId), String(targetId), String(moderatorId), String(reason || "Tempban"), Number(expiresAt)).run();
  }

  async removeTempBan(guildId, targetId) {
    await this.env.DB.prepare("DELETE FROM temp_bans WHERE guild_id=? AND user_id=?").bind(String(guildId), String(targetId)).run();
  }

  async processDueTempBans() {
    const now = Date.now();
    const due = await this.env.DB.prepare("SELECT guild_id,user_id FROM temp_bans WHERE expires_at<=? ORDER BY expires_at LIMIT 20").bind(now).all();
    for (const row of due.results || []) {
      const item = await this.env.DB.prepare(
        "DELETE FROM temp_bans WHERE guild_id=? AND user_id=? AND expires_at<=? RETURNING guild_id,user_id,moderator_id,reason"
      ).bind(row.guild_id, row.user_id, now).first();
      if (!item) continue;
      const response = await this.discordRequest("/guilds/" + item.guild_id + "/bans/" + item.user_id, {
        method: "DELETE",
        headers: { "X-Audit-Log-Reason": encodeURIComponent("Aki temporary ban expired") }
      });
      if (response.ok) {
        await this.addModerationCase(item.guild_id, item.user_id, item.moderator_id || "0", "tempban-expired", "Temporary ban expired · " + String(item.reason || "").slice(0, 300)).catch(() => null);
      }
    }
  }

  async moderationRest(path, init, label) {
    const response = await this.discordRequest(path, init);
    if (!response.ok) {
      let detail = "";
      try { detail = await response.text(); } catch {}
      throw new Error((label || "Discord API") + " thất bại (HTTP " + response.status + "). " + String(detail).slice(0, 250));
    }
    return response;
  }

  async setChannelLock(guildId, channelId, locked) {
    const channel = await this.moderationRest("/channels/" + channelId, {}, "Đọc kênh").then(r => r.json());
    const overwrites = Array.isArray(channel.permission_overwrites) ? channel.permission_overwrites : [];
    const current = overwrites.find(item => String(item.id) === String(guildId) && Number(item.type) === 0);
    const bit = 2048n;
    let allow = BigInt(current && current.allow || "0");
    let deny = BigInt(current && current.deny || "0");
    allow &= ~bit;
    if (locked) deny |= bit;
    else deny &= ~bit;
    if (allow === 0n && deny === 0n) {
      if (current) await this.moderationRest("/channels/" + channelId + "/permissions/" + guildId, { method: "DELETE" }, "Cập nhật quyền kênh");
      return;
    }
    await this.moderationRest("/channels/" + channelId + "/permissions/" + guildId, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: 0, allow: String(allow), deny: String(deny) })
    }, "Cập nhật quyền kênh");
  }

  async clearMessages(channelId, amount) {
    const safeAmount = Math.max(1, Math.min(100, Math.floor(Number(amount) || 1)));
    const response = await this.moderationRest("/channels/" + channelId + "/messages?limit=" + safeAmount, {}, "Lấy tin nhắn");
    const messages = await response.json();
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const recent = (Array.isArray(messages) ? messages : []).filter(item => Number((BigInt(item.id) >> 22n) + 1420070400000n) > cutoff);
    if (!recent.length) return 0;
    if (recent.length === 1) {
      await this.moderationRest("/channels/" + channelId + "/messages/" + recent[0].id, { method: "DELETE" }, "Xoá tin nhắn");
      return 1;
    }
    const deleted = await this.moderationRest("/channels/" + channelId + "/messages/bulk-delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: recent.map(item => item.id) })
    }, "Xoá tin nhắn hàng loạt");
    return recent.length;
  }

  async postTicketPanel(guildId, channelId, actorId) {
    const payload = {
      embeds: [{
        title: "🎫 Hỗ trợ · Aki Dev",
        description: "Nhấn nút bên dưới để tạo ticket riêng. Chỉ bạn và đội ngũ quản trị có thể xem nội dung ticket.",
        color: 0x202225,
        footer: { text: "Aki Ticket System" }
      }],
      components: [{
        type: 1,
        components: [{ type: 2, style: 1, label: "Tạo ticket", emoji: { name: "🎫" }, custom_id: "aki:ticket:create" }]
      }],
      allowed_mentions: { parse: [] }
    };
    const response = await this.moderationRest("/channels/" + channelId + "/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }, "Đăng bảng ticket");
    const message = await response.json();
    await this.env.DB.prepare(
      "INSERT INTO ticket_panels(guild_id,channel_id,message_id) VALUES(?,?,?) ON CONFLICT(guild_id) DO UPDATE SET channel_id=excluded.channel_id,message_id=excluded.message_id,updated_at=CURRENT_TIMESTAMP"
    ).bind(String(guildId), String(channelId), String(message.id)).run();
    return message;
  }

  async respondComponent(interaction, content) {
    await fetch("https://discord.com/api/v10/interactions/" + interaction.id + "/" + interaction.token + "/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: 4, data: { content: String(content || ""), flags: 64, allowed_mentions: { parse: [] } } })
    });
  }

  async handleTicketComponent(interaction) {
    const customId = String(interaction.data && interaction.data.custom_id || "");
    if (customId.startsWith("aki:suggest:")) {
      await this.handleSuggestionComponent(interaction);
      return;
    }
    if (customId.startsWith("aki:giveaway:enter:")) {
      await this.handleGiveawayComponent(interaction);
      return;
    }
    if (customId === "aki:verify:member") {
      await this.handleVerificationComponent(interaction);
      return;
    }
    if (customId !== "aki:ticket:create" && customId !== "aki:ticket:close") {
      await this.respondComponent(interaction, "Tương tác này chưa được chuyển sang Cloudflare. Các tính năng tương ứng đang được xử lý.");
      return;
    }
    const guildId = String(interaction.guild_id || "");
    const channelId = String(interaction.channel_id || "");
    const actor = interaction.member && interaction.member.user ? interaction.member.user : interaction.user;
    if (!guildId || !actor || !actor.id) {
      await this.respondComponent(interaction, "Ticket chỉ hoạt động trong server.");
      return;
    }

    if (customId === "aki:ticket:create") {
      const existing = await this.env.DB.prepare(
        "SELECT channel_id FROM tickets WHERE guild_id=? AND creator_id=? AND status='open' LIMIT 1"
      ).bind(guildId, String(actor.id)).first();
      if (existing) {
        await this.respondComponent(interaction, "Bạn đã có ticket đang mở: <#" + existing.channel_id + ">.");
        return;
      }
      const panel = await this.env.DB.prepare("SELECT category_id,staff_role_id FROM ticket_panels WHERE guild_id=?").bind(guildId).first();
      if (!panel) {
        await this.respondComponent(interaction, "Ticket panel chưa được cấu hình. Hãy dùng /ticket-setup.");
        return;
      }
      const safeName = String(actor.username || "member").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").slice(0, 70);
      const status = await this.readStatus();
      const permissions = [
        { id: guildId, type: 0, deny: "1024" },
        { id: String(actor.id), type: 1, allow: "68608" }
      ];
      if (status.userId) permissions.push({ id: String(status.userId), type: 1, allow: "68608" });
      if (panel.staff_role_id) permissions.push({ id: String(panel.staff_role_id), type: 0, allow: "68608" });
      const createBody = { name: "ticket-" + safeName + "-" + String(actor.id).slice(-4), type: 0, topic: "Aki ticket · creator " + actor.id, permission_overwrites: permissions };
      if (panel.category_id) createBody.parent_id = panel.category_id;
      const response = await this.moderationRest("/guilds/" + guildId + "/channels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(createBody)
      }, "Tạo kênh ticket");
      const channel = await response.json();
      await this.env.DB.prepare(
        "INSERT INTO tickets(channel_id,guild_id,creator_id,status) VALUES(?,?,?,'open')"
      ).bind(String(channel.id), guildId, String(actor.id)).run();
      await this.discordRequest("/channels/" + channel.id + "/messages", {
        method: "POST",
        body: JSON.stringify({
          content: "🎫 Xin chào <@" + actor.id + ">! Hãy mô tả vấn đề của bạn. Nhấn nút bên dưới khi cần đóng ticket.",
          components: [{ type: 1, components: [{ type: 2, style: 4, label: "Đóng ticket", emoji: { name: "🔒" }, custom_id: "aki:ticket:close" }] }],
          allowed_mentions: { parse: [], users: [String(actor.id)] }
        })
      });
      await this.respondComponent(interaction, "✅ Ticket của bạn đã được tạo: <#" + channel.id + ">.");
      return;
    }

    if (customId === "aki:ticket:close") {
      const ticket = await this.env.DB.prepare(
        "SELECT creator_id,status FROM tickets WHERE channel_id=? AND guild_id=?"
      ).bind(channelId, guildId).first();
      if (!ticket || ticket.status !== "open") {
        await this.respondComponent(interaction, "Ticket này không còn mở.");
        return;
      }
      const memberPermissions = BigInt(String(interaction.member && interaction.member.permissions || "0"));
      const isStaff = (memberPermissions & (8n | 16n)) !== 0n;
      if (String(ticket.creator_id) !== String(actor.id) && !isStaff) {
        await this.respondComponent(interaction, "Chỉ người tạo ticket hoặc quản trị viên mới có thể đóng ticket.");
        return;
      }
      await this.env.DB.prepare(
        "UPDATE tickets SET status='closed',closed_at=CURRENT_TIMESTAMP,closed_by=? WHERE channel_id=? AND guild_id=?"
      ).bind(String(actor.id), channelId, guildId).run();
      await this.discordRequest("/channels/" + channelId + "/permissions/" + ticket.creator_id, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: 1, allow: "66560", deny: "2048" })
      });
      await this.discordRequest("/channels/" + channelId + "/messages", {
        method: "POST",
        body: JSON.stringify({ content: "🔒 Ticket đã được đóng bởi <@" + actor.id + ">.", allowed_mentions: { parse: [] } })
      });
      await this.discordRequest("/channels/" + channelId, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "closed-" + channelId.slice(-6) })
      }).catch(() => null);
      await this.respondComponent(interaction, "🔒 Đã đóng ticket.");
    }
  }

  async createGiveaway(guildId, channelId, createdBy, prize, endsAt, winnerCount, requiredRoleId, requiredLevel) {
    const row = await this.env.DB.prepare(
      "INSERT INTO giveaways(guild_id,channel_id,created_by,prize,ends_at,winner_count,required_role_id,required_level) VALUES(?,?,?,?,?,?,?,?) RETURNING id"
    ).bind(String(guildId), String(channelId), String(createdBy), String(prize || "").slice(0, 300), Number(endsAt), Number(winnerCount), requiredRoleId ? String(requiredRoleId) : null, Number(requiredLevel) || 0).first();
    return Number(row.id);
  }

  async getGiveaway(guildId, giveawayId) {
    return await this.env.DB.prepare("SELECT * FROM giveaways WHERE guild_id=? AND id=?").bind(String(guildId), Number(giveawayId)).first();
  }

  async setGiveawayMessageId(guildId, giveawayId, messageId) {
    await this.env.DB.prepare("UPDATE giveaways SET message_id=? WHERE guild_id=? AND id=?").bind(String(messageId), String(guildId), Number(giveawayId)).run();
  }

  async giveawayPayload(giveaway, ended = false, winners = null) {
    const selectedWinners = winners || (typeof giveaway.winners === "string" ? (() => { try { return JSON.parse(giveaway.winners); } catch { return []; } })() : giveaway.winners || []);
    const requirement = [
      giveaway.required_role_id ? "Role bắt buộc: <@&" + giveaway.required_role_id + ">" : "",
      Number(giveaway.required_level) > 0 ? "Level tối thiểu: " + giveaway.required_level : ""
    ].filter(Boolean).join("\n") || "Không có điều kiện.";
    return {
      embeds: [{
        title: "🎉 GIVEAWAY · " + String(giveaway.prize || "Phần thưởng").slice(0, 250),
        description: ended
          ? (selectedWinners.length ? "Người thắng: " + selectedWinners.map(id => "<@" + id + ">").join(", ") : "Không có người tham gia hợp lệ.") + "\n\n" + requirement
          : "Nhấn nút bên dưới để tham gia.\nKết thúc: <t:" + Math.ceil(Number(giveaway.ends_at) / 1000) + ":R>\nSố người thắng: **" + giveaway.winner_count + "**\n" + requirement,
        color: ended ? 0x57F287 : 0xFEE75C,
        footer: { text: "Aki Giveaway · ID #" + giveaway.id }
      }],
      components: ended ? [] : [{ type: 1, components: [{ type: 2, style: 3, label: "Tham gia giveaway", emoji: { name: "🎉" }, custom_id: "aki:giveaway:enter:" + giveaway.id }] }],
      allowed_mentions: { parse: [] }
    };
  }

  async enterGiveaway(guildId, giveawayId, userId) {
    const giveaway = await this.getGiveaway(guildId, giveawayId);
    if (!giveaway || giveaway.ended_at || Number(giveaway.ends_at) <= Date.now()) throw new Error("Giveaway không còn mở.");
    if (giveaway.required_role_id) {
      const memberResponse = await this.discordRequest("/guilds/" + guildId + "/members/" + userId);
      if (!memberResponse.ok) throw new Error("Không lấy được role của bạn trong server.");
      const member = await memberResponse.json();
      if (!Array.isArray(member.roles) || !member.roles.includes(String(giveaway.required_role_id))) throw new Error("Bạn chưa có role bắt buộc để tham gia.");
    }
    if (Number(giveaway.required_level) > 0) {
      const profile = await this.getCommunityProfile(guildId, userId);
      const level = Math.floor((Number(profile.xp) || 0) / 100);
      if (level < Number(giveaway.required_level)) throw new Error("Bạn cần đạt Level " + giveaway.required_level + " để tham gia.");
    }
    const result = await this.env.DB.prepare("INSERT OR IGNORE INTO giveaway_entries(giveaway_id,user_id) VALUES(?,?)").bind(Number(giveawayId), String(userId)).run();
    return Boolean(result.meta && result.meta.changes);
  }

  async processDueGiveaways() {
    const now = Date.now();
    const due = await this.env.DB.prepare("SELECT * FROM giveaways WHERE ended_at IS NULL AND ends_at<=? ORDER BY ends_at LIMIT 10").bind(now).all();
    for (const candidate of due.results || []) {
      const entries = await this.env.DB.prepare("SELECT user_id FROM giveaway_entries WHERE giveaway_id=?").bind(Number(candidate.id)).all();
      const pool = (entries.results || []).map(row => String(row.user_id));
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      const winners = pool.slice(0, Math.min(Number(candidate.winner_count) || 1, pool.length));
      const updated = await this.env.DB.prepare("UPDATE giveaways SET ended_at=?,winners=? WHERE id=? AND ended_at IS NULL RETURNING *").bind(now, JSON.stringify(winners), Number(candidate.id)).first();
      if (!updated) continue;
      const payload = await this.giveawayPayload(updated, true, winners);
      if (updated.message_id) {
        await this.discordRequest("/channels/" + updated.channel_id + "/messages/" + updated.message_id, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        }).catch(() => null);
      }
      const announcement = winners.length ? "🎉 Giveaway #" + updated.id + " đã kết thúc! Chúc mừng " + winners.map(id => "<@" + id + ">").join(", ") + " đã thắng **" + updated.prize + "**." : "🎉 Giveaway #" + updated.id + " đã kết thúc nhưng không có người tham gia hợp lệ.";
      await this.discordRequest("/channels/" + updated.channel_id + "/messages", {
        method: "POST",
        body: JSON.stringify({ content: announcement, allowed_mentions: { parse: [], users: winners } })
      }).catch(() => null);
    }
  }

  async rerollGiveaway(guildId, giveawayId) {
    const giveaway = await this.getGiveaway(guildId, giveawayId);
    if (!giveaway || !giveaway.ended_at) throw new Error("Không tìm thấy giveaway đã kết thúc.");
    const entries = await this.env.DB.prepare("SELECT user_id FROM giveaway_entries WHERE giveaway_id=?").bind(Number(giveawayId)).all();
    const current = typeof giveaway.winners === "string" ? (() => { try { return JSON.parse(giveaway.winners); } catch { return []; } })() : giveaway.winners || [];
    const remaining = (entries.results || []).map(row => String(row.user_id)).filter(id => !current.includes(id));
    if (!remaining.length) throw new Error("Không còn người tham gia khác để chọn lại.");
    const winners = [];
    while (winners.length < Number(giveaway.winner_count) && remaining.length) {
      const index = Math.floor(Math.random() * remaining.length);
      winners.push(remaining.splice(index, 1)[0]);
    }
    await this.env.DB.prepare("UPDATE giveaways SET winners=? WHERE id=?").bind(JSON.stringify(winners), Number(giveawayId)).run();
    const updated = await this.getGiveaway(guildId, giveawayId);
    if (updated.message_id) {
      await this.discordRequest("/channels/" + updated.channel_id + "/messages/" + updated.message_id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(await this.giveawayPayload(updated, true, winners))
      }).catch(() => null);
    }
    await this.discordRequest("/channels/" + updated.channel_id + "/messages", {
      method: "POST",
      body: JSON.stringify({ content: "🎉 Giveaway #" + giveawayId + " đã reroll! Người thắng mới: " + winners.map(id => "<@" + id + ">").join(", "), allowed_mentions: { parse: [], users: winners } })
    });
    return winners;
  }

  async handleGiveawayComponent(interaction) {
    const parts = String(interaction.data && interaction.data.custom_id || "").split(":");
    const giveawayId = Number(parts[3]);
    const guildId = String(interaction.guild_id || "");
    const actor = interaction.member && interaction.member.user ? interaction.member.user : interaction.user;
    if (!guildId || !actor || !actor.id || !Number.isInteger(giveawayId) || giveawayId < 1) {
      await this.respondComponent(interaction, "Giveaway không hợp lệ.");
      return;
    }
    const joined = await this.enterGiveaway(guildId, giveawayId, actor.id);
    await this.respondComponent(interaction, joined ? "🎉 Bạn đã tham gia giveaway thành công!" : "Bạn đã tham gia giveaway này rồi.");
  }

  async createSuggestion(guildId, channelId, createdBy, content) {
    const row = await this.env.DB.prepare(
      "INSERT INTO suggestions(guild_id,channel_id,created_by,text) VALUES(?,?,?,?) RETURNING id"
    ).bind(String(guildId), String(channelId), String(createdBy), String(content || "").slice(0, 1500)).first();
    return Number(row.id);
  }

  async getSuggestion(guildId, suggestionId) {
    return await this.env.DB.prepare("SELECT * FROM suggestions WHERE guild_id=? AND id=?").bind(String(guildId), Number(suggestionId)).first();
  }

  async setSuggestionMessageId(guildId, suggestionId, messageId) {
    await this.env.DB.prepare("UPDATE suggestions SET message_id=? WHERE guild_id=? AND id=?").bind(String(messageId), String(guildId), Number(suggestionId)).run();
  }

  async getSuggestionCounts(suggestionId) {
    const result = await this.env.DB.prepare("SELECT vote,COUNT(*) AS total FROM suggestion_votes WHERE suggestion_id=? GROUP BY vote").bind(Number(suggestionId)).all();
    const counts = { up: 0, down: 0 };
    for (const row of result.results || []) counts[row.vote] = Number(row.total) || 0;
    return counts;
  }

  async suggestionPayload(suggestion) {
    const counts = await this.getSuggestionCounts(suggestion.id);
    const status = suggestion.status === "approved" ? "✅ Đã duyệt" : suggestion.status === "rejected" ? "❌ Đã từ chối" : "🕒 Đang chờ";
    const embed = {
      title: "💡 Góp ý #" + suggestion.id + " · " + status,
      description: String(suggestion.text || "").slice(0, 4000),
      color: suggestion.status === "approved" ? 0x57F287 : suggestion.status === "rejected" ? 0xED4245 : 0x5865F2,
      footer: { text: "Gửi bởi " + suggestion.created_by + " · Aki Suggestions" }
    };
    if (suggestion.reviewed_by) embed.fields = [{ name: "Staff xử lý", value: "<@" + suggestion.reviewed_by + ">", inline: true }];
    const components = suggestion.status === "pending" ? [
      { type: 1, components: [
        { type: 2, style: 3, label: "Ủng hộ · " + counts.up, custom_id: "aki:suggest:up:" + suggestion.id },
        { type: 2, style: 4, label: "Không ủng hộ · " + counts.down, custom_id: "aki:suggest:down:" + suggestion.id }
      ]},
      { type: 1, components: [
        { type: 2, style: 1, label: "Duyệt", custom_id: "aki:suggest:approve:" + suggestion.id },
        { type: 2, style: 2, label: "Từ chối", custom_id: "aki:suggest:reject:" + suggestion.id }
      ]}
    ] : [];
    return { embeds: [embed], components, allowed_mentions: { parse: [] } };
  }

  async setSuggestionVote(suggestionId, userId, vote) {
    await this.env.DB.prepare(
      "INSERT INTO suggestion_votes(suggestion_id,user_id,vote) VALUES(?,?,?) ON CONFLICT(suggestion_id,user_id) DO UPDATE SET vote=excluded.vote,updated_at=CURRENT_TIMESTAMP"
    ).bind(Number(suggestionId), String(userId), vote).run();
  }

  async reviewSuggestion(guildId, suggestionId, reviewerId, status) {
    const result = await this.env.DB.prepare(
      "UPDATE suggestions SET status=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE guild_id=? AND id=? AND status='pending' RETURNING id"
    ).bind(status, String(reviewerId), String(guildId), Number(suggestionId)).first();
    return Boolean(result);
  }

  async handleSuggestionComponent(interaction) {
    const parts = String(interaction.data && interaction.data.custom_id || "").split(":");
    const action = parts[2], suggestionId = Number(parts[3]);
    const guildId = String(interaction.guild_id || "");
    const actor = interaction.member && interaction.member.user ? interaction.member.user : interaction.user;
    if (!guildId || !actor || !actor.id || !Number.isInteger(suggestionId) || suggestionId < 1) {
      await this.respondComponent(interaction, "Góp ý không hợp lệ.");
      return;
    }
    const suggestion = await this.getSuggestion(guildId, suggestionId);
    if (!suggestion || String(suggestion.message_id) !== String(interaction.message && interaction.message.id || "")) {
      await this.respondComponent(interaction, "Góp ý này không còn tồn tại hoặc đã được thay thế.");
      return;
    }
    if (action === "up" || action === "down") {
      if (suggestion.status !== "pending") {
        await this.respondComponent(interaction, "Góp ý đã được staff xử lý.");
        return;
      }
      await this.setSuggestionVote(suggestionId, actor.id, action);
      const updated = await this.getSuggestion(guildId, suggestionId);
      const payload = await this.suggestionPayload(updated);
      await this.discordRequest("/channels/" + interaction.channel_id + "/messages/" + interaction.message.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const counts = await this.getSuggestionCounts(suggestionId);
      await this.respondComponent(interaction, "✅ Đã ghi nhận bình chọn của bạn. 👍 " + counts.up + " · 👎 " + counts.down + ".");
      return;
    }
    if (action === "approve" || action === "reject") {
      const permissions = BigInt(String(interaction.member && interaction.member.permissions || "0"));
      if ((permissions & (8n | 32n | 8192n)) === 0n) {
        await this.respondComponent(interaction, "Chỉ staff có quyền quản lý server/tin nhắn mới được duyệt góp ý.");
        return;
      }
      const status = action === "approve" ? "approved" : "rejected";
      const changed = await this.reviewSuggestion(guildId, suggestionId, actor.id, status);
      if (!changed) {
        await this.respondComponent(interaction, "Góp ý đã được xử lý trước đó.");
        return;
      }
      const updated = await this.getSuggestion(guildId, suggestionId);
      await this.discordRequest("/channels/" + interaction.channel_id + "/messages/" + interaction.message.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(await this.suggestionPayload(updated))
      });
      await this.respondComponent(interaction, action === "approve" ? "✅ Đã duyệt góp ý." : "❌ Đã từ chối góp ý.");
      return;
    }
    await this.respondComponent(interaction, "Hành động góp ý không hợp lệ.");
  }

  async setAfk(guildId, userId, reason, mediaUrl) {
    const safeMedia = mediaUrl && /^https:\/\/\S+$/i.test(String(mediaUrl)) ? String(mediaUrl).slice(0, 2048) : null;
    await this.env.DB.prepare(
      "INSERT INTO afk(guild_id,user_id,reason,media_url,since) VALUES(?,?,?,?,?) ON CONFLICT(guild_id,user_id) DO UPDATE SET reason=excluded.reason,media_url=excluded.media_url,since=excluded.since"
    ).bind(String(guildId), String(userId), String(reason || "AFK").slice(0, 1000), safeMedia, Date.now()).run();
    return await this.env.DB.prepare("SELECT guild_id,user_id,reason,media_url,since FROM afk WHERE guild_id=? AND user_id=?").bind(String(guildId), String(userId)).first();
  }

  async getAfk(guildId, userId) {
    return await this.env.DB.prepare("SELECT reason,media_url,since FROM afk WHERE guild_id=? AND user_id=?").bind(String(guildId), String(userId)).first();
  }

  async clearAfk(guildId, userId) {
    const row = await this.env.DB.prepare("DELETE FROM afk WHERE guild_id=? AND user_id=? RETURNING user_id").bind(String(guildId), String(userId)).first();
    return Boolean(row);
  }

  async handleAfkMessage(message) {
    const guildId = String(message.guild_id);
    const authorId = String(message.author.id);
    const previous = await this.getAfk(guildId, authorId);
    if (previous) {
      await this.clearAfk(guildId, authorId);
      await this.discordRequest("/channels/" + message.channel_id + "/messages", {
        method: "POST",
        body: JSON.stringify({
          content: "👋 Chào mừng trở lại <@" + authorId + ">! Mình đã tắt trạng thái AFK của bạn.",
          allowed_mentions: { parse: [] }
        })
      }).catch(() => null);
    }

    const mentions = Array.isArray(message.mentions) ? message.mentions.slice(0, 5) : [];
    const lines = [];
    for (const user of mentions) {
      if (!user || !user.id || user.bot) continue;
      const afk = await this.getAfk(guildId, user.id);
      if (!afk) continue;
      const cooldownKey = guildId + ":" + authorId + ":" + user.id;
      const last = this.afkCooldowns.get(cooldownKey) || 0;
      if (Date.now() - last < 60000) continue;
      this.afkCooldowns.set(cooldownKey, Date.now());
      const relative = "<t:" + Math.floor(Number(afk.since) / 1000) + ":R>";
      lines.push("💤 <@" + user.id + "> đang AFK (" + relative + "): " + String(afk.reason || "AFK").slice(0, 250) + (afk.media_url ? "\n" + afk.media_url : ""));
    }
    if (lines.length) {
      await this.discordRequest("/channels/" + message.channel_id + "/messages", {
        method: "POST",
        body: JSON.stringify({ content: lines.join("\n"), allowed_mentions: { parse: [] } })
      }).catch(() => null);
    }
  }

  async canManageGuildPermission(interaction, permissionBit) {
    const actor = interaction.member && interaction.member.user ? interaction.member.user : interaction.user;
    const permissions = BigInt(String(interaction.member && interaction.member.permissions || "0"));
    if ((permissions & (8n | BigInt(permissionBit))) !== 0n) return true;
    if (interaction.guild_id && actor && actor.id) {
      const guildResponse = await this.discordRequest("/guilds/" + interaction.guild_id);
      if (guildResponse.ok) {
        const guild = await guildResponse.json();
        if (String(guild.owner_id) === String(actor.id)) return true;
      }
    }
    return false;
  }

  async changeMemberRole(guildId, actorId, targetId, roleId, mode) {
    if (!/^\d{17,20}$/.test(String(targetId)) || !/^\d{17,20}$/.test(String(roleId))) throw new Error("Discord ID không hợp lệ.");
    const [guildResponse, rolesResponse, actorResponse, targetResponse, status] = await Promise.all([
      this.discordRequest("/guilds/" + guildId),
      this.discordRequest("/guilds/" + guildId + "/roles"),
      this.discordRequest("/guilds/" + guildId + "/members/" + actorId),
      this.discordRequest("/guilds/" + guildId + "/members/" + targetId),
      this.readStatus()
    ]);
    if (!guildResponse.ok || !rolesResponse.ok || !actorResponse.ok || !targetResponse.ok) throw new Error("Không lấy được thông tin role/thành viên từ Discord.");
    const guild = await guildResponse.json();
    const roles = await rolesResponse.json();
    const actor = await actorResponse.json();
    const target = await targetResponse.json();
    const role = Array.isArray(roles) ? roles.find(item => String(item.id) === String(roleId)) : null;
    if (!role || role.managed || String(role.id) === String(guildId)) throw new Error("Role không hợp lệ hoặc là role do tích hợp quản lý.");
    if (String(targetId) === String(guild.owner_id)) throw new Error("Không thể chỉnh role của chủ server.");
    const topPosition = member => {
      const ids = Array.isArray(member.roles) ? member.roles.map(String) : [];
      return (roles || []).filter(item => ids.includes(String(item.id))).reduce((max,item) => Math.max(max,Number(item.position)||0),0);
    };
    const actorTop = String(actorId) === String(guild.owner_id) ? Number.MAX_SAFE_INTEGER : topPosition(actor);
    const targetTop = topPosition(target);
    const botMember = status.userId ? await this.discordRequest("/guilds/" + guildId + "/members/" + status.userId).then(r=>r.ok?r.json():null) : null;
    const botTop = botMember ? topPosition(botMember) : 0;
    if (targetTop >= actorTop && String(actorId) !== String(guild.owner_id)) throw new Error("Role của thành viên này ngang hoặc cao hơn role của bạn.");
    if (Number(role.position) >= actorTop && String(actorId) !== String(guild.owner_id)) throw new Error("Role cần nằm dưới role cao nhất của bạn.");
    if (Number(role.position) >= botTop) throw new Error("Role cần nằm dưới role cao nhất của bot.");
    const response = await this.discordRequest("/guilds/" + guildId + "/members/" + targetId + "/roles/" + roleId, {
      method: mode === "add" ? "PUT" : "DELETE",
      headers: { "X-Audit-Log-Reason": encodeURIComponent("Aki role " + mode + " by " + actorId) }
    });
    if (!response.ok) throw new Error("Discord từ chối thao tác role (HTTP " + response.status + ").");
    return role;
  }

  async ensureLegitRole(guildId) {
    const rolesResponse = await this.discordRequest("/guilds/" + guildId + "/roles");
    if (!rolesResponse.ok) throw new Error("Không đọc được danh sách role.");
    const roles = await rolesResponse.json();
    let role = (roles || []).find(item => item.name === "✅ Legit");
    if (!role) {
      const response = await this.discordRequest("/guilds/" + guildId + "/roles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "✅ Legit", color: 0x57F287, hoist: false, mentionable: false, permissions: "0" })
      });
      if (!response.ok) throw new Error("Không thể tạo role ✅ Legit (HTTP " + response.status + ").");
      role = await response.json();
    }
    return role;
  }

  async getGuildTag(guildId, name) {
    return await this.env.DB.prepare("SELECT name,content,created_by,updated_at FROM guild_tags WHERE guild_id=? AND name=?").bind(String(guildId), String(name).toLowerCase()).first();
  }

  async setGuildTag(guildId, name, content, actorId) {
    const cleanName = String(name || "").trim().toLowerCase();
    const cleanContent = String(content || "").trim().slice(0, 1500);
    if (!/^[a-z0-9_-]{2,32}$/.test(cleanName)) throw new Error("Tên tag chỉ gồm chữ thường, số, dấu gạch ngang hoặc gạch dưới (2–32 ký tự).");
    if (!cleanContent) throw new Error("Nội dung tag không được để trống.");
    await this.env.DB.prepare(
      "INSERT INTO guild_tags(guild_id,name,content,created_by,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(guild_id,name) DO UPDATE SET content=excluded.content,created_by=excluded.created_by,updated_at=CURRENT_TIMESTAMP"
    ).bind(String(guildId), cleanName, cleanContent, String(actorId)).run();
    return cleanName;
  }

  async deleteGuildTag(guildId, name) {
    const result = await this.env.DB.prepare("DELETE FROM guild_tags WHERE guild_id=? AND name=? RETURNING name").bind(String(guildId), String(name).toLowerCase()).first();
    return Boolean(result);
  }

  async setFaqRule(guildId, keyword, response, actorId) {
    const cleanKeyword = String(keyword || "").trim().toLowerCase().slice(0, 60);
    const cleanResponse = String(response || "").trim().slice(0, 1500);
    if (cleanKeyword.length < 2 || !cleanResponse) throw new Error("Keyword tối thiểu 2 ký tự và câu trả lời không được để trống.");
    await this.env.DB.prepare(
      "INSERT INTO faq_rules(guild_id,keyword,response,created_by,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(guild_id,keyword) DO UPDATE SET response=excluded.response,created_by=excluded.created_by,updated_at=CURRENT_TIMESTAMP"
    ).bind(String(guildId), cleanKeyword, cleanResponse, String(actorId)).run();
    return cleanKeyword;
  }

  async deleteFaqRule(guildId, keyword) {
    const result = await this.env.DB.prepare("DELETE FROM faq_rules WHERE guild_id=? AND keyword=? RETURNING keyword").bind(String(guildId), String(keyword).trim().toLowerCase()).first();
    return Boolean(result);
  }

  async processFaqMessage(message) {
    if (!message || !message.guild_id || !message.author || message.author.bot || message.webhook_id) return false;
    const content = String(message.content || "").trim().toLowerCase();
    if (content.length < 2 || content.startsWith("!")) return false;
    const result = await this.env.DB.prepare("SELECT keyword,response FROM faq_rules WHERE guild_id=? ORDER BY LENGTH(keyword) DESC LIMIT 50").bind(String(message.guild_id)).all();
    const now = Date.now();
    for (const rule of result.results || []) {
      const keyword = String(rule.keyword || "").toLowerCase();
      if (!keyword || !content.includes(keyword)) continue;
      const key = String(message.guild_id) + ":" + String(message.author.id) + ":" + keyword;
      const last = this.faqCooldowns.get(key) || 0;
      if (now - last < 15000) return false;
      this.faqCooldowns.set(key, now);
      await this.discordRequest("/channels/" + message.channel_id + "/messages", {
        method: "POST",
        body: JSON.stringify({ content: String(rule.response || "").slice(0, 1500), allowed_mentions: { parse: [] } })
      });
      return true;
    }
    return false;
  }

  async verificationAccountAge(userId) {
    if (!/^\d{17,20}$/.test(String(userId || ""))) return { createdAt: 0, ageDays: 0 };
    const createdAt = Number((BigInt(userId) >> 22n) + 1420070400000n);
    return { createdAt, ageDays: Math.max(0, Math.floor((Date.now() - createdAt) / 86400000)) };
  }

  async postVerificationPanel(guildId, channelId) {
    const response = await this.moderationRest("/channels/" + channelId + "/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "🛡️ Xác minh thành viên",
          description: "Nhấn nút bên dưới để xác minh và nhận quyền truy cập server. Tài khoản quá mới sẽ cần chờ đủ số ngày tối thiểu.",
          color: 0x5865F2,
          footer: { text: "Aki Verification System" }
        }],
        components: [{ type: 1, components: [{ type: 2, style: 3, label: "Xác minh", emoji: { name: "✅" }, custom_id: "aki:verify:member" }] }],
        allowed_mentions: { parse: [] }
      })
    }, "Đăng bảng xác minh");
    return await response.json();
  }

  async handleVerificationMemberAdd(data) {
    const guildId = String(data && data.guild_id || "");
    const user = data && data.user;
    const userId = String(user && user.id || "");
    if (!guildId || !userId) return;
    const config = await this.getGuildConfig(guildId);
    if (!Number(config.verification_enabled)) return;

    const minDays = Math.max(0, Math.min(365, Number(config.verification_min_account_days) || 0));
    const age = await this.verificationAccountAge(userId);
    if (age.ageDays < minDays && config.verification_quarantine_role_id) {
      await this.discordRequest("/guilds/" + guildId + "/members/" + userId + "/roles/" + config.verification_quarantine_role_id, {
        method: "PUT",
        headers: { "X-Audit-Log-Reason": encodeURIComponent("Aki verification: account is newer than the configured minimum age") }
      });
    }

    if (config.verification_channel_id) {
      const content = age.ageDays < minDays
        ? "🛡️ <@" + userId + "> đã tham gia server. Tài khoản cần đủ **" + minDays + " ngày** trước khi xác minh. Ngày đủ điều kiện: <t:" + Math.ceil((age.createdAt + minDays * 86400000) / 1000) + ":R>."
        : "🛡️ Chào mừng <@" + userId + ">! Hãy nhấn nút xác minh tại bảng bên dưới để nhận role thành viên.";
      await this.discordRequest("/channels/" + config.verification_channel_id + "/messages", {
        method: "POST",
        body: JSON.stringify({ content, allowed_mentions: { parse: [], users: [userId] } })
      });
    }
  }

  async handleVerificationComponent(interaction) {
    const guildId = String(interaction.guild_id || "");
    const channelId = String(interaction.channel_id || "");
    const messageId = String(interaction.message && interaction.message.id || "");
    const actor = interaction.member && interaction.member.user ? interaction.member.user : interaction.user;
    if (!guildId || !actor || !actor.id) {
      await this.respondComponent(interaction, "Xác minh chỉ hoạt động trong server.");
      return;
    }
    const config = await this.getGuildConfig(guildId);
    if (!Number(config.verification_enabled) || String(config.verification_message_id || "") !== messageId || String(config.verification_channel_id || "") !== channelId) {
      await this.respondComponent(interaction, "Bảng xác minh này không còn hiệu lực. Hãy liên hệ staff để đăng bảng mới.");
      return;
    }
    const minDays = Math.max(0, Math.min(365, Number(config.verification_min_account_days) || 0));
    const age = await this.verificationAccountAge(actor.id);
    if (age.ageDays < minDays) {
      if (config.verification_quarantine_role_id) {
        await this.discordRequest("/guilds/" + guildId + "/members/" + actor.id + "/roles/" + config.verification_quarantine_role_id, {
          method: "PUT",
          headers: { "X-Audit-Log-Reason": encodeURIComponent("Aki verification: waiting for minimum account age") }
        }).catch(() => null);
      }
      await this.respondComponent(interaction, "⏳ Tài khoản Discord của bạn chưa đủ tuổi. Hãy thử lại <t:" + Math.ceil((age.createdAt + minDays * 86400000) / 1000) + ":R>.");
      return;
    }
    if (!config.verification_role_id) {
      await this.respondComponent(interaction, "Staff chưa cấu hình role Member. Hãy liên hệ quản trị viên.");
      return;
    }
    const add = await this.discordRequest("/guilds/" + guildId + "/members/" + actor.id + "/roles/" + config.verification_role_id, {
      method: "PUT",
      headers: { "X-Audit-Log-Reason": encodeURIComponent("Aki verification completed") }
    });
    if (!add.ok) {
      await this.respondComponent(interaction, "Aki chưa thể cấp role. Kiểm tra quyền Manage Roles và thứ tự role của bot.");
      return;
    }
    if (config.verification_quarantine_role_id) {
      await this.discordRequest("/guilds/" + guildId + "/members/" + actor.id + "/roles/" + config.verification_quarantine_role_id, {
        method: "DELETE",
        headers: { "X-Audit-Log-Reason": encodeURIComponent("Aki verification completed") }
      }).catch(() => null);
    }
    await this.respondComponent(interaction, "✅ Xác minh thành công! Bạn đã nhận role thành viên.");
  }

  async getGuildConfig(guildId) {
    await this.env.DB.prepare("INSERT OR IGNORE INTO guild_configs(guild_id) VALUES(?)").bind(String(guildId)).run();
    return await this.env.DB.prepare("SELECT * FROM guild_configs WHERE guild_id=?").bind(String(guildId)).first();
  }

  async setGuildConfig(guildId, key, value) {
    const allowed = new Set(["welcome_channel_id","goodbye_channel_id","log_channel_id","auto_role_id","verification_enabled","verification_channel_id","verification_role_id","verification_quarantine_role_id","verification_min_account_days","verification_message_id","suggestion_channel_id","sale_channel_id","temp_voice_enabled","temp_voice_trigger_channel_id","temp_voice_category_id","temp_voice_user_limit","automod_enabled","automod_blocked_domains","automod_spam_threshold","automod_spam_window_seconds","automod_max_mentions","automod_raid_join_threshold","automod_raid_window_seconds","automod_lockdown_seconds"]);
    if (!allowed.has(key)) throw new Error("Guild config key is not allowed.");
    await this.env.DB.prepare("INSERT OR IGNORE INTO guild_configs(guild_id) VALUES(?)").bind(String(guildId)).run();
    await this.env.DB.prepare("UPDATE guild_configs SET " + key + "=?,updated_at=CURRENT_TIMESTAMP WHERE guild_id=?").bind(value === undefined ? null : value, String(guildId)).run();
  }

  async handleMemberAnnouncement(kind, data) {
    const user = data && data.user;
    const guildId = String(data && data.guild_id || "");
    const userId = String(user && user.id || "");
    if (!guildId || !userId) return;
    const config = await this.getGuildConfig(guildId);
    const channelId = config[kind === "welcome" ? "welcome_channel_id" : "goodbye_channel_id"];
    if (!channelId) return;

    const template = await this.env.DB.prepare("SELECT title,message,image_url,button_label,button_url FROM guild_message_templates WHERE guild_id=? AND kind=?").bind(guildId, kind).first();
    const username = String(user.global_name || user.username || "thành viên");
    const mention = "<@" + userId + ">";
    const render = value => String(value || "").replaceAll("{user}", mention).replaceAll("{username}", username).replaceAll("{userId}", userId).replaceAll("{server}", "server");
    let payload;

    if (template && (template.title || template.message)) {
      const embed = { color: kind === "welcome" ? 0x5865F2 : 0x747F8D };
      if (template.title) embed.title = render(template.title).slice(0, 256);
      if (template.message) embed.description = render(template.message).slice(0, 4000);
      if (template.image_url && /^https:\/\/\S+$/i.test(template.image_url)) embed.image = { url: template.image_url };
      payload = { embeds: [embed] };
      if (template.button_label && template.button_url && /^https:\/\/\S+$/i.test(template.button_url)) {
        payload.components = [{ type: 1, components: [{ type: 2, style: 5, label: String(template.button_label).slice(0, 80), url: template.button_url }] }];
      }
    } else {
      payload = { content: kind === "welcome" ? "👋 Chào mừng " + mention + " đến với server!" : "👋 **" + username + "** đã rời server." };
    }
    payload.allowed_mentions = { parse: [], users: kind === "welcome" ? [userId] : [] };
    await this.discordRequest("/channels/" + channelId + "/messages", { method: "POST", body: JSON.stringify(payload) });
  }

  async applyAutomod(message) {
    if (!message || !message.guild_id || !message.author || message.author.bot || message.webhook_id) return false;
    const config = await this.getGuildConfig(message.guild_id);
    if (!Number(config.automod_enabled)) return false;

    const body = String(message.content || "");
    const lower = body.toLowerCase();
    let violation = "";
    const blocked = (() => {
      try { return JSON.parse(config.automod_blocked_domains || "[]"); } catch { return []; }
    })();
    if (Array.isArray(blocked) && blocked.some(domain => String(domain).trim() && lower.includes(String(domain).trim().toLowerCase()))) {
      violation = "blocked-domain";
    }

    const mentionCount = (Array.isArray(message.mentions) ? message.mentions.length : 0)
      + (Array.isArray(message.mention_roles) ? message.mention_roles.length : 0)
      + (message.mention_everyone ? 100 : 0);
    const mentionLimit = Math.max(3, Math.min(20, Number(config.automod_max_mentions) || 5));
    if (!violation && mentionCount >= mentionLimit) violation = "mass-mention";

    const now = Date.now();
    const threshold = Math.max(3, Math.min(20, Number(config.automod_spam_threshold) || 5));
    const windowMs = Math.max(3000, Math.min(60000, Number(config.automod_spam_window_seconds) || 10)) * 1000;
    const bucketKey = String(message.guild_id) + ":" + String(message.author.id);
    const bucket = (this.automodCounters.get(bucketKey) || []).filter(stamp => now - stamp <= windowMs);
    bucket.push(now);
    this.automodCounters.set(bucketKey, bucket);
    if (!violation && bucket.length >= threshold) {
      violation = "spam";
      this.automodCounters.set(bucketKey, []);
    }

    if (!violation) return false;
    const audit = "Aki AutoMod: " + violation;
    await this.discordRequest("/channels/" + message.channel_id + "/messages/" + message.id, {
      method: "DELETE",
      headers: { "X-Audit-Log-Reason": encodeURIComponent(audit) }
    }).catch(() => null);

    if (violation === "spam") {
      await this.discordRequest("/guilds/" + message.guild_id + "/members/" + message.author.id, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Audit-Log-Reason": encodeURIComponent(audit) },
        body: JSON.stringify({ communication_disabled_until: new Date(now + 5 * 60000).toISOString() })
      }).catch(() => null);
    }
    const status = await this.readStatus();
    await this.addModerationCase(message.guild_id, message.author.id, status.userId || "0", "automod-" + violation, audit).catch(() => null);
    await this.discordRequest("/channels/" + message.channel_id + "/messages", {
      method: "POST",
      body: JSON.stringify({
        content: "🛡️ <@" + message.author.id + "> tin nhắn đã bị AutoMod xử lý (" + violation + ").",
        allowed_mentions: { parse: [], users: [String(message.author.id)] }
      })
    }).catch(() => null);
    return true;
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
    try {
    if (!message || !message.guild_id || !message.channel_id || !message.author || message.author.bot) return;
    if (await this.applyAutomod(message)) return;
    try { await this.handleAfkMessage(message); } catch (error) {
      await this.saveStatus({ lastAfkErrorCode: "AFK_MESSAGE_FAILED", lastAfkErrorMessage: toErrorText(error) }).catch(() => {});
    }
    try { await this.awardMessageXp(message); } catch (error) {
      await this.saveStatus({ lastDataErrorCode: "XP_AWARD_FAILED", lastDataErrorMessage: toErrorText(error) });
    }
    const text = String(message.content || "").trim();
    if (!text.startsWith("!")) {
      try { await this.processFaqMessage(message); } catch (error) {
        await this.saveStatus({ lastFaqErrorCode: "FAQ_REPLY_FAILED", lastFaqErrorMessage: toErrorText(error) }).catch(() => {});
      }
      return;
    }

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
    } else if (name === "afk") {
      const profile = await this.setAfk(message.guild_id, message.author.id, args.join(" ") || "AFK", null);
      content = "💤 Bạn đã bật AFK: **" + String(profile.reason || "AFK").slice(0, 500) + "**.";
    } else if (name === "tag") {
      const tagName = String(args[0] || "").toLowerCase();
      const tag = await this.getGuildTag(message.guild_id, tagName);
      content = tag ? String(tag.content).slice(0, 1800) : "Không tìm thấy tag **" + tagName + "**.";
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
    } catch (error) {
      const errorText = toErrorText(error);
      await this.saveStatus({ lastMessageErrorCode: "MESSAGE_HANDLER_FAILED", lastMessageErrorMessage: errorText }).catch(() => {});
      const commandText = String(message && message.content || "").trim();
      if (message && message.channel_id && commandText.startsWith("!")) {
        await this.discordRequest("/channels/" + message.channel_id + "/messages", {
          method: "POST",
          body: JSON.stringify({ content: "Aki gặp lỗi khi xử lý lệnh này. Bro kiểm tra quyền bot hoặc thử lại nhé.", allowed_mentions: { parse: [] } })
        }).catch(() => null);
      }
    }

  }

  async handleInteraction(interaction) {
    if (!interaction || !interaction.id || !interaction.token) return;
    if (interaction.type === 3) {
      try {
        await this.handleTicketComponent(interaction);
      } catch (error) {
        const detail = toErrorText(error);
        await this.saveStatus({ lastComponentErrorCode: "COMPONENT_HANDLER_FAILED", lastComponentErrorMessage: detail }).catch(() => {});
        await this.respondComponent(interaction, "Aki gặp lỗi khi xử lý nút này. Hãy báo staff hoặc thử lại sau.").catch(() => {});
      }
      return;
    }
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
      } else if (["warn","warnings","delwarn","case","modlog","kick","ban","tempban","timeout","untimeout","unban","clear","slowmode","lock","unlock","vouch","vouches","scam-add","scamcheck"].includes(commandName)) {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        const guildId = String(interaction.guild_id), moderatorId = String(actor.id);
        const getValue = name => { const item = option(name); return item && item.value !== undefined ? item.value : null; };
        const targetId = getValue("user") ? String(getValue("user")) : "";
        const reason = String(getValue("reason") || "Không có lý do").slice(0, 500);
        const audit = ("[by " + (actor.global_name || actor.username || moderatorId) + "] " + reason).slice(0, 480);
        const auditHeaders = { "X-Audit-Log-Reason": encodeURIComponent(audit) };

        if (commandName === "warn") {
          if (targetId === moderatorId) throw new Error("Bạn không thể tự cảnh cáo chính mình.");
          const warning = await this.addWarning(guildId, targetId, moderatorId, audit);
          const record = await this.addModerationCase(guildId, targetId, moderatorId, "warn", audit);
          const current = await this.getWarnings(guildId, targetId);
          if (current.total >= 3 && current.total % 3 === 0) {
            const expiry = new Date(Date.now() + 10 * 60 * 1000).toISOString();
            await this.discordRequest("/guilds/" + guildId + "/members/" + targetId, {
              method: "PATCH",
              headers: { "Content-Type": "application/json", ...auditHeaders },
              body: JSON.stringify({ communication_disabled_until: expiry })
            }).catch(() => null);
            await this.addModerationCase(guildId, targetId, moderatorId, "auto-timeout", "Auto timeout 10 minutes after " + current.total + " warnings").catch(() => null);
          }
          responseData.content = "⚠️ Đã cảnh cáo <@" + targetId + "> · tổng **" + current.total + "** · Warning #" + warning.id + " · Case #" + record.case_id + ".";
        } else if (commandName === "warnings") {
          const target = targetId;
          const result = await this.getWarnings(guildId, target);
          responseData.content = result.rows.length
            ? "⚠️ Cảnh cáo của <@" + target + "> · Tổng " + result.total + "\n" + result.rows.map(row => "**#" + row.id + "** · <@" + row.moderator_id + "> · " + String(row.reason).slice(0, 240)).join("\n")
            : "Thành viên <@" + target + "> chưa có cảnh cáo.";
          ephemeral = true;
        } else if (commandName === "delwarn") {
          const warningId = Number(getValue("warning_id"));
          const removed = await this.deleteWarning(guildId, warningId);
          if (!removed) throw new Error("Không tìm thấy cảnh cáo trong server này.");
          const record = await this.addModerationCase(guildId, removed.user_id, moderatorId, "delwarn", "Xoá cảnh cáo #" + warningId);
          responseData.content = "🧹 Đã xoá cảnh cáo #" + warningId + " · Case #" + record.case_id + ".";
        } else if (commandName === "case") {
          const item = await this.getModerationCase(guildId, Number(getValue("case_id")));
          if (!item) throw new Error("Không tìm thấy case trong server này.");
          responseData.content = "🧾 **Moderation Case #" + item.case_id + "**\nHành động: **" + item.action + "**\nThành viên: <@" + item.target_user_id + ">\nModerator: <@" + item.moderator_id + ">\nLý do: " + String(item.reason || "Không có lý do").slice(0, 900) + "\nThời gian: " + item.created_at;
          ephemeral = true;
        } else if (commandName === "modlog") {
          const filterTarget = targetId || null;
          const rows = await this.getModerationLog(guildId, filterTarget);
          responseData.content = rows.length
            ? "🧾 **Modlog " + (filterTarget ? "thành viên" : "server") + "**\n" + rows.map(row => "#" + row.case_id + " · **" + row.action + "** · <@" + row.target_user_id + "> · " + String(row.reason || "").slice(0, 150)).join("\n")
            : "Chưa có case moderation trong phạm vi này.";
          ephemeral = true;
        } else if (commandName === "kick") {
          await this.moderationRest("/guilds/" + guildId + "/members/" + targetId, { method: "DELETE", headers: auditHeaders }, "Kick thành viên");
          const record = await this.addModerationCase(guildId, targetId, moderatorId, "kick", audit);
          responseData.content = "👢 Đã kick <@" + targetId + "> · Case #" + record.case_id + ".";
        } else if (commandName === "ban" || commandName === "tempban") {
          const minutes = commandName === "tempban" ? Number(getValue("minutes")) : 0;
          if (commandName === "tempban" && (!Number.isInteger(minutes) || minutes < 1 || minutes > 40320)) throw new Error("Tempban phải từ 1 đến 40320 phút.");
          await this.moderationRest("/guilds/" + guildId + "/bans/" + targetId, {
            method: "PUT",
            headers: { "Content-Type": "application/json", ...auditHeaders },
            body: JSON.stringify({ delete_message_seconds: 0 })
          }, "Ban thành viên");
          if (commandName === "tempban") await this.scheduleTempBan(guildId, targetId, moderatorId, audit, Date.now() + minutes * 60000);
          const record = await this.addModerationCase(guildId, targetId, moderatorId, commandName, audit + (minutes ? " · " + minutes + " minutes" : ""));
          responseData.content = (commandName === "tempban" ? "⏳ Đã tempban <@" + targetId + "> trong " + minutes + " phút" : "⛔ Đã ban <@" + targetId + ">") + " · Case #" + record.case_id + ".";
        } else if (commandName === "timeout" || commandName === "untimeout") {
          const minutes = commandName === "timeout" ? Number(getValue("minutes")) : 0;
          if (commandName === "timeout" && (!Number.isInteger(minutes) || minutes < 1 || minutes > 40320)) throw new Error("Timeout phải từ 1 đến 40320 phút.");
          await this.moderationRest("/guilds/" + guildId + "/members/" + targetId, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", ...auditHeaders },
            body: JSON.stringify({ communication_disabled_until: minutes ? new Date(Date.now() + minutes * 60000).toISOString() : null })
          }, commandName === "timeout" ? "Timeout thành viên" : "Gỡ timeout");
          const record = await this.addModerationCase(guildId, targetId, moderatorId, commandName, audit);
          responseData.content = (minutes ? "⏳ Đã timeout <@" + targetId + "> trong " + minutes + " phút" : "✅ Đã gỡ timeout cho <@" + targetId + ">") + " · Case #" + record.case_id + ".";
        } else if (commandName === "unban") {
          const userId = String(getValue("user_id") || "");
          if (!/^\d{17,20}$/.test(userId)) throw new Error("Discord user ID không hợp lệ.");
          await this.moderationRest("/guilds/" + guildId + "/bans/" + userId, { method: "DELETE", headers: auditHeaders }, "Gỡ ban");
          await this.removeTempBan(guildId, userId);
          const record = await this.addModerationCase(guildId, userId, moderatorId, "unban", audit);
          responseData.content = "✅ Đã gỡ ban cho ID " + userId + " · Case #" + record.case_id + ".";
        } else if (commandName === "clear") {
          const count = Number(getValue("amount"));
          if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error("Số lượng phải từ 1 đến 100.");
          const deleted = await this.clearMessages(interaction.channel_id, count);
          responseData.content = "🧹 Đã xoá **" + deleted + "** tin nhắn gần nhất.";
        } else if (commandName === "slowmode") {
          const seconds = Number(getValue("seconds"));
          if (!Number.isInteger(seconds) || seconds < 0 || seconds > 21600) throw new Error("Slowmode phải từ 0 đến 21600 giây.");
          await this.moderationRest("/channels/" + interaction.channel_id, {
            method: "PATCH", headers: { "Content-Type": "application/json", ...auditHeaders },
            body: JSON.stringify({ rate_limit_per_user: seconds })
          }, "Cập nhật slowmode");
          responseData.content = "⏱️ Đã đặt slowmode **" + seconds + " giây**.";
        } else if (commandName === "lock" || commandName === "unlock") {
          await this.setChannelLock(guildId, interaction.channel_id, commandName === "lock");
          responseData.content = commandName === "lock" ? "🔒 Kênh đã được khoá." : "🔓 Kênh đã được mở khoá.";
        } else if (commandName === "vouch") {
          const message = String(getValue("message") || "").trim();
          if (!message) throw new Error("Bạn cần nhập nội dung vouch.");
          const inserted = await this.addVouch(guildId, moderatorId, targetId, message);
          if (!inserted) throw new Error("Bạn đã vouch cho thành viên này rồi; mỗi cặp chỉ được vouch một lần.");
          responseData.content = "⭐ Đã ghi nhận vouch cho <@" + targetId + ">.";
        } else if (commandName === "vouches") {
          const target = targetId || moderatorId;
          const result = await this.getVouches(guildId, target);
          responseData.content = result.rows.length
            ? "⭐ **Vouches của <@" + target + ">** · Tổng " + result.total + "\n" + result.rows.map((row,index) => (index+1) + ". <@" + row.author_id + "> — " + String(row.message).slice(0, 220)).join("\n")
            : "Chưa có vouch cho <@" + target + ">.";
          ephemeral = true;
        } else if (commandName === "scam-add") {
          const userId = String(getValue("user_id") || "");
          if (!/^\d{17,20}$/.test(userId)) throw new Error("Discord user ID không hợp lệ.");
          await this.addScamFlag(guildId, userId, moderatorId, reason);
          const record = await this.addModerationCase(guildId, userId, moderatorId, "scam-add", audit);
          responseData.content = "🚨 Đã thêm ID " + userId + " vào danh sách cảnh báo · Case #" + record.case_id + ".";
        } else if (commandName === "scamcheck") {
          const userId = String(getValue("user_id") || "");
          if (!/^\d{17,20}$/.test(userId)) throw new Error("Discord user ID không hợp lệ.");
          const row = await this.checkScamFlag(guildId, userId);
          responseData.content = row
            ? "🚨 **ID đang có trong danh sách cảnh báo**\nID: " + row.user_id + "\nLý do: " + String(row.reason || "Không có ghi chú").slice(0, 500) + "\nĐược thêm bởi: <@" + row.added_by + ">\nNgày: " + row.created_at + "\nHãy kiểm tra chứng cứ trước khi kết luận."
            : "✅ ID " + userId + " không có trong danh sách cảnh báo của server này. Điều đó không đảm bảo giao dịch an toàn.";
          ephemeral = true;
        }
      } else if (commandName === "suggest-setup") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const channelOption = option("channel");
        const channelId = channelOption && channelOption.value ? String(channelOption.value) : "";
        if (!/^\d{17,20}$/.test(channelId)) throw new Error("Không xác định được kênh góp ý.");
        await this.setGuildConfig(interaction.guild_id, "suggestion_channel_id", channelId);
        responseData.content = "✅ Đã đặt kênh góp ý thành <#" + channelId + "> và lưu trên Cloudflare D1.";
        ephemeral = true;
      } else if (commandName === "suggest") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        const suggestionText = String(option("text") && option("text").value || "").trim();
        if (suggestionText.length < 5) throw new Error("Nội dung góp ý cần tối thiểu 5 ký tự.");
        const config = await this.getGuildConfig(interaction.guild_id);
        const targetChannel = config.suggestion_channel_id || interaction.channel_id;
        const suggestionId = await this.createSuggestion(interaction.guild_id, targetChannel, actor.id, suggestionText);
        const suggestion = await this.getSuggestion(interaction.guild_id, suggestionId);
        const messageResponse = await this.moderationRest("/channels/" + targetChannel + "/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(await this.suggestionPayload(suggestion))
        }, "Đăng góp ý");
        const posted = await messageResponse.json();
        await this.setSuggestionMessageId(interaction.guild_id, suggestionId, posted.id);
        responseData.content = "💡 Đã gửi góp ý #" + suggestionId + " tại <#" + targetChannel + ">.";
        ephemeral = true;
      } else if (commandName === "giveaway") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        const prize = String(option("prize") && option("prize").value || "").trim();
        const minutes = Number(option("minutes") && option("minutes").value);
        const winners = Number(option("winners") && option("winners").value);
        const channelOption = option("channel");
        const channelId = channelOption && channelOption.value ? String(channelOption.value) : String(interaction.channel_id);
        const roleOption = option("required_role");
        const requiredRoleId = roleOption && roleOption.value ? String(roleOption.value) : null;
        const levelOption = option("required_level");
        const requiredLevel = levelOption && levelOption.value !== undefined ? Number(levelOption.value) : 0;
        if (!prize || prize.length > 300) throw new Error("Phần thưởng cần từ 1 đến 300 ký tự.");
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw new Error("Thời lượng phải từ 1 đến 10080 phút.");
        if (!Number.isInteger(winners) || winners < 1 || winners > 10) throw new Error("Số người thắng phải từ 1 đến 10.");
        const endsAt = Date.now() + minutes * 60000;
        const giveawayId = await this.createGiveaway(interaction.guild_id, channelId, actor.id, prize, endsAt, winners, requiredRoleId, requiredLevel);
        const record = await this.getGiveaway(interaction.guild_id, giveawayId);
        const posted = await this.moderationRest("/channels/" + channelId + "/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(await this.giveawayPayload(record, false))
        }, "Đăng giveaway").then(response => response.json());
        await this.setGiveawayMessageId(interaction.guild_id, giveawayId, posted.id);
        responseData.content = "🎉 Đã tạo giveaway #" + giveawayId + " tại <#" + channelId + "> · kết thúc <t:" + Math.ceil(endsAt / 1000) + ":R>.";
        ephemeral = true;
      } else if (commandName === "giveaway-reroll") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const id = Number(option("giveaway_id") && option("giveaway_id").value);
        if (!Number.isInteger(id) || id < 1) throw new Error("Giveaway ID không hợp lệ.");
        const winners = await this.rerollGiveaway(interaction.guild_id, id);
        responseData.content = "🎉 Đã chọn lại người thắng giveaway #" + id + ": " + winners.map(userId => "<@" + userId + ">").join(", ") + ".";
        ephemeral = true;
      } else if (commandName === "automod-setup") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const raw = name => { const item = option(name); return item && item.value !== undefined ? item.value : null; };
        const domains = String(raw("blocked_domains") || "").split(/[,;\s]+/).map(item => item.trim().toLowerCase()).filter(Boolean).map(item => item.replace(/^https?:\/\//,"").replace(/^www\./,"").replace(/\/.*$/,"")).filter(Boolean).slice(0,50);
        if (domains.some(item => !/^[a-z0-9.-]+$/.test(item))) throw new Error("Domain không hợp lệ trong danh sách chặn.");
        const settings = {
          automod_enabled: raw("enabled") ? 1 : 0,
          automod_blocked_domains: JSON.stringify(domains),
          automod_spam_threshold: Math.max(3,Math.min(20,Number(raw("spam_threshold") || 5))),
          automod_spam_window_seconds: Math.max(3,Math.min(60,Number(raw("spam_window_seconds") || 10))),
          automod_max_mentions: Math.max(3,Math.min(20,Number(raw("max_mentions") || 5))),
          automod_raid_join_threshold: Math.max(5,Math.min(30,Number(raw("raid_join_threshold") || 8))),
          automod_raid_window_seconds: Math.max(5,Math.min(60,Number(raw("raid_window_seconds") || 20))),
          automod_lockdown_seconds: Math.max(30,Math.min(600,Number(raw("lockdown_seconds") || 60)))
        };
        for (const [key,value] of Object.entries(settings)) await this.setGuildConfig(interaction.guild_id,key,value);
        responseData.content = "🛡️ AutoMod đã được **" + (settings.automod_enabled ? "bật" : "tắt") + "** và lưu trên Cloudflare D1. Domain chặn: " + domains.length + " · Spam: " + settings.automod_spam_threshold + " tin/" + settings.automod_spam_window_seconds + " giây · Mention: " + settings.automod_max_mentions + ".";
        ephemeral = true;
      } else if (commandName === "ticket-setup") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const channelOption = option("channel");
        const panelChannelId = channelOption && channelOption.value ? String(channelOption.value) : String(interaction.channel_id || "");
        if (!/^\d{17,20}$/.test(panelChannelId)) throw new Error("Không xác định được kênh để đăng ticket.");
        const panelMessage = await this.postTicketPanel(interaction.guild_id, panelChannelId, actor && actor.id ? actor.id : "");
        responseData.content = "🎫 Đã đăng bảng ticket tại <#" + panelChannelId + "> · message ID " + panelMessage.id + ".";
      } else if (commandName === "verify-setup") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const value = name => { const item = option(name); return item && item.value !== undefined ? item.value : null; };
        const enabled = Boolean(value("enabled"));
        const channelId = value("channel") ? String(value("channel")) : "";
        const memberRoleId = value("member_role") ? String(value("member_role")) : "";
        const quarantineRoleId = value("quarantine_role") ? String(value("quarantine_role")) : null;
        const minDays = Math.max(0, Math.min(365, Number(value("min_account_days") || 0)));
        if (enabled && (!/^\d{17,20}$/.test(channelId) || !/^\d{17,20}$/.test(memberRoleId))) {
          throw new Error("Khi bật xác minh, cần chọn cả kênh panel và role Member.");
        }
        await this.setGuildConfig(interaction.guild_id, "verification_enabled", enabled ? 1 : 0);
        if (channelId) await this.setGuildConfig(interaction.guild_id, "verification_channel_id", channelId);
        if (memberRoleId) await this.setGuildConfig(interaction.guild_id, "verification_role_id", memberRoleId);
        await this.setGuildConfig(interaction.guild_id, "verification_quarantine_role_id", quarantineRoleId);
        await this.setGuildConfig(interaction.guild_id, "verification_min_account_days", minDays);
        if (enabled) {
          const panel = await this.postVerificationPanel(interaction.guild_id, channelId);
          await this.setGuildConfig(interaction.guild_id, "verification_message_id", String(panel.id));
          responseData.content = "🛡️ Đã bật cổng xác minh tại <#" + channelId + ">.\nTuổi tài khoản tối thiểu: **" + minDays + " ngày**.\nRole Member: <@&" + memberRoleId + ">." + (quarantineRoleId ? "\nRole cách ly: <@&" + quarantineRoleId + ">." : "");
        } else {
          responseData.content = "✅ Đã tắt cổng xác minh. Cấu hình hiện tại vẫn được lưu trên Cloudflare D1.";
        }
        ephemeral = true;
      } else if (commandName === "welcome-setup" || commandName === "goodbye-setup") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        const channelOption = option("channel");
        const channelId = channelOption && channelOption.value ? String(channelOption.value) : "";
        if (!/^\d{17,20}$/.test(channelId)) throw new Error("Không xác định được kênh Discord.");
        const key = commandName === "welcome-setup" ? "welcome_channel_id" : "goodbye_channel_id";
        await this.setGuildConfig(interaction.guild_id, key, channelId);
        responseData.content = (commandName === "welcome-setup" ? "👋 Kênh chào mừng" : "👋 Kênh tạm biệt") + " đã được lưu trên Cloudflare tại <#" + channelId + ">.";
      } else if (commandName === "tag") {
        const tagName = String(option("name") && option("name").value || "").toLowerCase();
        const tag = await this.getGuildTag(interaction.guild_id, tagName);
        responseData.content = tag ? String(tag.content).slice(0, 1900) : "Không tìm thấy tag **" + tagName + "**.";
      } else if (commandName === "tag-set") {
        const tagName = await this.setGuildTag(interaction.guild_id, option("name") && option("name").value, option("content") && option("content").value, actor && actor.id ? actor.id : "0");
        responseData.content = "✅ Đã lưu tag **" + tagName + "** vào Cloudflare D1.";
        ephemeral = true;
      } else if (commandName === "tag-delete") {
        const tagName = String(option("name") && option("name").value || "");
        const removed = await this.deleteGuildTag(interaction.guild_id, tagName);
        responseData.content = removed ? "🧹 Đã xoá tag **" + tagName + "**." : "Không tìm thấy tag **" + tagName + "**.";
        ephemeral = true;
      } else if (commandName === "faq-set") {
        const keyword = await this.setFaqRule(interaction.guild_id, option("keyword") && option("keyword").value, option("response") && option("response").value, actor && actor.id ? actor.id : "0");
        responseData.content = "✅ Đã lưu FAQ **" + keyword + "**. Aki sẽ tự trả lời khi phát hiện từ khoá này.";
        ephemeral = true;
      } else if (commandName === "faq-delete") {
        const keyword = String(option("keyword") && option("keyword").value || "");
        const removed = await this.deleteFaqRule(interaction.guild_id, keyword);
        responseData.content = removed ? "🧹 Đã xoá FAQ **" + keyword + "**." : "Không tìm thấy FAQ **" + keyword + "**.";
        ephemeral = true;
      } else if (commandName === "afk") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        const reason = String(option("reason") && option("reason").value || "AFK").trim().slice(0, 1000);
        const imageOption = option("image_url");
        const attachmentOption = option("media");
        let mediaUrl = imageOption && imageOption.value ? String(imageOption.value) : null;
        if (!mediaUrl && attachmentOption && attachmentOption.value) {
          const resolved = interaction.data && interaction.data.resolved && interaction.data.resolved.attachments;
          const attachment = resolved && resolved[String(attachmentOption.value)];
          mediaUrl = attachment && attachment.url ? String(attachment.url) : null;
        }
        if (mediaUrl && !/^https:\/\/\S+$/i.test(mediaUrl)) throw new Error("URL ảnh/GIF phải bắt đầu bằng https://.");
        await this.setAfk(interaction.guild_id, actor.id, reason, mediaUrl);
        responseData.content = "💤 Bạn đã bật AFK: **" + reason + "**." + (mediaUrl ? "\nẢnh/GIF: " + mediaUrl : "");
        ephemeral = true;
      } else if (commandName === "announce") {
        if (!interaction.guild_id) throw new Error("Lệnh này chỉ dùng trong server.");
        if (!await this.canManageGuildPermission(interaction, 8192n)) throw new Error("Bạn cần quyền Manage Messages để đăng thông báo.");
        const announcement = String(option("message") && option("message").value || "").trim().slice(0, 4000);
        if (!announcement) throw new Error("Nội dung thông báo không được để trống.");
        await this.moderationRest("/channels/" + interaction.channel_id + "/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            embeds: [{ title: "◈ ANNOUNCEMENT", description: announcement, color: 0x202225, footer: { text: "Aki Dev · by " + String(actor.global_name || actor.username || actor.id).slice(0, 80) }, timestamp: new Date().toISOString() }],
            allowed_mentions: { parse: [] }
          })
        }, "Đăng thông báo");
        responseData.content = "📢 Đã đăng thông báo tại <#" + interaction.channel_id + ">.";
        ephemeral = true;
      } else if (commandName === "role") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        if (!await this.canManageGuildPermission(interaction, 268435456n)) throw new Error("Bạn cần quyền Manage Roles.");
        const mode = String(option("mode") && option("mode").value || "");
        const targetId = String(option("user") && option("user").value || "");
        const roleId = String(option("role") && option("role").value || "");
        if (mode !== "add" && mode !== "remove") throw new Error("Chế độ phải là add hoặc remove.");
        const role = await this.changeMemberRole(interaction.guild_id, actor.id, targetId, roleId, mode);
        responseData.content = "🎛️ Đã **" + (mode === "add" ? "thêm" : "gỡ") + "** role <@&" + role.id + "> cho <@" + targetId + ">.";
      } else if (commandName === "legit") {
        if (!interaction.guild_id || !actor || !actor.id) throw new Error("Lệnh này chỉ dùng trong server.");
        if (!await this.canManageGuildPermission(interaction, 268435456n)) throw new Error("Bạn cần quyền Manage Roles.");
        const targetId = String(option("user") && option("user").value || "");
        const role = await this.ensureLegitRole(interaction.guild_id);
        await this.changeMemberRole(interaction.guild_id, actor.id, targetId, role.id, "add");
        responseData.content = "✅ Đã xác minh legit cho <@" + targetId + "> bằng role <@&" + role.id + ">.";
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
    await this.processDueTempBans().catch(async (error) => {
      await this.saveStatus({ lastDataErrorCode: "TEMPBAN_TICK_FAILED", lastDataErrorMessage: toErrorText(error) });
    });
    await this.processDueGiveaways().catch(async (error) => {
      await this.saveStatus({ lastDataErrorCode: "GIVEAWAY_TICK_FAILED", lastDataErrorMessage: toErrorText(error) });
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
