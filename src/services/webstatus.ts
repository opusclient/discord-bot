import type { Client, Guild } from 'discord.js';
import { configuredGuildIds, getGuildConfig } from '../config.js';
import { developerCreditLine } from '../utils/credit.js';
import {
  HEALTH_INDICATOR,
  type HealthState,
  type V2Payload,
  buildV2Payload,
  rel,
  resolveOverallHealth,
  ts,
} from '../utils/embeds.js';
import { upsertV2InstallPanel } from './status.js';

export const WEB_STATUS_MESSAGE_KEY = 'web_status';
export const WEB_STATUS_REFRESH_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export type WebTargetConfig = {
  label: string;
  url: string;
};

export type HttpProbeResult = {
  label: string;
  url: string;
  state: 'online' | 'degraded' | 'offline';
  statusCode: number | null;
  statusText: string;
  latencyMs: number | null;
  error?: string;
};

export type WebServiceProbe = {
  label: string;
  state: 'online' | 'degraded' | 'offline';
  detail: string;
};

type FetchLike = typeof fetch;

const DEFAULT_WEB_TARGETS: WebTargetConfig[] = [
  { label: 'Opus Client Web', url: 'https://opusclient.com/' },
  { label: 'Opus Backend API', url: 'https://api.opusclient.com/api/health' },
];

function resolveTargets(guildId?: string | null): WebTargetConfig[] {
  const configured = getGuildConfig(guildId).webStatus?.targets ?? [];
  const valid = configured.filter(
    (entry): entry is WebTargetConfig =>
      Boolean(entry?.label?.trim() && entry?.url?.trim()),
  );
  return valid.length ? valid : DEFAULT_WEB_TARGETS;
}

export async function probeHttpTarget(
  target: WebTargetConfig,
  {
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    fetcher = fetch,
  }: { timeoutMs?: number; fetcher?: FetchLike } = {},
): Promise<HttpProbeResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(target.url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': 'OpusSystem-WebMonitor/1.0',
      },
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const healthy = response.status >= 200 && response.status < 400;
    return {
      label: target.label,
      url: target.url,
      state: healthy ? 'online' : 'degraded',
      statusCode: response.status,
      statusText: `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`.trim(),
      latencyMs,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      label: target.label,
      url: target.url,
      state: 'offline',
      statusCode: null,
      statusText: 'Unreachable',
      latencyMs: null,
      error: /abort/i.test(message) ? 'Timeout' : message,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildWebStatusPayload({
  endpoints,
  services = [],
  checkedAt = Date.now(),
  guild = null,
}: {
  endpoints: HttpProbeResult[];
  services?: WebServiceProbe[];
  checkedAt?: number;
  guild?: Pick<Guild, 'iconURL'> | null;
}): V2Payload {
  const states: HealthState[] = [
    ...endpoints.map((e) => e.state),
    ...services.map((s) => s.state),
  ];
  const overall = resolveOverallHealth(states);
  const indicator = HEALTH_INDICATOR[overall];
  const onlineCount = endpoints.filter((e) => e.state === 'online').length;

  const endpointBlocks = endpoints.length
    ? endpoints
        .map((ep) => {
          const dot = HEALTH_INDICATOR[ep.state].dot;
          const cleanUrl = ep.url.replace(/\/+$/, '');
          const metric =
            ep.latencyMs !== null
              ? `${ep.statusText} · ${ep.latencyMs}ms`
              : ep.error || ep.statusText;
          return `${dot} **${ep.label}**  ·  \`${metric}\`\n-# ${cleanUrl}`;
        })
        .join('\n\n')
    : '-# No public endpoints configured.';

  const blocks = [
    ['-# PUBLIC ENDPOINTS', '### Web & API Availability', endpointBlocks].join('\n'),
    ...(services.length
      ? [
          [
            '-# INTERNAL SERVICES',
            '### Auxiliary Services',
            ...services.map((s) => `${HEALTH_INDICATOR[s.state].dot} **${s.label}**  ·  \`${s.detail}\``),
          ].join('\n'),
        ]
      : []),
  ];

  const credit = developerCreditLine();

  return buildV2Payload({
    color: indicator.color,
    eyebrow: 'OPUS CLIENT  ·  WEB & API MONITOR',
    title: 'Web Status',
    subtitle: [
      credit,
      `${indicator.dot} **${indicator.summary}**  ·  \`${onlineCount}/${endpoints.length}\` endpoints online`,
    ]
      .filter(Boolean)
      .join('\n'),
    thumbnailUrl: guild?.iconURL?.({ size: 256 }) ?? null,
    divideBlocks: true,
    blocks,
    footer: `Last checked ${ts(checkedAt, 'f')} (${rel(checkedAt)})  ·  Auto-refresh 60s`,
  });
}

async function refreshWebStatusForGuild(
  client: Client,
  guildId: string,
  { fetcher = fetch }: { fetcher?: FetchLike } = {},
) {
  const channelId = getGuildConfig(guildId).webStatus?.channelId;
  if (!channelId) return null;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  const targets = resolveTargets(guildId);
  const endpoints = await Promise.all(
    targets.map((target) => probeHttpTarget(target, { fetcher })),
  );

  return upsertV2InstallPanel({
    client,
    guildId,
    channelId,
    messageKey: WEB_STATUS_MESSAGE_KEY,
    payload: buildWebStatusPayload({ endpoints, guild }),
    logTag: 'web-status',
  });
}

export async function refreshWebStatusMessage(
  client: Client,
  targetGuildId?: string | null,
  options: { fetcher?: FetchLike } = {},
) {
  if (targetGuildId) return refreshWebStatusForGuild(client, targetGuildId, options);
  let last = null;
  for (const guildId of configuredGuildIds()) {
    const updated = await refreshWebStatusForGuild(client, guildId, options);
    if (updated) last = updated;
  }
  return last;
}

export function startWebStatusLoop(client: Client): NodeJS.Timeout {
  return setInterval(() => {
    refreshWebStatusMessage(client).catch((err) =>
      console.error('[web-status] Refresh failed:', err instanceof Error ? err.message : String(err)),
    );
  }, WEB_STATUS_REFRESH_MS);
}
