import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Collection, MessageFlags } from 'discord.js';

const dir = mkdtempSync(path.join(tmpdir(), 'opus-server-stats-'));
const cfgPath = path.join(dir, 'config.json');
copyFileSync(process.env.CONFIG_PATH || path.resolve('tests/fixtures/config.test.json'), cfgPath);
process.env.CONFIG_PATH = cfgPath;
process.env.DB_PATH = path.join(dir, 'serverstats.sqlite');

const { config, updateFileConfig } = await import('../src/config.js');
const { COLORS } = await import('../src/constants.js');
const {
  SERVER_STATS_MESSAGE_KEY,
  buildServerStatsPayload,
  collectServerInfraSnapshot,
  probeTcpPort,
  refreshServerStatsMessage,
} = await import('../src/services/serverstats.js');
const { buildStatusPayload } = await import('../src/services/status.js');
const { getInstallMessage, setInstallMessage } = await import('../src/db.js');

const serverStatusChannelId = '1900000000000000999';
updateFileConfig({
  serverStatsChannelId: serverStatusChannelId,
});

test('probeTcpPort detects listening and closed TCP sockets accurately', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const ok = await probeTcpPort('127.0.0.1', addr.port, 1000);
  assert.equal(ok.ok, true);
  assert.equal(typeof ok.latencyMs, 'number');

  await new Promise((resolve) => server.close(resolve));
  const closed = await probeTcpPort('127.0.0.1', addr.port, 500);
  assert.equal(closed.ok, false);
  assert.ok(closed.error);
});

test('collectServerInfraSnapshot builds Components V2 Server Status card with circle indicators', async () => {
  const snapshot = await collectServerInfraSnapshot({
    fetcher: async () => new Response('{"ok":true}', { status: 200, statusText: 'OK' }),
    tcpProbe: async () => ({ ok: true, latencyMs: 2 }),
    systemdProbe: async () => ({ label: 'Edge Ingress (Tunnel)', state: 'online', detail: 'Online · Active' }),
  });

  assert.ok(snapshot.host.cores >= 1);
  assert.ok(snapshot.host.memTotalBytes > 0);
  assert.equal(snapshot.services.length, 4);
  assert.ok(snapshot.services.every((s) => s.state === 'online'));

  const payload = buildServerStatsPayload(snapshot);
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  const container = payload.components[0].toJSON();
  const text = JSON.stringify(container);
  assert.equal(container.accent_color, COLORS.success);
  assert.match(text, /Server Status/);
  assert.match(text, /<:status_online:1579751406834032720>/);
  assert.match(text, /All Systems Operational/);
  assert.match(text, /4\/4/);
  assert.match(text, /Opus Backend \(Go\)/);
  assert.match(text, /PostgreSQL 17/);
  assert.doesNotMatch(text, /All Members|Boosts|127\.0\.0\.1|14\.241\.111\.183|nbi-edge-01/);
});

test('buildServerStatsPayload uses orange/red circles and accent colors on degraded and offline states', () => {
  const host = {
    platform: 'linux',
    arch: 'arm64',
    cores: 4,
    uptimeSeconds: 3600,
    cpuPercent: 82.5,
    loadAvg: [0.25, 0.2, 0.15],
    memUsedBytes: 3_600_000_000,
    memTotalBytes: 4_000_000_000,
    diskUsedBytes: 28_500_000_000,
    diskTotalBytes: 30_000_000_000,
  };

  const degraded = buildServerStatsPayload({
    host,
    services: [
      { label: 'Opus Backend (Go)', state: 'degraded', detail: 'Degraded · 503 Service Unavailable (9ms)' },
      { label: 'PostgreSQL 17', state: 'online', detail: 'Online · Listening (1ms)' },
    ],
    checkedAt: 1_700_000_000_000,
  });
  assert.equal(degraded.flags, MessageFlags.IsComponentsV2);
  assert.equal(degraded.components[0].toJSON().accent_color, COLORS.kick);
  const degradedText = JSON.stringify(degraded.components[0].toJSON());
  assert.match(degradedText, /<:status_degraded:1579751409320988702>/);
  assert.match(degradedText, /<:status_offline:1579751411556679692>/);
  assert.match(degradedText, /Partially Degraded/);

  const outage = buildServerStatsPayload({
    host,
    services: [
      { label: 'Opus Backend (Go)', state: 'offline', detail: 'Offline · ECONNREFUSED' },
      { label: 'PostgreSQL 17', state: 'online', detail: 'Online · Listening (1ms)' },
    ],
    checkedAt: 1_700_000_000_000,
  });
  assert.equal(outage.components[0].toJSON().accent_color, COLORS.error);
  assert.match(JSON.stringify(outage.components[0].toJSON()), /<:status_offline:1579751411556679692>/);
  assert.match(JSON.stringify(outage.components[0].toJSON()), /Outage Detected/);
});

test('buildStatusPayload builds Components V2 Bot Status card with gateway circles', () => {
  const connected = buildStatusPayload({
    ws: { status: 0, ping: 28, shards: { size: 1 } },
    guilds: { cache: { size: 2 } },
  });
  assert.equal(connected.flags, MessageFlags.IsComponentsV2);
  assert.equal(connected.components[0].toJSON().accent_color, COLORS.success);
  const connectedText = JSON.stringify(connected.components[0].toJSON());
  assert.match(connectedText, /Bot Status/);
  assert.match(connectedText, /<:status_online:1579751406834032720>/);
  assert.match(connectedText, /Gateway Connected/);

  const offline = buildStatusPayload({
    ws: { status: 5, ping: -1, shards: { size: 1 } },
    guilds: { cache: { size: 2 } },
  });
  assert.equal(offline.components[0].toJSON().accent_color, COLORS.error);
  const offlineText = JSON.stringify(offline.components[0].toJSON());
  assert.match(offlineText, /<:status_offline:1579751411556679692>/);
  assert.match(offlineText, /Pending/);
});

test('refreshServerStatsMessage replaces legacy non-V2 embed once and edits V2 message in place', async () => {
  const messages = new Collection();
  let nextId = 1;
  let sendCount = 0;
  let editCount = 0;
  let deleteCount = 0;

  const botId = '1567863507775397908';
  const legacyId = 'srv-legacy-1';
  messages.set(legacyId, {
    id: legacyId,
    author: { id: botId },
    flags: { has: () => false },
    delete: async () => {
      deleteCount++;
      messages.delete(legacyId);
    },
  });
  setInstallMessage(config.guildId, SERVER_STATS_MESSAGE_KEY, serverStatusChannelId, legacyId);

  const channel = {
    id: serverStatusChannelId,
    isTextBased: () => true,
    messages: {
      fetch: async (id) => messages.get(id) ?? null,
    },
    send: async (payload) => {
      sendCount++;
      const id = `srv-msg-${nextId++}`;
      const isV2 = Boolean((payload.flags ?? 0) & MessageFlags.IsComponentsV2);
      const msg = {
        id,
        author: { id: botId },
        flags: { has: (flag) => isV2 && flag === MessageFlags.IsComponentsV2 },
        payload,
        edit: async (nextPayload) => {
          editCount++;
          msg.payload = nextPayload;
          return msg;
        },
        delete: async () => {
          deleteCount++;
          messages.delete(id);
        },
      };
      messages.set(id, msg);
      return msg;
    },
  };

  const guild = {
    id: config.guildId,
    channels: { fetch: async (id) => (id === serverStatusChannelId ? channel : null) },
  };
  const client = {
    user: { id: botId },
    guilds: { cache: new Collection([[config.guildId, guild]]) },
  };

  const options = {
    fetcher: async () => new Response('{"ok":true}', { status: 200, statusText: 'OK' }),
    tcpProbe: async () => ({ ok: true, latencyMs: 1 }),
    systemdProbe: async () => null,
  };

  await refreshServerStatsMessage(client, config.guildId, options);
  await refreshServerStatsMessage(client, config.guildId, options);

  assert.equal(deleteCount, 1);
  assert.equal(sendCount, 1);
  assert.equal(editCount, 1);
  const stored = getInstallMessage(config.guildId, SERVER_STATS_MESSAGE_KEY);
  assert.equal(stored.channel_id, serverStatusChannelId);
  assert.equal(stored.message_id, 'srv-msg-1');
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
