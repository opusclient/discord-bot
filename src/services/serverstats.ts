// Server status message: a "Server Status" Components V2 panel kept fresh in config.serverStatsChannelId.
// Monitors real host server resources and core backend infrastructure (Opus Backend Go, Internal API, PostgreSQL, Edge Tunnel).
import { execFile } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';
import type { Client, Guild } from 'discord.js';
import { configuredGuildIds, getGuildConfig } from '../config.js';
import { developerCreditLine } from '../utils/credit.js';
import {
  HEALTH_INDICATOR,
  type HealthState,
  type V2Payload,
  buildV2Payload,
  metricHealthState,
  rel,
  resolveOverallHealth,
  ts,
} from '../utils/embeds.js';
import { createCpuSampler, formatBytes, formatUptime, upsertV2InstallPanel } from './status.js';
import { probeHttpTarget } from './webstatus.js';

export const SERVER_STATS_MESSAGE_KEY = 'server_stats';
export const SERVER_STATS_REFRESH_MS = 60_000;
const DEFAULT_TCP_TIMEOUT_MS = 2_000;
const DEFAULT_HTTP_TIMEOUT_MS = 2_500;
const DEFAULT_SYSTEMD_TIMEOUT_MS = 1_500;

const execFileAsync = promisify(execFile);
const sampleHostCpu = createCpuSampler();

export type ServiceState = HealthState;

export type InfraServiceStatus = {
  label: string;
  state: ServiceState;
  detail: string;
};

export type TcpProbeResult = {
  ok: boolean;
  latencyMs: number | null;
  error?: string;
};

export type TcpProbeFn = (host: string, port: number, timeoutMs?: number) => Promise<TcpProbeResult>;
export type FetchLike = typeof fetch;
export type SystemdProbeFn = (unit: string) => Promise<InfraServiceStatus | null>;

export type HostResourcesSnapshot = {
  platform: string;
  arch: string;
  cores: number;
  uptimeSeconds: number;
  cpuPercent: number;
  loadAvg: [number, number, number];
  memUsedBytes: number;
  memTotalBytes: number;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
};

export type ServerInfraSnapshot = {
  host: HostResourcesSnapshot;
  services: InfraServiceStatus[];
  checkedAt: number;
};

type InfraProbeOptions = {
  fetcher?: FetchLike;
  tcpProbe?: TcpProbeFn;
  systemdProbe?: SystemdProbeFn;
  backendHealthUrl?: string;
  internalApiHost?: string;
  internalApiPort?: number;
  postgresHost?: string;
  postgresPort?: number;
  tunnelUnit?: string;
};

function parsePositivePort(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

function sanitizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || 'Connection failed';
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function readMemoryUsage(): { used: number; total: number } {
  const total = os.totalmem();
  const fallbackUsed = Math.max(0, total - os.freemem());
  if (os.platform() !== 'linux') return { used: fallbackUsed, total };

  try {
    // MemAvailable excludes reclaimable Linux page cache so memory % matches real workload pressure.
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const totalMatch = meminfo.match(/^MemTotal:\s+(\d+)\s+kB$/m);
    const availMatch = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (totalMatch && availMatch) {
      const memTotal = Number(totalMatch[1]) * 1024;
      const memAvailable = Number(availMatch[1]) * 1024;
      return { used: Math.max(0, memTotal - memAvailable), total: memTotal };
    }
  } catch {
    // Fall back to os.freemem() when /proc/meminfo is unavailable.
  }
  return { used: fallbackUsed, total };
}

function readRootDiskUsage(): { used: number; total: number } | null {
  try {
    const stats = statfsSync('/');
    const total = stats.blocks * stats.bsize;
    const free = stats.bfree * stats.bsize;
    if (!Number.isFinite(total) || total <= 0) return null;
    return { used: Math.max(0, total - free), total };
  } catch {
    return null;
  }
}

export function collectHostResources(): HostResourcesSnapshot {
  const load = os.loadavg();
  const mem = readMemoryUsage();
  const disk = readRootDiskUsage();
  return {
    platform: os.platform(),
    arch: os.arch(),
    cores: os.cpus().length,
    uptimeSeconds: os.uptime(),
    cpuPercent: sampleHostCpu(),
    loadAvg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
    memUsedBytes: mem.used,
    memTotalBytes: mem.total,
    diskUsedBytes: disk ? disk.used : null,
    diskTotalBytes: disk ? disk.total : null,
  };
}

/** Probe a local TCP socket to verify a daemon is accepting connections without exposing host/port. */
export function probeTcpPort(
  host: string,
  port: number,
  timeoutMs = DEFAULT_TCP_TIMEOUT_MS,
): Promise<TcpProbeResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;

    const finish = (result: TcpProbeResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      finish({ ok: true, latencyMs: Math.max(1, Date.now() - startedAt) });
    });
    socket.once('timeout', () => {
      finish({ ok: false, latencyMs: null, error: 'Timeout' });
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, latencyMs: null, error: err.code || sanitizeError(err) });
    });
  });
}

async function defaultSystemdProbe(unit: string): Promise<InfraServiceStatus | null> {
  if (os.platform() !== 'linux') return null;
  try {
    const { stdout } = await execFileAsync('systemctl', ['is-active', unit], {
      timeout: DEFAULT_SYSTEMD_TIMEOUT_MS,
    });
    const state = stdout.trim();
    if (state === 'active') {
      return { label: 'Edge Ingress (Tunnel)', state: 'online', detail: 'Online · Active' };
    }
    return { label: 'Edge Ingress (Tunnel)', state: 'degraded', detail: `Degraded · ${state || 'Unknown'}` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    const stdout = typeof (err as { stdout?: unknown })?.stdout === 'string'
      ? (err as { stdout: string }).stdout.trim()
      : '';
    if (stdout === 'activating' || stdout === 'reloading') {
      return { label: 'Edge Ingress (Tunnel)', state: 'degraded', detail: `Degraded · ${stdout}` };
    }
    return { label: 'Edge Ingress (Tunnel)', state: 'offline', detail: `Offline · ${stdout || 'Inactive'}` };
  }
}

async function probeTcpService(
  label: string,
  host: string,
  port: number,
  tcpProbe: TcpProbeFn,
): Promise<InfraServiceStatus> {
  const result = await tcpProbe(host, port, DEFAULT_TCP_TIMEOUT_MS);
  if (result.ok) {
    return {
      label,
      state: 'online',
      detail: `Online · Listening (${result.latencyMs ?? 1}ms)`,
    };
  }
  return {
    label,
    state: 'offline',
    detail: `Offline · ${result.error || 'Unreachable'}`,
  };
}

/** Collect host telemetry and probe all essential backend infrastructure services concurrently. */
export async function collectServerInfraSnapshot(
  options: InfraProbeOptions = {},
): Promise<ServerInfraSnapshot> {
  const fetcher = options.fetcher ?? fetch;
  const tcpProbe = options.tcpProbe ?? probeTcpPort;
  const systemdProbe = options.systemdProbe ?? defaultSystemdProbe;

  const backendHealthUrl =
    options.backendHealthUrl ??
    (process.env.OPUS_BACKEND_HEALTH_URL?.trim() || 'http://127.0.0.1:8787/api/health');
  const internalApiHost = options.internalApiHost ?? '127.0.0.1';
  const internalApiPort =
    options.internalApiPort ?? parsePositivePort(process.env.OPUS_INTERNAL_API_PORT, 8795);
  const postgresHost =
    options.postgresHost ?? (process.env.OPUS_PG_HOST?.trim() || '127.0.0.1');
  const postgresPort =
    options.postgresPort ?? parsePositivePort(process.env.OPUS_PG_PORT, 5432);
  const tunnelUnit = options.tunnelUnit ?? 'cloudflared';

  const host = collectHostResources();
  const [backendHttp, internalApi, postgres, tunnel] = await Promise.all([
    probeHttpTarget(
      { label: 'Opus Backend (Go)', url: backendHealthUrl },
      { timeoutMs: DEFAULT_HTTP_TIMEOUT_MS, fetcher },
    ),
    probeTcpService('Opus Internal API', internalApiHost, internalApiPort, tcpProbe),
    probeTcpService('PostgreSQL 17', postgresHost, postgresPort, tcpProbe),
    systemdProbe(tunnelUnit),
  ]);

  const backendService: InfraServiceStatus =
    backendHttp.state === 'online'
      ? { label: backendHttp.label, state: 'online', detail: `Online · ${backendHttp.statusText} (${backendHttp.latencyMs}ms)` }
      : backendHttp.state === 'degraded'
        ? { label: backendHttp.label, state: 'degraded', detail: `Degraded · ${backendHttp.statusText} (${backendHttp.latencyMs}ms)` }
        : { label: backendHttp.label, state: 'offline', detail: `Offline · ${backendHttp.error || backendHttp.statusText}` };

  const services = [backendService, internalApi, postgres, ...(tunnel ? [tunnel] : [])];
  return {
    host,
    services,
    checkedAt: Date.now(),
  };
}

function formatUsageLine(used: number, total: number): { text: string; pct: number } {
  const pct = total > 0 ? Math.round((used / total) * 100) : 0;
  return { text: `${formatBytes(used)} / ${formatBytes(total)} (${pct}%)`, pct };
}

export function buildServerStatsPayload(
  snapshot: ServerInfraSnapshot,
  { guild = null }: { guild?: Pick<Guild, 'iconURL'> | null } = {},
): V2Payload {
  const { host, services, checkedAt } = snapshot;
  const overall = resolveOverallHealth(services.map((s) => s.state));
  const indicator = HEALTH_INDICATOR[overall];
  const onlineCount = services.filter((s) => s.state === 'online').length;

  const cpuState = metricHealthState(host.cpuPercent, 75, 90);
  const mem = formatUsageLine(host.memUsedBytes, host.memTotalBytes);
  const memState = metricHealthState(mem.pct, 85, 95);
  const disk =
    host.diskUsedBytes !== null && host.diskTotalBytes !== null
      ? formatUsageLine(host.diskUsedBytes, host.diskTotalBytes)
      : null;
  const diskState = disk ? metricHealthState(disk.pct, 80, 92) : null;

  const serviceLines = services.map((s) => {
    const dot = HEALTH_INDICATOR[s.state].dot;
    return `${dot} **${s.label}**  ·  \`${s.detail}\``;
  });

  const resourceLines = [
    `**Platform:** \`${host.platform} ${host.arch}\`  ·  **CPU Cores:** \`${host.cores}\`  ·  **OS Uptime:** \`${formatUptime(host.uptimeSeconds)}\``,
    `${HEALTH_INDICATOR[cpuState].dot} **CPU Usage:** \`${host.cpuPercent.toFixed(2)}%\`  ·  **Load Avg:** \`${host.loadAvg.map((v) => v.toFixed(2)).join(' / ')}\` *(1m / 5m / 15m)*`,
    `${HEALTH_INDICATOR[memState].dot} **Memory:** \`${mem.text}\``,
    ...(disk && diskState ? [`${HEALTH_INDICATOR[diskState].dot} **Disk (/):** \`${disk.text}\``] : []),
  ];

  const credit = developerCreditLine();

  return buildV2Payload({
    color: indicator.color,
    eyebrow: 'OPUS CLIENT  ·  INFRASTRUCTURE TELEMETRY',
    title: 'Server Status',
    subtitle: [
      credit,
      `${indicator.dot} **${indicator.summary}**  ·  \`${onlineCount}/${services.length}\` core services online`,
    ]
      .filter(Boolean)
      .join('\n'),
    thumbnailUrl: guild?.iconURL?.({ size: 256 }) ?? null,
    divideBlocks: true,
    blocks: [
      ['-# CORE INFRASTRUCTURE', '### Backend & Data Layer', ...serviceLines].join('\n'),
      ['-# HOST TELEMETRY', '### Compute & Storage', ...resourceLines].join('\n'),
    ],
    footer: `Last checked ${ts(checkedAt, 'f')} (${rel(checkedAt)})  ·  Auto-refresh 60s`,
  });
}

async function refreshStatsForGuild(
  client: Client,
  guildId: string,
  options: InfraProbeOptions = {},
) {
  const channelId = getGuildConfig(guildId).serverStatsChannelId;
  if (!channelId) return null;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  const snapshot = await collectServerInfraSnapshot(options);
  return upsertV2InstallPanel({
    client,
    guildId,
    channelId,
    messageKey: SERVER_STATS_MESSAGE_KEY,
    payload: buildServerStatsPayload(snapshot, { guild }),
    logTag: 'serverStats',
  });
}

/** Edit the stored Server Report message, or post a new one when missing. */
export async function refreshServerStatsMessage(
  client: Client,
  targetGuildId?: string | null,
  options: InfraProbeOptions = {},
) {
  if (targetGuildId) return refreshStatsForGuild(client, targetGuildId, options);
  let last = null;
  for (const guildId of configuredGuildIds()) {
    const updated = await refreshStatsForGuild(client, guildId, options);
    if (updated) last = updated;
  }
  return last;
}

/** Refresh the infrastructure Server Report every minute. */
export function startServerStatsLoop(client: Client): NodeJS.Timeout {
  return setInterval(() => {
    refreshServerStatsMessage(client).catch((err) =>
      console.error('[serverStats] Refresh failed:', err instanceof Error ? err.message : String(err)),
    );
  }, SERVER_STATS_REFRESH_MS);
}
