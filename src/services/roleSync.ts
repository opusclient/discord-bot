import { AuditLogEvent, PermissionsBitField, escapeMarkdown } from 'discord.js';
import type { ChatInputCommandInteraction, Client, Collection, Guild, GuildMember } from 'discord.js';
import { configuredGuildIds, getGuildConfig, isConfiguredGuildId } from '../config.js';
import type { GuildConfig } from '../config.js';
import { COLORS } from '../constants.js';
import { getRoleSyncState, listRoleSyncStates, upsertRoleSyncState } from '../db.js';
import { baseEmbed, buildV2Payload, errorPayload, quoteLine, truncate, withVisibility } from '../utils/embeds.js';
import { isAdministrator, isBotController } from '../utils/permissions.js';
import { visibilityFlags } from '../utils/visibility.js';
import { sendModLog } from './log.js';
import { resolveWaitingRoomNoticeIfReady } from './onboarding.js';
import { isMemberUnderAuthorityReview, withAuthorizedRoleMutation } from './roleIntegrity.js';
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
const syncLocks = new Map<string, Promise<unknown>>();
const recentSyncWrites = new Map<string, { keysJson: string; expiresAt: number }>();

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
      '1579372027435814962';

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

    let forceWinner: 'A' | 'B' | null = null;
    if (direction === 'hq_to_main') {
      forceWinner = sourceGuild.id === biPair.primaryGuildId ? 'A' : 'B';
    } else if (direction === 'main_to_hq') {
      forceWinner = sourceGuild.id === biPair.primaryGuildId ? 'B' : 'A';
    }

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
  for (const { sourceGuildId, targetGuildId } of pairs) {
    const sourceGuild = client.guilds.cache.get(sourceGuildId);
    const targetGuild = client.guilds.cache.get(targetGuildId);
    if (!sourceGuild || !targetGuild) continue;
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

function parseSingleUid(input: string | null | undefined): string | null {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^<@!?(\d{17,20})>$/);
  if (match) return match[1];
  return /^\d{17,20}$/.test(trimmed) ? trimmed : null;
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

  const userInput = interaction.options.getString('user');
  const dryRun = Boolean(interaction.options.getBoolean('dry_run'));
  const rawDirection = interaction.options.getString('direction');
  const direction: RoleSyncDirection =
    rawDirection === 'hq_to_main' || rawDirection === 'main_to_hq' ? rawDirection : 'auto';
  const targetUid = parseSingleUid(userInput);
  if (userInput && !targetUid) {
    return interaction.editReply(
      withVisibility(
        errorPayload('Provide a valid Discord user ID or `@mention`, or leave `user` empty to sync all members.'),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
  }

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

    if (targetUid) {
      let res: RoleSyncMemberResult;
      const biPair = mode === 'bidirectional'
        ? getBidirectionalPairs(sourceGuild.id).find((p) => p.pairKey === makePairKey(sourceGuild.id, targetGuild.id))
        : undefined;

      if (biPair) {
        let forceWinner: 'A' | 'B' | null = null;
        if (direction === 'hq_to_main') forceWinner = sourceGuild.id === biPair.primaryGuildId ? 'A' : 'B';
        else if (direction === 'main_to_hq') forceWinner = sourceGuild.id === biPair.primaryGuildId ? 'B' : 'A';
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
