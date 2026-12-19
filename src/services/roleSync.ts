import { AuditLogEvent, PermissionsBitField, escapeMarkdown } from 'discord.js';
import type { ChatInputCommandInteraction, Client, Collection, Guild, GuildMember, Role } from 'discord.js';
import { config, configuredGuildIds, getGuildConfig, isConfiguredGuildId } from '../config.js';
import type { GuildConfig } from '../config.js';
import { COLORS } from '../constants.js';
import { getRoleSyncState, listRoleSyncStates, upsertRoleSyncState } from '../db.js';
import { baseEmbed, buildV2Payload, errorPayload, quoteLine, truncate, withVisibility } from '../utils/embeds.js';
import { isAdministrator, isBotController } from '../utils/permissions.js';
import { visibilityFlags } from '../utils/visibility.js';
import { sendModLog } from './log.js';
import { resolveWaitingRoomNoticeIfReady } from './onboarding.js';
import { beginInternalRoleOp, isInternalRoleOp } from './osiCore.js';
import { isMemberUnderAuthorityReview, saveRoleSnapshot, withAuthorizedRoleMutation } from './roleIntegrity.js';
import { isManagerPlus } from './teamManagement.js';
import { announceTeamUpdate, extractPersonnelRoleIds } from './teamUpdates.js';
import type { TeamUpdateMode } from './teamUpdates.js';

export type RoleSyncPlan = {
  desiredSyncedIds: string[];
  managedTargetIds: string[];
  toAdd: string[];
  toRemove: string[];
};

export type RoleSyncMemberResult = {
  userId: string;
  targetGuildId: string;
  sourceGuildId: string;
  status: 'updated' | 'unchanged' | 'blocked' | 'not-in-target' | 'source-unavailable' | 'authority-review' | 'ignored' | 'error';
  added: string[];
  removed: string[];
  blockedHierarchy: string[];
  missingRoles: string[];
  error?: string;
};

export type RoleSyncBatchResult = {
  targetGuildId: string;
  sourceGuildId: string;
  mode?: 'one-way' | 'bidirectional';
  scanned: number;
  updated: number;
  unchanged: number;
  blocked: number;
  failed: number;
  results: RoleSyncMemberResult[];
};

export type RoleSyncDirection = 'auto' | 'hq_to_main' | 'main_to_hq';
export type RoleSyncScope = 'all' | 'members' | 'definitions' | 'order';

export type RoleOrderChange = {
  roleId: string;
  name: string;
  from: number;
  to: number;
};

export type RoleOrderSyncResult = {
  sourceGuildId: string;
  targetGuildId: string;
  status: 'updated' | 'unchanged' | 'blocked' | 'ignored' | 'error';
  changes: RoleOrderChange[];
  blocked: string[];
  missing: string[];
  verified?: boolean;
  error?: string;
};

export type RoleDefinitionChange = {
  roleId: string;
  name: string;
  fields: string[];
};

export type RolePermissionDiff = {
  roleId: string;
  name: string;
  sourcePermissions: string;
  targetPermissions: string;
};

export type RoleDefinitionSyncResult = {
  sourceGuildId: string;
  targetGuildId: string;
  status: 'updated' | 'unchanged' | 'blocked' | 'ignored' | 'error';
  changes: RoleDefinitionChange[];
  permissionDiffs: RolePermissionDiff[];
  blocked: string[];
  missing: string[];
  error?: string;
};

export type RoleStructureSyncResult = {
  sourceGuildId: string;
  targetGuildId: string;
  definitions: RoleDefinitionSyncResult | null;
  order: RoleOrderSyncResult | null;
};

export type RoleColorTriple = {
  primaryColor: number;
  secondaryColor: number | null;
  tertiaryColor: number | null;
};

export type RoleLikeForSync = {
  id: string;
  name: string;
  position: number;
  managed?: boolean;
  hoist?: boolean;
  mentionable?: boolean;
  color?: number;
  colors?: {
    primaryColor?: number;
    secondaryColor?: number | null;
    tertiaryColor?: number | null;
  } | null;
  permissions?: { bitfield?: bigint | number | string } | null;
};

type CanonicalRoleEntry = {
  key: string;
  lowRoleId: string;
  highRoleId: string;
};

type BidirectionalPair = {
  pairKey: string;
  lowGuildId: string;
  highGuildId: string;
  primaryGuildId: string;
  entries: CanonicalRoleEntry[];
};

const ECHO_SUPPRESS_TTL_MS = 15_000;
const ROLE_DEF_DEBOUNCE_MS = 800;
const ROLE_ORDER_DEBOUNCE_MS = 1_500;
const ROLE_SYNC_MONITOR_INTERVAL_MS = 15 * 60_000;
const syncLocks = new Map<string, Promise<unknown>>();
const recentSyncWrites = new Map<string, { keysJson: string; expiresAt: number }>();
const recentRoleDefWrites = new Map<string, { signature: string; expiresAt: number }>();
const recentRoleOrderWrites = new Map<string, { expiresAt: number }>();
const pendingRoleDefTimers = new Map<string, NodeJS.Timeout>();
const pendingRoleOrderTimers = new Map<string, NodeJS.Timeout>();
let roleSyncMonitorInterval: NodeJS.Timeout | null = null;
let roleSyncMonitorRunning = false;

function withSyncLock<T>(lockScopeId: string, userId: string, task: () => Promise<T>): Promise<T> {
  const key = `${lockScopeId}:${userId}`;
  const previous = syncLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  syncLocks.set(key, next);
  return next.finally(() => {
    if (syncLocks.get(key) === next) syncLocks.delete(key);
  });
}

function makePairKey(guildA: string, guildB: string): string {
  return [guildA, guildB].sort().join(':');
}

function peerGuildIdOf(cfg: GuildConfig): string {
  return cfg.roleSync?.peerGuildId || cfg.roleSync?.sourceGuildId || '';
}

function hasRoleSyncConfig(cfg: GuildConfig): boolean {
  const peer = peerGuildIdOf(cfg);
  return Boolean(
    peer &&
      peer !== cfg.guildId &&
      Object.keys(cfg.roleSync?.roleMap ?? {}).length > 0,
  );
}

function isBidirectionalPairConfig(guildAId: string, guildBId: string): boolean {
  if (!guildAId || !guildBId || guildAId === guildBId) return false;
  const cfgA = getGuildConfig(guildAId);
  const cfgB = getGuildConfig(guildBId);
  const peerA = peerGuildIdOf(cfgA);
  const peerB = peerGuildIdOf(cfgB);
  if (peerA !== guildBId || peerB !== guildAId) return false;
  return cfgA.roleSync?.mode === 'bidirectional' || cfgB.roleSync?.mode === 'bidirectional';
}

function buildCanonicalEntries(guildAId: string, guildBId: string): CanonicalRoleEntry[] {
  const [lowGuildId, highGuildId] = [guildAId, guildBId].sort();
  const lowCfg = getGuildConfig(lowGuildId);
  const highCfg = getGuildConfig(highGuildId);

  const pairMap = new Map<string, CanonicalRoleEntry>();
  // In lowCfg.roleMap: keys are peer (highGuild) role IDs, values are local (lowGuild) role IDs.
  for (const [highRoleId, lowRoleId] of Object.entries(lowCfg.roleSync?.roleMap ?? {})) {
    if (!/^\d{17,20}$/.test(lowRoleId) || !/^\d{17,20}$/.test(highRoleId)) continue;
    const key = `${lowRoleId}:${highRoleId}`;
    pairMap.set(key, { key, lowRoleId, highRoleId });
  }
  // In highCfg.roleMap: keys are peer (lowGuild) role IDs, values are local (highGuild) role IDs.
  for (const [lowRoleId, highRoleId] of Object.entries(highCfg.roleSync?.roleMap ?? {})) {
    if (!/^\d{17,20}$/.test(lowRoleId) || !/^\d{17,20}$/.test(highRoleId)) continue;
    const key = `${lowRoleId}:${highRoleId}`;
    pairMap.set(key, { key, lowRoleId, highRoleId });
  }
  return [...pairMap.values()];
}

export function getBidirectionalPairs(guildId?: string | null): BidirectionalPair[] {
  const seen = new Set<string>();
  const pairs: BidirectionalPair[] = [];
  for (const id of configuredGuildIds()) {
    const cfg = getGuildConfig(id);
    if (!hasRoleSyncConfig(cfg)) continue;
    const peerId = peerGuildIdOf(cfg);
    if (!isBidirectionalPairConfig(id, peerId)) continue;
    if (guildId && guildId !== id && guildId !== peerId) continue;

    const pairKey = makePairKey(id, peerId);
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);

    const [lowGuildId, highGuildId] = [id, peerId].sort();
    const lowCfg = getGuildConfig(lowGuildId);
    const highCfg = getGuildConfig(highGuildId);
    const primaryGuildId =
      lowCfg.roleSync?.primaryGuildId ||
      highCfg.roleSync?.primaryGuildId ||
      config.guildId ||
      lowGuildId;

    pairs.push({
      pairKey,
      lowGuildId,
      highGuildId,
      primaryGuildId:
        primaryGuildId === lowGuildId || primaryGuildId === highGuildId ? primaryGuildId : lowGuildId,
      entries: buildCanonicalEntries(lowGuildId, highGuildId),
    });
  }
  return pairs;
}

function buildPositionPairs(guildAId: string, guildBId: string): CanonicalRoleEntry[] {
  const [lowGuildId, highGuildId] = [guildAId, guildBId].sort();
  const entries = buildCanonicalEntries(lowGuildId, highGuildId);
  const lowCfg = getGuildConfig(lowGuildId);
  const highCfg = getGuildConfig(highGuildId);
  if (
    /^\d{17,20}$/.test(lowCfg.muteRoleId) &&
    /^\d{17,20}$/.test(highCfg.muteRoleId) &&
    !entries.some((e) => e.lowRoleId === lowCfg.muteRoleId || e.highRoleId === highCfg.muteRoleId)
  ) {
    entries.push({
      key: `${lowCfg.muteRoleId}:${highCfg.muteRoleId}`,
      lowRoleId: lowCfg.muteRoleId,
      highRoleId: highCfg.muteRoleId,
    });
  }
  return entries;
}

function resolveForceWinner(
  direction: RoleSyncDirection,
  guildAId: string,
  guildBId: string,
  pair: BidirectionalPair,
): 'A' | 'B' | null {
  if (direction === 'auto') return null;
  const mainId = configuredGuildIds().includes(config.guildId) ? config.guildId : pair.primaryGuildId;
  if (direction === 'main_to_hq') {
    if (guildAId === mainId) return 'A';
    if (guildBId === mainId) return 'B';
    return pair.primaryGuildId === guildAId ? 'A' : 'B';
  }
  if (direction === 'hq_to_main') {
    if (guildAId === mainId) return 'B';
    if (guildBId === mainId) return 'A';
    return pair.primaryGuildId === guildAId ? 'B' : 'A';
  }
  return null;
}

function roleColorsOf(role: RoleLikeForSync): RoleColorTriple {
  const primaryColor = Number(role.colors?.primaryColor ?? role.color ?? 0);
  const secondaryColor = role.colors?.secondaryColor === undefined ? null : role.colors.secondaryColor;
  const tertiaryColor = role.colors?.tertiaryColor === undefined ? null : role.colors.tertiaryColor;
  return {
    primaryColor: Number.isFinite(primaryColor) ? primaryColor : 0,
    secondaryColor: secondaryColor === null ? null : Number(secondaryColor),
    tertiaryColor: tertiaryColor === null ? null : Number(tertiaryColor),
  };
}

function rolePermBitfieldOf(role: RoleLikeForSync): string {
  const raw = role.permissions?.bitfield;
  if (raw === undefined || raw === null) return '0';
  return BigInt(raw).toString();
}

function guildSupportsEnhancedColors(guild: { features?: readonly string[] | null }): boolean {
  return Boolean(guild.features?.includes?.('ENHANCED_ROLE_COLORS'));
}

function roleDefSignature(
  role: RoleLikeForSync,
  { includeEnhancedColors = true, includePermissions = false }: { includeEnhancedColors?: boolean; includePermissions?: boolean } = {},
): string {
  const colors = roleColorsOf(role);
  return JSON.stringify({
    name: role.name,
    primaryColor: colors.primaryColor,
    secondaryColor: includeEnhancedColors ? colors.secondaryColor : null,
    tertiaryColor: includeEnhancedColors ? colors.tertiaryColor : null,
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    ...(includePermissions ? { permissions: rolePermBitfieldOf(role) } : {}),
  });
}

function markRecentRoleDefWrite(guildId: string, roleId: string, signature: string): void {
  recentRoleDefWrites.set(`${guildId}:${roleId}`, {
    signature,
    expiresAt: Date.now() + ECHO_SUPPRESS_TTL_MS,
  });
}

function consumeRecentRoleDefWrite(guildId: string, roleId: string, signature: string): boolean {
  const key = `${guildId}:${roleId}`;
  const entry = recentRoleDefWrites.get(key);
  if (!entry) return false;
  if (entry.expiresAt < Date.now()) {
    recentRoleDefWrites.delete(key);
    return false;
  }
  if (entry.signature === signature) {
    recentRoleDefWrites.delete(key);
    return true;
  }
  return false;
}

function markRecentRoleOrderWrite(guildId: string): void {
  recentRoleOrderWrites.set(guildId, { expiresAt: Date.now() + ECHO_SUPPRESS_TTL_MS });
}

function isRecentRoleOrderWrite(guildId: string): boolean {
  const entry = recentRoleOrderWrites.get(guildId);
  if (!entry) return false;
  if (entry.expiresAt < Date.now()) {
    recentRoleOrderWrites.delete(guildId);
    return false;
  }
  return true;
}

function trySaveRoleSnapshot(role: Role): void {
  if (!role?.guild?.id || !role.permissions || typeof role.permissions.bitfield === 'undefined') return;
  try {
    saveRoleSnapshot(role);
  } catch {
    // Minimal mocks or uninitialized DB tables may not store role snapshots.
  }
}

export function computeRoleDefinitionDiff(
  sourceRole: RoleLikeForSync,
  targetRole: RoleLikeForSync,
  {
    sourceSupportsEnhancedColors = false,
    targetSupportsEnhancedColors = false,
    syncPermissions = false,
  }: { sourceSupportsEnhancedColors?: boolean; targetSupportsEnhancedColors?: boolean; syncPermissions?: boolean } = {},
): {
  patch: {
    name?: string;
    colors?: RoleColorTriple;
    hoist?: boolean;
    mentionable?: boolean;
    permissions?: bigint;
  };
  fields: string[];
  permissionDiff: RolePermissionDiff | null;
} {
  const patch: {
    name?: string;
    colors?: RoleColorTriple;
    hoist?: boolean;
    mentionable?: boolean;
    permissions?: bigint;
  } = {};
  const fields: string[] = [];

  if (sourceRole.name !== targetRole.name) {
    patch.name = sourceRole.name;
    fields.push('name');
  }

  const srcColors = roleColorsOf(sourceRole);
  const dstColors = roleColorsOf(targetRole);
  const desiredColors: RoleColorTriple = targetSupportsEnhancedColors
    ? sourceSupportsEnhancedColors
      ? srcColors
      // Never wipe gradient/holographic styles on an enhanced guild when syncing from a non-boosted guild.
      : {
          primaryColor: srcColors.primaryColor,
          secondaryColor: srcColors.primaryColor !== dstColors.primaryColor ? null : dstColors.secondaryColor,
          tertiaryColor: srcColors.primaryColor !== dstColors.primaryColor ? null : dstColors.tertiaryColor,
        }
    : { primaryColor: srcColors.primaryColor, secondaryColor: null, tertiaryColor: null };
  if (
    desiredColors.primaryColor !== dstColors.primaryColor ||
    desiredColors.secondaryColor !== dstColors.secondaryColor ||
    desiredColors.tertiaryColor !== dstColors.tertiaryColor
  ) {
    patch.colors = desiredColors;
    fields.push('colors');
  }

  if (sourceRole.hoist !== undefined && Boolean(sourceRole.hoist) !== Boolean(targetRole.hoist)) {
    patch.hoist = Boolean(sourceRole.hoist);
    fields.push('hoist');
  }

  if (sourceRole.mentionable !== undefined && Boolean(sourceRole.mentionable) !== Boolean(targetRole.mentionable)) {
    patch.mentionable = Boolean(sourceRole.mentionable);
    fields.push('mentionable');
  }

  const srcPerms = rolePermBitfieldOf(sourceRole);
  const dstPerms = rolePermBitfieldOf(targetRole);
  const permissionDiff: RolePermissionDiff | null = srcPerms !== dstPerms
    ? {
        roleId: targetRole.id,
        name: targetRole.name,
        sourcePermissions: srcPerms,
        targetPermissions: dstPerms,
      }
    : null;
  if (syncPermissions && permissionDiff) {
    patch.permissions = BigInt(srcPerms);
    fields.push('permissions');
  }

  return { patch, fields, permissionDiff };
}

/**
 * Computes a slot-preserving role position plan for targetGuild matching sourceGuild's
 * relative order across shared mapped roles. Guild-local roles, managed roles, @everyone,
 * and roles at or above the bot's highest role remain locked in their existing slots.
 */
export function computeRolePositionPlan({
  sourceRoles,
  targetRoles,
  pairs,
  sourceGuildId,
  targetGuildId,
  targetBotHighestPos,
}: {
  sourceRoles: ReadonlyMap<string, RoleLikeForSync>;
  targetRoles: ReadonlyMap<string, RoleLikeForSync>;
  pairs: CanonicalRoleEntry[];
  sourceGuildId: string;
  targetGuildId: string;
  targetBotHighestPos: number;
}): {
  changes: RoleOrderChange[];
  fullAssignments: Array<{ role: string; position: number }>;
  blocked: string[];
  missing: string[];
} {
  const sourceIsLow = sourceGuildId < targetGuildId;
  const blocked: string[] = [];
  const missing: string[] = [];
  const movable: Array<{ src: RoleLikeForSync; dst: RoleLikeForSync }> = [];

  for (const entry of pairs) {
    const srcId = sourceIsLow ? entry.lowRoleId : entry.highRoleId;
    const dstId = sourceIsLow ? entry.highRoleId : entry.lowRoleId;
    const src = sourceRoles.get(srcId);
    const dst = targetRoles.get(dstId);
    if (!src || !dst || src.id === sourceGuildId || dst.id === targetGuildId) {
      if (!src || !dst) missing.push(dstId);
      continue;
    }
    if (dst.managed) {
      blocked.push(dst.id);
      continue;
    }
    if (targetBotHighestPos > 0 && dst.position >= targetBotHighestPos) {
      blocked.push(dst.id);
      continue;
    }
    movable.push({ src, dst });
  }

  if (movable.length <= 1) {
    return { changes: [], fullAssignments: [], blocked, missing };
  }

  const targetSlots = movable
    .map((item) => item.dst)
    .sort((a, b) => b.position - a.position || a.id.localeCompare(b.id))
    .map((role) => role.position);

  const desiredOrder = [...movable].sort(
    (a, b) => b.src.position - a.src.position || a.src.id.localeCompare(b.src.id),
  );

  const fullAssignments: Array<{ role: string; position: number }> = [];
  const changes: RoleOrderChange[] = [];

  for (let i = 0; i < desiredOrder.length; i++) {
    const role = desiredOrder[i].dst;
    const nextPos = targetSlots[i];
    fullAssignments.push({ role: role.id, position: nextPos });
    if (role.position !== nextPos) {
      changes.push({
        roleId: role.id,
        name: role.name,
        from: role.position,
        to: nextPos,
      });
    }
  }

  return { changes, fullAssignments, blocked, missing };
}

async function fetchGuildRolesMap(guild: Guild): Promise<Collection<string, Role>> {
  if (typeof guild.roles?.fetch === 'function') {
    const fetched = await guild.roles.fetch().catch(() => null);
    if (fetched && typeof fetched.get === 'function') return fetched;
  }
  return guild.roles.cache;
}

async function fetchAuditRoleUpdateTimestamps(
  guild: Guild,
  managedRoleIds: Set<string>,
): Promise<Map<string, number>> {
  const latestByRole = new Map<string, number>();
  if (typeof guild.fetchAuditLogs !== 'function') return latestByRole;
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.RoleUpdate, limit: 100 });
    const botId = guild.client?.user?.id ?? null;
    for (const entry of logs.entries.values()) {
      const targetId = entry.targetId;
      if (!targetId || !managedRoleIds.has(targetId)) continue;
      if (botId && entry.executorId === botId) continue;
      const prev = latestByRole.get(targetId) ?? 0;
      if (entry.createdTimestamp > prev) {
        latestByRole.set(targetId, entry.createdTimestamp);
      }
    }
  } catch {
    // Audit log permissions may be unavailable in restricted guilds or mocks.
  }
  return latestByRole;
}

export async function syncRoleDefinitionsBetweenGuilds(
  sourceGuild: Guild,
  targetGuild: Guild,
  {
    actorId = null,
    reason = 'Cross-guild role definition sync',
    dryRun = false,
    logChange = true,
    syncPermissions,
  }: {
    actorId?: string | null;
    reason?: string;
    dryRun?: boolean;
    logChange?: boolean;
    syncPermissions?: boolean;
  } = {},
): Promise<RoleDefinitionSyncResult> {
  const base: RoleDefinitionSyncResult = {
    sourceGuildId: sourceGuild.id,
    targetGuildId: targetGuild.id,
    status: 'ignored',
    changes: [],
    permissionDiffs: [],
    blocked: [],
    missing: [],
  };
  if (!sourceGuild || !targetGuild || sourceGuild.id === targetGuild.id) return base;
  const targetCfg = getGuildConfig(targetGuild.id);
  const sourceCfg = getGuildConfig(sourceGuild.id);
  if (targetCfg.roleSync?.syncDefinitions === false || sourceCfg.roleSync?.syncDefinitions === false) return base;

  const entries = buildCanonicalEntries(sourceGuild.id, targetGuild.id);
  if (!entries.length) return base;

  const pairKey = makePairKey(sourceGuild.id, targetGuild.id);
  return withSyncLock(`role-def:${pairKey}`, 'defs', async () => {
    const [sourceRoles, targetRoles] = await Promise.all([
      fetchGuildRolesMap(sourceGuild),
      fetchGuildRolesMap(targetGuild),
    ]);
    const me = targetGuild.members.me ?? (await targetGuild.members.fetchMe().catch(() => null));
    const canManageRoles = Boolean(me?.permissions?.has?.(PermissionsBitField.Flags.ManageRoles));
    const botHighestPos = me?.roles?.highest?.position ?? 0;
    const sourceIsLow = sourceGuild.id < targetGuild.id;
    const enhancedSrc = guildSupportsEnhancedColors(sourceGuild);
    const enhanced = guildSupportsEnhancedColors(targetGuild);
    const applyPerms = syncPermissions ?? Boolean(targetCfg.roleSync?.syncPermissions === true);

    const changes: RoleDefinitionChange[] = [];
    const permissionDiffs: RolePermissionDiff[] = [];
    const blocked: string[] = [];
    const missing: string[] = [];
    let failedError: string | undefined;

    for (const entry of entries) {
      const srcId = sourceIsLow ? entry.lowRoleId : entry.highRoleId;
      const dstId = sourceIsLow ? entry.highRoleId : entry.lowRoleId;
      const src = sourceRoles.get(srcId);
      const dst = targetRoles.get(dstId);
      if (!src || !dst) {
        missing.push(dstId);
        continue;
      }
      if (dst.managed || dst.id === targetGuild.id) {
        blocked.push(dst.id);
        continue;
      }
      const { patch, fields, permissionDiff } = computeRoleDefinitionDiff(src, dst, {
        sourceSupportsEnhancedColors: enhancedSrc,
        targetSupportsEnhancedColors: enhanced,
        syncPermissions: applyPerms,
      });
      if (permissionDiff && !applyPerms) permissionDiffs.push(permissionDiff);
      if (!fields.length) continue;
      if (!canManageRoles || (botHighestPos > 0 && dst.position >= botHighestPos)) {
        blocked.push(dst.id);
        continue;
      }
      if (!dryRun) {
        const sig = roleDefSignature(src, { includeEnhancedColors: enhanced, includePermissions: applyPerms });
        markRecentRoleDefWrite(targetGuild.id, dst.id, sig);
        const release = beginInternalRoleOp(dst.id);
        try {
          const updated = await dst.edit({
            ...patch,
            reason: truncate(`${reason} (from ${sourceGuild.id})`, 480),
          });
          trySaveRoleSnapshot(updated ?? dst);
        } catch (err) {
          recentRoleDefWrites.delete(`${targetGuild.id}:${dst.id}`);
          failedError = err instanceof Error ? err.message : String(err);
          continue;
        } finally {
          release();
        }
      }
      changes.push({ roleId: dst.id, name: src.name, fields });
    }

    if (!dryRun && logChange && changes.length > 0) {
      const lines = changes.map((c) => `• <@&${c.roleId}> (\`${escapeMarkdown(c.name)}\`): ${c.fields.join(', ')}`);
      await sendModLog(
        targetGuild,
        baseEmbed(COLORS.info)
          .setTitle('Role Definitions Synced')
          .setDescription([
            `**Source Guild:** ${escapeMarkdown(sourceGuild.name)} (\`${sourceGuild.id}\`)`,
            `**Triggered by:** ${actorId ? `<@${actorId}>` : 'Automatic Role Sync'}`,
            ...lines.slice(0, 20),
          ].join('\n'))
          .setTimestamp(Date.now()),
      ).catch(() => null);
    }

    const status = changes.length > 0
      ? 'updated'
      : failedError
        ? 'error'
        : blocked.length > 0 && missing.length === 0
          ? 'blocked'
          : 'unchanged';

    return {
      sourceGuildId: sourceGuild.id,
      targetGuildId: targetGuild.id,
      status,
      changes,
      permissionDiffs,
      blocked,
      missing,
      ...(failedError ? { error: failedError } : {}),
    };
  });
}

export async function syncRolePositionsBetweenGuilds(
  sourceGuild: Guild,
  targetGuild: Guild,
  {
    actorId = null,
    reason = 'Cross-guild role order sync',
    dryRun = false,
    logChange = true,
  }: {
    actorId?: string | null;
    reason?: string;
    dryRun?: boolean;
    logChange?: boolean;
  } = {},
): Promise<RoleOrderSyncResult> {
  const base: RoleOrderSyncResult = {
    sourceGuildId: sourceGuild.id,
    targetGuildId: targetGuild.id,
    status: 'ignored',
    changes: [],
    blocked: [],
    missing: [],
  };
  if (!sourceGuild || !targetGuild || sourceGuild.id === targetGuild.id) return base;
  const targetCfg = getGuildConfig(targetGuild.id);
  const sourceCfg = getGuildConfig(sourceGuild.id);
  if (targetCfg.roleSync?.syncPositions === false || sourceCfg.roleSync?.syncPositions === false) return base;

  const pairs = buildPositionPairs(sourceGuild.id, targetGuild.id);
  if (!pairs.length) return base;

  const pairKey = makePairKey(sourceGuild.id, targetGuild.id);
  return withSyncLock(`role-order:${pairKey}`, 'order', async () => {
    const [sourceRoles, targetRoles] = await Promise.all([
      fetchGuildRolesMap(sourceGuild),
      fetchGuildRolesMap(targetGuild),
    ]);
    const me = targetGuild.members.me ?? (await targetGuild.members.fetchMe().catch(() => null));
    const canManageRoles = Boolean(me?.permissions?.has?.(PermissionsBitField.Flags.ManageRoles));
    const botHighestPos = me?.roles?.highest?.position ?? 0;

    const plan = computeRolePositionPlan({
      sourceRoles,
      targetRoles,
      pairs,
      sourceGuildId: sourceGuild.id,
      targetGuildId: targetGuild.id,
      targetBotHighestPos: botHighestPos,
    });

    if (!plan.changes.length) {
      return {
        sourceGuildId: sourceGuild.id,
        targetGuildId: targetGuild.id,
        status: 'unchanged',
        changes: [],
        blocked: plan.blocked,
        missing: plan.missing,
        verified: true,
      };
    }

    if (!canManageRoles) {
      return {
        sourceGuildId: sourceGuild.id,
        targetGuildId: targetGuild.id,
        status: 'blocked',
        changes: [],
        blocked: plan.changes.map((c) => c.roleId),
        missing: plan.missing,
        error: 'Bot is missing Manage Roles in target guild.',
      };
    }

    let verified = true;
    if (!dryRun) {
      markRecentRoleOrderWrite(targetGuild.id);
      const releases = plan.fullAssignments.map((item) => beginInternalRoleOp(item.role));
      try {
        await targetGuild.roles.setPositions(plan.fullAssignments);
        const refreshed = await fetchGuildRolesMap(targetGuild);
        const postPlan = computeRolePositionPlan({
          sourceRoles,
          targetRoles: refreshed,
          pairs,
          sourceGuildId: sourceGuild.id,
          targetGuildId: targetGuild.id,
          targetBotHighestPos: botHighestPos,
        });
        verified = postPlan.changes.length === 0;
        for (const item of plan.fullAssignments) {
          const updatedRole = refreshed.get(item.role);
          if (updatedRole) trySaveRoleSnapshot(updatedRole);
        }
      } catch (err) {
        recentRoleOrderWrites.delete(targetGuild.id);
        return {
          sourceGuildId: sourceGuild.id,
          targetGuildId: targetGuild.id,
          status: 'error',
          changes: [],
          blocked: plan.blocked,
          missing: plan.missing,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        for (const release of releases) release();
      }

      if (logChange) {
        const preview = plan.changes
          .slice(0, 20)
          .map((c) => `• <@&${c.roleId}> (\`${escapeMarkdown(c.name)}\`): \`${c.from}\` → \`${c.to}\``);
        await sendModLog(
          targetGuild,
          baseEmbed(COLORS.info)
            .setTitle('Role Order Synced')
            .setDescription([
              `**Source Guild:** ${escapeMarkdown(sourceGuild.name)} (\`${sourceGuild.id}\`)`,
              `**Triggered by:** ${actorId ? `<@${actorId}>` : 'Automatic Role Order Sync'}`,
              `**Verified:** ${verified ? 'Yes' : 'Partial'}`,
              ...preview,
              ...(plan.changes.length > 20 ? [`…and ${plan.changes.length - 20} more`] : []),
            ].join('\n'))
            .setTimestamp(Date.now()),
        ).catch(() => null);
      }
    }

    return {
      sourceGuildId: sourceGuild.id,
      targetGuildId: targetGuild.id,
      status: 'updated',
      changes: plan.changes,
      blocked: plan.blocked,
      missing: plan.missing,
      verified,
    };
  });
}

export async function syncBidirectionalRoleStructure(
  guildA: Guild,
  guildB: Guild,
  {
    direction = 'auto',
    actorId = null,
    reason = 'Cross-guild role structure sync',
    dryRun = false,
    logChange = true,
    syncDefs = true,
    syncOrder = true,
  }: {
    direction?: RoleSyncDirection;
    actorId?: string | null;
    reason?: string;
    dryRun?: boolean;
    logChange?: boolean;
    syncDefs?: boolean;
    syncOrder?: boolean;
  } = {},
): Promise<RoleStructureSyncResult> {
  const pair = getBidirectionalPairs(guildA.id).find((p) => p.pairKey === makePairKey(guildA.id, guildB.id));
  if (!pair) {
    const definitions = syncDefs
      ? await syncRoleDefinitionsBetweenGuilds(guildA, guildB, { actorId, reason, dryRun, logChange })
      : null;
    const order = syncOrder
      ? await syncRolePositionsBetweenGuilds(guildA, guildB, { actorId, reason, dryRun, logChange })
      : null;
    return { sourceGuildId: guildA.id, targetGuildId: guildB.id, definitions, order };
  }

  let winner = resolveForceWinner(direction, guildA.id, guildB.id, pair);
  if (!winner) {
    const [rolesA, rolesB] = await Promise.all([fetchGuildRolesMap(guildA), fetchGuildRolesMap(guildB)]);
    const posPairs = buildPositionPairs(guildA.id, guildB.id);
    const aIsLow = guildA.id < guildB.id;
    const enhancedA = guildSupportsEnhancedColors(guildA);
    const enhancedB = guildSupportsEnhancedColors(guildB);
    const anyDefDiff = syncDefs && pair.entries.some((e) => {
      const rA = rolesA.get(aIsLow ? e.lowRoleId : e.highRoleId);
      const rB = rolesB.get(aIsLow ? e.highRoleId : e.lowRoleId);
      if (!rA || !rB) return false;
      const d = computeRoleDefinitionDiff(rA, rB, {
        sourceSupportsEnhancedColors: enhancedA,
        targetSupportsEnhancedColors: enhancedB,
        syncPermissions: false,
      });
      return d.fields.length > 0;
    });
    const orderDiff = syncOrder && computeRolePositionPlan({
      sourceRoles: rolesA,
      targetRoles: rolesB,
      pairs: posPairs,
      sourceGuildId: guildA.id,
      targetGuildId: guildB.id,
      targetBotHighestPos: guildB.members.me?.roles?.highest?.position ?? 0,
    }).changes.length > 0;

    if (!anyDefDiff && !orderDiff) {
      return {
        sourceGuildId: pair.primaryGuildId,
        targetGuildId: pair.primaryGuildId === guildA.id ? guildB.id : guildA.id,
        definitions: syncDefs ? {
          sourceGuildId: pair.primaryGuildId,
          targetGuildId: pair.primaryGuildId === guildA.id ? guildB.id : guildA.id,
          status: 'unchanged',
          changes: [],
          permissionDiffs: [],
          blocked: [],
          missing: [],
        } : null,
        order: syncOrder ? {
          sourceGuildId: pair.primaryGuildId,
          targetGuildId: pair.primaryGuildId === guildA.id ? guildB.id : guildA.id,
          status: 'unchanged',
          changes: [],
          blocked: [],
          missing: [],
          verified: true,
        } : null,
      };
    }

    const managedA = new Set(posPairs.map((e) => (aIsLow ? e.lowRoleId : e.highRoleId)));
    const managedB = new Set(posPairs.map((e) => (aIsLow ? e.highRoleId : e.lowRoleId)));
    const [tsMapA, tsMapB] = await Promise.all([
      fetchAuditRoleUpdateTimestamps(guildA, managedA),
      fetchAuditRoleUpdateTimestamps(guildB, managedB),
    ]);
    const latestA = Math.max(0, ...tsMapA.values());
    const latestB = Math.max(0, ...tsMapB.values());
    if (latestA > latestB) winner = 'A';
    else if (latestB > latestA) winner = 'B';
    else winner = pair.primaryGuildId === guildA.id ? 'A' : 'B';
  }

  const srcGuild = winner === 'A' ? guildA : guildB;
  const dstGuild = winner === 'A' ? guildB : guildA;
  const definitions = syncDefs
    ? await syncRoleDefinitionsBetweenGuilds(srcGuild, dstGuild, { actorId, reason, dryRun, logChange })
    : null;
  const order = syncOrder
    ? await syncRolePositionsBetweenGuilds(srcGuild, dstGuild, { actorId, reason, dryRun, logChange })
    : null;
  return { sourceGuildId: srcGuild.id, targetGuildId: dstGuild.id, definitions, order };
}

export async function handleGuildRoleUpdateSync(
  previous: Role | null,
  role: Role,
  client: Client,
): Promise<void> {
  if (!role?.guild || !isConfiguredGuildId(role.guild.id)) return;
  if (isInternalRoleOp(role.id)) return;
  const sourceGuild = role.guild;
  const pairs = getBidirectionalPairs(sourceGuild.id);
  const oneWayTargets = getRoleSyncTargets(sourceGuild.id);
  if (!pairs.length && !oneWayTargets.length) return;

  const defChanged = !previous ||
    previous.name !== role.name ||
    previous.hoist !== role.hoist ||
    previous.mentionable !== role.mentionable ||
    roleColorsOf(previous).primaryColor !== roleColorsOf(role).primaryColor ||
    roleColorsOf(previous).secondaryColor !== roleColorsOf(role).secondaryColor ||
    roleColorsOf(previous).tertiaryColor !== roleColorsOf(role).tertiaryColor ||
    rolePermBitfieldOf(previous) !== rolePermBitfieldOf(role);
  const posChanged = !previous || previous.position !== role.position;
  if (!defChanged && !posChanged) return;

  const targets: Array<{ peerGuild: Guild; pairKey: string; isCanonicalDef: boolean; isPosRole: boolean }> = [];
  const handled = new Set<string>();

  for (const pair of pairs) {
    handled.add(pair.pairKey);
    const peerId = pair.lowGuildId === sourceGuild.id ? pair.highGuildId : pair.lowGuildId;
    const peerGuild = client.guilds.cache.get(peerId);
    if (!peerGuild) continue;
    const isLow = sourceGuild.id === pair.lowGuildId;
    const isCanonicalDef = pair.entries.some((e) => (isLow ? e.lowRoleId : e.highRoleId) === role.id);
    const posPairs = buildPositionPairs(sourceGuild.id, peerGuild.id);
    const isPosRole = posPairs.some((e) => (isLow ? e.lowRoleId : e.highRoleId) === role.id);
    if (isCanonicalDef || isPosRole) {
      targets.push({ peerGuild, pairKey: pair.pairKey, isCanonicalDef, isPosRole });
    }
  }
  for (const targetId of oneWayTargets) {
    const pairKey = makePairKey(sourceGuild.id, targetId);
    if (handled.has(pairKey)) continue;
    const peerGuild = client.guilds.cache.get(targetId);
    if (!peerGuild) continue;
    const [lowId] = [sourceGuild.id, targetId].sort();
    const isLow = sourceGuild.id === lowId;
    const defEntries = buildCanonicalEntries(sourceGuild.id, targetId);
    const posEntries = buildPositionPairs(sourceGuild.id, targetId);
    const isCanonicalDef = defEntries.some((e) => (isLow ? e.lowRoleId : e.highRoleId) === role.id);
    const isPosRole = posEntries.some((e) => (isLow ? e.lowRoleId : e.highRoleId) === role.id);
    if (isCanonicalDef || isPosRole) {
      targets.push({ peerGuild, pairKey, isCanonicalDef, isPosRole });
    }
  }

  for (const { peerGuild, pairKey, isCanonicalDef, isPosRole } of targets) {
    if (defChanged && isCanonicalDef) {
      const enhanced = guildSupportsEnhancedColors(sourceGuild) && guildSupportsEnhancedColors(peerGuild);
      const sig = roleDefSignature(role, { includeEnhancedColors: enhanced, includePermissions: Boolean(getGuildConfig(peerGuild.id).roleSync?.syncPermissions === true) });
      if (!consumeRecentRoleDefWrite(sourceGuild.id, role.id, sig)) {
        const timerKey = `${pairKey}:${role.id}`;
        const prevTimer = pendingRoleDefTimers.get(timerKey);
        if (prevTimer) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          pendingRoleDefTimers.delete(timerKey);
          void syncRoleDefinitionsBetweenGuilds(sourceGuild, peerGuild, {
            reason: 'Live cross-guild role definition sync',
          }).catch((err) =>
            console.error('[role-sync] Live role definition sync failed:', role.id, err instanceof Error ? err.message : String(err)),
          );
        }, ROLE_DEF_DEBOUNCE_MS);
        timer.unref?.();
        pendingRoleDefTimers.set(timerKey, timer);
      }
    }

    if (posChanged && isPosRole && !isRecentRoleOrderWrite(sourceGuild.id)) {
      const prevTimer = pendingRoleOrderTimers.get(pairKey);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        pendingRoleOrderTimers.delete(pairKey);
        void syncRolePositionsBetweenGuilds(sourceGuild, peerGuild, {
          reason: 'Live cross-guild role order sync',
        }).catch((err) =>
          console.error('[role-sync] Live role order sync failed:', pairKey, err instanceof Error ? err.message : String(err)),
        );
      }, ROLE_ORDER_DEBOUNCE_MS);
      timer.unref?.();
      pendingRoleOrderTimers.set(pairKey, timer);
    }
  }
}

export function startRoleSyncMonitor(client: Client): boolean {
  if (roleSyncMonitorInterval) return false;
  roleSyncMonitorInterval = setInterval(() => {
    if (roleSyncMonitorRunning) return;
    roleSyncMonitorRunning = true;
    void (async () => {
      try {
        for (const { sourceGuildId, targetGuildId, mode } of getConfiguredRoleSyncPairs()) {
          const src = client.guilds.cache.get(sourceGuildId);
          const dst = client.guilds.cache.get(targetGuildId);
          if (!src || !dst) continue;
          if (mode === 'bidirectional') {
            await syncBidirectionalRoleStructure(src, dst, { reason: 'Periodic role structure reconciliation' });
          } else {
            await syncRoleDefinitionsBetweenGuilds(src, dst, { reason: 'Periodic role definition reconciliation' });
            await syncRolePositionsBetweenGuilds(src, dst, { reason: 'Periodic role order reconciliation' });
          }
          await syncAllTargetGuildMembers(src, dst, { reason: 'Periodic UID role reconciliation' });
        }
      } catch (err) {
        console.error('[role-sync] Periodic monitor failed:', err instanceof Error ? err.message : String(err));
      } finally {
        roleSyncMonitorRunning = false;
      }
    })();
  }, ROLE_SYNC_MONITOR_INTERVAL_MS);
  roleSyncMonitorInterval.unref?.();
  return true;
}

export function clearRoleSyncCachesForTests(): void {
  recentSyncWrites.clear();
  recentRoleDefWrites.clear();
  recentRoleOrderWrites.clear();
  for (const t of pendingRoleDefTimers.values()) clearTimeout(t);
  pendingRoleDefTimers.clear();
  for (const t of pendingRoleOrderTimers.values()) clearTimeout(t);
  pendingRoleOrderTimers.clear();
}

export function getRoleSyncTargets(sourceGuildId: string): string[] {
  if (!sourceGuildId) return [];
  const targets = new Set<string>();
  for (const candidateId of configuredGuildIds()) {
    if (candidateId === sourceGuildId) continue;
    const cfg = getGuildConfig(candidateId);
    if (!hasRoleSyncConfig(cfg)) continue;
    if (peerGuildIdOf(cfg) === sourceGuildId) {
      targets.add(candidateId);
    }
  }
  return [...targets];
}

export function getConfiguredRoleSyncPairs(guildId?: string | null): Array<{ sourceGuildId: string; targetGuildId: string; mode: 'one-way' | 'bidirectional' }> {
  const result: Array<{ sourceGuildId: string; targetGuildId: string; mode: 'one-way' | 'bidirectional' }> = [];
  const coveredBidirectional = new Set<string>();

  for (const pair of getBidirectionalPairs(guildId)) {
    coveredBidirectional.add(pair.pairKey);
    const secondaryGuildId = pair.primaryGuildId === pair.lowGuildId ? pair.highGuildId : pair.lowGuildId;
    result.push({
      sourceGuildId: pair.primaryGuildId,
      targetGuildId: secondaryGuildId,
      mode: 'bidirectional',
    });
  }

  const targets = configuredGuildIds().filter((id) => hasRoleSyncConfig(getGuildConfig(id)));
  if (!guildId) {
    for (const targetGuildId of targets) {
      const sourceGuildId = peerGuildIdOf(getGuildConfig(targetGuildId));
      const pairKey = makePairKey(sourceGuildId, targetGuildId);
      if (coveredBidirectional.has(pairKey)) continue;
      result.push({ sourceGuildId, targetGuildId, mode: 'one-way' });
    }
    return result;
  }

  const direct = getGuildConfig(guildId);
  if (hasRoleSyncConfig(direct)) {
    const sourceGuildId = peerGuildIdOf(direct);
    if (!coveredBidirectional.has(makePairKey(sourceGuildId, guildId))) {
      result.push({ sourceGuildId, targetGuildId: guildId, mode: 'one-way' });
    }
  }
  for (const targetGuildId of getRoleSyncTargets(guildId)) {
    if (coveredBidirectional.has(makePairKey(guildId, targetGuildId))) continue;
    result.push({ sourceGuildId: guildId, targetGuildId, mode: 'one-way' });
  }
  return result;
}

export function computeRoleSyncDelta({
  currentTargetRoleIds,
  sourceRoleIds,
  sourceMemberPresent,
  isTargetOwner = false,
  cfg,
}: {
  currentTargetRoleIds: Iterable<string>;
  sourceRoleIds: Iterable<string>;
  sourceMemberPresent: boolean;
  isTargetOwner?: boolean;
  cfg: Pick<GuildConfig, 'roleSync' | 'verifiedRoleId'>;
}): RoleSyncPlan {
  const roleMap = cfg.roleSync?.roleMap ?? {};
  const grantVerified = cfg.roleSync?.grantVerifiedOnMatch !== false && Boolean(cfg.verifiedRoleId);
  const removeMissing = cfg.roleSync?.removeMissing !== false && !isTargetOwner;
  const sourceSet = new Set(sourceRoleIds);
  const currentSet = new Set(currentTargetRoleIds);

  const desiredSet = new Set<string>();
  const managedSet = new Set<string>();

  for (const [sourceRoleId, targetRoleId] of Object.entries(roleMap)) {
    if (!sourceRoleId || !targetRoleId) continue;
    managedSet.add(targetRoleId);
    if (sourceMemberPresent && sourceSet.has(sourceRoleId)) {
      desiredSet.add(targetRoleId);
    }
  }

  if (grantVerified && cfg.verifiedRoleId) {
    managedSet.add(cfg.verifiedRoleId);
    if (sourceMemberPresent && desiredSet.size > 0) {
      desiredSet.add(cfg.verifiedRoleId);
    }
  }

  const toAdd = [...desiredSet].filter((id) => !currentSet.has(id));
  const toRemove = removeMissing
    ? [...managedSet].filter((id) => currentSet.has(id) && !desiredSet.has(id))
    : [];

  return {
    desiredSyncedIds: [...desiredSet],
    managedTargetIds: [...managedSet],
    toAdd,
    toRemove,
  };
}

function isUnknownMemberError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; status?: unknown; message?: unknown };
  if (Number(record.code) === 10007 || Number(record.status) === 404) return true;
  return typeof record.message === 'string' && /unknown member/i.test(record.message);
}

async function fetchGuildMembersCached(guild: Guild): Promise<Collection<string, GuildMember>> {
  const cachedSize = guild.members.cache.size;
  if (cachedSize > 0 && typeof guild.memberCount === 'number' && cachedSize >= guild.memberCount) {
    return guild.members.cache;
  }
  try {
    return await guild.members.fetch();
  } catch (err) {
    if (cachedSize > 0) {
      console.warn(`[role-sync] Using ${cachedSize} cached member(s) for ${guild.id} (${err instanceof Error ? err.message : String(err)}).`);
      return guild.members.cache;
    }
    throw err;
  }
}

function formatRoleList(guild: Guild, ids: string[]): string {
  return ids
    .map((id) => {
      const role = guild.roles.cache.get(id);
      return role ? `**${escapeMarkdown(role.name)}** (<@&${id}>)` : `\`${id}\``;
    })
    .join(', ');
}

function extractCanonicalKeys(
  memberRoleIds: Iterable<string>,
  guildId: string,
  pair: BidirectionalPair,
): string[] {
  const roleSet = new Set(memberRoleIds);
  const isLow = guildId === pair.lowGuildId;
  const keys = new Set<string>();
  for (const entry of pair.entries) {
    const localRoleId = isLow ? entry.lowRoleId : entry.highRoleId;
    if (roleSet.has(localRoleId)) keys.add(entry.key);
  }
  return [...keys].sort();
}

function canonicalJson(keys: string[]): string {
  return JSON.stringify([...new Set(keys)].sort());
}

function markRecentSyncWrite(guildId: string, userId: string, keysJson: string): void {
  recentSyncWrites.set(`${guildId}:${userId}`, {
    keysJson,
    expiresAt: Date.now() + ECHO_SUPPRESS_TTL_MS,
  });
}

function consumeEchoWrite(guildId: string, userId: string, currentKeysJson: string): boolean {
  const mapKey = `${guildId}:${userId}`;
  const entry = recentSyncWrites.get(mapKey);
  if (!entry) return false;
  if (entry.expiresAt < Date.now()) {
    recentSyncWrites.delete(mapKey);
    return false;
  }
  if (entry.keysJson === currentKeysJson) {
    recentSyncWrites.delete(mapKey);
    return true;
  }
  return false;
}

function parseSyncedKeysJson(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function collectManagedIdsSet(guildId: string, pair: BidirectionalPair): Set<string> {
  const isLow = guildId === pair.lowGuildId;
  return new Set(pair.entries.map((entry) => (isLow ? entry.lowRoleId : entry.highRoleId)));
}

async function fetchAuditRoleTimestamps(
  guild: Guild,
  managedRoleIds: Set<string>,
): Promise<Map<string, number>> {
  const latestByUser = new Map<string, number>();
  if (typeof guild.fetchAuditLogs !== 'function') return latestByUser;
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 100 });
    for (const entry of logs.entries.values()) {
      const targetId = entry.targetId;
      if (!targetId) continue;
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      const touchedManaged = changes.some((ch) => {
        if (ch.key !== '$add' && ch.key !== '$remove') return false;
        const list = [...(Array.isArray(ch.new) ? ch.new : []), ...(Array.isArray(ch.old) ? ch.old : [])];
        return list.some((item) => item && typeof item === 'object' && 'id' in item && managedRoleIds.has(String((item as { id: unknown }).id)));
      });
      if (!touchedManaged) continue;
      const prev = latestByUser.get(targetId) ?? 0;
      if (entry.createdTimestamp > prev) {
        latestByUser.set(targetId, entry.createdTimestamp);
      }
    }
  } catch {
    // Audit log permissions may be unavailable in mocks or restricted guilds; degrade gracefully.
  }
  return latestByUser;
}

export async function ensureGuildVerifiedOnTeamMatch(
  member: GuildMember,
  { reason = 'Auto-grant Team role for team member', dryRun = false }: { reason?: string; dryRun?: boolean } = {},
): Promise<boolean> {
  if (!member || member.user?.bot || !isConfiguredGuildId(member.guild?.id)) return false;
  const cfg = getGuildConfig(member.guild.id);
  if (!cfg.verifiedRoleId || cfg.roleSync?.grantVerifiedOnMatch === false) return false;
  if (member.roles.cache.has(cfg.verifiedRoleId)) return false;

  const managedMapped = new Set(Object.values(cfg.roleSync?.roleMap ?? {}));
  for (const id of cfg.roleBranches?.staff ?? []) managedMapped.add(id);
  for (const id of cfg.roleBranches?.development ?? []) managedMapped.add(id);
  for (const id of cfg.roleBranches?.specialties ?? []) managedMapped.add(id);

  const hasTeamRole = [...member.roles.cache.keys()].some((id) => id !== member.guild.id && managedMapped.has(id));
  if (!hasTeamRole) return false;

  const role = member.guild.roles.cache.get(cfg.verifiedRoleId) ?? null;
  const me = member.guild.members.me ?? (await member.guild.members.fetchMe().catch(() => null));
  if (!role || !me || !me.permissions.has(PermissionsBitField.Flags.ManageRoles) || role.position >= me.roles.highest.position) {
    return false;
  }
  if (!dryRun) {
    await withAuthorizedRoleMutation(member, {
      action: 'add',
      roles: cfg.verifiedRoleId,
      reason,
      actorId: (member.client ?? member.guild.client)?.user?.id ?? null,
    });
  }
  return true;
}

async function applyRoleDeltaToTarget({
  sourceGuild,
  targetGuild,
  targetMember,
  plan,
  actorId = null,
  reason = 'Cross-guild UID role sync',
  dryRun = false,
  logChange = true,
  announceTeamUpdates = false,
  teamUpdateMode = 'sync',
  pair,
  targetCanonicalJson,
}: {
  sourceGuild: Guild;
  targetGuild: Guild;
  targetMember: GuildMember;
  plan: RoleSyncPlan;
  actorId?: string | null;
  reason?: string;
  dryRun?: boolean;
  logChange?: boolean;
  announceTeamUpdates?: boolean;
  teamUpdateMode?: TeamUpdateMode;
  pair?: BidirectionalPair;
  targetCanonicalJson?: string;
}): Promise<RoleSyncMemberResult> {
  const userId = targetMember.id;
  const baseResult: RoleSyncMemberResult = {
    userId,
    targetGuildId: targetGuild.id,
    sourceGuildId: sourceGuild.id,
    status: 'unchanged',
    added: [],
    removed: [],
    blockedHierarchy: [],
    missingRoles: [],
  };

  if (!plan.toAdd.length && !plan.toRemove.length) {
    return baseResult;
  }

  const me = targetGuild.members.me ?? (await targetGuild.members.fetchMe().catch(() => null));
  if (!me) {
    return { ...baseResult, status: 'error', error: 'Bot member unavailable in target guild.' };
  }
  const canManageRoles = me.permissions.has(PermissionsBitField.Flags.ManageRoles);
  const botHighestPos = me.roles.highest?.position ?? 0;

  const applicableAdd: string[] = [];
  const applicableRemove: string[] = [];
  const blockedHierarchy: string[] = [];
  const missingRoles: string[] = [];

  const partitionRole = (id: string, bucket: string[]) => {
    const role = targetGuild.roles.cache.get(id) ?? null;
    if (!role || role.id === targetGuild.id || role.managed) {
      missingRoles.push(id);
      return;
    }
    if (!canManageRoles || role.position >= botHighestPos) {
      blockedHierarchy.push(id);
      return;
    }
    bucket.push(id);
  };

  for (const id of plan.toAdd) partitionRole(id, applicableAdd);
  for (const id of plan.toRemove) partitionRole(id, applicableRemove);

  if (!applicableAdd.length && !applicableRemove.length) {
    return {
      ...baseResult,
      status: blockedHierarchy.length ? 'blocked' : 'error',
      blockedHierarchy,
      missingRoles,
      error: blockedHierarchy.length
        ? 'Bot role hierarchy is below the target role(s). Move Opus System above Founder.'
        : 'Target role definitions missing or managed.',
    };
  }

  if (!dryRun) {
    const currentRoleIds = [...targetMember.roles.cache.values()]
      .filter((r) => r.id !== targetGuild.id && !r.managed)
      .map((r) => r.id);
    const nextSet = new Set(currentRoleIds);
    for (const id of applicableRemove) nextSet.delete(id);
    for (const id of applicableAdd) nextSet.add(id);

    const managedKeep = [...targetMember.roles.cache.values()]
      .filter((r) => r.id !== targetGuild.id && r.managed)
      .map((r) => r.id);
    const nextAll = [...new Set([...nextSet, ...managedKeep])];

    if (pair && targetCanonicalJson !== undefined) {
      markRecentSyncWrite(targetGuild.id, userId, targetCanonicalJson);
    }

    try {
      await withAuthorizedRoleMutation(targetMember, {
        action: 'set',
        roles: nextAll,
        reason: truncate(`${reason} (uid:${userId})`, 480),
        actorId: actorId ?? targetGuild.client.user?.id ?? null,
      });
    } catch (err) {
      recentSyncWrites.delete(`${targetGuild.id}:${userId}`);
      return {
        ...baseResult,
        status: 'error',
        blockedHierarchy,
        missingRoles,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (logChange) {
      const descLines = [
        `**Member:** <@${userId}> (\`${userId}\`)`,
        `**Source Guild:** ${escapeMarkdown(sourceGuild.name)} (\`${sourceGuild.id}\`)`,
        ...(applicableAdd.length ? [`**Added:** ${formatRoleList(targetGuild, applicableAdd)}`] : []),
        ...(applicableRemove.length ? [`**Removed:** ${formatRoleList(targetGuild, applicableRemove)}`] : []),
        ...(blockedHierarchy.length ? [`**Blocked by hierarchy:** ${formatRoleList(targetGuild, blockedHierarchy)}`] : []),
        ...(actorId ? [`**Triggered by:** <@${actorId}>`] : ['**Triggered by:** Automatic UID Sync']),
      ];
      await sendModLog(
        targetGuild,
        baseEmbed(COLORS.info)
          .setTitle('UID Role Sync Applied')
          .setDescription(descLines.join('\n'))
          .setTimestamp(Date.now()),
      ).catch(() => null);
    }

    await resolveWaitingRoomNoticeIfReady(targetMember).catch(() => null);

    if (announceTeamUpdates) {
      const beforePersonnel = extractPersonnelRoleIds(targetGuild.id, currentRoleIds);
      const afterPersonnel = extractPersonnelRoleIds(targetGuild.id, nextAll);
      const addedPersonnel = afterPersonnel.filter((id) => !beforePersonnel.includes(id));
      const removedPersonnel = beforePersonnel.filter((id) => !afterPersonnel.includes(id));
      await announceTeamUpdate({
        guild: targetGuild,
        userId,
        avatarUrl: typeof targetMember.user?.displayAvatarURL === 'function' ? targetMember.user.displayAvatarURL({ size: 256 }) : null,
        beforeIds: beforePersonnel,
        addedIds: addedPersonnel,
        removedIds: removedPersonnel,
        currentIds: afterPersonnel,
        mode: teamUpdateMode,
      }).catch(() => null);
    }
  }

  return {
    ...baseResult,
    status: 'updated',
    added: applicableAdd,
    removed: applicableRemove,
    blockedHierarchy,
    missingRoles,
  };
}

export async function syncMemberRolesFromSource({
  sourceGuild,
  targetGuild,
  userId,
  sourceMember: providedSourceMember,
  targetMember: providedTargetMember,
  actorId = null,
  reason = 'Cross-guild UID role sync',
  dryRun = false,
  logChange = true,
  announceTeamUpdates = false,
  teamUpdateMode = 'sync',
}: {
  sourceGuild: Guild;
  targetGuild: Guild;
  userId: string;
  sourceMember?: GuildMember | null;
  targetMember?: GuildMember | null;
  actorId?: string | null;
  reason?: string;
  dryRun?: boolean;
  logChange?: boolean;
  announceTeamUpdates?: boolean;
  teamUpdateMode?: TeamUpdateMode;
}): Promise<RoleSyncMemberResult> {
  const baseResult: RoleSyncMemberResult = {
    userId,
    targetGuildId: targetGuild.id,
    sourceGuildId: sourceGuild.id,
    status: 'ignored',
    added: [],
    removed: [],
    blockedHierarchy: [],
    missingRoles: [],
  };

  if (!sourceGuild || !targetGuild || sourceGuild.id === targetGuild.id) return baseResult;
  const cfg = getGuildConfig(targetGuild.id);
  if (!hasRoleSyncConfig(cfg) || peerGuildIdOf(cfg) !== sourceGuild.id) return baseResult;
  if (!/^\d{17,20}$/.test(userId)) return baseResult;

  const isBi = isBidirectionalPairConfig(sourceGuild.id, targetGuild.id);
  const lockScope = isBi ? makePairKey(sourceGuild.id, targetGuild.id) : targetGuild.id;

  return withSyncLock(lockScope, userId, async () => {
    const targetMember =
      providedTargetMember ??
      (await targetGuild.members.fetch({ user: userId, force: true, cache: true }).catch(() => null));

    let sourceMember = providedSourceMember;
    let sourceMemberPresent = Boolean(sourceMember);
    if (sourceMember === undefined) {
      try {
        sourceMember = await sourceGuild.members.fetch({ user: userId, force: true, cache: true });
        sourceMemberPresent = true;
      } catch (err) {
        if (isUnknownMemberError(err)) {
          sourceMember = null;
          sourceMemberPresent = false;
        } else {
          return {
            ...baseResult,
            status: 'source-unavailable',
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    const pair = isBi ? getBidirectionalPairs(sourceGuild.id).find((p) => p.pairKey === makePairKey(sourceGuild.id, targetGuild.id)) : undefined;
    const sourceRoleIds = sourceMemberPresent && sourceMember
      ? [...sourceMember.roles.cache.values()]
          .filter((r) => r.id !== sourceGuild.id && !r.managed)
          .map((r) => r.id)
      : [];
    const sourceKeys = pair ? extractCanonicalKeys(sourceRoleIds, sourceGuild.id, pair) : [];

    if (!targetMember) {
      if (pair && sourceMemberPresent && !dryRun) {
        upsertRoleSyncState({
          pairKey: pair.pairKey,
          userId,
          sourceGuildId: sourceGuild.id,
          syncedKeys: sourceKeys,
        });
      }
      return { ...baseResult, status: 'not-in-target' };
    }
    if (targetMember.user?.bot) return { ...baseResult, status: 'ignored' };
    if (isMemberUnderAuthorityReview(targetGuild.id, userId)) {
      return { ...baseResult, status: 'authority-review' };
    }

    const currentRoleIds = [...targetMember.roles.cache.values()]
      .filter((r) => r.id !== targetGuild.id && !r.managed)
      .map((r) => r.id);

    const plan = computeRoleSyncDelta({
      currentTargetRoleIds: currentRoleIds,
      sourceRoleIds,
      sourceMemberPresent,
      isTargetOwner: userId === targetGuild.ownerId,
      cfg,
    });

    const outcome = await applyRoleDeltaToTarget({
      sourceGuild,
      targetGuild,
      targetMember,
      plan,
      actorId,
      reason,
      dryRun,
      logChange,
      announceTeamUpdates,
      teamUpdateMode,
      pair,
      targetCanonicalJson: pair ? canonicalJson(sourceKeys) : undefined,
    });

    if (pair && !dryRun && (outcome.status === 'updated' || outcome.status === 'unchanged')) {
      upsertRoleSyncState({
        pairKey: pair.pairKey,
        userId,
        sourceGuildId: sourceGuild.id,
        syncedKeys: sourceKeys,
      });
    }

    return outcome;
  });
}

async function resolveBidirectionalMemberSync({
  pair,
  guildA,
  guildB,
  userId,
  memberA: providedA,
  memberB: providedB,
  auditA = new Map<string, number>(),
  auditB = new Map<string, number>(),
  forceWinner = null,
  actorId = null,
  reason = 'Bidirectional UID role sync',
  dryRun = false,
}: {
  pair: BidirectionalPair;
  guildA: Guild;
  guildB: Guild;
  userId: string;
  memberA?: GuildMember | null;
  memberB?: GuildMember | null;
  auditA?: Map<string, number>;
  auditB?: Map<string, number>;
  forceWinner?: 'A' | 'B' | null;
  actorId?: string | null;
  reason?: string;
  dryRun?: boolean;
}): Promise<RoleSyncMemberResult> {
  return withSyncLock(pair.pairKey, userId, async () => {
    const fetchOne = async (guild: Guild, provided?: GuildMember | null): Promise<{ member: GuildMember | null; unavailable?: string }> => {
      if (provided !== undefined) return { member: provided };
      try {
        const m = await guild.members.fetch({ user: userId, force: true, cache: true });
        return { member: m };
      } catch (err) {
        if (isUnknownMemberError(err)) return { member: null };
        return { member: null, unavailable: err instanceof Error ? err.message : String(err) };
      }
    };

    const [resA, resB] = await Promise.all([fetchOne(guildA, providedA), fetchOne(guildB, providedB)]);
    if (resA.unavailable || resB.unavailable) {
      return {
        userId,
        sourceGuildId: guildA.id,
        targetGuildId: guildB.id,
        status: 'source-unavailable',
        added: [],
        removed: [],
        blockedHierarchy: [],
        missingRoles: [],
        error: resA.unavailable || resB.unavailable,
      };
    }

    const memberA = resA.member;
    const memberB = resB.member;
    if (!memberA && !memberB) {
      return {
        userId,
        sourceGuildId: guildA.id,
        targetGuildId: guildB.id,
        status: 'not-in-target',
        added: [],
        removed: [],
        blockedHierarchy: [],
        missingRoles: [],
      };
    }
    if (memberA?.user?.bot || memberB?.user?.bot) {
      return {
        userId,
        sourceGuildId: guildA.id,
        targetGuildId: guildB.id,
        status: 'ignored',
        added: [],
        removed: [],
        blockedHierarchy: [],
        missingRoles: [],
      };
    }

    const keysA = memberA ? extractCanonicalKeys(memberA.roles.cache.keys(), guildA.id, pair) : [];
    const keysB = memberB ? extractCanonicalKeys(memberB.roles.cache.keys(), guildB.id, pair) : [];

    // Only one guild has this member (e.g. recruit added on HQ before joining Main): preserve their roles.
    if (!memberA || !memberB) {
      const presentMember = (memberA ?? memberB)!;
      const presentGuild = memberA ? guildA : guildB;
      const presentKeys = memberA ? keysA : keysB;
      let grantedVerified = false;
      if (!dryRun) {
        grantedVerified = await ensureGuildVerifiedOnTeamMatch(presentMember, { dryRun });
        if (grantedVerified) await resolveWaitingRoomNoticeIfReady(presentMember).catch(() => null);
        if (!getRoleSyncState(pair.pairKey, userId) && presentKeys.length > 0) {
          upsertRoleSyncState({
            pairKey: pair.pairKey,
            userId,
            sourceGuildId: presentGuild.id,
            syncedKeys: presentKeys,
          });
        }
      }
      return {
        userId,
        sourceGuildId: presentGuild.id,
        targetGuildId: (memberA ? guildB : guildA).id,
        status: grantedVerified ? 'updated' : 'unchanged',
        added: grantedVerified ? [getGuildConfig(presentGuild.id).verifiedRoleId] : [],
        removed: [],
        blockedHierarchy: [],
        missingRoles: [],
      };
    }

    const jsonA = canonicalJson(keysA);
    const jsonB = canonicalJson(keysB);
    const stateRow = getRoleSyncState(pair.pairKey, userId);
    const baseline = stateRow ? stateRow.synced_keys_json : null;

    let winner: 'A' | 'B' | null = forceWinner;
    if (!winner) {
      if (jsonA === jsonB) {
        winner = null;
      } else if (baseline !== null && jsonA === baseline && jsonB !== baseline) {
        winner = 'B';
      } else if (baseline !== null && jsonB === baseline && jsonA !== baseline) {
        winner = 'A';
      } else {
        const tsA = auditA.get(userId) ?? 0;
        const tsB = auditB.get(userId) ?? 0;
        if (tsA > tsB) winner = 'A';
        else if (tsB > tsA) winner = 'B';
        else if (keysA.length === 0 && keysB.length > 0) winner = 'B';
        else if (keysB.length === 0 && keysA.length > 0) winner = 'A';
        else winner = pair.primaryGuildId === guildA.id ? 'A' : 'B';
      }
    }

    if (!winner) {
      // Canonical roles already match; verify HQ verifiedRoleId (`Team`) consistency & baseline row.
      let extraAdded: string[] = [];
      let extraRemoved: string[] = [];
      for (const [g, m, k] of [[guildA, memberA, keysA], [guildB, memberB, keysB]] as const) {
        const cfg = getGuildConfig(g.id);
        if (cfg.verifiedRoleId && cfg.roleSync?.grantVerifiedOnMatch !== false) {
          if (k.length > 0 && !m.roles.cache.has(cfg.verifiedRoleId)) {
            if (!dryRun) {
              const ok = await ensureGuildVerifiedOnTeamMatch(m, { dryRun });
              if (ok) extraAdded.push(cfg.verifiedRoleId);
            } else {
              extraAdded.push(cfg.verifiedRoleId);
            }
          } else if (k.length === 0 && baseline && parseSyncedKeysJson(baseline).length > 0 && m.roles.cache.has(cfg.verifiedRoleId) && m.id !== g.ownerId) {
            if (!dryRun) {
              await withAuthorizedRoleMutation(m, { action: 'remove', roles: cfg.verifiedRoleId, reason: 'Revoke Team after team roles cleared', actorId });
            }
            extraRemoved.push(cfg.verifiedRoleId);
          }
        }
      }
      if (!dryRun && (!stateRow || stateRow.synced_keys_json !== jsonA)) {
        upsertRoleSyncState({
          pairKey: pair.pairKey,
          userId,
          sourceGuildId: pair.primaryGuildId,
          syncedKeys: keysA,
        });
      }
      return {
        userId,
        sourceGuildId: guildA.id,
        targetGuildId: guildB.id,
        status: extraAdded.length || extraRemoved.length ? 'updated' : 'unchanged',
        added: extraAdded,
        removed: extraRemoved,
        blockedHierarchy: [],
        missingRoles: [],
      };
    }

    const srcGuild = winner === 'A' ? guildA : guildB;
    const dstGuild = winner === 'A' ? guildB : guildA;
    const srcMember = winner === 'A' ? memberA : memberB;
    const dstMember = winner === 'A' ? memberB : memberA;
    const winningKeys = winner === 'A' ? keysA : keysB;

    if (isMemberUnderAuthorityReview(dstGuild.id, userId)) {
      return {
        userId,
        sourceGuildId: srcGuild.id,
        targetGuildId: dstGuild.id,
        status: 'authority-review',
        added: [],
        removed: [],
        blockedHierarchy: [],
        missingRoles: [],
      };
    }

    const srcRoleIds = [...srcMember.roles.cache.values()]
      .filter((r) => r.id !== srcGuild.id && !r.managed)
      .map((r) => r.id);
    const dstCurrentIds = [...dstMember.roles.cache.values()]
      .filter((r) => r.id !== dstGuild.id && !r.managed)
      .map((r) => r.id);

    const plan = computeRoleSyncDelta({
      currentTargetRoleIds: dstCurrentIds,
      sourceRoleIds: srcRoleIds,
      sourceMemberPresent: true,
      isTargetOwner: userId === dstGuild.ownerId,
      cfg: getGuildConfig(dstGuild.id),
    });

    if (!dryRun) {
      await ensureGuildVerifiedOnTeamMatch(srcMember, { dryRun });
      await resolveWaitingRoomNoticeIfReady(srcMember).catch(() => null);
    }

    const applied = await applyRoleDeltaToTarget({
      sourceGuild: srcGuild,
      targetGuild: dstGuild,
      targetMember: dstMember,
      plan,
      actorId,
      reason,
      dryRun,
      logChange: true,
      pair,
      targetCanonicalJson: canonicalJson(winningKeys),
    });

    if (!dryRun && (applied.status === 'updated' || applied.status === 'unchanged')) {
      upsertRoleSyncState({
        pairKey: pair.pairKey,
        userId,
        sourceGuildId: srcGuild.id,
        syncedKeys: winningKeys,
      });
    }

    return applied;
  });
}

export async function syncMemberFromSourceGuild(
  sourceGuild: Guild,
  userId: string,
  options: {
    client: Client;
    sourceMember?: GuildMember | null;
    previousMember?: GuildMember | null;
    actorId?: string | null;
    reason?: string;
    announceTeamUpdates?: boolean;
    teamUpdateMode?: TeamUpdateMode;
  },
): Promise<RoleSyncMemberResult[]> {
  const outcomes: RoleSyncMemberResult[] = [];
  const handledBiPairs = new Set<string>();

  for (const pair of getBidirectionalPairs(sourceGuild.id)) {
    handledBiPairs.add(pair.pairKey);
    const peerGuildId = pair.lowGuildId === sourceGuild.id ? pair.highGuildId : pair.lowGuildId;
    const peerGuild = options.client.guilds.cache.get(peerGuildId);
    if (!peerGuild) continue;

    if (options.sourceMember) {
      const currKeys = extractCanonicalKeys(options.sourceMember.roles.cache.keys(), sourceGuild.id, pair);
      const currJson = canonicalJson(currKeys);

      if (options.previousMember) {
        const prevKeys = extractCanonicalKeys(options.previousMember.roles.cache.keys(), sourceGuild.id, pair);
        if (canonicalJson(prevKeys) === currJson) {
          await resolveWaitingRoomNoticeIfReady(options.sourceMember).catch(() => null);
          continue;
        }
      }

      if (consumeEchoWrite(sourceGuild.id, userId, currJson)) {
        await resolveWaitingRoomNoticeIfReady(options.sourceMember).catch(() => null);
        continue;
      }

      await ensureGuildVerifiedOnTeamMatch(options.sourceMember).catch(() => null);
      await resolveWaitingRoomNoticeIfReady(options.sourceMember).catch(() => null);
    }

    const res = await syncMemberRolesFromSource({
      sourceGuild,
      targetGuild: peerGuild,
      userId,
      sourceMember: options.sourceMember,
      actorId: options.actorId,
      reason: options.reason,
      announceTeamUpdates: options.announceTeamUpdates,
      teamUpdateMode: options.teamUpdateMode,
    });
    outcomes.push(res);
  }

  for (const targetGuildId of getRoleSyncTargets(sourceGuild.id)) {
    if (handledBiPairs.has(makePairKey(sourceGuild.id, targetGuildId))) continue;
    const targetGuild = options.client.guilds.cache.get(targetGuildId);
    if (!targetGuild) continue;
    const res = await syncMemberRolesFromSource({
      sourceGuild,
      targetGuild,
      userId,
      sourceMember: options.sourceMember,
      actorId: options.actorId,
      reason: options.reason,
      announceTeamUpdates: options.announceTeamUpdates,
      teamUpdateMode: options.teamUpdateMode,
    });
    outcomes.push(res);
  }
  return outcomes;
}

export async function syncMemberOnDeparture(member: GuildMember): Promise<RoleSyncMemberResult[]> {
  if (!member || member.user?.bot || !isConfiguredGuildId(member.guild?.id)) return [];
  const outcomes: RoleSyncMemberResult[] = [];
  const handledBiPairs = new Set<string>();

  for (const pair of getBidirectionalPairs(member.guild.id)) {
    handledBiPairs.add(pair.pairKey);
    const peerGuildId = pair.lowGuildId === member.guild.id ? pair.highGuildId : pair.lowGuildId;
    const peerGuild = (member.client ?? member.guild.client).guilds.cache.get(peerGuildId);
    if (!peerGuild) continue;

    const heldKeys = extractCanonicalKeys(member.roles.cache.keys(), member.guild.id, pair);
    const state = getRoleSyncState(pair.pairKey, member.id);
    const stateKeys = parseSyncedKeysJson(state?.synced_keys_json);
    if (!heldKeys.length && !stateKeys.length) continue;

    const res = await syncMemberRolesFromSource({
      sourceGuild: member.guild,
      targetGuild: peerGuild,
      userId: member.id,
      sourceMember: null,
      reason: 'Team member departed guild',
    });
    outcomes.push(res);
  }

  for (const targetGuildId of getRoleSyncTargets(member.guild.id)) {
    if (handledBiPairs.has(makePairKey(member.guild.id, targetGuildId))) continue;
    const targetGuild = (member.client ?? member.guild.client).guilds.cache.get(targetGuildId);
    if (!targetGuild) continue;
    const res = await syncMemberRolesFromSource({
      sourceGuild: member.guild,
      targetGuild,
      userId: member.id,
      sourceMember: null,
      reason: 'Member departed source guild',
    });
    outcomes.push(res);
  }

  return outcomes;
}

export async function syncTargetMemberOnJoin(member: GuildMember): Promise<RoleSyncMemberResult | null> {
  if (!member || member.user?.bot || !isConfiguredGuildId(member.guild?.id)) return null;

  const biPairs = getBidirectionalPairs(member.guild.id);
  if (biPairs.length > 0) {
    const pair = biPairs[0];
    const peerGuildId = pair.lowGuildId === member.guild.id ? pair.highGuildId : pair.lowGuildId;
    const peerGuild = (member.client ?? member.guild.client).guilds.cache.get(peerGuildId);
    if (!peerGuild) return null;

    const joinedKeys = extractCanonicalKeys(member.roles.cache.keys(), member.guild.id, pair);
    const peerMember = await peerGuild.members.fetch({ user: member.id, force: true, cache: true }).catch(() => null);
    if (!peerMember) {
      if (joinedKeys.length > 0) {
        await ensureGuildVerifiedOnTeamMatch(member).catch(() => null);
        upsertRoleSyncState({
          pairKey: pair.pairKey,
          userId: member.id,
          sourceGuildId: member.guild.id,
          syncedKeys: joinedKeys,
        });
      }
      return {
        userId: member.id,
        sourceGuildId: peerGuild.id,
        targetGuildId: member.guild.id,
        status: 'not-in-target',
        added: [],
        removed: [],
        blockedHierarchy: [],
        missingRoles: [],
      };
    }

    const peerKeys = extractCanonicalKeys(peerMember.roles.cache.keys(), peerGuild.id, pair);
    if (joinedKeys.length === 0 && peerKeys.length > 0) {
      return syncMemberRolesFromSource({
        sourceGuild: peerGuild,
        targetGuild: member.guild,
        userId: member.id,
        sourceMember: peerMember,
        targetMember: member,
        reason: 'Auto-pull UID roles on join',
      });
    }

    return resolveBidirectionalMemberSync({
      pair,
      guildA: member.guild,
      guildB: peerGuild,
      userId: member.id,
      memberA: member,
      memberB: peerMember,
      reason: 'Bidirectional UID role sync on join',
    });
  }

  const cfg = getGuildConfig(member.guild.id);
  if (!hasRoleSyncConfig(cfg)) return null;
  const sourceGuild = (member.client ?? member.guild.client).guilds.cache.get(peerGuildIdOf(cfg));
  if (!sourceGuild) return null;
  return syncMemberRolesFromSource({
    sourceGuild,
    targetGuild: member.guild,
    userId: member.id,
    targetMember: member,
    reason: 'Auto-sync roles by UID on join',
  });
}

export async function syncAllTargetGuildMembers(
  sourceGuild: Guild,
  targetGuild: Guild,
  {
    actorId = null,
    reason = 'Bulk UID role sync',
    dryRun = false,
    direction = 'auto',
  }: {
    actorId?: string | null;
    reason?: string;
    dryRun?: boolean;
    direction?: RoleSyncDirection;
  } = {},
): Promise<RoleSyncBatchResult> {
  const biPair = getBidirectionalPairs(sourceGuild.id).find(
    (p) => p.pairKey === makePairKey(sourceGuild.id, targetGuild.id),
  );

  if (biPair) {
    const [membersA, membersB] = await Promise.all([
      fetchGuildMembersCached(sourceGuild),
      fetchGuildMembersCached(targetGuild),
    ]);
    await Promise.all([
      sourceGuild.roles.fetch().catch(() => null),
      targetGuild.roles.fetch().catch(() => null),
    ]);

    const primaryGuildId = biPair.primaryGuildId;
    const managedA = collectManagedIdsSet(sourceGuild.id, biPair);
    const managedB = collectManagedIdsSet(targetGuild.id, biPair);
    const candidateIds = new Set<string>();

    for (const m of membersA.values()) {
      if (m.user?.bot) continue;
      if (sourceGuild.id === primaryGuildId || m.roles.cache.some((r) => managedA.has(r.id))) {
        candidateIds.add(m.id);
      }
    }
    for (const m of membersB.values()) {
      if (m.user?.bot) continue;
      if (targetGuild.id === primaryGuildId || m.roles.cache.some((r) => managedB.has(r.id))) {
        candidateIds.add(m.id);
      }
    }
    for (const row of listRoleSyncStates(biPair.pairKey)) {
      if (parseSyncedKeysJson(row.synced_keys_json).length > 0 && (membersA.has(row.user_id) || membersB.has(row.user_id))) {
        candidateIds.add(row.user_id);
      }
    }

    const [auditA, auditB] = await Promise.all([
      fetchAuditRoleTimestamps(sourceGuild, managedA),
      fetchAuditRoleTimestamps(targetGuild, managedB),
    ]);

    const forceWinner = resolveForceWinner(direction, sourceGuild.id, targetGuild.id, biPair);

    const summary: RoleSyncBatchResult = {
      targetGuildId: targetGuild.id,
      sourceGuildId: sourceGuild.id,
      mode: 'bidirectional',
      scanned: 0,
      updated: 0,
      unchanged: 0,
      blocked: 0,
      failed: 0,
      results: [],
    };

    for (const uid of candidateIds) {
      summary.scanned++;
      const res = await resolveBidirectionalMemberSync({
        pair: biPair,
        guildA: sourceGuild,
        guildB: targetGuild,
        userId: uid,
        memberA: membersA.get(uid) ?? null,
        memberB: membersB.get(uid) ?? null,
        auditA,
        auditB,
        forceWinner,
        actorId,
        reason,
        dryRun,
      });
      summary.results.push(res);
      if (res.status === 'updated') {
        summary.updated++;
        if (res.blockedHierarchy.length) summary.blocked++;
      } else if (res.status === 'unchanged' || res.status === 'ignored' || res.status === 'not-in-target') {
        summary.unchanged++;
      } else if (res.status === 'blocked') {
        summary.blocked++;
      } else if (res.status === 'error' || res.status === 'source-unavailable') {
        summary.failed++;
      }
    }

    return summary;
  }

  const [sourceMembers, targetMembers] = await Promise.all([
    fetchGuildMembersCached(sourceGuild),
    fetchGuildMembersCached(targetGuild),
  ]);
  await targetGuild.roles.fetch().catch(() => null);

  const summary: RoleSyncBatchResult = {
    targetGuildId: targetGuild.id,
    sourceGuildId: sourceGuild.id,
    mode: 'one-way',
    scanned: 0,
    updated: 0,
    unchanged: 0,
    blocked: 0,
    failed: 0,
    results: [],
  };

  for (const targetMember of targetMembers.values()) {
    if (targetMember.user?.bot) continue;
    summary.scanned++;
    const sourceMember = sourceMembers.get(targetMember.id) ?? null;
    const res = await syncMemberRolesFromSource({
      sourceGuild,
      targetGuild,
      userId: targetMember.id,
      sourceMember,
      targetMember,
      actorId,
      reason,
      dryRun,
    });
    summary.results.push(res);
    if (res.status === 'updated') {
      summary.updated++;
      if (res.blockedHierarchy.length) summary.blocked++;
    } else if (res.status === 'unchanged' || res.status === 'ignored') {
      summary.unchanged++;
    } else if (res.status === 'blocked') {
      summary.blocked++;
    } else if (res.status === 'error' || res.status === 'source-unavailable') {
      summary.failed++;
    }
  }

  return summary;
}

export async function syncAllConfiguredGuilds(client: Client): Promise<RoleSyncBatchResult[]> {
  const pairs = getConfiguredRoleSyncPairs();
  const summaries: RoleSyncBatchResult[] = [];
  for (const { sourceGuildId, targetGuildId, mode } of pairs) {
    const sourceGuild = client.guilds.cache.get(sourceGuildId);
    const targetGuild = client.guilds.cache.get(targetGuildId);
    if (!sourceGuild || !targetGuild) continue;
    if (mode === 'bidirectional') {
      const struct = await syncBidirectionalRoleStructure(sourceGuild, targetGuild, {
        reason: 'Startup role structure sync',
      });
      if (struct.definitions?.status === 'updated' || struct.order?.status === 'updated') {
        console.log('[role-sync] Startup structure sync:', JSON.stringify({
          sourceGuildId: struct.sourceGuildId,
          targetGuildId: struct.targetGuildId,
          defsUpdated: struct.definitions?.changes.length ?? 0,
          orderUpdated: struct.order?.changes.length ?? 0,
          orderVerified: struct.order?.verified ?? true,
        }));
      }
    } else {
      await syncRoleDefinitionsBetweenGuilds(sourceGuild, targetGuild, { reason: 'Startup role definition sync' });
      await syncRolePositionsBetweenGuilds(sourceGuild, targetGuild, { reason: 'Startup role order sync' });
    }
    const batch = await syncAllTargetGuildMembers(sourceGuild, targetGuild, {
      reason: 'Startup UID role sync',
    });
    summaries.push(batch);
  }
  return summaries;
}

export function canAuthorizeRoleSync(interaction: ChatInputCommandInteraction<'cached'>): boolean {
  if (!isConfiguredGuildId(interaction.guildId)) return false;
  if (interaction.user.id === interaction.guild.ownerId) return true;
  if (isManagerPlus(interaction)) return true;
  if (isBotController(interaction.member)) return true;
  if (isAdministrator(interaction.member)) return true;
  return Boolean(interaction.member?.permissions?.has?.(PermissionsBitField.Flags.ManageRoles));
}

export async function executeRoleSync(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!canAuthorizeRoleSync(interaction)) {
    return interaction.editReply(
      withVisibility(
        errorPayload('Only Founder, Manager, Discord Developer, or Manage Roles staff can run `/role sync`.'),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
  }

  const pairs = getConfiguredRoleSyncPairs(interaction.guildId);
  if (!pairs.length) {
    return interaction.editReply(
      withVisibility(
        errorPayload('No `roleSync` mapping is configured for this server.'),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
  }

  const targetUser = interaction.options.getUser?.('user') ?? null;
  const dryRun = Boolean(interaction.options.getBoolean('dry_run'));
  const rawDirection = interaction.options.getString('direction');
  const direction: RoleSyncDirection =
    rawDirection === 'hq_to_main' || rawDirection === 'main_to_hq' ? rawDirection : 'auto';
  const rawScope = interaction.options.getString?.('scope');
  const scope: RoleSyncScope =
    rawScope === 'members' || rawScope === 'definitions' || rawScope === 'order' ? rawScope : 'all';
  const targetUid = targetUser?.id ?? null;

  const blocks: string[] = [];
  let totalUpdated = 0;
  let totalBlocked = 0;
  let totalFailed = 0;

  for (const { sourceGuildId, targetGuildId, mode } of pairs) {
    const sourceGuild = interaction.client.guilds.cache.get(sourceGuildId);
    const targetGuild = interaction.client.guilds.cache.get(targetGuildId);
    if (!sourceGuild || !targetGuild) {
      blocks.push(quoteLine('Pair', `Unavailable guild cache (${sourceGuildId} -> ${targetGuildId})`));
      totalFailed++;
      continue;
    }

    const structLines: string[] = [];
    if (!targetUid && scope !== 'members') {
      const wantDefs = scope === 'all' || scope === 'definitions';
      const wantOrder = scope === 'all' || scope === 'order';
      const struct = mode === 'bidirectional'
        ? await syncBidirectionalRoleStructure(sourceGuild, targetGuild, {
            direction,
            actorId: interaction.user.id,
            reason: `Manual role structure sync (${direction}) by ${interaction.user.id}`,
            dryRun,
            syncDefs: wantDefs,
            syncOrder: wantOrder,
          })
        : {
            sourceGuildId: sourceGuild.id,
            targetGuildId: targetGuild.id,
            definitions: wantDefs
              ? await syncRoleDefinitionsBetweenGuilds(sourceGuild, targetGuild, {
                  actorId: interaction.user.id,
                  reason: `Manual role definition sync by ${interaction.user.id}`,
                  dryRun,
                })
              : null,
            order: wantOrder
              ? await syncRolePositionsBetweenGuilds(sourceGuild, targetGuild, {
                  actorId: interaction.user.id,
                  reason: `Manual role order sync by ${interaction.user.id}`,
                  dryRun,
                })
              : null,
          };

      if (struct.definitions) {
        const d = struct.definitions;
        if (d.status === 'updated') totalUpdated += d.changes.length;
        if (d.status === 'blocked' || d.blocked.length) totalBlocked += d.blocked.length || 1;
        if (d.status === 'error') totalFailed++;
        structLines.push(quoteLine(
          dryRun ? 'Definitions (preview)' : 'Definitions',
          d.changes.length ? `${d.changes.length} role(s) (${d.changes.map((c) => escapeMarkdown(c.name)).slice(0, 6).join(', ')})` : d.status,
        ));
        if (d.permissionDiffs.length) {
          structLines.push(quoteLine(
            'Permission diffs skipped',
            d.permissionDiffs.map((p) => `\`${escapeMarkdown(p.name)}\``).join(', '),
          ));
        }
      }
      if (struct.order) {
        const o = struct.order;
        if (o.status === 'updated') totalUpdated += o.changes.length;
        if (o.status === 'blocked' || o.blocked.length) totalBlocked += o.blocked.length || 1;
        if (o.status === 'error') totalFailed++;
        structLines.push(quoteLine(
          dryRun ? 'Role order (preview)' : 'Role order',
          o.changes.length ? `${o.changes.length} role(s) reordered${dryRun ? '' : o.verified ? ' (verified)' : ' (partial)'}` : o.status,
        ));
      }
      if (scope !== 'all') {
        const pairTitle = mode === 'bidirectional'
          ? `**${escapeMarkdown(sourceGuild.name)} ↔ ${escapeMarkdown(targetGuild.name)}** (${direction})`
          : `**${escapeMarkdown(sourceGuild.name)} → ${escapeMarkdown(targetGuild.name)}**`;
        blocks.push([pairTitle, ...structLines].join('\n'));
        continue;
      }
    }

    if (targetUid) {
      let res: RoleSyncMemberResult;
      const biPair = mode === 'bidirectional'
        ? getBidirectionalPairs(sourceGuild.id).find((p) => p.pairKey === makePairKey(sourceGuild.id, targetGuild.id))
        : undefined;

      if (biPair) {
        const forceWinner = resolveForceWinner(direction, sourceGuild.id, targetGuild.id, biPair);
        const [auditA, auditB] = await Promise.all([
          fetchAuditRoleTimestamps(sourceGuild, collectManagedIdsSet(sourceGuild.id, biPair)),
          fetchAuditRoleTimestamps(targetGuild, collectManagedIdsSet(targetGuild.id, biPair)),
        ]);
        res = await resolveBidirectionalMemberSync({
          pair: biPair,
          guildA: sourceGuild,
          guildB: targetGuild,
          userId: targetUid,
          auditA,
          auditB,
          forceWinner,
          actorId: interaction.user.id,
          reason: `Manual UID sync (${direction}) by ${interaction.user.id}`,
          dryRun,
        });
      } else {
        res = await syncMemberRolesFromSource({
          sourceGuild,
          targetGuild,
          userId: targetUid,
          actorId: interaction.user.id,
          reason: `Manual UID sync by ${interaction.user.id}`,
          dryRun,
        });
      }

      if (res.status === 'updated') totalUpdated++;
      if (res.blockedHierarchy.length || res.status === 'blocked') totalBlocked++;
      if (res.status === 'error' || res.status === 'source-unavailable') totalFailed++;

      const lines = [
        `**Target Guild:** ${escapeMarkdown(interaction.client.guilds.cache.get(res.targetGuildId)?.name ?? res.targetGuildId)}`,
        quoteLine('User', `<@${targetUid}> (\`${targetUid}\`)`),
        quoteLine('Status', res.status),
        ...(res.added.length ? [quoteLine(dryRun ? 'Would add' : 'Added', res.added.map((id) => `<@&${id}>`).join(', '))] : []),
        ...(res.removed.length ? [quoteLine(dryRun ? 'Would remove' : 'Removed', res.removed.map((id) => `<@&${id}>`).join(', '))] : []),
        ...(res.blockedHierarchy.length
          ? [quoteLine('Blocked (hierarchy)', res.blockedHierarchy.map((id) => `<@&${id}>`).join(', '))]
          : []),
        ...(res.error ? [quoteLine('Note', truncate(res.error, 200))] : []),
      ];
      blocks.push(lines.join('\n'));
    } else {
      const batch = await syncAllTargetGuildMembers(sourceGuild, targetGuild, {
        actorId: interaction.user.id,
        reason: `Manual bulk UID sync (${direction}) by ${interaction.user.id}`,
        dryRun,
        direction,
      });
      totalUpdated += batch.updated;
      totalBlocked += batch.blocked;
      totalFailed += batch.failed;

      const changedPreview = batch.results
        .filter((r) => r.status === 'updated' || r.status === 'blocked')
        .slice(0, 8)
        .map((r) => {
          const delta: string[] = [];
          if (r.added.length) delta.push(`+${r.added.map((id) => `<@&${id}>`).join(', ')}`);
          if (r.removed.length) delta.push(`-${r.removed.map((id) => `<@&${id}>`).join(', ')}`);
          if (r.blockedHierarchy.length) delta.push(`blocked: ${r.blockedHierarchy.map((id) => `<@&${id}>`).join(', ')}`);
          return `<@${r.userId}> (\`${r.userId}\`): ${delta.join('  ·  ')}`;
        });

      const pairTitle = batch.mode === 'bidirectional'
        ? `**${escapeMarkdown(sourceGuild.name)} ↔ ${escapeMarkdown(targetGuild.name)}** (${direction})`
        : `**${escapeMarkdown(sourceGuild.name)} → ${escapeMarkdown(targetGuild.name)}**`;

      const lines = [
        pairTitle,
        ...structLines,
        quoteLine('Scanned', String(batch.scanned)),
        quoteLine(dryRun ? 'Would update' : 'Updated', String(batch.updated)),
        quoteLine('Unchanged', String(batch.unchanged)),
        ...(batch.blocked ? [quoteLine('Hierarchy blocked', String(batch.blocked))] : []),
        ...(batch.failed ? [quoteLine('Errors', String(batch.failed))] : []),
        ...(changedPreview.length ? ['', ...changedPreview] : []),
      ];
      blocks.push(lines.join('\n'));
    }
  }

  const color = totalFailed > 0 || totalBlocked > 0 ? COLORS.warn : COLORS.success;
  const payload = buildV2Payload({
    color,
    eyebrow: 'OPUS CLIENT  ·  UID ROLE SYNC',
    title: dryRun ? 'UID Role Sync Preview' : 'UID Role Sync Completed',
    subtitle: totalBlocked > 0
      ? `Updated **${totalUpdated}** member(s); **${totalBlocked}** item(s) blocked until Opus System sits above target roles.`
      : `Updated **${totalUpdated}** member(s) cleanly across configured targets.`,
    thumbnailUrl: interaction.guild.iconURL?.({ size: 128 }) ?? null,
    blocks,
    divideBlocks: true,
    footer: `Requested by <@${interaction.user.id}>`,
  });

  return interaction.editReply(withVisibility(payload, extraFlags) as Parameters<typeof interaction.editReply>[0]);
}
