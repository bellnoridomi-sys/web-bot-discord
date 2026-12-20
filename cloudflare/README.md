# Aki Discord Control — Cloudflare runtime

This branch contains the Cloudflare Worker runtime for the Aki Discord bot.

## Deployment

- Worker: `aki-discord-control`
- Public site: https://aki-discord-control.aki-license-api.workers.dev/
- Discord status: https://aki-discord-control.aki-license-api.workers.dev/api/cloudflare/bot/status
- D1 database: `aki-discord-db` (binding: `DB`)
- Durable Object: `DiscordGateway` (binding: `DISCORD_GATEWAY`)
- Bot credential: Worker Secret `DISCORD_TOKEN` (never store it in this repository)
- Static assets: the `public/` directory, exposed to the Worker as `ASSETS`

The Worker source is `cloudflare/worker.js`. Keep the D1, Durable Object, Secret, and ASSETS bindings when updating the script. The old dashboard files remain under `public/`.

## Migrated command groups

The Cloudflare runtime currently handles:
- Core: ping, help, server, userinfo, avatar, botinfo, 8ball, roll, coinflip.
- Community: XP/rank, balance, daily/work coins, leaderboard and XP configuration.
- Reminders: create, list, cancel and scheduled delivery.
- Moderation: warn/warnings, delete warning, case/modlog, kick, ban, tempban, timeout, untimeout, unban, clear, slowmode, lock/unlock, vouch, scam check/list.
- Welcome/goodbye channel configuration and join/leave announcements.
- Verification panel, minimum account-age gate and quarantine/member role assignment.
- Ticket panel with private ticket creation and closing.
- Suggestions with votes and staff review.
- Giveaways with join buttons, role/level requirements, scheduled drawing and reroll.
- Tags and FAQ auto-replies.
- AutoMod for blocked domains, mass mentions and spam.
- AFK status, announcements and role/Legit operations.

Prefix versions exist for the basic/info and community commands where implemented.

## Not yet fully migrated

- Voice join/leave, music, auto voice and temporary voice rooms depend on Discord voice UDP/media handling; they are not implemented in this Workers Free runtime.
- Full dashboard API/auth/Socket.IO still forwards to the existing Render backend.
- Role-panel UI, shop/buy, sell marketplace, native polls, and full raid-lockdown workflows still need migration.
- Welcome/goodbye message templates are read from D1, but a complete Cloudflare dashboard editor for those templates is not yet available.
- This is a phased migration, not a claim that every legacy feature is complete.

## Safety

- Do not commit bot tokens, OAuth secrets, or other credentials.
- Keep `DISCORD_TOKEN` as a Cloudflare Worker Secret.
- The Discord bot must retain the required Privileged Gateway Intents and appropriate server permissions.
- The D1 database is separate from the AKI License database.
