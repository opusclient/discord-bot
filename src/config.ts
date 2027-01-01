import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CONFIG_PATH = path.resolve(process.env.CONFIG_PATH || './config.json');

export type NicknameRolePrefix = { roleId: string; prefix: string };

export type SelfRoleEntry = {
  roleId: string;
  label?: string;
  style?: 'Primary' | 'Secondary' | 'Success' | 'Danger';
};

const DEFAULT_GUILD_CONFIG = {
  prefix: '=',
  guildId: '',
  muteRoleId: '',
  muteRoleName: 'Muted',
  modRoleId: '',
  moderatorRoleIds: [] as string[],
  teamRoleIds: [] as string[],
  roleBranches: {
    staff: [] as string[],
    development: [] as string[],
    specialties: [] as string[],
    founder: '',
    manager: '',
    principal: '',
    developer: '',
  },
  seniorModeratorRoleIds: [] as string[],

  botControlRoleIds: [] as string[],
  modLogChannelId: '',
  auditLogChannelId: '',
  logChannels: { automodChannelId: '', blacklistChannelId: '', punishmentChannelId: '' },
  botRoleId: '',
  botRoleName: 'Opus System',
  botPermsRoleId: '',
  botPermsRoleName: 'Opus System Perms',
  botsRoleId: '',
  botsRoleName: 'Bots',
  verifiedRoleId: '',
  verifiedRoleName: 'Verified',
  unlinkedRoleId: '',
  linkedRoleId: '',
  serverManagedByOpusManager: true,
  overlay: { enabled: true, eventChannelId: '' },
  protectedRoleIds: [] as string[],
  supremeAuthorityRoleId: '',
  developmentAccessRoleId: '',
  staffManagementRoleId: '',
  developmentManagementRoleId: '',
  staffPingRoleId: '',
  osi: {
    trustedBotIds: [] as string[],
    exemptExecutorIds: [] as string[],
    windowSeconds: 15,
    thresholds: {
      channelDelete: 2,
      channelCreate: 4,
      roleDelete: 2,
      roleCreate: 4,
      memberBan: 2,
      memberKick: 3,
      memberPrune: 1,
      webhookCreate: 2,
      webhookDelete: 3,
      botAdd: 1,
      privilegeEscalation: 1,
      guildTamper: 1,
    },
    autoRecoverChannels: true,
    guardChannelPermissions: true,
    autoBanUnapprovedBots: true,
    enforceBuckets: [] as string[],
  },
  muteInternalCategoryIds: [] as string[],
  mutedBotCmdsChannelId: '',
  botStatusChannelId: '',
  serverStatsChannelId: '',
  serverStatsVoiceChannelId: '',
  tickets: {
    panelChannelId: '',
    staffRoleId: '',
    staffRoleIds: [] as string[],
    supportRoleId: '',
    supportTypeKeys: ['general', 'technical', 'bugs', 'account', 'purchases'],
    generalCategoryId: '',
    generalCategoryName: 'General Tickets',
    applicationCategoryId: '',
    applicationCategoryName: 'Staff Applications',
    logChannelId: '',
    archiveCategoryId: '',
    archiveCategoryName: 'Ticket Archive',
    typeCategoryIds: {} as Record<string, string>,
  },
  createVoice: { lobbyChannelId: '' },
  welcome: { channelId: '' },
  boosts: { channelId: '' },
  email: { logChannelId: '' },
  nicknames: { enabled: false, rolePrefixes: [] as NicknameRolePrefix[] },
  verify: { enabled: false, channelId: '', channelName: 'verify', gate: null as unknown },
  selfRoles: { channelId: '', channelName: 'self-role', roles: [] as SelfRoleEntry[] },
  botName: 'Opus System',
  developerCredit: '',
  doNotType: { channelId: '', action: 'alert', purgeMinutes: 30, rejoinUrl: '' },
  warnEscalation: { threshold: 0, duration: '1h' },
  roleSync: {
    sourceGuildId: '',
    peerGuildId: '',
    mode: 'one-way' as 'one-way' | 'bidirectional',
    primaryGuildId: '',
    roleMap: {} as Record<string, string>,
    grantVerifiedOnMatch: true,
    removeMissing: true,
    syncDefinitions: true,
    syncPositions: true,
    syncPermissions: false,
  },
  onboarding: {
    waitingChannelId: '',
    waitingChannelName: 'waiting-room',
    notifyRoleIds: [] as string[],
  },
  teamUpdates: {
    channelId: '',
  },
  webStatus: {
    channelId: '',
    targets: [] as Array<{ label: string; url: string }>,
  },
};

export type GuildConfig = typeof DEFAULT_GUILD_CONFIG;

type OsiConfigPatch = Partial<Omit<GuildConfig['osi'], 'thresholds'>> & {
  thresholds?: Partial<GuildConfig['osi']['thresholds']>;
};

export type GuildConfigPatch = Partial<
  Omit<
    GuildConfig,
    | 'logChannels'
    | 'tickets'
    | 'selfRoles'
    | 'verify'
    | 'email'
    | 'osi'
    | 'roleBranches'
    | 'doNotType'
    | 'warnEscalation'
    | 'createVoice'
    | 'welcome'
    | 'boosts'
    | 'nicknames'
    | 'overlay'
    | 'roleSync'
    | 'onboarding'
    | 'teamUpdates'
    | 'webStatus'
  >
> & {
  logChannels?: Partial<GuildConfig['logChannels']>;
  doNotType?: Partial<GuildConfig['doNotType']>;
  warnEscalation?: Partial<GuildConfig['warnEscalation']>;
  tickets?: Partial<GuildConfig['tickets']>;
  createVoice?: Partial<GuildConfig['createVoice']>;
  welcome?: Partial<GuildConfig['welcome']>;
  boosts?: Partial<GuildConfig['boosts']>;
  email?: Partial<GuildConfig['email']>;
  nicknames?: Partial<GuildConfig['nicknames']>;
  verify?: Partial<GuildConfig['verify']>;
  selfRoles?: Partial<GuildConfig['selfRoles']>;
  overlay?: Partial<GuildConfig['overlay']>;
  roleBranches?: Partial<GuildConfig['roleBranches']>;
  roleSync?: Partial<GuildConfig['roleSync']>;
  onboarding?: Partial<GuildConfig['onboarding']>;
  teamUpdates?: Partial<GuildConfig['teamUpdates']>;
  webStatus?: Partial<GuildConfig['webStatus']>;
  osi?: OsiConfigPatch;
};

const DEFAULT_FILE_CONFIG = {
  ...DEFAULT_GUILD_CONFIG,
  guilds: {} as Record<string, GuildConfigPatch>,
};

type FileConfig = typeof DEFAULT_FILE_CONFIG;
export type ConfigPatch = GuildConfigPatch & { guilds?: Record<string, GuildConfigPatch> };

function mergeGuildConfig(base: GuildConfig, raw?: GuildConfigPatch | null): GuildConfig {
  const src = raw ?? {};
  return {
    ...base,
    ...src,
    moderatorRoleIds: src.moderatorRoleIds ?? [...base.moderatorRoleIds],
    teamRoleIds: src.teamRoleIds ?? [...base.teamRoleIds],
    seniorModeratorRoleIds: src.seniorModeratorRoleIds ?? [...base.seniorModeratorRoleIds],
    botControlRoleIds: src.botControlRoleIds ?? [...base.botControlRoleIds],
    protectedRoleIds: src.protectedRoleIds ?? [...base.protectedRoleIds],
    muteInternalCategoryIds: src.muteInternalCategoryIds ?? [...base.muteInternalCategoryIds],
    logChannels: { ...base.logChannels, ...src.logChannels },
    doNotType: { ...base.doNotType, ...src.doNotType },
    warnEscalation: { ...base.warnEscalation, ...src.warnEscalation },
    tickets: {
      ...base.tickets,
      ...src.tickets,
      staffRoleIds: src.tickets?.staffRoleIds ?? [...base.tickets.staffRoleIds],
      supportTypeKeys: src.tickets?.supportTypeKeys ?? [...base.tickets.supportTypeKeys],
      typeCategoryIds: { ...base.tickets.typeCategoryIds, ...src.tickets?.typeCategoryIds },
    },
    createVoice: { ...base.createVoice, ...src.createVoice },
    welcome: { ...base.welcome, ...src.welcome },
    boosts: { ...base.boosts, ...src.boosts },
    email: { ...base.email, ...src.email },
    nicknames: {
      ...base.nicknames,
      ...src.nicknames,
      rolePrefixes: src.nicknames?.rolePrefixes ?? [...base.nicknames.rolePrefixes],
    },
    verify: { ...base.verify, ...src.verify },
    selfRoles: {
      ...base.selfRoles,
      ...src.selfRoles,
      roles: src.selfRoles?.roles ?? [...base.selfRoles.roles],
    },
    overlay: { ...base.overlay, ...src.overlay },
    roleBranches: {
      ...base.roleBranches,
      ...src.roleBranches,
      staff: src.roleBranches?.staff ?? [...base.roleBranches.staff],
      development: src.roleBranches?.development ?? [...base.roleBranches.development],
      specialties: src.roleBranches?.specialties ?? [...base.roleBranches.specialties],
    },
    roleSync: {
      ...base.roleSync,
      ...src.roleSync,
      roleMap: { ...base.roleSync.roleMap, ...src.roleSync?.roleMap },
    },
    onboarding: {
      ...base.onboarding,
      ...src.onboarding,
      notifyRoleIds: src.onboarding?.notifyRoleIds ?? [...base.onboarding.notifyRoleIds],
    },
    teamUpdates: { ...base.teamUpdates, ...src.teamUpdates },
    webStatus: {
      ...base.webStatus,
      ...src.webStatus,
      targets: src.webStatus?.targets ?? [...base.webStatus.targets],
    },
    osi: {
      ...base.osi,
      ...src.osi,
      trustedBotIds: src.osi?.trustedBotIds ?? [...base.osi.trustedBotIds],
      exemptExecutorIds: src.osi?.exemptExecutorIds ?? [...base.osi.exemptExecutorIds],
      enforceBuckets: src.osi?.enforceBuckets ?? [...base.osi.enforceBuckets],
      thresholds: { ...base.osi.thresholds, ...src.osi?.thresholds },
    },
  };
}

function loadFileConfig(): FileConfig {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Partial<FileConfig>;
    return {
      ...mergeGuildConfig(DEFAULT_GUILD_CONFIG, raw),
      guilds: raw.guilds ? { ...raw.guilds } : {},
    };
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      console.warn('[config] config.json not found, falling back to defaults. Copy config.example.json to config.json.');
      return { ...DEFAULT_FILE_CONFIG, guilds: {} };
    }
    throw new Error(`[config] Failed to parse ${CONFIG_PATH}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export const fileConfig = loadFileConfig();

export const config = {
  token: process.env.DISCORD_TOKEN?.trim() || '',
  clientId: process.env.CLIENT_ID?.trim() || '',
  dbPath: process.env.DB_PATH?.trim() || './data/bot.sqlite',
  configPath: CONFIG_PATH,
  ...fileConfig,
};

export function configuredGuildIds(): string[] {
  return [...new Set([
    config.guildId,
    ...Object.keys(config.guilds ?? {}),
  ].filter((id) => /^\d{17,20}$/.test(String(id ?? ''))))];
}

export function isConfiguredGuildId(guildId: string | null | undefined): boolean {
  if (!guildId) return false;
  return configuredGuildIds().includes(guildId);
}

export function getGuildConfig(guildId?: string | null): GuildConfig {
  if (!guildId || guildId === config.guildId) return config;
  const override = config.guilds?.[guildId];
  if (!override) return DEFAULT_GUILD_CONFIG;
  return mergeGuildConfig(
    {
      ...DEFAULT_GUILD_CONFIG,
      prefix: config.prefix,
      botName: config.botName,
      developerCredit: config.developerCredit,
      guildId,
    },
    override,
  );
}

export function hasSupremeAuthority(member: { roles?: { cache?: { has(id: string): boolean } } | string[]; guild?: { id?: string } } | null | undefined, guildId?: string | null): boolean {
  const id = guildId ?? member?.guild?.id;
  if (!id || !isConfiguredGuildId(id) || (member?.guild?.id && member.guild.id !== id)) return false;
  const roleId = getGuildConfig(id).supremeAuthorityRoleId;
  if (!roleId || !member) return false;
  const roles = member.roles;
  return Array.isArray(roles) ? roles.includes(roleId) : Boolean(roles?.cache?.has(roleId));
}

function applyPatchToObject(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const existing = target[key];
      const original = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
      target[key] = { ...(original as Record<string, unknown>), ...(value as Record<string, unknown>) };
    } else {
      target[key] = value;
    }
  }
}

// Persist a patch (top-level or nested one level) back to config.json.
export function updateFileConfig(patch: ConfigPatch, targetGuildId?: string | null): void {
  if (targetGuildId && targetGuildId !== config.guildId) {
    config.guilds ??= {};
    const bucket = (config.guilds[targetGuildId] ??= {}) as Record<string, unknown>;
    applyPatchToObject(bucket, patch as Record<string, unknown>);
  } else {
    applyPatchToObject(config as unknown as Record<string, unknown>, patch as Record<string, unknown>);
  }
  const { token, clientId, dbPath, configPath, ...fileOnly } = config;
  writeFileSync(CONFIG_PATH, `${JSON.stringify(fileOnly, null, 2)}\n`);
}

export type CloudflareEmailEnvConfig = {
  apiToken: string;
  accountId: string;
  zoneId: string;
  domain: string;
};

/**
 * Reads Cloudflare Email Routing credentials directly from environment variables
 * so API secrets are never attached to file-backed config objects or written to disk.
 */
export function getCloudflareEmailConfig(): CloudflareEmailEnvConfig {
  return {
    apiToken: process.env.CLOUDFLARE_API_TOKEN?.trim() || '',
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || '',
    zoneId: process.env.CLOUDFLARE_ZONE_ID?.trim() || '',
    domain: (process.env.CLOUDFLARE_EMAIL_DOMAIN?.trim() || 'opusclient.com').toLowerCase(),
  };
}

export function assertConfig({ requireGuild = false }: { requireGuild?: boolean } = {}): void {
  const missing: string[] = [];
  if (!config.token) missing.push('DISCORD_TOKEN (in .env)');
  if (!config.clientId) missing.push('CLIENT_ID (in .env)');
  if (requireGuild && !/^\d{17,20}$/.test(String(config.guildId))) {
    missing.push('guildId (in config.json)');
  }
  if (missing.length) {
    throw new Error(`Missing configuration: ${missing.join(', ')}.`);
  }
}
