import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Collection, MessageFlags } from 'discord.js';

const dir = mkdtempSync(path.join(tmpdir(), 'opus-web-status-'));
const cfgPath = path.join(dir, 'config.json');
copyFileSync(process.env.CONFIG_PATH || path.resolve('tests/fixtures/config.test.json'), cfgPath);
process.env.CONFIG_PATH = cfgPath;
process.env.DB_PATH = path.join(dir, 'webstatus.sqlite');

const { config, updateFileConfig } = await import('../src/config.js');
const { COLORS } = await import('../src/constants.js');
const {
  probeHttpTarget,
  buildWebStatusPayload,
  refreshWebStatusMessage,
  WEB_STATUS_MESSAGE_KEY,
} = await import('../src/services/webstatus.js');
const { getInstallMessage } = await import('../src/db.js');

const webStatusChannelId = '1900000000000000888';
updateFileConfig({
  webStatus: {
    channelId: webStatusChannelId,
    targets: [{ label: 'Opus Client Web', url: 'https://opusclient.com/' }],
  },
});

test('probeHttpTarget classifies 200 OK, HTTP error, and unreachable endpoints accurately', async () => {
  const ok = await probeHttpTarget(
    { label: 'Opus Client Web', url: 'https://opusclient.com/' },
    { fetcher: async () => new Response('ok', { status: 200, statusText: 'OK' }) },
  );
  assert.equal(ok.state, 'online');
  assert.equal(ok.statusCode, 200);
  assert.equal(typeof ok.latencyMs, 'number');

  const degraded = await probeHttpTarget(
    { label: 'Opus Client Web', url: 'https://opusclient.com/' },
    { fetcher: async () => new Response('down', { status: 503, statusText: 'Service Unavailable' }) },
  );
  assert.equal(degraded.state, 'degraded');
  assert.equal(degraded.statusCode, 503);

  const offline = await probeHttpTarget(
    { label: 'Opus Client Web', url: 'https://opusclient.com/' },
    { fetcher: async () => { throw new Error('ECONNREFUSED'); } },
  );
  assert.equal(offline.state, 'offline');
  assert.equal(offline.statusCode, null);
  assert.equal(offline.error, 'ECONNREFUSED');
});

test('buildWebStatusPayload uses Components V2 with green/orange/red circle indicators', () => {
  const healthy = buildWebStatusPayload({
    endpoints: [
      { label: 'Opus Client Web', url: 'https://opusclient.com/', state: 'online', statusCode: 200, statusText: '200 OK', latencyMs: 32 },
      { label: 'Opus Backend API', url: 'https://api.opusclient.com/api/health', state: 'online', statusCode: 200, statusText: '200 OK', latencyMs: 18 },
    ],
    checkedAt: 1_700_000_000_000,
  });
  assert.equal(healthy.flags, MessageFlags.IsComponentsV2);
  const healthyContainer = healthy.components[0].toJSON();
  const healthyJson = JSON.stringify(healthyContainer);
  assert.equal(healthyContainer.accent_color, COLORS.success);
  assert.match(healthyJson, /<:status_online:1579751406834032720>/);
  assert.match(healthyJson, /All Systems Operational/);
  assert.match(healthyJson, /2\/2/);
  assert.doesNotMatch(healthyJson, /trycloudflare/);

  const degraded = buildWebStatusPayload({
    endpoints: [
      { label: 'Opus Client Web', url: 'https://opusclient.com/', state: 'online', statusCode: 200, statusText: '200 OK', latencyMs: 32 },
      { label: 'Opus Backend API', url: 'https://api.opusclient.com/api/health', state: 'degraded', statusCode: 503, statusText: '503 Service Unavailable', latencyMs: 45 },
    ],
    checkedAt: 1_700_000_000_000,
  });
  assert.equal(degraded.flags, MessageFlags.IsComponentsV2);
  assert.equal(degraded.components[0].toJSON().accent_color, COLORS.kick);
  assert.match(JSON.stringify(degraded.components[0].toJSON()), /<:status_degraded:1579751409320988702>/);
  assert.match(JSON.stringify(degraded.components[0].toJSON()), /Partially Degraded/);

  const outage = buildWebStatusPayload({
    endpoints: [{ label: 'Opus Client Web', url: 'https://opusclient.com/', state: 'offline', statusCode: null, statusText: 'Unreachable', latencyMs: null, error: 'Timeout' }],
    checkedAt: 1_700_000_000_000,
  });
  assert.equal(outage.flags, MessageFlags.IsComponentsV2);
  assert.equal(outage.components[0].toJSON().accent_color, COLORS.error);
  assert.match(JSON.stringify(outage.components[0].toJSON()), /<:status_offline:1579751411556679692>/);
  assert.match(JSON.stringify(outage.components[0].toJSON()), /Outage Detected/);
});

test('refreshWebStatusMessage posts Components V2 once and edits stored V2 message in place', async () => {
  const messages = new Collection();
  let nextId = 1;
  let sendCount = 0;
  let editCount = 0;

  const botId = '1567863507775397908';
  const channel = {
    id: webStatusChannelId,
    isTextBased: () => true,
    messages: {
      fetch: async (id) => messages.get(id) ?? null,
    },
    send: async (payload) => {
      sendCount++;
      const id = `ws-msg-${nextId++}`;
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
          messages.delete(id);
        },
      };
      messages.set(id, msg);
      return msg;
    },
  };

  const guild = {
    id: config.guildId,
    channels: { fetch: async (id) => (id === webStatusChannelId ? channel : null) },
  };
  const client = {
    user: { id: botId },
    guilds: { cache: new Collection([[config.guildId, guild]]) },
  };

  const mockFetch = async () => new Response('ok', { status: 200, statusText: 'OK' });
  await refreshWebStatusMessage(client, config.guildId, { fetcher: mockFetch });
  await refreshWebStatusMessage(client, config.guildId, { fetcher: mockFetch });

  assert.equal(sendCount, 1);
  assert.equal(editCount, 1);
  const stored = getInstallMessage(config.guildId, WEB_STATUS_MESSAGE_KEY);
  assert.equal(stored.channel_id, webStatusChannelId);
  assert.equal(stored.message_id, 'ws-msg-1');
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
