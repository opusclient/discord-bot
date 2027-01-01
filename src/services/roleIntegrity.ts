import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { AuditLogEvent, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import type { Guild, GuildAuditLogsEntry, GuildMember, PartialGuildMember, Role, RoleResolvable, Client, ButtonInteraction } from 'discord.js';
import { config, configuredGuildIds, getGuildConfig, isConfiguredGuildId } from '../config.js';
import { db } from '../db.js';
import { planRoleRestoration } from './authorityDecisions.js';
import type { AuthorityIncident, RoleConfiguration } from './authorityDecisions.js';
import { isMemberQuarantined } from './osiAntiNuke.js';
import {
  cleanRoleIds,
  ensureSecurityAlertChannel,
  fetchAuditActor,
  getAlertChannelId,
  getDangerousPermissionNames,
  isInternalMemberOp,
  isInternalRoleOp,
  isOsiExemptActor,
  isTrustedSupremeAuthority,
  osiMode,
  protectedRoleIds,
  readyGuilds,
  recordOsiEvent,
  safeOsiText,
  sameRoleIdSet,
  sendSecurityAlertEmbed,
  serializeRoleDefinition,
  setAlertChannelId,
  store,
} from './osiCore.js';
import type { OsiMode } from './osiCore.js';

type RoleDefinition = RoleConfiguration;

type RoleMutationRequest = {
  action: 'add' | 'remove' | 'set';
  roles: RoleResolvable | RoleResolvable[];
  reason: string;
  actorId?: string | null;
  lock?: boolean;
};

const clean = cleanRoleIds;
const same = sameRoleIdSet;
const fromMember = (member: GuildMember): string[] =>
  clean([...member.roles.cache.keys()].filter(id => id !== member.guild.id && !member.guild.roles.cache.get(id)?.managed));
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const busy = new Map<string, Promise<GuildMember>>();
const changes = new Set<string>();
const restoringRoleIds = new Set<string>();
let monitor: NodeJS.Timeout | null = null;
const resetMarker = new URL('../../data/authority-reset-baseline.once', import.meta.url);

export { protectedRoleIds };
export const authorityIntegrityMode = (): OsiMode => osiMode();

export function isMemberUnderAuthorityReview(guildId: string, memberId: string): boolean {
  if (authorityIntegrityMode() === 'off') return false;
  if (isMemberQuarantined(guildId, memberId)) return true;
  return Boolean(
    db.prepare(
      "SELECT 1 FROM authority_incidents WHERE guild_id=? AND target_id=? AND status IN ('pending','restore_pending','restore_failed') LIMIT 1"
    ).get(guildId, memberId)
  );
}

const getSnapshot = (guildId: string, memberId: string): string[] | null => {
  const row = db.prepare('SELECT roles_json FROM authority_member_snapshots WHERE guild_id = ? AND member_id = ?').get(guildId, memberId);
  return row ? JSON.parse(String(row.roles_json)) : null;
};

const putSnapshot = (guildId: string, memberId: string, roleIds: string[]) => db.prepare(
  'INSERT INTO authority_member_snapshots (guild_id,member_id,roles_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(guild_id,member_id) DO UPDATE SET roles_json=excluded.roles_json,updated_at=excluded.updated_at'
).run(guildId, memberId, JSON.stringify(clean(roleIds)), Date.now());

const recordIntent = (id: string, guildId: string, memberId: string, actorId: string | null, before: string[], after: string[], reason: string) => db.prepare(
  "INSERT INTO authority_member_intents(id,guild_id,member_id,actor_id,before_json,after_json,reason,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'prepared',?,?)"
).run(id, guildId, memberId, actorId ?? null, JSON.stringify(before), JSON.stringify(after), reason, Date.now(), Date.now());

const markIntent = (id: string, status: string) =>
  db.prepare('UPDATE authority_member_intents SET status=?, updated_at=? WHERE id=?').run(status, Date.now(), id);

const pendingIntent = (guildId: string, memberId: string, roles: string[]): boolean => db.prepare(
  "SELECT * FROM authority_member_intents WHERE guild_id=? AND member_id=? AND status='prepared' ORDER BY created_at DESC LIMIT 12"
).all(guildId, memberId).some(row => same(JSON.parse(String(row.after_json)), roles) && Date.now() - Number(row.created_at) < 10000);

const conflictSince = (incident: AuthorityIncident, roleIds: string[]): string[] => {
  const rows = db.prepare(
    "SELECT before_json, after_json FROM authority_member_intents WHERE guild_id=? AND member_id=? AND status='confirmed' AND created_at > ?"
  ).all(incident.guild_id, incident.target_id, Number(incident.created_at));
  const important = new Set<string>(roleIds);
  return [...new Set(rows.flatMap(row => {
    const a = JSON.parse(String(row.before_json));
    const b = JSON.parse(String(row.after_json));
    return [...new Set([...a, ...b])].filter(id => important.has(id) && a.includes(id) !== b.includes(id));
  }))];
};

function roleSnapshot(guildId: string, roleId: string): RoleDefinition | null {
  const row = db.prepare('SELECT definition_json FROM authority_role_snapshots WHERE guild_id=? AND role_id=?').get(guildId, roleId);
  return row ? JSON.parse(String(row.definition_json)) : null;
}

export function saveRoleSnapshot(role: Role): void {
  db.prepare(
    'INSERT INTO authority_role_snapshots(guild_id,role_id,definition_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(guild_id,role_id) DO UPDATE SET definition_json=excluded.definition_json,updated_at=excluded.updated_at'
  ).run(role.guild.id, role.id, JSON.stringify(serializeRoleDefinition(role)), Date.now());
}

function sameRoleSecurityProps(a: RoleDefinition, b: RoleDefinition): boolean {
  return (
    a.name === b.name &&
    a.permissions === b.permissions &&
    a.color === b.color &&
    a.hoist === b.hoist &&
    a.mentionable === b.mentionable &&
    a.managed === b.managed
  );
}

export async function withAuthorizedRoleMutation(
  member: GuildMember,
  { action, roles, reason, actorId = null, lock = true }: RoleMutationRequest
): Promise<GuildMember> {
  if (!['add', 'remove', 'set'].includes(action)) throw new Error('Invalid role action');
  const mode = authorityIntegrityMode();
  if (mode === 'enforce' && !readyGuilds.has(member.guild.id)) {
    throw new Error('Authority integrity has not initialized; role mutations are blocked');
  }
  if (mode !== 'off' && !isInternalMemberOp(member.guild.id, member.id) && isMemberQuarantined(member.guild.id, member.id)) {
    throw new Error('This member is under active OSI quarantine. Only the Server Owner may release them.');
  }

  const work = async () => {
    const current = await member.guild.members.fetch({ user: member.id, force: true, cache: true });
    const before = fromMember(current);
    const inputs = (Array.isArray(roles) ? roles : [roles]).map(role => String(typeof role === 'string' ? role : role.id)).filter(Boolean);
    const after = action === 'set' ? clean(inputs.filter(id => !current.guild.roles.cache.get(id)?.managed)) :
      action === 'add' ? clean([...before, ...inputs]) :
        before.filter(id => !inputs.includes(id));
    if (same(before, after)) return current;
    const supremeRoleId = getGuildConfig(member.guild.id).supremeAuthorityRoleId;
    if (supremeRoleId && before.includes(supremeRoleId) !== after.includes(supremeRoleId)) {
      throw new Error('Supreme Authority membership cannot be changed through bot role mutations.');
    }

    const trackAuthority = mode !== 'off';
    const id = trackAuthority ? randomUUID() : null;
    if (id) recordIntent(id, member.guild.id, member.id, actorId, before, after, reason);
    try {
      const me = current.guild.members.me ?? (typeof current.guild.members.fetchMe === 'function'
        ? await current.guild.members.fetchMe().catch(() => null)
        : null);
      const botHighest = me?.roles?.highest?.position ?? 0;
      const hasRoleAtOrAboveBot = botHighest > 0 && [...current.roles.cache.values()].some(
        role => role.id !== current.guild.id && typeof role.position === 'number' && role.position >= botHighest
      );
      if (hasRoleAtOrAboveBot && typeof current.roles.add === 'function' && typeof current.roles.remove === 'function') {
        const addedIds = after.filter(roleId => !before.includes(roleId));
        const removedIds = before.filter(roleId => !after.includes(roleId));
        for (const roleId of [...addedIds, ...removedIds]) {
          const role = current.guild.roles.cache.get(roleId);
          if (role && role.position >= botHighest) {
            throw new Error(`Role "${role.name}" is at or above the bot in the role hierarchy.`);
          }
        }
        // Singular PUT/DELETE routes succeed on members holding higher roles, whereas PATCH roles.set fails with 50013.
        for (const roleId of removedIds) {
          await current.roles.remove(roleId, reason);
        }
        for (const roleId of addedIds) {
          await current.roles.add(roleId, reason);
        }
      } else if (action === 'set') {
        await current.roles.set([...new Set([...after, ...[...current.roles.cache.values()].filter(r => r.managed).map(r => r.id)])], reason);
      } else if (action === 'add') {
        await current.roles.add(roles, reason);
      } else {
        await current.roles.remove(roles, reason);
      }
      const verified = await member.guild.members.fetch({ user: member.id, force: true, cache: true });
      const actual = fromMember(verified);
      if (!same(actual, after)) throw new Error('Role authorization did not verify Discord role state');
      if (id) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const trustedBefore = getSnapshot(member.guild.id, member.id);
          const trustedAfter = !trustedBefore || action === 'set' ? after :
            action === 'add' ? clean([...trustedBefore, ...inputs]) :
              trustedBefore.filter(roleId => !inputs.includes(roleId));
          putSnapshot(member.guild.id, member.id, trustedAfter);
          markIntent(id, 'confirmed');
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }
      return verified;
    } catch (error) {
      if (id) markIntent(id, 'failed');
      throw error;
    }
  };
  if (!lock) return work();
  const key = member.guild.id + ':' + member.id;
  const previous = busy.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  busy.set(key, next);
  try { return await next; } finally { if (busy.get(key) === next) busy.delete(key); }
}

function entryRoleIds(entry: GuildAuditLogsEntry, key: '$add' | '$remove'): string[] {
  return (entry.changes ?? [])
    .filter(c => c.key === key)
    .flatMap(c => (Array.isArray(c.new) ? c.new : []).map((r: { id?: string }) => String(r?.id ?? '')))
    .filter(Boolean);
}

async function resolveMemberRoleActor(
  guild: Guild,
  memberId: string,
  before: string[],
  after: string[],
  time: number = Date.now(),
  windowMs: number = 12000
): Promise<{ entry: GuildAuditLogsEntry | null; executorIds: string[] }> {
  const logs = await guild.fetchAuditLogs({
    type: AuditLogEvent.MemberRoleUpdate,
    limit: windowMs > 12000 ? 30 : 15
  }).catch(() => null);
  if (!logs) return { entry: null, executorIds: [] };
  const added = after.filter(id => !before.includes(id));
  const removed = before.filter(id => !after.includes(id));
  const recent = [...logs.entries.values()].filter(entry =>
    entry.targetId === memberId && Math.abs(Number(entry.createdTimestamp) - time) < windowMs
  );
  const single = recent.find(entry => {
    const add = entryRoleIds(entry, '$add');
    const remove = entryRoleIds(entry, '$remove');
    return added.every(id => add.includes(id)) && removed.every(id => remove.includes(id));
  }) ?? null;
  if (single) {
    return { entry: single, executorIds: single.executorId ? [single.executorId] : [] };
  }
  const relevant = recent.filter(entry => {
    const add = entryRoleIds(entry, '$add');
    const remove = entryRoleIds(entry, '$remove');
    return added.some(id => add.includes(id)) || removed.some(id => remove.includes(id));
  });
  if (relevant.length === 0) return { entry: null, executorIds: [] };
  const unionAdd = new Set(relevant.flatMap(entry => entryRoleIds(entry, '$add')));
  const unionRemove = new Set(relevant.flatMap(entry => entryRoleIds(entry, '$remove')));
  if (!added.every(id => unionAdd.has(id)) || !removed.every(id => unionRemove.has(id))) {
    return { entry: null, executorIds: [] };
  }
  const executorIds = [...new Set(relevant.map(entry => entry.executorId).filter((id): id is string => Boolean(id)))];
  return { entry: relevant[0] ?? null, executorIds };
}

function classify(guild: Guild, before: string[], after: string[]): { level: number; changed: string[] } {
  const ids = [...new Set([...before, ...after])].filter(id => before.includes(id) !== after.includes(id));
  const sensitive = protectedRoleIds(guild.id);
  const critical = ids.some(id => {
    if (sensitive.has(id)) return true;
    const role = guild.roles.cache.get(id);
    return Boolean(role && getDangerousPermissionNames(role.permissions.bitfield).length > 0);
  });
  return { level: critical ? 3 : ids.length > 2 ? 2 : 1, changed: ids };
}

async function alert(
  guild: Guild,
  incident: AuthorityIncident | null,
  { actorId = null, description = '', buttons = true }: { actorId?: string | null; description?: string; buttons?: boolean } = {}
) {
  if (!incident) return;
  const components = buttons && ['pending', 'kept_manager', 'kept_founder', 'kept_supreme'].includes(incident.status)
    ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('oai:keep:' + incident.id).setLabel('Keep Changes').setStyle(ButtonStyle.Secondary).setDisabled(incident.status !== 'pending'),
      new ButtonBuilder().setCustomId('oai:restore:' + incident.id).setLabel(incident.status === 'kept_manager' ? 'Founder Revert' : ['kept_founder', 'kept_supreme'].includes(incident.status) ? 'Supreme Review' : 'Restore Previous State').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('oai:details:' + incident.id).setLabel('View Diff').setStyle(ButtonStyle.Primary)
    )]
    : [];
  const ok = await sendSecurityAlertEmbed(guild, {
    title: 'OPUS SECURITY INTEGRITY / INCIDENT #' + incident.id,
    level: incident.level,
    description: '**Level:** ' + incident.level + '\n**Status:** ' + incident.status +
      '\n**Target:** ' + (incident.target_id ? '<@' + incident.target_id + '>' : 'Unknown') +
      '\n**Actor:** ' + (actorId ? '<@' + actorId + '>' : 'Unverified') +
      '\n' + safeOsiText(description, 1400),
    components,
  });
  if (!ok) {
    console.error('[OSI] Alert channel unavailable:', incident.id, description);
  }
}

async function incidentForDrift(member: GuildMember, before: string[], after: string[], source: string): Promise<AuthorityIncident | null> {
  const { level, changed } = classify(member.guild, before, after);
  if (changed.length === 0) return null;
  const key = member.guild.id + ':' + member.id + ':' + Date.now() + ':' + createHash('sha256').update(JSON.stringify([before, after, source])).digest('hex').slice(0, 12);
  const resolution = await resolveMemberRoleActor(
    member.guild,
    member.id,
    before,
    after,
    Date.now(),
    source === 'live' ? 12000 : 3600_000
  );
  const includeOwner = authorityIntegrityMode() === 'enforce';
  if (resolution.executorIds.length > 0) {
    const exemptChecks = await Promise.all(
      resolution.executorIds.map(id => isOsiExemptActor(member.guild, id, member.guild.client?.user?.id, { includeOwner, scope: 'members' }))
    );
    if (exemptChecks.every(Boolean)) {
      putSnapshot(member.guild.id, member.id, after);
      const nonBotActors = resolution.executorIds.filter(id => id !== member.guild.client?.user?.id);
      if (nonBotActors.length > 0) {
        recordOsiEvent({
          guildId: member.guild.id,
          category: 'authority',
          bucket: 'memberRoleUpdate',
          actorId: nonBotActors[0],
          targetId: member.id,
          severity: 1,
          actionTaken: 'exempt_role_change_recorded',
          details: { source, executorIds: nonBotActors, before, after, changed }
        });
      }
      return null;
    }
  }
  const actor = source === 'live' ? resolution.entry : null;
  const attributed = Boolean(actor && actor.executorId && actor.executorId !== member.guild.client.user?.id);
  const incident = store.open({
    guildId: member.guild.id,
    incidentKey: key,
    level: Math.max(level, 2),
    executorId: attributed && actor ? actor.executorId : null,
    targetId: member.id,
    beneficiaryId: member.id,
    beforeRoles: before,
    afterRoles: after,
    context: { source, severity: level, changed, auditId: actor?.id ?? null, actorAttribution: attributed ? 'verified' : 'unknown' }
  });
  const supremeRoleId = getGuildConfig(member.guild.id).supremeAuthorityRoleId;
  if (supremeRoleId && attributed && actor?.executorId && !changed.includes(supremeRoleId) && await isTrustedSupremeAuthority(member.guild, actor.executorId)) {
    const auditAdded = (actor.changes ?? []).filter(c => c.key === '$add').flatMap(c => (Array.isArray(c.new) ? c.new : []).map(r => r.id));
    const auditRemoved = (actor.changes ?? []).filter(c => c.key === '$remove').flatMap(c => (Array.isArray(c.new) ? c.new : []).map(r => r.id));
    if (same(auditAdded, after.filter(id => !before.includes(id))) && same(auditRemoved, before.filter(id => !after.includes(id)))) {
      const accepted = store.updateWithJournal(incident, { status: 'kept_supreme', decision_actor_id: actor.executorId, decision_at: Date.now() }, 'supreme_role_change_verified', actor.executorId, { auditId: actor.id });
      putSnapshot(member.guild.id, member.id, after);
      return accepted;
    }
  }
  return incident;
}

async function restoreMemberIncident(guild: Guild, incident: AuthorityIncident, actorId: string): Promise<{ verified: boolean }> {
  if (!incident.target_id) throw new Error('Authority incident has no target member');
  if (incident.context.kind?.startsWith('role_')) throw new Error('Role definition restoration requires dedicated review');
  const member = await guild.members.fetch({ user: incident.target_id, force: true, cache: true });
  if (!member) throw new Error('Member is no longer present');
  const changed = [...new Set([...incident.beforeRoles, ...incident.afterRoles])]
    .filter(id => incident.beforeRoles.includes(id) !== incident.afterRoles.includes(id));
  const conflicts = conflictSince(incident, changed);
  const desired = planRoleRestoration(incident, fromMember(member), { conflictRoleIds: conflicts });
  const bot = guild.members.me ?? await guild.members.fetchMe();
  for (const id of changed) {
    const role = guild.roles.cache.get(id) ?? await guild.roles.fetch(id).catch(() => null);
    if (!role || role.managed || role.position >= bot.roles.highest.position) {
      throw new Error('Cannot restore unavailable or higher role: ' + id);
    }
  }
  await withAuthorizedRoleMutation(member, {
    action: 'set',
    roles: desired,
    reason: 'Opus Security Integrity incident #' + incident.id + ' restored by ' + actorId,
    actorId
  });
  const verified = await guild.members.fetch({ user: incident.target_id, force: true, cache: true });
  return { verified: same(fromMember(verified), desired) };
}

export function acceptCurrentAuthorityBaseline(guild: Guild, { epochKey = 'owner-accepted-20261121' }: { epochKey?: string } = {}) {
  if (!guild || !isConfiguredGuildId(guild.id)) throw new Error('Cannot accept baseline for an unrelated guild');
  const previous = db.prepare('SELECT * FROM authority_baseline_epochs WHERE guild_id=? AND epoch_key=?').get(guild.id, epochKey);
  if (previous) return { alreadyAccepted: true, members: previous.members, roles: previous.roles, incidents: previous.incidents, acceptedAt: previous.accepted_at };
  const members = [...guild.members.cache.values()];
  const roles = [...guild.roles.cache.values()];
  const unresolved = db.prepare(
    "SELECT id,status FROM authority_incidents WHERE guild_id=? AND status IN ('pending','restore_pending','restore_failed','kept_manager')"
  ).all(guild.id);
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const incident of unresolved) {
      db.prepare("UPDATE authority_incidents SET status='accepted_baseline',updated_at=?,decision_at=? WHERE id=?")
        .run(now, now, incident.id);
      store.appendJournal(guild.id, Number(incident.id), 'owner_accepted_prior_state', guild.client.user?.id ?? null,
        { previousStatus: incident.status, reason: 'Owner accepted OSI baseline cleanly.', cutoff: now }, now);
    }
    db.prepare('DELETE FROM authority_member_snapshots WHERE guild_id=?').run(guild.id);
    db.prepare('DELETE FROM authority_role_snapshots WHERE guild_id=?').run(guild.id);
    db.prepare("UPDATE authority_member_intents SET status='failed',updated_at=? WHERE guild_id=? AND status='prepared' AND created_at <= ?")
      .run(now, guild.id, now);
    for (const role of roles) saveRoleSnapshot(role);
    for (const member of members) putSnapshot(guild.id, member.id, fromMember(member));
    db.prepare('INSERT INTO authority_baseline_epochs(guild_id,epoch_key,accepted_at,members,roles,incidents) VALUES (?,?,?,?,?,?)')
      .run(guild.id, epochKey, now, members.length, roles.length, unresolved.length);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { alreadyAccepted: false, members: members.length, roles: roles.length, incidents: unresolved.length, acceptedAt: now };
}

function hasUnresolvedRoleIncident(guildId: string, roleId: string): boolean {
  return Boolean(
    db.prepare(
      "SELECT 1 FROM authority_incidents WHERE guild_id=? AND target_id=? AND status IN ('pending','restore_pending','restore_failed') LIMIT 1"
    ).get(guildId, roleId)
  );
}

export async function initializeAuthorityIntegrity(guild: Guild) {
  if (!guild || !isConfiguredGuildId(guild.id)) return null;
  if (authorityIntegrityMode() === 'off') {
    readyGuilds.delete(guild.id);
    setAlertChannelId(null, guild.id);
    console.info('[OSI] Disabled (OPUS_SECURITY_MODE/OPUS_AUTHORITY_MODE=off)');
    return { disabled: true, baseline: false, added: 0, drift: 0, alertId: null, mode: 'off' };
  }
  await guild.roles.fetch();
  await guild.members.fetch();
  const auditCount = Number(db.prepare('SELECT COUNT(*) AS count FROM authority_member_snapshots WHERE guild_id=?').get(guild.id)?.count ?? 0);
  const roleCount = Number(db.prepare('SELECT COUNT(*) AS count FROM authority_role_snapshots WHERE guild_id=?').get(guild.id)?.count ?? 0);
  const baseline = auditCount === 0 && roleCount === 0;
  if (!store.verifyJournal(guild.id)) throw new Error('Authority journal integrity check failed');
  await ensureSecurityAlertChannel(guild);
  if (existsSync(resetMarker)) {
    const customEpoch = readFileSync(resetMarker, 'utf8').trim() || 'owner-accepted-20261121';
    const accepted = acceptCurrentAuthorityBaseline(guild, { epochKey: customEpoch });
    unlinkSync(resetMarker);
    readyGuilds.add(guild.id);
    console.info('[OSI] Fresh baseline accepted silently:', JSON.stringify({ ...accepted, mode: authorityIntegrityMode() }));
    return { baseline: true, accepted, alertId: getAlertChannelId(guild.id), mode: authorityIntegrityMode() };
  }
  for (const role of guild.roles.cache.values()) {
    const expected = roleSnapshot(guild.id, role.id);
    const liveDef = serializeRoleDefinition(role);
    if (!expected) {
      if (baseline) {
        saveRoleSnapshot(role);
      } else {
        const audit = await fetchAuditActor(guild, AuditLogEvent.RoleCreate, role.id, { windowMs: 3600_000 });
        if (audit.actorId && await isOsiExemptActor(guild, audit.actorId, guild.client.user?.id, { includeOwner: authorityIntegrityMode() === 'enforce', scope: 'roles' })) {
          saveRoleSnapshot(role);
        } else if (!hasUnresolvedRoleIncident(guild.id, role.id)) {
          const incident = await openRoleIncident(guild, role.id, 'role_created', null, liveDef, AuditLogEvent.RoleCreate);
          await alert(guild, incident, { actorId: incident.executor_id, description: 'Untracked role appeared during downtime. Founder review required.' });
        }
      }
    } else if (!sameRoleSecurityProps(expected, liveDef)) {
      const audit = await fetchAuditActor(guild, AuditLogEvent.RoleUpdate, role.id, { windowMs: 3600_000 });
      if (audit.actorId && await isOsiExemptActor(guild, audit.actorId, guild.client.user?.id, { includeOwner: authorityIntegrityMode() === 'enforce', scope: 'roles' })) {
        saveRoleSnapshot(role);
      } else if (!hasUnresolvedRoleIncident(guild.id, role.id)) {
        const incident = await openRoleIncident(guild, role.id, 'role_definition', expected, liveDef, AuditLogEvent.RoleUpdate);
        await alert(guild, incident, { actorId: incident.executor_id, description: 'Role security definition drift after downtime. Manual review required.' });
      }
    } else if (expected.position !== liveDef.position) {
      saveRoleSnapshot(role);
    }
  }
  if (!baseline) {
    for (const row of db.prepare('SELECT role_id,definition_json FROM authority_role_snapshots WHERE guild_id=?').all(guild.id)) {
      const missingRoleId = String(row.role_id);
      if (guild.roles.cache.has(missingRoleId)) continue;
      const audit = await fetchAuditActor(guild, AuditLogEvent.RoleDelete, missingRoleId, { windowMs: 3600_000 });
      if (audit.actorId && await isOsiExemptActor(guild, audit.actorId, guild.client.user?.id, { includeOwner: authorityIntegrityMode() === 'enforce', scope: 'roles' })) {
        db.prepare('DELETE FROM authority_role_snapshots WHERE guild_id=? AND role_id=?').run(guild.id, missingRoleId);
        continue;
      }
      if (hasUnresolvedRoleIncident(guild.id, missingRoleId)) continue;
      const incident = await openRoleIncident(guild, missingRoleId, 'role_deleted', JSON.parse(String(row.definition_json)), null, AuditLogEvent.RoleDelete);
      await alert(guild, incident, { actorId: incident.executor_id, description: 'A trusted role disappeared during downtime. Original role ID cannot be recovered.' });
    }
  }
  let added = 0;
  let drift = 0;
  for (const member of guild.members.cache.values()) {
    const actual = fromMember(member);
    const expected = getSnapshot(guild.id, member.id);
    if (!expected && (baseline || actual.length === 0)) {
      putSnapshot(guild.id, member.id, actual);
      added++;
    } else if ((!expected || !same(expected, actual)) && !pendingIntent(guild.id, member.id, actual) && !isMemberUnderAuthorityReview(guild.id, member.id)) {
      const incident = await incidentForDrift(member, expected ?? [], actual, 'startup');
      if (incident) {
        drift++;
        await alert(guild, incident, { description: 'Changes occurred while the bot was offline or history is incomplete. Founder review required.' });
      }
    }
  }
  readyGuilds.add(guild.id);
  console.info('[OSI] Initialized', JSON.stringify({ guildId: guild.id, baseline, added, drift, alertId: getAlertChannelId(guild.id), mode: authorityIntegrityMode() }));
  return { baseline, added, drift, alertId: getAlertChannelId(guild.id), mode: authorityIntegrityMode() };
}

export async function evaluateMemberRoleUpdate(previous: GuildMember, member: GuildMember): Promise<void> {
  if (authorityIntegrityMode() === 'off' || !isConfiguredGuildId(member.guild?.id) || !readyGuilds.has(member.guild.id)) return;
  if (isInternalMemberOp(member.guild.id, member.id)) return;
  const actual = fromMember(member);
  const expected = getSnapshot(member.guild.id, member.id);
  if (!expected) {
    putSnapshot(member.guild.id, member.id, actual);
    return;
  }
  if (same(expected, actual) || pendingIntent(member.guild.id, member.id, actual)) return;
  const key = member.guild.id + ':' + member.id;
  if (changes.has(key)) return;
  changes.add(key);
  try {
    await delay(900);
    if (isInternalMemberOp(member.guild.id, member.id) || isMemberQuarantined(member.guild.id, member.id)) return;
    const fresh = await member.guild.members.fetch({ user: member.id, force: true, cache: true });
    const updated = fromMember(fresh);
    const trusted = getSnapshot(member.guild.id, member.id);
    if (!trusted || same(trusted, updated) || pendingIntent(member.guild.id, member.id, updated)) return;
    const incident = await incidentForDrift(fresh, trusted, updated, 'live');
    if (!incident || incident.status !== 'pending') return;
    const canAuto = authorityIntegrityMode() === 'enforce' && (incident.context.changed?.length ?? 0) <= 2;
    if (canAuto) {
      try {
        await store.autoRestore({
          incidentId: incident.id,
          botId: member.guild.client.user?.id ?? 'system',
          restore: row => restoreMemberIncident(member.guild, row, member.guild.client.user?.id ?? 'system')
        });
        await alert(member.guild, store.get(incident.id), {
          actorId: incident.executor_id,
          description: 'Unexpected role mutation was reverted and verified.',
          buttons: false
        });
      } catch (error) {
        await alert(member.guild, store.get(incident.id), {
          actorId: incident.executor_id,
          description: 'Automatic restoration failed: ' + safeOsiText(error instanceof Error ? error.message : error, 500)
        });
      }
    } else {
      await alert(member.guild, incident, {
        actorId: incident.executor_id,
        description: 'Untrusted role change detected. Awaiting review; unauthorized changes have not been trusted.'
      });
    }
  } finally {
    changes.delete(key);
  }
}

async function roleAuditActor(guild: Guild, roleId: string, action: AuditLogEvent) {
  const audit = await fetchAuditActor(guild, action, roleId, { windowMs: 12000 });
  return { actorId: audit.actorId, auditId: audit.auditId };
}

async function restoreRoleDefinitionIncident(guild: Guild, incident: AuthorityIncident, actorId: string): Promise<{ verified: boolean }> {
  if (!incident.target_id) throw new Error('Authority role incident has no target role');
  const kind = incident.context.kind;
  const role = await guild.roles.fetch(incident.target_id).catch(() => null);
  const me = guild.members.me ?? await guild.members.fetchMe();
  if (kind === 'role_deleted') throw new Error('Deleted role IDs cannot be recreated in Discord');
  if (!role || role.managed || role.position >= me.roles.highest.position) {
    throw new Error('The role cannot be restored due to Discord hierarchy or missing role');
  }
  const current = serializeRoleDefinition(role);
  if (incident.context.after && !sameRoleSecurityProps(current, incident.context.after)) {
    throw new Error('Role configuration changed again; manual conflict resolution required');
  }
  restoringRoleIds.add(role.id);
  try {
    if (kind === 'role_created') {
      const rows = db.prepare(
        "SELECT COUNT(*) AS n FROM authority_member_intents WHERE guild_id=? AND status='confirmed' AND (after_json LIKE ? OR before_json LIKE ?) AND created_at > ?"
      ).get(guild.id, '%"' + role.id + '"%', '%"' + role.id + '"%', incident.created_at);
      if (Number(rows?.n ?? 0) > 0) throw new Error('Later authorized operations depend on this new role');
      await role.delete('Opus Security Integrity incident #' + incident.id + ' restored by ' + actorId);
      db.prepare('DELETE FROM authority_role_snapshots WHERE guild_id=? AND role_id=?').run(guild.id, role.id);
      return { verified: !(await guild.roles.fetch(role.id).catch(() => null)) };
    }
    const before = incident.context.before;
    if (!before) throw new Error('Trusted role definition is missing');
    await role.edit({
      name: before.name,
      permissions: BigInt(before.permissions),
      color: before.color,
      hoist: before.hoist,
      mentionable: before.mentionable,
      reason: 'Opus Security Integrity incident #' + incident.id + ' restored by ' + actorId
    });
    const verified = await guild.roles.fetch(role.id, { force: true }).catch(() => null);
    return { verified: Boolean(verified && sameRoleSecurityProps(serializeRoleDefinition(verified), before)) };
  } finally {
    restoringRoleIds.delete(role.id);
  }
}

async function openRoleIncident(
  guild: Guild,
  roleId: string,
  kind: string,
  before: RoleDefinition | null,
  after: RoleDefinition | null,
  action: AuditLogEvent
): Promise<AuthorityIncident> {
  const audit = await roleAuditActor(guild, roleId, action);
  const involvedUserIds = db.prepare('SELECT member_id,roles_json FROM authority_member_snapshots WHERE guild_id=?').all(guild.id)
    .filter(row => JSON.parse(String(row.roles_json)).includes(roleId)).map(row => String(row.member_id));
  return store.open({
    guildId: guild.id,
    incidentKey: kind + ':' + roleId + ':' + Date.now(),
    level: 3,
    executorId: audit.actorId,
    targetId: roleId,
    beforeRoles: [],
    afterRoles: [],
    context: {
      kind,
      before,
      after,
      auditId: audit.auditId,
      involvedUserIds,
      actorAttribution: audit.actorId ? 'verified' : 'unknown'
    }
  });
}

export async function evaluateRoleDefinitionCreate(role: Role): Promise<void> {
  if (authorityIntegrityMode() === 'off' || !isConfiguredGuildId(role.guild?.id) || !readyGuilds.has(role.guild.id)) return;
  if (restoringRoleIds.has(role.id) || isInternalRoleOp(role.id) || isInternalRoleOp('__creating__') || roleSnapshot(role.guild.id, role.id)) return;
  const audit = await roleAuditActor(role.guild, role.id, AuditLogEvent.RoleCreate);
  if (audit.actorId && await isOsiExemptActor(role.guild, audit.actorId, role.guild.client.user?.id, { includeOwner: authorityIntegrityMode() === 'enforce', scope: 'roles' })) {
    saveRoleSnapshot(role);
    return;
  }
  const incident = await openRoleIncident(role.guild, role.id, 'role_created', null, serializeRoleDefinition(role), AuditLogEvent.RoleCreate);
  await alert(role.guild, incident, {
    actorId: incident.executor_id,
    description: 'A role was created outside the recorded OSI authorization history.'
  });
}

export async function evaluateRoleDefinitionDelete(role: Pick<Role, 'guild' | 'id'>): Promise<void> {
  if (authorityIntegrityMode() === 'off' || !isConfiguredGuildId(role.guild?.id) || !readyGuilds.has(role.guild.id)) return;
  if (restoringRoleIds.has(role.id) || isInternalRoleOp(role.id)) return;
  const audit = await roleAuditActor(role.guild, role.id, AuditLogEvent.RoleDelete);
  if (audit.actorId && await isOsiExemptActor(role.guild, audit.actorId, role.guild.client.user?.id, { includeOwner: authorityIntegrityMode() === 'enforce', scope: 'roles' })) {
    db.prepare('DELETE FROM authority_role_snapshots WHERE guild_id=? AND role_id=?').run(role.guild.id, role.id);
    return;
  }
  if (hasUnresolvedRoleIncident(role.guild.id, role.id)) return;
  const before = roleSnapshot(role.guild.id, role.id);
  const incident = await openRoleIncident(role.guild, role.id, 'role_deleted', before, null, AuditLogEvent.RoleDelete);
  await alert(role.guild, incident, {
    actorId: incident.executor_id,
    description: 'A Discord role was deleted outside Opus System.'
  });
}

export async function evaluateRoleDefinitionUpdate(
  previous: Role | null,
  role: Role,
  { source = 'live' }: { source?: string } = {}
): Promise<void> {
  if (authorityIntegrityMode() === 'off' || !isConfiguredGuildId(role.guild?.id) || !readyGuilds.has(role.guild.id)) return;
  if (restoringRoleIds.has(role.id) || isInternalRoleOp(role.id)) return;
  const before = roleSnapshot(role.guild.id, role.id);
  const after = serializeRoleDefinition(role);
  if (!before) {
    await evaluateRoleDefinitionCreate(role);
    return;
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  // Pure hierarchy position cascades caused by unrelated role creations/deletions are silently synced.
  if (sameRoleSecurityProps(before, after)) {
    saveRoleSnapshot(role);
    return;
  }
  const audit = await roleAuditActor(role.guild, role.id, AuditLogEvent.RoleUpdate);
  if (audit.actorId && await isOsiExemptActor(role.guild, audit.actorId, role.guild.client.user?.id, { includeOwner: authorityIntegrityMode() === 'enforce', scope: 'roles' })) {
    saveRoleSnapshot(role);
    return;
  }
  if (hasUnresolvedRoleIncident(role.guild.id, role.id)) return;
  const incident = await openRoleIncident(role.guild, role.id, 'role_definition', before, after, AuditLogEvent.RoleUpdate);
  const me = role.guild.members.me ?? await role.guild.members.fetchMe().catch(() => null);
  const belowBot = role.id === role.guild.id || (me ? role.position < me.roles.highest.position : false);
  const canAuto = source === 'live' && authorityIntegrityMode() === 'enforce' && !role.managed && belowBot;
  if (canAuto) {
    try {
      await store.autoRestore({
        incidentId: incident.id,
        botId: role.guild.client.user?.id ?? 'system',
        restore: row => restoreRoleDefinitionIncident(role.guild, row, role.guild.client.user?.id ?? 'system')
      });
      await alert(role.guild, store.get(incident.id), {
        actorId: incident.executor_id,
        description: 'Unauthorized role configuration edit reverted and verified.',
        buttons: false
      });
      return;
    } catch (error) {
      await alert(role.guild, store.get(incident.id), {
        actorId: incident.executor_id,
        description: 'Role restoration failed: ' + safeOsiText(error instanceof Error ? error.message : error, 500)
      });
      return;
    }
  }
  await alert(role.guild, incident, {
    actorId: incident.executor_id,
    description: 'Role definition change requires review, or automatic rollback is unavailable in the current mode.'
  });
}

export async function notifyFounderOfManagerDecision(
  interaction: ButtonInteraction<'cached'>,
  incident: AuthorityIncident,
  outcome: AuthorityIncident,
  action: string
): Promise<boolean> {
  if (interaction.user.id === interaction.guild.ownerId) return false;
  if (!interaction.member.roles.cache.has(getGuildConfig(interaction.guildId).roleBranches.manager)) return false;
  if (!['keep', 'restore'].includes(action)) return false;
  const owner = await interaction.client.users.fetch(interaction.guild.ownerId).catch(() => null);
  if (!owner) {
    console.warn('[OSI] Cannot notify Founder for incident #' + incident.id + ': user fetch failed');
    return false;
  }
  const result = action === 'keep' ? 'KEEP CHANGES' : 'RESTORE PREVIOUS STATE';
  const body = [
    'Opus Security Integrity — Manager decision',
    'Incident: #' + incident.id + ' | Level ' + incident.level,
    'Manager ID: ' + interaction.user.id,
    'Decision: ' + result,
    'Status: ' + outcome.status,
    'Target ID: ' + (incident.target_id ?? 'N/A'),
    'Founder retains final authority to override Manager approval.'
  ].join('\n');
  try {
    await owner.send({ content: body, allowedMentions: { parse: [] } });
    return true;
  } catch (error) {
    console.warn('[OSI] Founder DM delivery failed for incident #' + incident.id + ':', error instanceof Error ? error.message : String(error));
    return false;
  }
}

export async function reviewAuthorityInteraction(interaction: ButtonInteraction<'cached'>): Promise<boolean> {
  if (!interaction.isButton() || (!interaction.customId.startsWith('oai:') && !interaction.customId.startsWith('osi:'))) return false;
  const [, action, rawId] = interaction.customId.split(':');
  if (!['keep', 'restore', 'details'].includes(action ?? '')) return false;
  if (!isConfiguredGuildId(interaction.guildId)) return false;
  if (authorityIntegrityMode() === 'off') {
    await interaction.reply({ content: 'Opus Security Integrity is temporarily disabled.', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (!readyGuilds.has(interaction.guildId)) {
    await interaction.reply({ content: 'Opus Security Integrity is not initialized. Review actions are disabled.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) return true;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const incident = store.get(id);
  if (!incident || incident.guild_id !== interaction.guildId) {
    await interaction.editReply('Incident not found.');
    return true;
  }
  if (!incident.target_id) {
    await interaction.editReply('Incident target is missing.');
    return true;
  }
  if (action === 'details') {
    const text = 'Incident #' + id + '\nStatus: ' + incident.status + '\nBefore: ' + incident.beforeRoles.map(x => '<@&' + x + '>').join(', ') +
      '\nAfter: ' + incident.afterRoles.map(x => '<@&' + x + '>').join(', ') +
      '\nRole configuration: ' + JSON.stringify({ before: incident.context.before, after: incident.context.after }) +
      '\nJournal: ' + store.journal(interaction.guildId, id).map(e => e.event_type).join(' → ');
    await interaction.editReply({ content: text.slice(0, 1900), allowedMentions: { parse: [] } });
    return true;
  }
  if (incident.context.kind === 'antinuke_quarantine') {
    await interaction.editReply('Use the dedicated quarantine review controls to resolve this incident.');
    return true;
  }
  try {
    const ownerId = interaction.guild.ownerId;
    const isSupreme = await isTrustedSupremeAuthority(interaction.guild, interaction.user.id);
    const isManager = interaction.member.roles.cache.has(getGuildConfig(interaction.guildId).roleBranches.manager);
    if ((isManager || isSupreme) && interaction.user.id !== ownerId && incident.context.kind?.startsWith('role_') &&
        interaction.member.roles.cache.has(incident.target_id)) {
      throw new Error('Manager cannot review changes to a role they hold');
    }
    if (interaction.user.id !== ownerId && !isSupreme && incident.context.actorAttribution !== 'verified') {
      throw new Error('Executor identity unverified. Founder review required.');
    }
    if (action === 'keep') {
      if (incident.context.kind?.startsWith('role_')) {
        const role = await interaction.guild.roles.fetch(incident.target_id).catch(() => null);
        if (incident.context.kind === 'role_deleted') {
          if (role) throw new Error('Deleted role has reappeared; manual verification required');
        } else if (!role || !incident.context.after || !sameRoleSecurityProps(serializeRoleDefinition(role), incident.context.after)) {
          throw new Error('Role definition changed after incident; cannot keep old snapshot');
        }
      } else {
        const fresh = await interaction.guild.members.fetch({ user: incident.target_id, force: true, cache: true });
        if (!same(fromMember(fresh), incident.afterRoles)) throw new Error('Role state has changed since incident; cannot approve this snapshot');
      }
    }
    const outcome = await store.decide({
      incidentId: id,
      actorId: interaction.user.id,
      ownerId,
      actorIsManager: isManager,
      actorIsSupreme: isSupreme,
      action: action === 'keep' ? 'keep' : 'restore',
      restore: row => row.context.kind?.startsWith('role_')
        ? restoreRoleDefinitionIncident(interaction.guild, row, interaction.user.id)
        : restoreMemberIncident(interaction.guild, row, interaction.user.id)
    });
    if (action === 'keep') {
      if (incident.context.kind?.startsWith('role_')) {
        const role = await interaction.guild.roles.fetch(incident.target_id).catch(() => null);
        if (role) saveRoleSnapshot(role);
        else db.prepare('DELETE FROM authority_role_snapshots WHERE guild_id=? AND role_id=?').run(interaction.guildId, incident.target_id);
      } else {
        putSnapshot(interaction.guildId, incident.target_id, incident.afterRoles);
      }
    }
    await alert(interaction.guild, outcome, {
      actorId: interaction.user.id,
      description: action === 'keep'
        ? 'Changes retained by reviewer. Founder may override a Manager approval.'
        : 'Role restoration verified. The previous decisions remain recorded.',
      buttons: action === 'keep'
    });
    if (!isSupreme) await notifyFounderOfManagerDecision(interaction, incident, outcome, action);
    if (!incident.context.kind?.startsWith('role_') && incident.target_id) {
      const targetMember = await interaction.guild.members.fetch({ user: incident.target_id, force: true, cache: true }).catch(() => null);
      if (targetMember) {
        const { syncMemberEmailOnRoleUpdate } = await import('./emailService.js');
        await syncMemberEmailOnRoleUpdate(targetMember).catch(error => console.error('[OSI] Email reconciliation after incident decision failed:', incident.id, error instanceof Error ? error.message : String(error)));
      }
    }
    await interaction.editReply('Incident #' + id + ' resolved: ' + outcome.status);
  } catch (error) {
    await interaction.editReply('OSI: ' + safeOsiText(error instanceof Error ? error.message : error, 1200));
  }
  return true;
}

export function registerAuthorityMemberJoin(member: GuildMember): void {
  if (authorityIntegrityMode() === 'off' || !isConfiguredGuildId(member.guild?.id) || !readyGuilds.has(member.guild.id)) return;
  putSnapshot(member.guild.id, member.id, fromMember(member));
}

export function registerAuthorityMemberDeparture(member: GuildMember | PartialGuildMember): void {
  if (authorityIntegrityMode() === 'off' || !isConfiguredGuildId(member.guild?.id) || !readyGuilds.has(member.guild.id)) return;
  const expected = getSnapshot(member.guild.id, member.id);
  if (!expected) return;
  db.prepare('INSERT INTO authority_member_departures(guild_id,member_id,roles_json,departed_at) VALUES (?,?,?,?)')
    .run(member.guild.id, member.id, JSON.stringify(expected), Date.now());
  db.prepare('DELETE FROM authority_member_snapshots WHERE guild_id=? AND member_id=?')
    .run(member.guild.id, member.id);
}

function outstandingIncident(guildId: string, targetId: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM authority_incidents WHERE guild_id=? AND target_id=? AND status IN ('pending','restore_pending','restore_failed') LIMIT 1"
  ).get(guildId, targetId));
}

export async function sweepAuthorityIntegrity(guild: Guild) {
  if (authorityIntegrityMode() === 'off') return { status: 'disabled', members: 0, roles: 0, drift: 0 };
  if (!guild || !readyGuilds.has(guild.id)) return { status: 'inactive' };
  const allRoles = await guild.roles.fetch();
  const allMembers = await guild.members.fetch();
  let drift = 0;
  for (const member of allMembers.values()) {
    if (outstandingIncident(guild.id, member.id) || isMemberQuarantined(guild.id, member.id)) continue;
    const expected = getSnapshot(guild.id, member.id);
    const actual = fromMember(member);
    if (!expected) {
      if (!actual.length) {
        putSnapshot(guild.id, member.id, []);
      } else {
        const incident = await incidentForDrift(member, [], actual, 'periodic');
        if (incident) {
          drift++;
          await alert(guild, incident, { description: 'Untracked member role state discovered during periodic reconciliation.' });
        }
      }
    } else if (!same(expected, actual) && !pendingIntent(guild.id, member.id, actual)) {
      const incident = await incidentForDrift(member, expected, actual, 'periodic');
      if (incident) {
        drift++;
        await alert(guild, incident, { description: 'Role drift found during periodic reconciliation; changes require review.' });
      }
    }
  }
  for (const role of allRoles.values()) {
    if (outstandingIncident(guild.id, role.id)) continue;
    const expected = roleSnapshot(guild.id, role.id);
    const liveDef = serializeRoleDefinition(role);
    if (!expected) await evaluateRoleDefinitionCreate(role);
    else if (!sameRoleSecurityProps(expected, liveDef)) {
      await evaluateRoleDefinitionUpdate(null, role, { source: 'periodic' });
      drift++;
    } else if (expected.position !== liveDef.position) {
      saveRoleSnapshot(role);
    }
  }
  for (const row of db.prepare('SELECT role_id FROM authority_role_snapshots WHERE guild_id=?').all(guild.id)) {
    if (!allRoles.has(String(row.role_id)) && !outstandingIncident(guild.id, String(row.role_id))) {
      await evaluateRoleDefinitionDelete({ guild, id: String(row.role_id) });
      drift++;
    }
  }
  return { status: 'scanned', members: allMembers.size, roles: allRoles.size, drift };
}

export function startAuthorityMonitoring(client: Client): void {
  if (authorityIntegrityMode() === 'off') {
    if (monitor) {
      clearInterval(monitor);
      monitor = null;
    }
    return;
  }
  if (monitor) return;
  monitor = setInterval(async () => {
    for (const guildId of configuredGuildIds()) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) continue;
      await sweepAuthorityIntegrity(guild).then(result => {
        if (result.drift) console.warn('[OSI] Periodic drift detected:', JSON.stringify({ guildId, ...result }));
      }).catch(error => console.error('[OSI] Periodic sweep failed:', guildId, error instanceof Error ? error.message : String(error)));
    }
  }, 5 * 60 * 1000);
  monitor.unref?.();
}

export const authorityDecisionStore = store;
export const authorityIntegrityStatus = () => ({ connectedGuilds: [...readyGuilds], alertId: getAlertChannelId() });
