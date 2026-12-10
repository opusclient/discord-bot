# Opus Overlay Bridge

This service runs inside Opus System Bot. It is independent of the Minecraft Forge mod until the mod is integrated.

## Configuration

- `config.json`: `overlay.enabled` (default `true`), `overlay.eventChannelId` (empty until configured).
- `.env`: optional `OPUS_OVERLAY_PORT=8790`.
- The API listens on `127.0.0.1`, not a public network interface.
- Behind an HTTPS reverse proxy, optionally set `OPUS_OVERLAY_TRUST_PROXY=1` and have the proxy **overwrite** the `X-Real-IP` header with the actual remote IP. Otherwise pairing rate limits apply to the loopback proxy address.
- Expose it to clients only through an HTTPS reverse proxy with TLS and appropriate request-size limits.
- Within Discord, use `/overlay channel #private-staff-channel` to select a log destination. The channel must not be readable by `@everyone` or ordinary `Verified` members.
- The bot never creates or changes Discord channel permissions automatically.

## Discord commands

- `/overlay link CODE`: Confirm a pending mod pairing. Requires Verified role.
- `/overlay status`: Show number of active Overlay sessions.
- `/overlay unlink`: Revoke existing Overlay sessions and any confirmed, undelivered pairing.
- `/overlay channel CHANNEL`: Set an event-log channel, requires Manage Server.

Overlay pairing is separate from the general Opus Linked/Unlinked roles to avoid overwriting website or account-linking status.

## API

Content-Type: `application/json`.

### Start pairing

`POST /v1/overlay/pair`

Body: `{}`

201 response:

```json
{
  "pairingId": "<opaque>",
  "code": "ABCD2345EF",
  "pollToken": "<opaque>",
  "expiresAt": 1790000000000
}
```

The example fields are illustrative. The actual code is randomly generated and expires in 10 minutes. Only the code is shown to the Discord user. The polling token stays on the client.

### Poll pairing

`POST /v1/overlay/pair/status`

Header: `Authorization: Bearer <pollToken>`

```json
{"pairingId":"<pairingId>"}
```

202: `{"status":"pending"}`

200 after Discord confirmation:

```json
{
  "status": "linked",
  "accessToken": "<opaque>",
  "expiresAt": 1790000000000
}
```

The access token is returned only once. If the response is lost, restart the pairing process. Session tokens are stored hashed on the server and expire after 30 days unless refreshed.

### Validate session

`GET /v1/overlay/session`

Header: `Authorization: Bearer <accessToken>`

200: `{"linked":true,"discordUserId":"...","expiresAt":1790000000000}`

401 if expired, revoked, unverified or unknown.

### Rotate access token

`POST /v1/overlay/session/refresh`

Header: `Authorization: Bearer <accessToken>`

200 returns a new `accessToken` and `expiresAt`. The previous token is revoked immediately.

### Submit event

`POST /v1/overlay/events`

Header: `Authorization: Bearer <accessToken>`

Example confirmed mapping event:

```json
{
  "eventId": "session-a-identified-0001",
  "type": "player.identified",
  "occurredAt": 1790000000000,
  "roomId": "BW4-DDkS-JcDS-AODI",
  "gameMode": "BedWars 4v4",
  "player": {
    "nickname": "ExampleNick",
    "realName": "RealPlayer",
    "rank": "Titan",
    "level": 82,
    "guild": "TEST",
    "joinedAt": 1789999997000,
    "stats": {"kdr":"2.45","fkdr":"6.82","wlr":"3.16"}
  }
}
```

Other event types: `match.join`, `match.leave`. These require only `eventId`, `type`, `occurredAt`, `roomId` and `gameMode`.

All times are Unix epoch milliseconds. `eventId` must be unique, 12-128 characters and use letters, digits, underscores or hyphens. `roomId` must be the real room ID observed by the mod; do not invent a placeholder ID or report a room without evidence.

Responses: 202 queued, 200 duplicate, 400 invalid event, 401 unauthorized, 429 rate limit, 503 channel not configured.

The API accepts client-reported game events. Discord logs are not independent verification of third-party identity. No Pika API keys or raw Minecraft packets should be sent to this endpoint. Only record events in the configured private channel.

## Operational behavior

- Bot-side SQLite contains `overlay_pairings`, `overlay_sessions` and `overlay_events`.
- Event delivery is retried by the bot; duplicate IDs do not produce duplicate queued records.
- Delivered events are deleted from SQLite after 30 days.
- Verification is checked against Discord and cached for at most 15 seconds. Losing Verified or leaving the server revokes session access.
- The Discord code is redeemed once, with the generated polling token required to receive the access token.
- Running the mod on an unlinked account must be treated as restricted by the future mod integration. The backend does not modify Minecraft locally.
