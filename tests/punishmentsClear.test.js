import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collection, MessageFlags, PermissionsBitField } from 'discord.js';

const testDir = mkdtempSync(join(tmpdir(), 'opus-punishments-clear-'));
process.env.DB_PATH = join(testDir, 'punishments.sqlite');

const { config } = await import('../src/config.js');
const { db, createCase, getCaseByNumber, listCases } = await import('../src/db.js');
const { execute } = await import('../src/commands/punishments.js');

const guildId = config.guildId;
const targetId = '123456789012345671';
const otherId = '123456789012345672';
const modId = '123456789012345670';

function makeContext({ caseid = null, user = null, type = null, reason = null } = {}) {
  const replies = [];
  const modLogs = [];
  const bans = new Map([[targetId, { user: { id: targetId } }]]);
  const removedRoles = [];
  const timeoutCalls = [];
  let communicationDisabledUntilTimestamp = Date.now() + 600_000;
  const targetMember = {
    id: targetId,
    get communicationDisabledUntilTimestamp() {
      return communicationDisabledUntilTimestamp;
    },
    isCommunicationDisabled: () => Boolean(communicationDisabledUntilTimestamp && communicationDisabledUntilTimestamp > Date.now()),
    timeout: async (durationMs, auditReason) => {
      timeoutCalls.push({ durationMs, auditReason });
      communicationDisabledUntilTimestamp = durationMs ? Date.now() + durationMs : null;
    },
    roles: {
      highest: { position: 5 },
      cache: new Map([[config.muteRoleId, { id: config.muteRoleId, name: 'Muted' }]]),
      remove: async (roleId, auditReason) => {
        removedRoles.push({ roleId, auditReason });
        targetMember.roles.cache.delete(roleId);
      },
    },
  };
  const logChannel = {
    id: config.modLogChannelId,
    isTextBased: () => true,
    send: async (payload) => {
      modLogs.push(payload);
      return payload;
    },
  };
  const channelsCache = new Map([[config.modLogChannelId, logChannel]]);
  const guild = {
    id: guildId,
    ownerId: '123456789012345699',
    roles: {
      cache: new Map([[config.muteRoleId, { id: config.muteRoleId, name: 'Muted', managed: false }]]),
    },
    channels: { cache: channelsCache, fetch: async (id) => channelsCache.get(id) ?? null },
    members: {
      me: { id: '123456789012345600', permissions: new PermissionsBitField(['ManageGuild', 'ManageRoles', 'ModerateMembers', 'BanMembers']), roles: { highest: { position: 99 } } },
      fetch: async (arg) => {
        const id = typeof arg === 'string' ? arg : arg?.user;
        return id === targetId ? targetMember : null;
      },
    },
    bans: {
      fetch: async (id) => bans.get(id) ?? null,
      remove: async (id) => { bans.delete(id); },
    },
    fetchAuditLogs: async () => ({ entries: new Collection() }),
  };
  targetMember.guild = guild;
  const interaction = {
    guildId,
    guild,
    user: { id: modId, tag: 'mod#0001' },
    member: {
      id: modId,
      permissions: new PermissionsBitField(['ManageGuild']),
      roles: { cache: new Map(), highest: { position: 50 } },
    },
    options: {
      getSubcommand: () => 'clear',
      getInteger: (name) => (name === 'caseid' ? caseid : null),
      getUser: (name) => (name === 'user' ? user : null),
      getString: (name) => (name === 'type' ? type : name === 'reason' ? reason : null),
      getBoolean: () => null,
    },
    deferReply: async () => {},
    editReply: async (payload) => {
      replies.push(payload);
      return payload;
    },
  };
  return { interaction, replies, modLogs, bans, removedRoles, timeoutCalls };
}

test('punishments clear rejects when neither caseid nor user is provided', async () => {
  const { interaction, replies } = makeContext();
  await execute(interaction, { user: { id: '123456789012345600' } });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.match(JSON.stringify(replies[0].components[0].toJSON()), /caseid.*user/);
});

test('punishments clear with caseid hides the case, enforces owner check and preserves case numbering', async () => {
  const c1 = createCase({ guildId, userId: targetId, moderatorId: modId, type: 'warn', reason: 'First warn' });
  const c2 = createCase({ guildId, userId: targetId, moderatorId: modId, type: 'warn', reason: 'Second warn' });

  const mismatch = makeContext({ caseid: c1.case_number, user: { id: otherId } });
  await execute(mismatch.interaction, { user: { id: '123456789012345600' } });
  assert.match(JSON.stringify(mismatch.replies[0].components[0].toJSON()), /belongs to/);
  assert.equal(listCases({ guildId, userId: targetId }).total, 2);

  const ok = makeContext({ caseid: c1.case_number, reason: 'Appeal accepted' });
  await execute(ok.interaction, { user: { id: '123456789012345600' } });
  assert.equal(listCases({ guildId, userId: targetId }).total, 1);
  assert.equal(getCaseByNumber(guildId, c1.case_number).hidden, 1);
  assert.equal(getCaseByNumber(guildId, c1.case_number).status, 'removed');
  assert.equal(ok.modLogs.length, 1);

  const c3 = createCase({ guildId, userId: targetId, moderatorId: modId, type: 'note', reason: 'After clear' });
  assert.equal(c3.case_number, c2.case_number + 1);
});

test('punishments clear without caseid filters by type when given and clears all user history otherwise', async () => {
  const targetUser = { id: targetId, displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png' };
  const warnCase = createCase({ guildId, userId: targetId, moderatorId: modId, type: 'warn', reason: 'Spam' });
  const muteCase = createCase({ guildId, userId: targetId, moderatorId: modId, type: 'mute', reason: 'Mute test' });
  const timeoutCase = createCase({ guildId, userId: targetId, moderatorId: modId, type: 'timeout', durationMs: 600_000, reason: 'Timeout test' });
  const banCase = createCase({ guildId, userId: targetId, moderatorId: modId, type: 'ban', reason: 'Severe' });
  const otherUserCase = createCase({ guildId, userId: otherId, moderatorId: modId, type: 'warn', reason: 'Keep me' });

  const warnOnly = makeContext({ user: targetUser, type: 'warn', reason: 'Clear warnings only' });
  await execute(warnOnly.interaction, { user: { id: '123456789012345600' } });
  assert.equal(listCases({ guildId, userId: targetId, type: 'warn' }).total, 0);
  assert.equal(listCases({ guildId, userId: targetId, type: 'mute' }).total, 1);
  assert.equal(listCases({ guildId, userId: targetId, type: 'timeout' }).total, 1);
  assert.equal(getCaseByNumber(guildId, warnCase.case_number).hidden, 1);
  assert.equal(getCaseByNumber(guildId, muteCase.case_number).hidden, 0);

  const clearAll = makeContext({ user: targetUser, reason: 'Full reset' });
  await execute(clearAll.interaction, { user: { id: '123456789012345600' } });
  assert.equal(listCases({ guildId, userId: targetId }).total, 0);
  assert.equal(getCaseByNumber(guildId, muteCase.case_number).hidden, 1);
  assert.equal(getCaseByNumber(guildId, muteCase.case_number).status, 'removed');
  assert.equal(getCaseByNumber(guildId, timeoutCase.case_number).hidden, 1);
  assert.equal(getCaseByNumber(guildId, timeoutCase.case_number).status, 'removed');
  assert.equal(getCaseByNumber(guildId, banCase.case_number).hidden, 1);
  assert.equal(getCaseByNumber(guildId, banCase.case_number).status, 'removed');
  assert.equal(clearAll.bans.has(targetId), false);
  assert.equal(clearAll.removedRoles.length, 1);
  assert.deepEqual(clearAll.timeoutCalls.map(c => c.durationMs), [null]);
  assert.equal(clearAll.modLogs.length, 1);
  assert.match(JSON.stringify(clearAll.replies[0].components[0].toJSON()), /Punishment History Cleared/);
  assert.equal(listCases({ guildId, userId: otherId }).total, 1);
  assert.equal(getCaseByNumber(guildId, otherUserCase.case_number).hidden, 0);
});

test.after(() => {
  db.close();
  rmSync(testDir, { recursive: true, force: true });
});
