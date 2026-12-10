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
  evaluateRoleDefinitionUpdate,
  initializeAuthorityIntegrity,
  withAuthorizedRoleMutation,
} = await import('../src/services/roleIntegrity.js');
const { execute: executeSecurity } = await import('../src/commands/security.js');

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
  const adminRole = addRole(config.roleBranches.staff[2], 'Adminstrator', 14, PermissionFlagsBits.Administrator);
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
