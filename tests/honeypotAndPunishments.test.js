import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collection, MessageFlags, PermissionsBitField } from 'discord.js';

const testDir = mkdtempSync(join(tmpdir(), 'opus-honeypot-punish-'));
process.env.DB_PATH = join(testDir, 'test.sqlite');
const cfgPath = join(testDir, 'config.json');
const rawCfg = JSON.parse(readFileSync(process.env.CONFIG_PATH || 'tests/fixtures/config.test.json', 'utf8'));
rawCfg.logChannels.punishmentChannelId = '1900000000000000091';
rawCfg.doNotType = {
  channelId: '1900000000000000092',
  action: 'kick_mute',
  purgeMinutes: 30,
  rejoinUrl: 'https://discord.gg/opus-appeal',
};
writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));
process.env.CONFIG_PATH = cfgPath;

const { config } = await import('../src/config.js');
const { db, createCase, getCaseById, listCases, countActiveByType, getTrapStats } = await import('../src/db.js');
const { buildTrapPayload, refreshTrapMessage } = await import('../src/services/trap.js');
const { HONEYPOT_REASON, handleDoNotType } = await import('../src/prefix/doNotType.js');
const { logCase } = await import('../src/services/log.js');
const { isProtectedLogChannel } = await import('../src/services/logIntegrity.js');
const { punishmentEntry, buildCaseEmbed } = await import('../src/utils/embeds.js');
const { execute: executeUnwarn } = await import('../src/commands/unwarn.js');
const { execute: executeUnmute } = await import('../src/commands/unmute.js');
const { execute: executeUnban } = await import('../src/commands/unban.js');

const guildId = config.guildId;
const botId = '1900000000000000001';
const modId = '1900000000000000002';
const staffUserId = '1900000000000000003';
const memberUserId = '1900000000000000004';
const trapChannelId = config.doNotType.channelId;
const punishChannelId = config.logChannels.punishmentChannelId;
const automodChannelId = config.logChannels.automodChannelId;

function makeMockGuild() {
  let msgSeq = 9000n;
  const posted = new Map();
  const storedMessages = new Map();
  const bans = new Map();
  const kicks = [];
  const dms = [];

  function makeChannel(id, name) {
    const msgStore = new Map();
    storedMessages.set(id, msgStore);
    const ch = {
      id,
      name,
      guildId,
      isTextBased: () => true,
      isThread: () => false,
      isVoiceBased: () => false,
      permissionsFor: () => new PermissionsBitField(['ViewChannel', 'ManageMessages']),
      messages: {
        fetch: async (arg) => {
          if (typeof arg === 'string') return msgStore.get(arg) ?? null;
          if (arg?.before) return new Collection();
          return new Collection([...msgStore.entries()]);
        },
      },
      bulkDelete: async (items) => {
        const list = Array.isArray(items) ? items : [...items.values()];
        const deleted = new Collection();
        for (const item of list) {
          if (msgStore.delete(item.id)) deleted.set(item.id, item);
        }
        return deleted;
      },
      send: async (payload) => {
        const msgId = String(++msgSeq);
        const rec = {
          id: msgId,
          channelId: id,
          author: { id: botId },
          flags: { has: (f) => (Number(payload.flags ?? 0) & f) === f },
          embeds: payload.embeds ?? [],
          components: payload.components ?? [],
          edits: [],
          deleted: false,
          edit: async (next) => {
            rec.embeds = next.embeds ?? rec.embeds;
            rec.components = next.components ?? rec.components;
            rec.edits.push(next);
            return rec;
          },
          delete: async () => {
            rec.deleted = true;
            msgStore.delete(msgId);
          },
        };
        msgStore.set(msgId, rec);
        if (!posted.has(id)) posted.set(id, []);
        posted.get(id).push(rec);
        return rec;
      },
    };
    return ch;
  }

  const punishChannel = makeChannel(punishChannelId, 'punishment-logs');
  const automodChannel = makeChannel(automodChannelId, 'automod-logs');
  const trapChannel = makeChannel(trapChannelId, 'do-not-type');
  const generalChannel = makeChannel('1900000000000000093', 'general');
  const channels = new Collection([
    [punishChannel.id, punishChannel],
    [automodChannel.id, automodChannel],
    [trapChannel.id, trapChannel],
    [generalChannel.id, generalChannel],
  ]);

  const muteRole = { id: config.muteRoleId, name: 'Muted', managed: false, position: 10 };
  const staffRole = { id: config.roleBranches.staff[2], name: 'Moderator', managed: false, position: 14 };
  const rolesCache = new Collection([
    [muteRole.id, muteRole],
    [staffRole.id, staffRole],
  ]);

  function makeMember(id, roleIds) {
    const roleMap = new Map(roleIds.map((rid) => [rid, rolesCache.get(rid) ?? { id: rid, managed: false, position: 5 }]));
    const m = {
      id,
      user: {
        id,
        username: `user-${id.slice(-3)}`,
        bot: false,
        send: async (payload) => {
          dms.push({ userId: id, payload });
          return { id: 'dm-1' };
        },
      },
      send: async (payload) => {
        dms.push({ userId: id, payload });
        return { id: 'dm-1' };
      },
      roles: {
        highest: { position: Math.max(0, ...[...roleMap.values()].map((r) => r.position)) },
        cache: roleMap,
        add: async (role) => {
          const r = typeof role === 'string' ? rolesCache.get(role) ?? { id: role, managed: false, position: 10 } : role;
          roleMap.set(r.id, r);
          return m;
        },
        remove: async (role) => {
          const rid = typeof role === 'string' ? role : role.id;
          roleMap.delete(rid);
          return m;
        },
      },
      kick: async (reason) => {
        kicks.push({ id, reason });
        membersMap.delete(id);
      },
    };
    return m;
  }

  const staffMember = makeMember(staffUserId, [staffRole.id]);
  const regularMember = makeMember(memberUserId, []);
  const membersMap = new Map([
    [staffUserId, staffMember],
    [memberUserId, regularMember],
  ]);

  const guild = {
    id: guildId,
    name: 'Opus Client',
    ownerId: '1900000000000000099',
    iconURL: () => 'https://cdn.discordapp.com/icons/1/hash.png',
    channels: { cache: channels, fetch: async (id) => (id ? channels.get(id) ?? null : channels) },
    roles: { cache: rolesCache, fetch: async (id) => (id ? rolesCache.get(id) ?? null : rolesCache) },
    members: {
      me: { id: botId, permissions: new PermissionsBitField(['Administrator']), roles: { highest: { position: 99 } } },
      fetch: async (arg) => {
        const id = typeof arg === 'string' ? arg : arg?.user;
        return membersMap.get(id) ?? null;
      },
    },
    bans: {
      fetch: async (id) => bans.get(id) ?? null,
      create: async (id, opts) => { bans.set(id, { user: { id, username: 'banned-user' }, ...opts }); },
      remove: async (id) => { bans.delete(id); },
    },
  };
  staffMember.guild = guild;
  regularMember.guild = guild;
  return {
    guild,
    client: { user: { id: botId }, guilds: { cache: new Map([[guildId, guild]]) } },
    posted,
    storedMessages,
    bans,
    kicks,
    dms,
    staffMember,
    regularMember,
    generalChannel,
    trapChannel,
  };
}

test('punishmentChannelId is protected by logIntegrity when configured', () => {
  assert.equal(isProtectedLogChannel(punishChannelId), true);
});

test('honeypot panel uses Components V2 with live counter buttons and no emojis', async () => {
  const { guild, client, posted } = makeMockGuild();
  const payload = buildTrapPayload(guild, { caught: 2, muted: 2, kicked: 1 });
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  const serialized = JSON.stringify(payload.components[0].toJSON());
  assert.match(serialized, /Do Not Type Here/);
  assert.match(serialized, /Permanent Mute \+ Kick/);
  assert.match(serialized, /all members and staff accounts/i);
  assert.match(serialized, /trap_stat_caught/);
  assert.match(serialized, /trap_stat_muted/);
  assert.match(serialized, /trap_stat_kicked/);

  const sent = await refreshTrapMessage(client);
  assert.ok(sent);
  assert.equal(posted.get(trapChannelId).length, 1);
  // Refreshing an existing Components V2 message edits in place rather than reposting.
  const again = await refreshTrapMessage(client);
  assert.equal(again.id, sent.id);
  assert.equal(posted.get(trapChannelId).length, 1);
  assert.equal(sent.edits.length, 1);
});

test('doNotType enforces permanent mute + kick + purge on staff accounts too, logging both to punishment-logs', async () => {
  const { guild, client, posted, storedMessages, kicks, dms, staffMember, generalChannel, trapChannel } = makeMockGuild();
  const spamMsg = { id: '8881', author: { id: staffUserId }, createdTimestamp: Date.now() - 1000 };
  const trapMsg = {
    id: '8882',
    guild,
    channelId: trapChannelId,
    channel: trapChannel,
    author: { id: staffUserId, bot: false },
    content: 'free nitro http://scam.example',
    url: `https://discord.com/channels/${guildId}/${trapChannelId}/8882`,
    createdTimestamp: Date.now(),
  };
  storedMessages.get(generalChannel.id).set(spamMsg.id, spamMsg);
  storedMessages.get(trapChannelId).set(trapMsg.id, trapMsg);

  await handleDoNotType(trapMsg, client);

  // Staff member received Muted role + was kicked; spam in general purged while honeypot evidence stayed.
  assert.equal(staffMember.roles.cache.has(config.muteRoleId), true);
  assert.equal(kicks.length, 1);
  assert.equal(kicks[0].id, staffUserId);
  assert.equal(storedMessages.get(generalChannel.id).has(spamMsg.id), false);
  assert.equal(storedMessages.get(trapChannelId).has(trapMsg.id), true);

  // One combined DM explaining mute perm + kick + appeal link was sent before kick.
  assert.equal(dms.length, 1);
  assert.match(JSON.stringify(dms[0].payload.embeds[0].toJSON()), /kicked and permanently muted/i);
  assert.match(JSON.stringify(dms[0].payload.embeds[0].toJSON()), new RegExp(config.doNotType.rejoinUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Both permanent mute and kick cases were persisted and logged to #punishment-logs.
  const { rows } = listCases({ guildId, userId: staffUserId, limit: 10 });
  assert.equal(rows.length, 2);
  const muteCase = rows.find((r) => r.type === 'mute');
  const kickCase = rows.find((r) => r.type === 'kick');
  assert.ok(muteCase && kickCase);
  assert.equal(muteCase.reason, HONEYPOT_REASON);
  assert.equal(muteCase.expires_at, null);
  assert.equal(muteCase.log_channel_id, punishChannelId);
  assert.equal(kickCase.log_channel_id, punishChannelId);
  assert.equal(posted.get(punishChannelId).length, 2);
  assert.equal(posted.get(automodChannelId).length, 1);

  const stats = getTrapStats(guildId);
  assert.ok(stats.caught >= 1 && stats.muted >= 1 && stats.kicked >= 1);
});

test('unwarn, unmute, and unban update original records to Revoked in place with reason (no new records created)', async () => {
  const { guild, client, posted, regularMember } = makeMockGuild();

  // 1) WARN -> /unwarn
  const warnCase = createCase({
    guildId,
    userId: memberUserId,
    moderatorId: modId,
    type: 'warn',
    reason: 'Flooding chat',
  });
  await logCase(guild, warnCase, { clientId: botId });
  assert.equal(countActiveByType(guildId, memberUserId, 'warn'), 1);

  const totalBeforeRevokes = listCases({ guildId, userId: memberUserId, limit: 20 }).total;
  const unwarnReplies = [];
  await executeUnwarn({
    guildId,
    guild,
    user: { id: modId, tag: 'mod#1' },
    member: { id: modId, permissions: new PermissionsBitField(['ManageMessages']), roles: { highest: { position: 50 }, cache: new Map() } },
    options: {
      getUser: () => regularMember.user,
      getMember: () => regularMember,
      getString: () => 'Cleared after verified context',
      getInteger: () => null,
      getBoolean: () => false,
    },
    deferReply: async () => {},
    editReply: async (p) => { unwarnReplies.push(p); return p; },
  }, client);

  assert.equal(countActiveByType(guildId, memberUserId, 'warn'), 0);
  assert.equal(listCases({ guildId, userId: memberUserId, limit: 20 }).total, totalBeforeRevokes);
  const revokedWarn = getCaseById(warnCase.id);
  assert.equal(revokedWarn.status, 'revoked');
  assert.equal(revokedWarn.revoked_by, modId);
  assert.equal(revokedWarn.revoked_reason, 'Cleared after verified context');

  const warnLogMsg = posted.get(punishChannelId).find((m) => m.id === revokedWarn.log_message_id);
  assert.equal(warnLogMsg.edits.length, 1);
  const editedWarnEmbed = JSON.stringify(warnLogMsg.edits[0].embeds[0].toJSON());
  assert.match(editedWarnEmbed, /\(Revoked\)/);
  assert.match(editedWarnEmbed, /Cleared after verified context/);

  // 2) MUTE -> /unmute
  const muteCase = createCase({
    guildId,
    userId: memberUserId,
    moderatorId: modId,
    type: 'mute',
    reason: 'Suspected compromise',
  });
  await logCase(guild, muteCase, { clientId: botId });
  await regularMember.roles.add(config.muteRoleId);
  const beforeUnmuteTotal = listCases({ guildId, userId: memberUserId, limit: 20 }).total;

  await executeUnmute({
    guildId,
    guild,
    user: { id: modId, tag: 'mod#1' },
    member: { id: modId, permissions: new PermissionsBitField(['ManageRoles']), roles: { highest: { position: 50 }, cache: new Map() } },
    options: {
      getUser: () => regularMember.user,
      getMember: () => regularMember,
      getString: () => 'Appeal accepted by Support',
      getBoolean: () => false,
    },
    deferReply: async () => {},
    editReply: async () => {},
  }, client);

  assert.equal(regularMember.roles.cache.has(config.muteRoleId), false);
  assert.equal(listCases({ guildId, userId: memberUserId, limit: 20 }).total, beforeUnmuteTotal);
  const revokedMute = getCaseById(muteCase.id);
  assert.equal(revokedMute.status, 'revoked');
  assert.equal(revokedMute.revoked_reason, 'Appeal accepted by Support');
  assert.match(punishmentEntry(revokedMute, { clientId: botId }), /\*\*Status:\*\* Revoked/);
  assert.match(punishmentEntry(revokedMute, { clientId: botId }), /Appeal accepted by Support/);

  // 3) BAN -> /unban
  const banCase = createCase({
    guildId,
    userId: memberUserId,
    moderatorId: modId,
    type: 'ban',
    reason: 'Severe raid',
  });
  await logCase(guild, banCase, { clientId: botId });
  await guild.bans.create(memberUserId, { reason: 'Severe raid' });
  const beforeUnbanTotal = listCases({ guildId, userId: memberUserId, limit: 20 }).total;

  await executeUnban({
    guildId,
    guild,
    user: { id: modId, tag: 'mod#1' },
    member: { id: modId, permissions: new PermissionsBitField(['BanMembers']), roles: { highest: { position: 50 }, cache: new Map() } },
    options: {
      getString: (name) => (name === 'user_id' ? memberUserId : 'Ban appeal approved'),
      getBoolean: () => false,
    },
    deferReply: async () => {},
    editReply: async () => {},
  }, client);

  assert.equal(listCases({ guildId, userId: memberUserId, limit: 20 }).total, beforeUnbanTotal);
  const revokedBan = getCaseById(banCase.id);
  assert.equal(revokedBan.status, 'revoked');
  assert.equal(revokedBan.revoked_reason, 'Ban appeal approved');
  const banLogEmbed = JSON.stringify(buildCaseEmbed(revokedBan, { clientId: botId }).toJSON());
  assert.match(banLogEmbed, /Revoked/);
  assert.match(banLogEmbed, /Ban appeal approved/);
});

test.after(() => {
  db.close();
  rmSync(testDir, { recursive: true, force: true });
});
