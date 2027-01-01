# Opus System deployment authority

**SOLE PRODUCTION HOST: `nbi-edge-01` (NBI Edge 01).**

**REQUIRED SSH ROUTE: Mac → `root@14.241.111.183:15564` directly.** Do not use NBI Core 01 as a proxy or a deployment destination.

Before every production operation, read `~/.config/opusclient/discord-bot-production.json`. Require `environment=production`, `hostname=nbi-edge-01`, `connection.mode=ssh-direct`, `connection.productionSshTarget=root@14.241.111.183` and `connection.productionSshPort=15564`.

Independently run `hostname -s` on the actual destination and require the exact result `nbi-edge-01`. Abort if the connection or identity check fails. Never fall back to any other machine. Check the production directory and service before changing anything.

`npm run deploy` registers guild slash commands with Discord; it is not an infrastructure deployment. Use it only after confirming application identity and the intended production server.

TypeScript source policy: maintain only root `src/*.ts` and `web/dictate/*.ts`. the previous JavaScript source has been deleted, and `dist/` is generated. Run `npm run verify` before commits. Never spawn a duplicate Discord bot or mutate slash commands during source normalization.

Admin MCP & CLI (`opus-manager` merged): use `docs/ADMIN_MCP.md` (`http://127.0.0.1:8792/mcp` and `npm run admin -- ...` on `nbi-edge-01`) to read or manage roles/channels/overwrites/role-sync across both whitelisted guilds (`1566400594267213887` Main and `1579372027435814962` HQ). Do not start `opus-manager.service` or `opus-manager-presence.service`, and do not require Chrome extensions for Discord administration.
