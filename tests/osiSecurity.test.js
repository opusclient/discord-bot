import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AuditLogEvent, ChannelType, Collection, MessageFlags, PermissionFlagsBits } from 'discord.js';

const dir = mkdtempSync(path.join(tmpdir(), 'opus-osi-security-'));
const cfgPath = path.join(dir, 'config.json');
copyFileSync(process.env.CONFIG_PATH || path.resolve('config.json'), cfgPath);
process.env.CONFIG_PATH = cfgPath;
process.env.DB_PATH = path.join(dir, 'osi.sqlite');
process.env.LOG_INTEGRITY_DIR = path.join(dir, 'archive');
process.env.OPUS_SECURITY_MODE = 'enforce';
process.env.OPUS_AUTHORITY_MODE = 'enforce';

const { config } = await import('../src/config.js');
const { db } = await import('../src/db.js');
const {
  clearAntiNukeWindows,
  getActiveQuarantine,
  handleAuditLogSecurity,
  handleBotJoinSecurity,
  handleOsiButtonInteraction,
  isMemberQuarantined,
  releaseQuarantine,
} = await import('../src/services/osiAntiNuke.js');
const {
  getChannelSnapshot,
  handleOsiChannelDelete,
  handleOsiChannelUpdate,
  initializeOsiStructure,
  saveChannelSnapshot,
} = await import('../src/services/osiStructure.js');
const {
  acceptCurrentAuthorityBaseline,
  evaluateMemberRoleUpdate,
  evaluateRoleDefinitionCreate,
  evaluateRoleDefinitionDelete,
  evaluateRoleDefinitionUpdate,
  initializeAuthorityIntegrity,
  withAuthorizedRoleMutation,
  isMemberUnderAuthorityReview,
} = await import('../src/services/roleIntegrity.js');
const getSnapshot = (guildId, memberId) => {
  const row = db.prepare('SELECT roles_json FROM authority_member_snapshots WHERE guild_id=? AND member_id=?').get(guildId, memberId);
  return row ? JSON.parse(String(row.roles_json)) : null;
};
const {
  isOsiExemptActor,
  isOsiExemptExecutor,
  isOsiWhitelistedActor,
  listOsiWhitelistActors,
  removeOsiWhitelistActor,
  upsertOsiWhitelistActor,
} = await import('../src/services/osiCore.js');
const { onProtectedLogChannelDeleted } = await import('../src/services/logIntegrity.js');
const { data: securityCommandData, execute: executeSecurity } = await import('../src/commands/security.js');

const ownerId = '777777777777777777';
const botId = '666666666666666666';
const attackerId = '555555555555555555';
const rogueBotId = '888888888888888888';
const trustedBotId = '999999999999999999';

function createMockGuild() {
  config.osi.trustedBotIds = [trustedBotId];
  const messages = [];
  const bans = [];
  const channels = new Collection();
  const roles = new Collection();
  const members = new Collection();
  let nextChannelId = 900000000000000100n;
  let nextRoleId = 800000000000000100n;
  let auditEntries = new Collection();

  const guild = {
    id: config.guildId,
    ownerId,
    name: 'Opus Client',
    roles: {
      everyone: { id: config.guildId },
      cache: roles,
      fetch: async id => (id ? roles.get(id) ?? null : roles),
      create: async input => {
        const id = String(++nextRoleId);
        const item = {
          id,
          guild,
          managed: false,
          position: roles.size,
          name: input.name,
          permissions: { bitfield: BigInt(input.permissions ?? 0n) },
          color: input.color ?? 0,
          hoist: Boolean(input.hoist),
          mentionable: Boolean(input.mentionable),
          edit: async patch => Object.assign(item, patch),
          delete: async () => { roles.delete(id); },
        };
        roles.set(id, item);
        return item;
      },
    },
    channels: {
      cache: channels,
      fetch: async id => (id ? channels.get(id) ?? null : channels),
      create: async input => {
        const toBits = v => (Array.isArray(v) ? v.reduce((acc, x) => acc | BigInt(x), 0n) : BigInt(v ?? 0n));
        const id = String(++nextChannelId);
        const ows = new Collection((input.permissionOverwrites ?? []).map(row => [
          row.id,
          { id: row.id, type: row.type ?? 0, allow: { bitfield: toBits(row.allow) }, deny: { bitfield: toBits(row.deny) } },
        ]));
        const ch = {
          id,
          guild,
          name: input.name,
          type: input.type ?? ChannelType.GuildText,
          parentId: input.parent ?? null,
          rawPosition: input.position ?? channels.size,
          topic: input.topic ?? null,
          nsfw: Boolean(input.nsfw),
          rateLimitPerUser: input.rateLimitPerUser ?? 0,
          isTextBased: () => (input.type ?? ChannelType.GuildText) === ChannelType.GuildText,
          isDMBased: () => false,
          permissionOverwrites: {
            cache: ows,
            set: async rows => {
              ows.clear();
              for (const row of rows) {
                ows.set(row.id, {
                  id: row.id,
                  type: row.type ?? 0,
                  allow: { bitfield: toBits(row.allow) },
                  deny: { bitfield: toBits(row.deny) },
                });
              }
            },
          },
          setParent: async parentId => { ch.parentId = parentId; },
          send: async payload => { messages.push(payload); },
          delete: async () => { channels.delete(id); },
        };
        channels.set(id, ch);
        return ch;
      },
    },
    members: {
      me: { id: botId, roles: { highest: { position: 30 } } },
      cache: members,
      fetchMe: async () => guild.members.me,
      fetch: async arg => {
        const id = typeof arg === 'string' ? arg : arg?.user;
        return id ? members.get(id) ?? null : members;
      },
      ban: async (id, opts) => {
        bans.push({ id, reason: opts?.reason ?? '' });
        members.delete(id);
      },
    },
    client: {
      user: { id: botId },
      users: { fetch: async () => ({ send: async () => {} }) },
    },
    fetchAuditLogs: async () => ({ entries: auditEntries }),
    fetchWebhooks: async () => new Collection(),
  };

  function addRole(id, name, position, permBits = 0n, managed = false) {
    const r = {
      id,
      guild,
      name,
      position,
      managed,
      color: 0,
      hoist: false,
      mentionable: false,
      permissions: { bitfield: permBits },
      edit: async patch => {
        if (patch.name !== undefined) r.name = patch.name;
        if (patch.permissions !== undefined) r.permissions = { bitfield: BigInt(patch.permissions) };
        if (patch.color !== undefined) r.color = patch.color;
        if (patch.hoist !== undefined) r.hoist = Boolean(patch.hoist);
        if (patch.mentionable !== undefined) r.mentionable = Boolean(patch.mentionable);
        return r;
      },
    };
    roles.set(id, r);
    return r;
  }

  function addMember(id, roleIds, isBot = false) {
    const roleMap = new Collection(roleIds.map(rid => [rid, roles.get(rid)]));
    const m = {
      id,
      guild,
      user: { id, bot: isBot, username: isBot ? 'BotUser' : 'HumanUser' },
      roles: {
        cache: roleMap,
        get highest() {
          return [...roleMap.values()].reduce((a, b) => ((a?.position ?? 0) > (b?.position ?? 0) ? a : b), { position: 0 });
        },
        set: async next => {
          roleMap.clear();
          for (const rid of next) {
            const role = roles.get(rid);
            if (role) roleMap.set(rid, role);
          }
        },
        add: async next => {
          for (const rid of Array.isArray(next) ? next : [next]) {
            const role = roles.get(rid);
            if (role) roleMap.set(rid, role);
          }
        },
        remove: async next => {
          for (const rid of Array.isArray(next) ? next : [next]) roleMap.delete(rid);
        },
      },
      ban: async opts => guild.members.ban(id, opts),
    };
    members.set(id, m);
    return m;
  }

  addRole(config.guildId, '@everyone', 0, 0n);
  addRole(config.verifiedRoleId, 'Verified', 2, 0n);
  const managerRole = addRole(config.roleBranches.manager, 'Manager', 20, PermissionFlagsBits.ManageGuild | PermissionFlagsBits.ManageChannels | PermissionFlagsBits.BanMembers);
  const adminRole = addRole(config.roleBranches.staff[2], 'Administrator', 14, PermissionFlagsBits.Administrator);
  addRole(config.roleBranches.staff[3], 'Moderator', 12, 0n);

  const attacker = addMember(attackerId, [config.verifiedRoleId, managerRole.id, adminRole.id]);
  addMember(ownerId, [config.verifiedRoleId]);

  const setAudit = entries => {
    auditEntries = new Collection(entries.map((item, idx) => [String(idx), item]));
  };

  return { guild, messages, bans, attacker, setAudit, addRole, addMember };
}

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('Anti-Nuke strips dangerous roles and quarantines non-exempt Manager on burst ChannelDelete, blocking /role until Founder releases', async () => {
  clearAntiNukeWindows();
  const { guild, messages, attacker } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-test-1' });
  await initializeAuthorityIntegrity(guild);
  await initializeOsiStructure(guild, guild.client);

  await handleAuditLogSecurity(
    { id: 'aud-1', action: AuditLogEvent.ChannelDelete, executorId: attackerId, targetId: '111', createdTimestamp: Date.now() },
    guild,
    guild.client
  );
  assert.equal(isMemberQuarantined(guild.id, attackerId), false);

  await handleAuditLogSecurity(
    { id: 'aud-2', action: AuditLogEvent.ChannelDelete, executorId: attackerId, targetId: '112', createdTimestamp: Date.now() },
    guild,
    guild.client
  );
  assert.equal(isMemberQuarantined(guild.id, attackerId), true);
  assert.equal(attacker.roles.cache.has(config.roleBranches.manager), false);
  assert.equal(attacker.roles.cache.has(config.roleBranches.staff[2]), false);
  assert.equal(attacker.roles.cache.has(config.verifiedRoleId), true);

  const q = getActiveQuarantine(guild.id, attackerId);
  assert.ok(q);
  assert.ok(messages.some(m => JSON.stringify(m).includes(`osi:unquarantine:${q.id}`)));

  await assert.rejects(
    withAuthorizedRoleMutation(attacker, { action: 'add', roles: config.roleBranches.staff[3], reason: 'Attempt bypass' }),
    /under active OSI quarantine/
  );

  const nonOwnerReplies = [];
  await handleOsiButtonInteraction({
    isButton: () => true,
    customId: `osi:unquarantine:${q.id}`,
    guildId: guild.id,
    guild,
    user: { id: attackerId },
    reply: async p => nonOwnerReplies.push(p),
  });
  assert.match(nonOwnerReplies[0].content, /Only the Server Owner/);
  assert.equal(isMemberQuarantined(guild.id, attackerId), true);

  const ownerReplies = [];
  await handleOsiButtonInteraction({
    isButton: () => true,
    customId: `osi:unquarantine:${q.id}`,
    guildId: guild.id,
    guild,
    user: { id: ownerId },
    deferReply: async () => {},
    editReply: async p => ownerReplies.push(p),
  });
  assert.equal(isMemberQuarantined(guild.id, attackerId), false);
  assert.equal(attacker.roles.cache.has(config.roleBranches.manager), true);
  assert.equal(attacker.roles.cache.has(config.roleBranches.staff[2]), true);
  assert.equal(isMemberUnderAuthorityReview(guild.id, attackerId), false);
  assert.equal(db.prepare('SELECT status FROM authority_incidents WHERE id=?').get(q.incident_id).status, 'quarantine_released');
  assert.equal(db.prepare('SELECT event_type FROM authority_decision_journal WHERE incident_id=? ORDER BY id DESC LIMIT 1').get(q.incident_id).event_type, 'quarantine_release_verified');
});

test('Server Owner and Opus System are strictly exempt from Anti-Nuke even past thresholds', async () => {
  clearAntiNukeWindows();
  const { guild } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-test-2' });
  await initializeAuthorityIntegrity(guild);

  for (const actor of [ownerId, botId]) {
    for (let i = 0; i < 5; i++) {
      await handleAuditLogSecurity(
        { id: `exempt-${actor}-${i}`, action: AuditLogEvent.ChannelDelete, executorId: actor, targetId: `ch-${i}`, createdTimestamp: Date.now() },
        guild,
        guild.client
      );
    }
    assert.equal(isMemberQuarantined(guild.id, actor), false);
  }
});

test('Unapproved bot addition bans rogue bot immediately and quarantines attacker; trusted bots are permitted', async () => {
  clearAntiNukeWindows();
  const { guild, bans, addMember, setAudit } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-test-3' });
  await initializeAuthorityIntegrity(guild);

  const trusted = addMember(trustedBotId, [config.verifiedRoleId], true);
  setAudit([{ id: 'bot-ok', action: AuditLogEvent.BotAdd, targetId: trustedBotId, executorId: attackerId, createdTimestamp: Date.now() }]);
  assert.equal(await handleBotJoinSecurity(trusted, guild.client), false);
  assert.equal(bans.length, 0);

  const rogue = addMember(rogueBotId, [], true);
  setAudit([{ id: 'bot-bad', action: AuditLogEvent.BotAdd, targetId: rogueBotId, executorId: attackerId, createdTimestamp: Date.now() }]);
  assert.equal(await handleBotJoinSecurity(rogue, guild.client), true);
  assert.equal(bans.some(b => b.id === rogueBotId), true);
  assert.equal(isMemberQuarantined(guild.id, attackerId), true);
});

test('Channel permission guard reverts dangerous @everyone overwrites and Structure guard recreates deleted categories & channels', async () => {
  clearAntiNukeWindows();
  const { guild, setAudit } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-test-4' });
  await initializeAuthorityIntegrity(guild);

  const cat = await guild.channels.create({
    name: 'COMMUNITY',
    type: ChannelType.GuildCategory,
    permissionOverwrites: [{ id: config.guildId, type: 0, allow: 0n, deny: PermissionFlagsBits.MentionEveryone }],
  });
  const ch = await guild.channels.create({
    name: 'general-chat',
    type: ChannelType.GuildText,
    parent: cat.id,
    topic: 'Main chat',
    permissionOverwrites: [{ id: config.guildId, type: 0, allow: 0n, deny: 0n }],
  });
  saveChannelSnapshot(cat, guild.id);
  saveChannelSnapshot(ch, guild.id);

  // Tamper channel overwrite to grant @everyone Administrator
  const prevCopy = {
    ...ch,
    permissionOverwrites: {
      cache: new Collection([[config.guildId, { id: config.guildId, type: 0, allow: { bitfield: 0n }, deny: { bitfield: 0n } }]]),
    },
  };
  await ch.permissionOverwrites.set([{ id: config.guildId, type: 0, allow: PermissionFlagsBits.Administrator, deny: 0n }]);
  setAudit([{ id: 'ow-1', action: AuditLogEvent.ChannelOverwriteUpdate, targetId: ch.id, executorId: attackerId, createdTimestamp: Date.now() }]);
  const reverted = await handleOsiChannelUpdate(prevCopy, ch, guild.client);
  assert.equal(reverted, true);
  assert.equal(ch.permissionOverwrites.cache.get(config.guildId).allow.bitfield, 0n);

  // Delete category + channel by non-exempt user -> verify auto-recreate preserves structure and config remap
  const previousWelcome = config.welcome.channelId;
  config.welcome.channelId = ch.id;
  try {
    setAudit([
      { id: 'del-cat', action: AuditLogEvent.ChannelDelete, targetId: cat.id, executorId: attackerId, createdTimestamp: Date.now() },
      { id: 'del-ch', action: AuditLogEvent.ChannelDelete, targetId: ch.id, executorId: attackerId, createdTimestamp: Date.now() },
    ]);
    await cat.delete();
    await handleOsiChannelDelete(cat, guild.client);
    const newCat = [...guild.channels.cache.values()].find(c => c.name === 'COMMUNITY' && c.id !== cat.id);
    assert.ok(newCat);

    await ch.delete();
    await handleOsiChannelDelete(ch, guild.client);
    const newCh = [...guild.channels.cache.values()].find(c => c.name === 'general-chat' && c.id !== ch.id);
    assert.ok(newCh);
    assert.equal(newCh.parentId, newCat.id);
    assert.equal(newCh.topic, 'Main chat');
    assert.equal(config.welcome.channelId, newCh.id);
    assert.ok(getChannelSnapshot(guild.id, newCh.id));
  } finally {
    config.welcome.channelId = previousWelcome;
  }
});

test('Role definition guard ignores pure position cascades and blocks unauthorized permission escalation', async () => {
  clearAntiNukeWindows();
  const { guild, setAudit } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-test-5' });
  await initializeAuthorityIntegrity(guild);

  const modRole = guild.roles.cache.get(config.roleBranches.staff[3]);
  const beforePending = db.prepare("SELECT COUNT(*) AS n FROM authority_incidents WHERE guild_id=? AND status='pending'").get(guild.id).n;
  modRole.position = modRole.position + 1;
  await evaluateRoleDefinitionUpdate(null, modRole);
  const afterPosOnly = db.prepare("SELECT COUNT(*) AS n FROM authority_incidents WHERE guild_id=? AND status='pending'").get(guild.id).n;
  assert.equal(afterPosOnly, beforePending);

  setAudit([{ id: 'role-perm', action: AuditLogEvent.RoleUpdate, targetId: modRole.id, executorId: attackerId, createdTimestamp: Date.now() }]);
  modRole.permissions = { bitfield: PermissionFlagsBits.Administrator };
  await evaluateRoleDefinitionUpdate(null, modRole);
  assert.equal(modRole.permissions.bitfield, 0n);
});

test('/security command restricts non-owners and supports status, snapshot and unquarantine', async () => {
  clearAntiNukeWindows();
  const { guild } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-test-6' });
  await initializeAuthorityIntegrity(guild);

  const deniedReplies = [];
  await executeSecurity({
    guild,
    guildId: guild.id,
    user: { id: attackerId },
    options: { getSubcommand: () => 'status', getBoolean: () => true },
    deferReply: async () => {},
    editReply: async payload => { deniedReplies.push(payload); },
  });
  assert.match(JSON.stringify(deniedReplies[0]), /Only the Server Owner/);

  const statusReplies = [];
  await executeSecurity({
    guild,
    guildId: guild.id,
    user: { id: ownerId },
    options: { getSubcommand: () => 'status', getBoolean: () => true },
    deferReply: async () => {},
    editReply: async payload => { statusReplies.push(payload); },
  });
  assert.equal(statusReplies[0].flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.match(JSON.stringify(statusReplies[0]), /OSI Security Console/);

  const snapReplies = [];
  await executeSecurity({
    guild,
    guildId: guild.id,
    user: { id: ownerId },
    options: { getSubcommand: () => 'snapshot', getBoolean: () => true },
    deferReply: async () => {},
    editReply: async payload => { snapReplies.push(payload); },
  });
  assert.match(JSON.stringify(snapReplies[0]), /baseline snapshot saved/i);
});


test('Quarantine release leaves both records open when a required role cannot be restored', async () => {
  clearAntiNukeWindows();
  const { guild, addMember } = createMockGuild();
  const subjectId = '790000000000000125';
  const attacker = addMember(subjectId, [config.verifiedRoleId, config.roleBranches.manager, config.roleBranches.staff[2]]);
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-release-failure' });
  await initializeAuthorityIntegrity(guild);
  for (const id of ['release-fail-1', 'release-fail-2']) {
    await handleAuditLogSecurity({ id, action: AuditLogEvent.ChannelDelete, executorId: subjectId, targetId: id, createdTimestamp: Date.now() }, guild, guild.client);
  }
  const q = getActiveQuarantine(guild.id, subjectId);
  assert.ok(q);
  const role = guild.roles.cache.get(config.roleBranches.staff[2]);
  role.position = 100;
  const result = await releaseQuarantine(guild, q.id, ownerId);
  assert.equal(result.ok, false);
  assert.equal(isMemberQuarantined(guild.id, subjectId), true);
  assert.equal(db.prepare('SELECT status FROM authority_incidents WHERE id=?').get(q.incident_id).status, 'pending');
  assert.equal(attacker.roles.cache.has(config.roleBranches.staff[2]), false);
  role.position = 14;
  assert.equal((await releaseQuarantine(guild, q.id, ownerId)).ok, true);
});

test('Supreme Authority requires the configured role and a prior trusted snapshot for recorded role changes', async () => {
  clearAntiNukeWindows();
  const previous = config.supremeAuthorityRoleId;
  const supremeRoleId = '790000000000000123';
  const supremeUserId = '790000000000000124';
  config.supremeAuthorityRoleId = supremeRoleId;
  try {
    const { guild, addRole, addMember } = createMockGuild();
    const target = addMember('790000000000000126', [config.verifiedRoleId]);
    addRole(supremeRoleId, 'Supreme Authority', 35, PermissionFlagsBits.Administrator);
    addMember(supremeUserId, [supremeRoleId]);
    acceptCurrentAuthorityBaseline(guild, { epochKey: 'supreme-role-policy' });
    await initializeAuthorityIntegrity(guild);
    const event = { id: 'supreme-verified-role-change', action: AuditLogEvent.MemberRoleUpdate, executorId: supremeUserId, targetId: target.id, createdTimestamp: Date.now(), changes: [{ key: '$add', new: [{ id: config.roleBranches.manager }] }] };
    await handleAuditLogSecurity(event, guild, guild.client);
    assert.equal(isMemberQuarantined(guild.id, supremeUserId), false);
    assert.ok(db.prepare("SELECT 1 FROM osi_security_events WHERE actor_id=? AND action_taken='supreme_role_change_recorded'").get(supremeUserId));
    await assert.rejects(withAuthorizedRoleMutation(target, { action: 'add', roles: supremeRoleId, reason: 'Invalid Supreme Authority assignment' }), /Supreme Authority membership/);
  } finally {
    config.supremeAuthorityRoleId = previous;
  }
});

test('Roles strictly higher than the bot are exempt across Anti-Nuke, Structure Guard, and Authority Enforce', async () => {
  clearAntiNukeWindows();
  const previousSupreme = config.supremeAuthorityRoleId;
  config.supremeAuthorityRoleId = undefined;
  try {
    const { guild, bans, setAudit, addRole, addMember } = createMockGuild();
    const supremeActorId = '790000000000000201';
    const equalPosActorId = '790000000000000202';
    const supremeBotActorId = '790000000000000203';
    const managedHighActorId = '790000000000000204';
    const targetId = '790000000000000205';

    const supremeRole = addRole('790000000000000301', '𓆩⚴𓆪', 35, PermissionFlagsBits.Administrator, false);
    const equalRole = addRole('790000000000000302', 'EqualRank', 30, PermissionFlagsBits.Administrator, false);
    const managedHighRole = addRole('790000000000000303', 'ManagedHigh', 36, 0n, true);

    addMember(supremeActorId, [supremeRole.id]);
    addMember(equalPosActorId, [equalRole.id]);
    addMember(supremeBotActorId, [supremeRole.id], true);
    addMember(managedHighActorId, [managedHighRole.id]);
    const target = addMember(targetId, [config.verifiedRoleId]);

    const guardedChannel = await guild.channels.create({
      name: 'public-chat',
      type: ChannelType.GuildText,
      permissionOverwrites: [{ id: config.guildId, type: 0, allow: 0n, deny: 0n }],
    });
    const modRole = guild.roles.cache.get(config.roleBranches.staff[3]);

    acceptCurrentAuthorityBaseline(guild, { epochKey: 'higher-role-exemption' });
    await initializeAuthorityIntegrity(guild);
    await initializeOsiStructure(guild, guild.client);

    // Hierarchy boundary checks
    assert.equal(isOsiExemptExecutor(guild, supremeActorId, botId), true);
    assert.equal(await isOsiExemptActor(guild, supremeActorId, botId), true);
    assert.equal(await isOsiExemptActor(guild, equalPosActorId, botId), false);
    assert.equal(await isOsiExemptActor(guild, supremeBotActorId, botId), false);
    assert.equal(await isOsiExemptActor(guild, managedHighActorId, botId), false);
    assert.equal(await isOsiExemptActor(guild, ownerId, botId), true);

    // 1) Anti-Nuke: higher-role non-owner is NOT quarantined on ChannelDelete burst or unapproved BotAdd
    await handleAuditLogSecurity(
      { id: 'sup-del-1', action: AuditLogEvent.ChannelDelete, executorId: supremeActorId, targetId: '111', createdTimestamp: Date.now() },
      guild,
      guild.client
    );
    await handleAuditLogSecurity(
      { id: 'sup-del-2', action: AuditLogEvent.ChannelDelete, executorId: supremeActorId, targetId: '112', createdTimestamp: Date.now() },
      guild,
      guild.client
    );
    assert.equal(isMemberQuarantined(guild.id, supremeActorId), false);

    setAudit([{
      id: 'sup-bot-1',
      action: AuditLogEvent.BotAdd,
      executorId: supremeActorId,
      targetId: rogueBotId,
      createdTimestamp: Date.now(),
    }]);
    const rogueBot = addMember(rogueBotId, [], true);
    assert.equal(await handleBotJoinSecurity(rogueBot, guild.client), false);
    assert.equal(bans.some(b => b.id === rogueBotId), false);
    assert.equal(isMemberQuarantined(guild.id, supremeActorId), false);

    // 2) Structure Guard: overwrite edits & channel deletes by higher-role actor are trusted and NOT reverted
    const beforeChannel = {
      ...guardedChannel,
      permissionOverwrites: { cache: new Collection(guardedChannel.permissionOverwrites.cache) },
    };
    await guardedChannel.permissionOverwrites.set([
      { id: config.guildId, type: 0, allow: PermissionFlagsBits.Administrator, deny: 0n },
    ]);
    setAudit([{
      id: 'sup-ow-1',
      action: AuditLogEvent.ChannelOverwriteUpdate,
      executorId: supremeActorId,
      targetId: guardedChannel.id,
      createdTimestamp: Date.now(),
    }]);
    assert.equal(await handleOsiChannelUpdate(beforeChannel, guardedChannel, guild.client), false);
    assert.equal(
      guardedChannel.permissionOverwrites.cache.get(config.guildId)?.allow?.bitfield,
      PermissionFlagsBits.Administrator
    );

    await guardedChannel.delete();
    setAudit([{
      id: 'sup-ch-del-1',
      action: AuditLogEvent.ChannelDelete,
      executorId: supremeActorId,
      targetId: guardedChannel.id,
      createdTimestamp: Date.now(),
    }]);
    assert.equal(await handleOsiChannelDelete(guardedChannel, guild.client), true);
    assert.equal(guild.channels.cache.has(guardedChannel.id), false);
    assert.ok(getChannelSnapshot(guild.id, guardedChannel.id)?.deleted_at);

    // 2b) Protected log channel deleted by higher-role non-owner is NOT recreated
    const prevAuditLogChannelId = config.auditLogChannelId;
    const logChan = await guild.channels.create({ name: 'audit-log-test', type: ChannelType.GuildText });
    config.auditLogChannelId = logChan.id;
    try {
      await logChan.delete();
      setAudit([{
        id: 'sup-log-ch-del-1',
        action: AuditLogEvent.ChannelDelete,
        executorId: supremeActorId,
        targetId: logChan.id,
        createdTimestamp: Date.now(),
      }]);
      const handled = await onProtectedLogChannelDeleted(logChan, guild.client, { detectedAt: Date.now() });
      assert.equal(handled, true);
      assert.equal(guild.channels.cache.has(logChan.id), false);
      assert.equal(
        db.prepare("SELECT outcome FROM log_integrity_incidents WHERE channel_id=? ORDER BY id DESC LIMIT 1").get(logChan.id)?.outcome,
        'supreme_exempt'
      );
    } finally {
      config.auditLogChannelId = prevAuditLogChannelId;
    }

    // 3) Role integrity (enforce mode): multi-click MemberRoleUpdate by higher-role non-owner & owner do NOT revert
    await target.roles.add([config.roleBranches.manager, config.roleBranches.staff[2]]);
    setAudit([
      {
        id: 'sup-mru-1',
        action: AuditLogEvent.MemberRoleUpdate,
        executorId: supremeActorId,
        targetId,
        createdTimestamp: Date.now(),
        changes: [{ key: '$add', new: [{ id: config.roleBranches.manager }] }],
      },
      {
        id: 'sup-mru-2',
        action: AuditLogEvent.MemberRoleUpdate,
        executorId: supremeActorId,
        targetId,
        createdTimestamp: Date.now(),
        changes: [{ key: '$add', new: [{ id: config.roleBranches.staff[2] }] }],
      },
    ]);
    await evaluateMemberRoleUpdate(target, target);
    assert.equal(target.roles.cache.has(config.roleBranches.manager), true);
    assert.equal(target.roles.cache.has(config.roleBranches.staff[2]), true);
    assert.ok(getSnapshot(guild.id, targetId).includes(config.roleBranches.manager));
    assert.ok(getSnapshot(guild.id, targetId).includes(config.roleBranches.staff[2]));

    await target.roles.add(config.roleBranches.staff[3]);
    setAudit([{
      id: 'owner-mru-1',
      action: AuditLogEvent.MemberRoleUpdate,
      executorId: ownerId,
      targetId,
      createdTimestamp: Date.now(),
      changes: [{ key: '$add', new: [{ id: config.roleBranches.staff[3] }] }],
    }]);
    await evaluateMemberRoleUpdate(target, target);
    assert.equal(target.roles.cache.has(config.roleBranches.staff[3]), true);
    assert.ok(getSnapshot(guild.id, targetId).includes(config.roleBranches.staff[3]));

    // Role create/edit/delete by higher-role actor do NOT revert
    await modRole.edit({ permissions: PermissionFlagsBits.Administrator });
    setAudit([{
      id: 'sup-ru-1',
      action: AuditLogEvent.RoleUpdate,
      executorId: supremeActorId,
      targetId: modRole.id,
      createdTimestamp: Date.now(),
    }]);
    await evaluateRoleDefinitionUpdate(null, modRole);
    assert.equal(modRole.permissions.bitfield, PermissionFlagsBits.Administrator);

    const tempRole = await guild.roles.create({ name: 'SupremeTemp', permissions: 0n });
    setAudit([{
      id: 'sup-rc-1',
      action: AuditLogEvent.RoleCreate,
      executorId: supremeActorId,
      targetId: tempRole.id,
      createdTimestamp: Date.now(),
    }]);
    await evaluateRoleDefinitionCreate(tempRole);
    assert.ok(db.prepare('SELECT 1 FROM authority_role_snapshots WHERE guild_id=? AND role_id=?').get(guild.id, tempRole.id));

    await tempRole.delete();
    setAudit([{
      id: 'sup-rd-1',
      action: AuditLogEvent.RoleDelete,
      executorId: supremeActorId,
      targetId: tempRole.id,
      createdTimestamp: Date.now(),
    }]);
    await evaluateRoleDefinitionDelete({ guild, id: tempRole.id });
    assert.equal(db.prepare('SELECT 1 FROM authority_role_snapshots WHERE guild_id=? AND role_id=?').get(guild.id, tempRole.id), undefined);

    // 4) Non-exempt equal-position actor (<= botHighest) IS still strictly reverted & audited in enforce mode
    const beforeSnapshot = [...getSnapshot(guild.id, targetId)];
    await target.roles.remove(config.roleBranches.staff[3]);
    setAudit([{
      id: 'eq-mru-1',
      action: AuditLogEvent.MemberRoleUpdate,
      executorId: equalPosActorId,
      targetId,
      createdTimestamp: Date.now(),
      changes: [{ key: '$remove', new: [{ id: config.roleBranches.staff[3] }] }],
    }]);
    await evaluateMemberRoleUpdate(target, target);
    assert.deepEqual([...target.roles.cache.keys()].sort(), beforeSnapshot.sort());
    assert.equal(
      db.prepare("SELECT status FROM authority_incidents WHERE guild_id=? AND executor_id=? ORDER BY id DESC LIMIT 1").get(guild.id, equalPosActorId)?.status,
      'restored'
    );
  } finally {
    config.supremeAuthorityRoleId = previousSupreme;
  }
});

test('Dynamic OSI whitelist enforces scopes, TTL expiry, quarantine override, and /security whitelist commands', async () => {
  clearAntiNukeWindows();
  const { guild, addMember } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-whitelist-test' });
  await initializeAuthorityIntegrity(guild);

  const helperId = '500000000000000001';
  const botTargetId = '500000000000000002';
  addMember(helperId, [config.verifiedRoleId], false);

  // Scoped whitelist: roles only
  upsertOsiWhitelistActor({
    guildId: guild.id,
    userId: helperId,
    scopes: ['roles'],
    reason: 'Temporary role reorganization',
    addedBy: ownerId,
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'roles'), true);
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'channels'), false);
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'antinuke'), false);
  assert.equal(await isOsiExemptActor(guild, helperId, guild.client.user.id, { scope: 'roles' }), true);
  assert.equal(await isOsiExemptActor(guild, helperId, guild.client.user.id, { scope: 'channels' }), false);

  // Active quarantine always overrides whitelist
  db.prepare(
    "INSERT INTO osi_quarantines(guild_id,user_id,executor_id,bucket,trigger_reason,stripped_roles_json,before_roles_json,after_roles_json,status,outcome,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
  ).run(guild.id, helperId, helperId, 'channelDelete', 'test', '[]', '[]', '[]', 'active', 'quarantined', Date.now(), Date.now());
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'roles'), false);
  db.prepare("UPDATE osi_quarantines SET status='released' WHERE guild_id=? AND user_id=?").run(guild.id, helperId);
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'roles'), true);

  // Expired entries are denied and pruned automatically
  upsertOsiWhitelistActor({
    guildId: guild.id,
    userId: helperId,
    scopes: ['all'],
    reason: 'Expired entry',
    addedBy: ownerId,
    expiresAt: Date.now() - 1_000,
  });
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'roles'), false);
  assert.equal(listOsiWhitelistActors(guild.id).length, 0);

  // Slash command registers flat subcommands without mixing groups
  const subNames = securityCommandData.toJSON().options.map(opt => opt.name);
  assert.ok(subNames.includes('whitelist-add'));
  assert.ok(subNames.includes('whitelist-remove'));
  assert.ok(subNames.includes('whitelist-list'));
  assert.ok(subNames.includes('verify-mode'));

  const replies = [];
  const makeInteraction = (userId, sub, opts = {}) => ({
    guild,
    guildId: guild.id,
    user: { id: userId },
    member: { roles: { cache: new Collection() } },
    options: {
      getSubcommand: () => sub,
      getUser: () => opts.user ?? null,
      getString: (name) => opts[name] ?? null,
      getBoolean: () => false,
    },
    deferReply: async () => {},
    editReply: async (payload) => { replies.push(payload); },
  });

  // Rejects bot target on whitelist-add
  await executeSecurity(makeInteraction(ownerId, 'whitelist-add', {
    user: { id: botTargetId, bot: true },
    scope: 'all',
    duration: '1h',
    reason: 'Should fail for bots',
  }));
  assert.match(JSON.stringify(replies.at(-1)), /trustedBotIds/);

  // Adds, lists, and removes user via /security whitelist-*
  await executeSecurity(makeInteraction(ownerId, 'whitelist-add', {
    user: { id: helperId, bot: false },
    scope: 'channels',
    duration: '1h',
    reason: 'Channel maintenance window',
  }));
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'channels'), true);
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'roles'), false);

  await executeSecurity(makeInteraction(ownerId, 'whitelist-list'));
  assert.match(JSON.stringify(replies.at(-1)), new RegExp(helperId));

  await executeSecurity(makeInteraction(ownerId, 'whitelist-remove', {
    user: { id: helperId, bot: false },
    reason: 'Maintenance finished',
  }));
  assert.equal(isOsiWhitelistedActor(guild.id, helperId, 'channels'), false);
  assert.equal(removeOsiWhitelistActor(guild.id, helperId), false);
});

test('initializeAuthorityIntegrity deduplicates missing role_deleted incidents across restarts', async () => {
  clearAntiNukeWindows();
  const { guild } = createMockGuild();
  acceptCurrentAuthorityBaseline(guild, { epochKey: 'osi-dedupe-test' });
  await initializeAuthorityIntegrity(guild);

  const goneRoleId = '199999999999999999';
  db.prepare(
    'INSERT INTO authority_role_snapshots(guild_id,role_id,definition_json,updated_at) VALUES (?,?,?,?)'
  ).run(
    guild.id,
    goneRoleId,
    JSON.stringify({ name: 'Gone Bot', permissions: '8', color: 0, hoist: false, mentionable: false, position: 2, managed: true }),
    Date.now()
  );

  await initializeAuthorityIntegrity(guild);
  const afterFirst = db.prepare("SELECT COUNT(*) AS n FROM authority_incidents WHERE guild_id=? AND target_id=? AND status='pending'").get(guild.id, goneRoleId).n;
  assert.equal(afterFirst, 1);

  await initializeAuthorityIntegrity(guild);
  const afterSecond = db.prepare("SELECT COUNT(*) AS n FROM authority_incidents WHERE guild_id=? AND target_id=? AND status='pending'").get(guild.id, goneRoleId).n;
  assert.equal(afterSecond, 1);
});

test('Standalone autoBanUnapprovedBots bans rogue bots even when OSI mode is off, allows PE+, and never quarantines staff', async () => {
  clearAntiNukeWindows();
  const prevSec = process.env.OPUS_SECURITY_MODE;
  const prevAuth = process.env.OPUS_AUTHORITY_MODE;
  const prevFlag = config.osi.autoBanUnapprovedBots;
  process.env.OPUS_SECURITY_MODE = 'off';
  process.env.OPUS_AUTHORITY_MODE = 'off';
  config.osi.autoBanUnapprovedBots = true;

  try {
    const { guild, bans, addMember, setAudit } = createMockGuild();
    const staffAdder = '510000000000000001';
    const peAdder = '510000000000000002';
    const rogue1 = '810000000000000001';
    const rogue2 = '810000000000000002';
    addMember(staffAdder, [config.roleBranches.manager], false);
    addMember(peAdder, [config.roleBranches.principal], false);

    // 1) PE adding a bot is allowed
    const peBot = addMember(rogue1, [], true);
    setAudit([{ id: 'pe-bot-add', action: AuditLogEvent.BotAdd, targetId: rogue1, executorId: peAdder, createdTimestamp: Date.now() }]);
    assert.equal(await handleBotJoinSecurity(peBot, guild.client), false);
    assert.equal(bans.length, 0);

    // 2) Non-PE staff adding an unapproved bot -> bot is banned, staff is NOT quarantined
    const staffBot = addMember(rogue2, [], true);
    setAudit([{ id: 'staff-bot-add', action: AuditLogEvent.BotAdd, targetId: rogue2, executorId: staffAdder, createdTimestamp: Date.now() }]);
    assert.equal(await handleBotJoinSecurity(staffBot, guild.client), true);
    assert.equal(bans.some(b => b.id === rogue2), true);
    assert.equal(isMemberQuarantined(guild.id, staffAdder), false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM osi_quarantines WHERE guild_id=? AND user_id=?").get(guild.id, staffAdder).n, 0);
  } finally {
    process.env.OPUS_SECURITY_MODE = prevSec;
    process.env.OPUS_AUTHORITY_MODE = prevAuth;
    config.osi.autoBanUnapprovedBots = prevFlag;
  }
});

test('enforceBuckets enforces only high-confidence buckets while keeping staff-facing buckets alert-only', async () => {
  clearAntiNukeWindows();
  const prevBuckets = config.osi.enforceBuckets;
  config.osi.enforceBuckets = ['botAdd', 'privilegeEscalation', 'guildTamper', 'memberPrune'];
  try {
    const { guild, addMember } = createMockGuild();
    const staffActor = '520000000000000001';
    const attacker = '520000000000000002';
    addMember(staffActor, [config.roleBranches.manager], false);
    addMember(attacker, [config.roleBranches.manager], false);

    // channelDelete is alert-only -> staff is NOT quarantined even past threshold
    for (let i = 0; i < 3; i++) {
      await handleAuditLogSecurity(
        { id: `eb-cd-${i}`, action: AuditLogEvent.ChannelDelete, executorId: staffActor, targetId: `ch-${i}`, createdTimestamp: Date.now() },
        guild,
        guild.client,
      );
    }
    assert.equal(isMemberQuarantined(guild.id, staffActor), false);

    // memberPrune IS in enforceBuckets -> attacker IS quarantined immediately
    await handleAuditLogSecurity(
      { id: 'eb-mp-1', action: AuditLogEvent.MemberPrune, executorId: attacker, targetId: guild.id, createdTimestamp: Date.now() },
      guild,
      guild.client,
    );
    assert.equal(isMemberQuarantined(guild.id, attacker), true);
  } finally {
    config.osi.enforceBuckets = prevBuckets;
  }
});
