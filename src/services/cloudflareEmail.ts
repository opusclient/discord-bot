import { getCloudflareEmailConfig } from '../config.js';
import type { CloudflareEmailEnvConfig } from '../config.js';

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const REQUEST_TIMEOUT_MS = 15_000;

export type CloudflareDestinationAddress = {
  id: string;
  email: string;
  verified: string | null;
  created?: string;
  modified?: string;
};

export type CloudflareRuleMatcher = {
  type: string;
  field?: string;
  value?: string;
};

export type CloudflareRuleAction = {
  type: string;
  value?: string[];
};

export type CloudflareRoutingRule = {
  id: string;
  name: string;
  enabled: boolean;
  priority?: number;
  matchers: CloudflareRuleMatcher[];
  actions: CloudflareRuleAction[];
};

export type CreateOrUpdateRuleInput = {
  name: string;
  sourceEmail: string;
  destinationEmail?: string | null;
  actionType?: 'forward' | 'drop';
  enabled: boolean;
};

export interface CloudflareEmailClient {
  missingConfig(): string[];
  isConfigured(): boolean;
  listDestinationAddresses(): Promise<CloudflareDestinationAddress[]>;
  findDestinationAddressByEmail(email: string): Promise<CloudflareDestinationAddress | null>;
  getDestinationAddress(addressId: string): Promise<CloudflareDestinationAddress | null>;
  createOrGetDestinationAddress(email: string): Promise<{ address: CloudflareDestinationAddress; created: boolean }>;
  deleteDestinationAddress(addressId: string): Promise<boolean>;
  listRoutingRules(): Promise<CloudflareRoutingRule[]>;
  getRoutingRule(ruleId: string): Promise<CloudflareRoutingRule | null>;
  findRoutingRuleByEmail(sourceEmail: string): Promise<CloudflareRoutingRule | null>;
  createRoutingRule(input: CreateOrUpdateRuleInput): Promise<CloudflareRoutingRule>;
  updateRoutingRule(ruleId: string, input: CreateOrUpdateRuleInput): Promise<CloudflareRoutingRule>;
  deleteRoutingRule(ruleId: string): Promise<boolean>;
}

export class CloudflareApiError extends Error {
  readonly status: number;
  readonly codes: number[];

  constructor(message: string, status: number = 500, codes: number[] = []) {
    super(message);
    this.name = 'CloudflareApiError';
    this.status = status;
    this.codes = codes;
  }
}

type RawCfDestination = {
  id?: string;
  tag?: string;
  email?: string;
  verified?: string | null;
  created?: string;
  modified?: string;
};

type RawCfRule = {
  id?: string;
  tag?: string;
  name?: string;
  enabled?: boolean;
  priority?: number;
  matchers?: CloudflareRuleMatcher[];
  actions?: CloudflareRuleAction[];
};

type CfEnvelope<T> = {
  success?: boolean;
  result?: T;
  errors?: Array<{ code?: number; message?: string }>;
  result_info?: { page?: number; total_pages?: number };
};

function normalizeDestination(raw: RawCfDestination): CloudflareDestinationAddress {
  const id = String(raw.id || raw.tag || '').trim();
  if (!id || !raw.email) {
    throw new CloudflareApiError('Cloudflare returned an incomplete destination address record.');
  }
  return {
    id,
    email: String(raw.email).trim().toLowerCase(),
    verified: raw.verified ? String(raw.verified) : null,
    created: raw.created,
    modified: raw.modified,
  };
}

function normalizeRule(raw: RawCfRule): CloudflareRoutingRule {
  const id = String(raw.id || raw.tag || '').trim();
  if (!id) {
    throw new CloudflareApiError('Cloudflare returned a routing rule without an identifier.');
  }
  return {
    id,
    name: String(raw.name || ''),
    enabled: Boolean(raw.enabled),
    priority: typeof raw.priority === 'number' ? raw.priority : undefined,
    matchers: Array.isArray(raw.matchers) ? raw.matchers : [],
    actions: Array.isArray(raw.actions) ? raw.actions : [],
  };
}

function rulePayload(input: CreateOrUpdateRuleInput) {
  const useDrop = input.actionType === 'drop' || !input.destinationEmail;
  return {
    name: input.name,
    enabled: useDrop ? false : input.enabled,
    matchers: [{ type: 'literal', field: 'to', value: input.sourceEmail.toLowerCase() }],
    actions: useDrop
      ? [{ type: 'drop' }]
      : [{ type: 'forward', value: [input.destinationEmail!.toLowerCase()] }],
  };
}

export function extractRuleSourceEmail(rule: CloudflareRoutingRule): string | null {
  const match = rule.matchers.find((m) => m.type === 'literal' && m.field === 'to' && m.value);
  return match?.value ? String(match.value).trim().toLowerCase() : null;
}

export function extractRuleForwardEmail(rule: CloudflareRoutingRule): string | null {
  const action = rule.actions.find((a) => a.type === 'forward' && Array.isArray(a.value) && a.value.length > 0);
  const first = action?.value?.[0];
  return first ? String(first).trim().toLowerCase() : null;
}

export function extractRuleActionType(rule: CloudflareRoutingRule): string {
  return String(rule.actions[0]?.type || 'drop').toLowerCase();
}

export function ruleMatchesSource(rule: CloudflareRoutingRule, sourceEmail: string): boolean {
  const normalized = sourceEmail.trim().toLowerCase();
  return rule.matchers.some(
    (m) => m.type === 'literal' && m.field === 'to' && String(m.value || '').trim().toLowerCase() === normalized,
  );
}

export function ruleTargetsDestination(rule: CloudflareRoutingRule, destinationEmail: string): boolean {
  const normalized = destinationEmail.trim().toLowerCase();
  return rule.actions.some(
    (a) =>
      a.type === 'forward' &&
      Array.isArray(a.value) &&
      a.value.some((v) => String(v || '').trim().toLowerCase() === normalized),
  );
}

/**
 * Creates a Cloudflare Email Routing REST v4 client backed by environment credentials.
 */
export function createCloudflareEmailClient({
  getConfig = getCloudflareEmailConfig,
  fetchImpl = fetch,
}: {
  getConfig?: () => CloudflareEmailEnvConfig;
  fetchImpl?: typeof fetch;
} = {}): CloudflareEmailClient {
  const missingConfig = (): string[] => {
    const cfg = getConfig();
    const missing: string[] = [];
    if (!cfg.apiToken) missing.push('CLOUDFLARE_API_TOKEN');
    if (!cfg.accountId) missing.push('CLOUDFLARE_ACCOUNT_ID');
    if (!cfg.zoneId) missing.push('CLOUDFLARE_ZONE_ID');
    return missing;
  };

  const requireConfig = (): CloudflareEmailEnvConfig => {
    const missing = missingConfig();
    if (missing.length) {
      throw new CloudflareApiError(
        `Cloudflare Email Routing is not configured (missing env: ${missing.join(', ')}).`,
        503,
      );
    }
    return getConfig();
  };

  async function request<T>(method: string, path: string, body?: unknown): Promise<CfEnvelope<T>> {
    const cfg = requireConfig();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(`${CF_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${cfg.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const json = (await response.json().catch(() => ({}))) as CfEnvelope<T>;
      if (!response.ok || json.success === false) {
        const codes = (json.errors ?? []).map((e) => Number(e.code || 0)).filter(Boolean);
        const detail = (json.errors ?? []).map((e) => e.message).filter(Boolean).join('; ');
        throw new CloudflareApiError(
          detail || `Cloudflare API request failed (${response.status})`,
          response.status,
          codes,
        );
      }
      return json;
    } catch (error) {
      if (error instanceof CloudflareApiError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new CloudflareApiError('Cloudflare API request timed out.', 504);
      }
      throw new CloudflareApiError(error instanceof Error ? error.message : 'Cloudflare API network failure', 502);
    } finally {
      clearTimeout(timer);
    }
  }

  async function paginate<T>(pathPrefix: string): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const separator = pathPrefix.includes('?') ? '&' : '?';
      const envelope = await request<T[]>('GET', `${pathPrefix}${separator}page=${page}&per_page=50`);
      const batch = Array.isArray(envelope.result) ? envelope.result : [];
      items.push(...batch);
      const totalPages = Number(envelope.result_info?.total_pages ?? 1);
      if (page >= totalPages || batch.length === 0) break;
    }
    return items;
  }

  const listDestinationAddresses = async (): Promise<CloudflareDestinationAddress[]> => {
    const cfg = requireConfig();
    const rows = await paginate<RawCfDestination>(`/accounts/${encodeURIComponent(cfg.accountId)}/email/routing/addresses`);
    return rows.map(normalizeDestination);
  };

  const findDestinationAddressByEmail = async (email: string): Promise<CloudflareDestinationAddress | null> => {
    const normalized = email.trim().toLowerCase();
    const rows = await listDestinationAddresses();
    return rows.find((item) => item.email === normalized) ?? null;
  };

  const getDestinationAddress = async (addressId: string): Promise<CloudflareDestinationAddress | null> => {
    const cfg = requireConfig();
    try {
      const res = await request<RawCfDestination>(
        'GET',
        `/accounts/${encodeURIComponent(cfg.accountId)}/email/routing/addresses/${encodeURIComponent(addressId)}`,
      );
      return res.result ? normalizeDestination(res.result) : null;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) return null;
      throw error;
    }
  };

  const createOrGetDestinationAddress = async (
    email: string,
  ): Promise<{ address: CloudflareDestinationAddress; created: boolean }> => {
    const cfg = requireConfig();
    const normalized = email.trim().toLowerCase();
    const existing = await findDestinationAddressByEmail(normalized);
    if (existing) return { address: existing, created: false };

    try {
      const res = await request<RawCfDestination>(
        'POST',
        `/accounts/${encodeURIComponent(cfg.accountId)}/email/routing/addresses`,
        { email: normalized },
      );
      if (!res.result) throw new CloudflareApiError('Cloudflare did not return the created destination address.');
      return { address: normalizeDestination(res.result), created: true };
    } catch (error) {
      // Handle race/duplicate address cleanly by re-reading the address list once.
      const fallback = await findDestinationAddressByEmail(normalized).catch(() => null);
      if (fallback) return { address: fallback, created: false };
      throw error;
    }
  };

  const deleteDestinationAddress = async (addressId: string): Promise<boolean> => {
    const cfg = requireConfig();
    try {
      await request<unknown>(
        'DELETE',
        `/accounts/${encodeURIComponent(cfg.accountId)}/email/routing/addresses/${encodeURIComponent(addressId)}`,
      );
      return true;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) return false;
      throw error;
    }
  };

  const listRoutingRules = async (): Promise<CloudflareRoutingRule[]> => {
    const cfg = requireConfig();
    const rows = await paginate<RawCfRule>(`/zones/${encodeURIComponent(cfg.zoneId)}/email/routing/rules`);
    return rows.map(normalizeRule);
  };

  const getRoutingRule = async (ruleId: string): Promise<CloudflareRoutingRule | null> => {
    const cfg = requireConfig();
    try {
      const res = await request<RawCfRule>(
        'GET',
        `/zones/${encodeURIComponent(cfg.zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
      );
      return res.result ? normalizeRule(res.result) : null;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) return null;
      throw error;
    }
  };

  const findRoutingRuleByEmail = async (sourceEmail: string): Promise<CloudflareRoutingRule | null> => {
    const rules = await listRoutingRules();
    return rules.find((rule) => ruleMatchesSource(rule, sourceEmail)) ?? null;
  };

  const createRoutingRule = async (input: CreateOrUpdateRuleInput): Promise<CloudflareRoutingRule> => {
    const cfg = requireConfig();
    const res = await request<RawCfRule>(
      'POST',
      `/zones/${encodeURIComponent(cfg.zoneId)}/email/routing/rules`,
      rulePayload(input),
    );
    if (!res.result) throw new CloudflareApiError('Cloudflare did not return the created routing rule.');
    return normalizeRule(res.result);
  };

  const updateRoutingRule = async (ruleId: string, input: CreateOrUpdateRuleInput): Promise<CloudflareRoutingRule> => {
    const cfg = requireConfig();
    const res = await request<RawCfRule>(
      'PUT',
      `/zones/${encodeURIComponent(cfg.zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
      rulePayload(input),
    );
    if (!res.result) throw new CloudflareApiError('Cloudflare did not return the updated routing rule.');
    return normalizeRule(res.result);
  };

  const deleteRoutingRule = async (ruleId: string): Promise<boolean> => {
    const cfg = requireConfig();
    try {
      await request<unknown>(
        'DELETE',
        `/zones/${encodeURIComponent(cfg.zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
      );
      return true;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 404) return false;
      throw error;
    }
  };

  return {
    missingConfig,
    isConfigured: () => missingConfig().length === 0,
    listDestinationAddresses,
    findDestinationAddressByEmail,
    getDestinationAddress,
    createOrGetDestinationAddress,
    deleteDestinationAddress,
    listRoutingRules,
    getRoutingRule,
    findRoutingRuleByEmail,
    createRoutingRule,
    updateRoutingRule,
    deleteRoutingRule,
  };
}
