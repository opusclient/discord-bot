// Bot status message: a "Bot Status" Components V2 panel kept fresh in config.botStatusChannelId.
// Also provides shared host metric helpers and Components V2 install-message upsert helpers for status panels.
import os from 'node:os';
import { createRequire } from 'node:module';
import { version as discordVersion } from 'discord.js';
import { configuredGuildIds, getGuildConfig } from '../config.js';
import type { Client, Guild } from 'discord.js';
import { getInstallMessage, setInstallMessage } from '../db.js';
import { developerCreditLine } from '../utils/credit.js';
import {
  HEALTH_INDICATOR,
  type HealthState,
  type V2Payload,
  buildV2Payload,
  hasMessageV2Flag,
  metricHealthState,
  rel,
  ts,
} from '../utils/embeds.js';

export const STATUS_MESSAGE_KEY = 'status';
export const STATUS_REFRESH_MS = 60_000;

const require = createRequire(import.meta.url);
const pkg = require('../../package.json');

// ---------- Metrics ----------

function cpuSample() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const t of Object.values(cpu.times)) total += t;
    idle += cpu.times.idle;
  }
  return { idle, total };
}

export function createCpuSampler(): () => number {
  let prev: { idle: number; total: number } | null = null;
  return () => {
    const now = cpuSample();
    if (!prev) {
      prev = now;
      return 0;
    }
    const idle = now.idle - prev.idle;
    const total = now.total - prev.total;
    prev = now;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(100, ((total - idle) / total) * 100));
  };
}

// Average CPU usage since the previous call (delta between two samples).
const cpuUsagePercent = createCpuSampler();

export function formatBytes(n: number): string {
  const gb = n / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(2)} GB` : `${Math.round(n / 1024 ** 2)} MB`;
}

export function formatUptime(secondsTotal: number): string {
  const s = Math.floor(secondsTotal);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d) return `${d}d ${h}h ${m}m ${sec}s`;
  if (h) return `${h}h ${m}m ${sec}s`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}

const WS_STATES = {
  0: 'Connected',
  1: 'Connecting',
  2: 'Reconnecting',
  3: 'Idle',
  4: 'Nearly ready',
  5: 'Disconnected',
  6: 'Waiting for guilds',
  7: 'Identifying',
  8: 'Resuming',
};

export function resolveWsHealthState(wsStatus: number, pingMs: number): HealthState {
  if (wsStatus === 5) return 'offline';
  if (wsStatus !== 0) return 'degraded';
  if (pingMs >= 300) return 'degraded';
  return 'online';
}

/** Upsert a live Components V2 status card in a configured channel, replacing non-V2 cards once. */
export async function upsertV2InstallPanel({
  client,
  guildId,
  channelId,
  messageKey,
  payload,
  logTag,
}: {
  client: Client;
  guildId: string;
  channelId?: string | null;
  messageKey: string;
  payload: V2Payload;
  logTag: string;
}) {
  if (!channelId) return null;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || !('messages' in channel) || !('send' in channel)) {
    console.warn(`[${logTag}] channel ${channelId} not found or not text-based.`);
    return null;
  }

  const stored = getInstallMessage(guild.id, messageKey);
  if (stored?.message_id && stored.channel_id === channel.id) {
    const message = await channel.messages.fetch(stored.message_id).catch(() => null);
    if (message && message.author.id === client.user?.id) {
      if (hasMessageV2Flag(message)) {
        await message.edit(payload);
        return message;
      }
      // Replace legacy non-V2 message once because IsComponentsV2 cannot be toggled via edit.
      await message.delete().catch(() => null);
    }
  }

  const sent = await channel.send(payload);
  setInstallMessage(guild.id, messageKey, channel.id, sent.id);
  return sent;
}

export function buildStatusPayload(
  client: Client,
  {
    guild = null,
    checkedAt = Date.now(),
  }: { guild?: Pick<Guild, 'iconURL'> | null; checkedAt?: number } = {},
): V2Payload {
  const wsStatus = Number(client.ws?.status ?? 0);
  const rawPing = Number(client.ws?.ping ?? -1);
  const pingText = rawPing >= 0 ? `${rawPing}ms` : 'Pending';
  const shards = client.ws?.shards?.size ?? 1;
  const wsLabel = WS_STATES[wsStatus as keyof typeof WS_STATES] ?? 'Unknown';
  const wsState = resolveWsHealthState(wsStatus, rawPing);

  const cpuPercent = cpuUsagePercent();
  const cpuState = metricHealthState(cpuPercent, 75, 90);
  const overall: HealthState =
    wsState === 'offline' ? 'offline' : wsState === 'degraded' || cpuState !== 'online' ? 'degraded' : 'online';
  const indicator = HEALTH_INDICATOR[overall];

  const mem = process.memoryUsage();
  const credit = developerCreditLine();
  const guildCount = client.guilds?.cache?.size ?? 0;

  return buildV2Payload({
    color: indicator.color,
    eyebrow: 'OPUS SYSTEM  ·  BOT TELEMETRY',
    title: 'Bot Status',
    subtitle: [
      credit,
      `${indicator.dot} **Gateway ${wsLabel}**  ·  \`Ping ${pingText}\`  ·  \`${shards} shard(s)\``,
    ]
      .filter(Boolean)
      .join('\n'),
    thumbnailUrl: guild?.iconURL?.({ size: 256 }) ?? null,
    divideBlocks: true,
    blocks: [
      [
        '-# PROCESS & RUNTIME',
        '### Bot Worker',
        `${HEALTH_INDICATOR.online.dot} **Package:** \`${pkg.name} v${pkg.version}\`  ·  **Uptime:** \`${formatUptime(process.uptime())}\``,
        `${HEALTH_INDICATOR[cpuState].dot} **Process CPU:** \`${cpuPercent.toFixed(2)}%\`  ·  **RSS:** \`${formatBytes(mem.rss)}\`  ·  **Heap:** \`${formatBytes(mem.heapUsed)} / ${formatBytes(mem.heapTotal)}\``,
      ].join('\n'),
      [
        '-# GATEWAY & ENVIRONMENT',
        '### Discord Connection',
        `${HEALTH_INDICATOR[wsState].dot} **WebSocket:** \`${wsLabel}\`  ·  **Latency:** \`${pingText}\`  ·  **Guilds:** \`${guildCount}\``,
        `**Runtime:** \`Node ${process.version}\`  ·  **discord.js:** \`v${discordVersion}\`  ·  **Platform:** \`${os.platform()} ${os.arch()}\``,
      ].join('\n'),
    ],
    footer: `Last checked ${ts(checkedAt, 'f')} (${rel(checkedAt)})  ·  Auto-refresh 60s`,
  });
}

async function refreshStatusForGuild(client: Client, guildId: string) {
  const channelId = getGuildConfig(guildId).botStatusChannelId;
  if (!channelId) return null;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  return upsertV2InstallPanel({
    client,
    guildId,
    channelId,
    messageKey: STATUS_MESSAGE_KEY,
    payload: buildStatusPayload(client, { guild }),
    logTag: 'status',
  });
}

// Edits the stored status message, or posts a new one when missing.
export async function refreshStatusMessage(client: Client, targetGuildId?: string | null) {
  if (targetGuildId) return refreshStatusForGuild(client, targetGuildId);
  let last = null;
  for (const guildId of configuredGuildIds()) {
    const updated = await refreshStatusForGuild(client, guildId);
    if (updated) last = updated;
  }
  return last;
}

// Refreshes the card every minute (ping/uptime/memory move continuously).
export function startStatusLoop(client: Client): NodeJS.Timeout {
  return setInterval(() => {
    refreshStatusMessage(client).catch((err) => console.error('[status] Refresh failed:', (err instanceof Error ? err.message : String(err))));
  }, STATUS_REFRESH_MS);
}
