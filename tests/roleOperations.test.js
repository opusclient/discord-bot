import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApplicationCommandOptionType, MessageFlags } from 'discord.js';

const dir = mkdtempSync(join(tmpdir(), 'opus-role-ops-'));
process.env.DB_PATH = join(dir, 'roles.sqlite');
const { db } = await import('../src/db.js');
const { getTeamRoleHistory } = await import('../src/services/teamRoleHistory.js');
const { config } = await import('../src/config.js');
const { executeRoleOperation, targetRoleError } = await import('../src/services/roleOperations.js');
const { data: roleDefinition } = await import('../src/commands/role.js');
const { data: promoteDefinition } = await import('../src/commands/promote.js');
const { data: demoteDefinition } = await import('../src/commands/demote.js');
const policy = config.roleBranches;
const [founder, manager, admin, moderator, support] = policy.staff;
const [principal, developer] = policy.development;
const [backend, frontend, discord] = policy.specialties;
const tester = '1567868641255624734';
const artist = '1568123522637766657';
const verified = config.verifiedRoleId;
const linked = config.linkedRoleId;
const staffPing = config.staffPingRoleId;

const ids = {
  first: '123456789012345678',
  second: '123456789012345679',
  owner: '123456789012345680',
  manager: '123456789012345681',
  bot: '123456789012345682'
};

function role(id, name, position) {
  return { id, name, position, managed: false };
}

const roleList = [
  role(founder, 'Founder', 24),
  role(manager, 'Manager', 23),
  role(principal, 'Principal Engineer', 22),
  role(developer, 'Developer', 21),
  role(backend, 'Backend Developer', 19),
  role(frontend, 'Frontend Developer', 18),
  role(discord, 'Discord Developer', 17),
  role(admin, 'Administrator', 15),
  role(moderator, 'Moderator', 14),
  role(staffPing, 'Staff', 13),
  role(support, 'Support', 12),
  role(tester, 'Beta Tester', 7),
  role(artist, 'Artist', 8),
  role(config.staffManagementRoleId, 'Staff Management', 10),
  role(config.developmentManagementRoleId, 'Development Management', 11),
  role(verified, 'Verified', 6),
  role(linked, 'Linked', 2)
];
const roleCache = new Map(roleList.map(item => [item.id, item]));

function makeMember(id, roleIds) {
  const cache = new Map(roleIds.map(item => [item, roleCache.get(item)]));
  const calls = [];
  const member = {
    id,
    displayName: 'Member ' + id,
    roles: {
      cache,
      get highest() {
        return [...cache.values()].reduce((a, b) => (a.position > b.position ? a : b), role('0', '@everyone', 0));
      },
      set: async (next, reason) => {
        calls.push({ type: 'set', before: [...cache.keys()], after: [...next], reason });
        cache.clear();
        for (const roleId of next) {
          const target = roleCache.get(roleId);
          if (!target) throw new Error('Unknown mock role: ' + roleId);
          cache.set(roleId, target);
        }
      },
      add: async (roleOrRoles, reason) => {
        if (Array.isArray(roleOrRoles)) {
          throw new Error('Expected singular role ID for add() on higher-role member');
        }
        const roleId = typeof roleOrRoles === 'string' ? roleOrRoles : roleOrRoles.id;
        const target = roleCache.get(roleId);
        if (!target) throw new Error('Unknown mock role: ' + roleId);
        calls.push({ type: 'add', roleId, reason });
        cache.set(roleId, target);
      },
      remove: async (roleOrRoles, reason) => {
        if (Array.isArray(roleOrRoles)) {
          throw new Error('Expected singular role ID for remove() on higher-role member');
        }
        const roleId = typeof roleOrRoles === 'string' ? roleOrRoles : roleOrRoles.id;
        calls.push({ type: 'remove', roleId, reason });
        cache.delete(roleId);
      }
    },
    user: {
      id, bot: false, sent: [],
      send: async function (payload) { this.sent.push(payload); }
    }
  };
  return { member, calls };
}

function makeInteraction(mode, users, toRole, fromRole, members) {
  const actorRole = role('123456789012345683', 'Test Actor', 100);
  const botRole = role('123456789012345684', 'Test Bot', 110);
  const guild = {
    id: config.guildId,
    ownerId: ids.owner,
    name: 'Opus Client',
    iconURL: () => null,
    members: {
      me: { id: ids.bot, permissions: { has: () => true }, roles: { highest: botRole } },
      fetch: async target => {
        const key = typeof target === 'string' ? target : target?.user;
        return members.get(key)?.member ?? null;
      }
    },
    roles: {
      everyone: { id: config.guildId },
      cache: roleCache,
      fetch: async id => roleCache.get(id) ?? null
    },
    channels: { cache: new Map(), fetch: async () => null }
  };
  for (const entry of members.values()) entry.member.guild = guild;
  const changes = [];
  const interaction = {
    guildId: config.guildId,
    guild,
    id: '123456789012345695',
    user: { id: ids.manager, tag: 'manager' },
    member: { permissions: { has: () => true }, roles: { highest: actorRole,
      cache: new Map([[manager, getRole(manager)], [config.developmentManagementRoleId, getRole(config.developmentManagementRoleId)]]) } },
    options: {
      getUser: key => (key === 'user' ? { id: users } : null),
      getString: key => key === 'reason' ? 'Team update' : null,
      getRole: key => key === 'role' || key === 'to_role' ? toRole : key === 'from_role' ? fromRole : null
    },
    deferReply: async value => { changes.push(['defer', value]); },
    editReply: async value => {
      changes.push(['edit', value]);
      return { createMessageComponentCollector: () => null };
    }
  };
  return { interaction, changes };
}

const same = (a, b) => assert.deepEqual(new Set(a), new Set(b));
const getRole = id => roleCache.get(id);
const resultText = result => JSON.stringify(result);

test('promote, demote and role slash commands target a single Discord User option', () => {
  const command = roleDefinition.toJSON();
  assert.deepEqual(command.options.map(x => x.name), ['add', 'remove', 'sync']);
  for (const subName of ['add', 'remove']) {
    const sub = command.options.find(x => x.name === subName);
    assert.equal(sub.options[0].name, 'user');
    assert.equal(sub.options[0].type, ApplicationCommandOptionType.User);
    assert.equal(sub.options[0].required, true);
  }
  const syncSub = command.options.find(x => x.name === 'sync');
  assert.equal(syncSub.options[0].name, 'user');
  assert.equal(syncSub.options[0].type, ApplicationCommandOptionType.User);
  assert.equal(syncSub.options[0].required ?? false, false);

  const promote = promoteDefinition.toJSON();
  const demote = demoteDefinition.toJSON();
  assert.deepEqual(promote.options.map(x => x.name), ['user', 'to_role', 'from_role', 'reason']);
  assert.deepEqual(demote.options.map(x => x.name), ['user', 'from_role', 'to_role', 'reason']);
  assert.equal(promote.options[0].type, ApplicationCommandOptionType.User);
  assert.equal(demote.options[0].type, ApplicationCommandOptionType.User);
  assert.equal(promote.options[0].required, true);
  assert.equal(demote.options[0].required, true);
  assert.equal(promote.options[1].required, true);
  assert.equal(promote.options[2].required, false);
  assert.equal(demote.options[1].required, true);
  assert.equal(demote.options[2].required, false);
});

test('Administrator with Moderator demoted to Support removes both and preserves Developer branch', async () => {
  const user = makeMember(ids.first, [admin, moderator, staffPing, developer, backend, verified]);
  const { interaction } = makeInteraction('demote', ids.first, getRole(support), getRole(admin),
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'demote');
  assert.deepEqual(result.success, [ids.first]);
  assert.equal(user.calls.length, 1);
  same(user.member.roles.cache.keys(), [support, staffPing, developer, backend, verified]);
  same(result.records[0].removedRoles.map(x => x.id), [admin, moderator]);
  assert.equal(result.records[0].historySaved, true);
  const saved = getTeamRoleHistory(config.guildId, ids.first);
  assert.equal(saved.total, 1);
  assert.equal(saved.rows[0].mode, 'demote');
  assert.equal(saved.rows[0].from_role_name, 'Administrator');
  assert.equal(saved.rows[0].to_role_name, 'Support');
  assert.deepEqual(saved.rows[0].removedRoles.map(role => role.name), ['Administrator', 'Moderator']);
  const dm = user.member.user.sent[0];
  assert.equal(dm.flags, MessageFlags.IsComponentsV2);
  const text = resultText(dm.components[0].toJSON());
  assert.match(text, /Roles removed \(2\)/);
  assert.match(text, /Administrator/);
  assert.match(text, /Moderator/);
  assert.match(text, /Support/);
});

test('Support promoted to Administrator removes the lower Staff roles while retaining Developer', async () => {
  const user = makeMember(ids.first, [support, moderator, staffPing, developer, frontend, linked]);
  const { interaction } = makeInteraction('promote', ids.first, getRole(admin), getRole(moderator),
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'promote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [admin, staffPing, developer, frontend, linked]);
  same(result.records[0].removedRoles.map(x => x.id), [support, moderator]);
  assert.match(resultText(user.member.user.sent[0]), /Roles removed \(2\)/);
});

test('PE demoted with no destination clears Developer and specialist roles, preserves Staff', async () => {
  const user = makeMember(ids.first, [principal, developer, backend, moderator, staffPing, verified]);
  const { interaction } = makeInteraction('demote', ids.first, null, getRole(principal),
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'demote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [moderator, staffPing, verified]);
  same(result.records[0].removedRoles.map(x => x.id), [principal, developer, backend]);
  assert.equal(result.records[0].regularMember, false);
  const text = resultText(user.member.user.sent[0]);
  assert.match(text, /Development Branch Cleared/);
  assert.match(text, /Roles removed \(3\)/);
});

test('Developer demoted with no destination becomes regular while keeping account roles', async () => {
  const user = makeMember(ids.first, [developer, backend, verified, linked]);
  const { interaction } = makeInteraction('demote', ids.first, null, getRole(developer),
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'demote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [verified, linked]);
  same(result.records[0].removedRoles.map(x => x.id), [developer, backend]);
  assert.equal(result.records[0].regularMember, true);
  assert.match(resultText(user.member.user.sent[0]), /Regular Member/);
});

test('promote to PE without from cleans lower Development rank but not Staff', async () => {
  const user = makeMember(ids.first, [developer, backend, admin, staffPing, verified]);
  const { interaction } = makeInteraction('promote', ids.first, getRole(principal), null,
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'promote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [principal, admin, staffPing, verified]);
  same(result.records[0].removedRoles.map(x => x.id), [developer, backend]);
});

test('promote Beta Tester into Developer removes only Tester, keeps Moderator and Artist', async () => {
  const user = makeMember(ids.first, [tester, moderator, staffPing, artist, verified]);
  const { interaction } = makeInteraction('promote', ids.first, getRole(developer), getRole(tester),
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'promote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [developer, moderator, staffPing, artist, verified]);
  same(result.records[0].removedRoles.map(x => x.id), [tester]);
  same(result.records[0].addedRoles.map(x => x.id), [developer]);
});

test('role remove Developer cascades specialties but keeps Moderator and Artist', async () => {
  const user = makeMember(ids.first, [developer, frontend, discord, moderator, staffPing, artist]);
  const { interaction } = makeInteraction('remove', ids.first, getRole(developer), null,
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'remove');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [moderator, staffPing, artist]);
  same(result.records[0].removedRoles.map(x => x.id), [developer, frontend, discord]);
});

test('promote without from to Staff cleans lower Staff ranks', async () => {
  const user = makeMember(ids.first, [moderator, support, staffPing, developer, linked]);
  const { interaction } = makeInteraction('promote', ids.first, getRole(admin), null,
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'promote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [admin, staffPing, developer, linked]);
});

test('unrelated Staff to Development role swap is rejected before mutation', async () => {
  const user = makeMember(ids.first, [moderator, verified]);
  const { interaction } = makeInteraction('promote', ids.first, getRole(principal), getRole(moderator),
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'promote');
  assert.deepEqual(result.success, []);
  assert.equal(user.calls.length, 0);
  assert.match(result.records[0].error, /independent branches/);
});

test('no DM delivery never undoes a successfully applied role update', async () => {
  const user = makeMember(ids.first, [support, staffPing, verified]);
  user.member.user.send = async () => { throw new Error('DMs disabled'); };
  const { interaction } = makeInteraction('promote', ids.first, getRole(admin), getRole(support),
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'promote');
  assert.deepEqual(result.success, [ids.first]);
  assert.deepEqual(result.dmFailed, [ids.first]);
  same(user.member.roles.cache.keys(), [admin, staffPing, verified]);
});

test('removing a role that is not held fails without mutations', async () => {
  const user = makeMember(ids.first, [verified]);
  const { interaction } = makeInteraction('remove', ids.first, getRole(developer), null,
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'remove');
  assert.deepEqual(result.success, []);
  assert.equal(user.calls.length, 0);
  assert.match(result.records[0].error, /does not have/);
});

test('no source on demote must fail without mutations', async () => {
  const user = makeMember(ids.first, [admin]);
  const { interaction, changes } = makeInteraction('demote', ids.first, getRole(support), null,
    new Map([[ids.first, user]]));
  const result = await executeRoleOperation(interaction, 'demote');
  assert.equal(user.calls.length, 0);
  const lastReply = changes.at(-1)[1];
  assert.equal(lastReply.flags & MessageFlags.IsComponentsV2, MessageFlags.IsComponentsV2);
  assert.match(resultText(lastReply.components[0].toJSON()), /from_role/);
});

test('member at or above caller hierarchy cannot be mutated', async () => {
  const user = makeMember(ids.first, [admin]);
  const { interaction } = makeInteraction('promote', ids.first, getRole(manager), getRole(admin),
    new Map([[ids.first, user]]));
  interaction.member.roles.highest.position = 12;
  await executeRoleOperation(interaction, 'promote');
  assert.equal(user.calls.length, 0);
});

test('Manager can add and remove an independent role on themselves', async () => {
  const user = makeMember(ids.manager, [manager, staffPing, verified]);
  const members = new Map([[ids.manager, user]]);
  const assign = makeInteraction('add', ids.manager, getRole(artist), null, members);
  assign.interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
  assign.interaction.member.roles.highest = getRole(manager);
  const added = await executeRoleOperation(assign.interaction, 'add');
  assert.deepEqual(added.success, [ids.manager]);
  same(user.member.roles.cache.keys(), [manager, staffPing, verified, artist]);
  assert.equal(user.calls.length, 1);

  const remove = makeInteraction('remove', ids.manager, getRole(artist), null, members);
  remove.interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
  remove.interaction.member.roles.highest = getRole(manager);
  const removed = await executeRoleOperation(remove.interaction, 'remove');
  assert.deepEqual(removed.success, [ids.manager]);
  same(user.member.roles.cache.keys(), [manager, staffPing, verified]);
  assert.equal(user.calls.length, 2);
});

test('Manager self-assignment of Development Access fails because Manager already has Dev permissions', async () => {
  const roleId = config.developmentAccessRoleId;
  const accessRole = role(roleId, 'Development Access', 9);
  roleCache.set(roleId, accessRole);
  const user = makeMember(ids.manager, [manager, staffPing, verified]);
  const { interaction } = makeInteraction('add', ids.manager, accessRole, null,
    new Map([[ids.manager, user]]));
  interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
  interaction.member.roles.highest = getRole(manager);
  const result = await executeRoleOperation(interaction, 'add');
  assert.deepEqual(result.success, []);
  assert.equal(user.calls.length, 0);
  assert.match(result.records[0].error, /already has Development access.*redundant/i);
  same(user.member.roles.cache.keys(), [manager, staffPing, verified]);
});

test('Manager cannot change their own rank or self-assign Discord Developer', async () => {
  for (const target of [getRole(admin), getRole(principal), getRole(discord), getRole(manager)]) {
    const user = makeMember(ids.manager, [manager, verified]);
    const { interaction, changes } = makeInteraction('add', ids.manager, target, null,
      new Map([[ids.manager, user]]));
    interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
    interaction.member.roles.highest = getRole(manager);
    const mode = target.id === manager ? 'remove' : 'add';
    const result = await executeRoleOperation(interaction, mode);
    assert.equal(user.calls.length, 0);
    if (Array.isArray(result?.success)) {
      assert.deepEqual(result.success, []);
      assert.match(result.records[0].error, /independent functional roles/);
    } else {
      assert.match(JSON.stringify(changes.at(-1)[1]), /role hierarchy|Development branch management/);
    }
  }
});

test('a regular member cannot modify their own role through the Manager exception', async () => {
  const user = makeMember(ids.manager, [moderator, verified]);
  const { interaction } = makeInteraction('add', ids.manager, getRole(artist), null,
    new Map([[ids.manager, user]]));
  interaction.member.roles.cache = new Map([[moderator, getRole(moderator)]]);
  interaction.member.roles.highest = getRole(moderator);
  const result = await executeRoleOperation(interaction, 'add');
  assert.deepEqual(result.success, []);
  assert.equal(user.calls.length, 0);
  assert.match(result.records[0].error, /Only Manager or Founder/);
});

test('Founder owner may change independent self-roles without breaking branch exemptions', async () => {
  const user = makeMember(ids.owner, [founder, principal, developer, admin, verified]);
  const { interaction } = makeInteraction('add', ids.owner, getRole(artist), null,
    new Map([[ids.owner, user]]));
  interaction.user.id = ids.owner;
  interaction.member.roles.cache = new Map([[founder, getRole(founder)]]);
  interaction.member.roles.highest = getRole(founder);
  const result = await executeRoleOperation(interaction, 'add');
  assert.deepEqual(result.success, [ids.owner]);
  same(user.member.roles.cache.keys(), [founder, principal, developer, admin, verified, artist]);
  assert.equal(user.calls.length, 1);
});

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('Administrator delegated Staff Management can promote lower Staff without native Manage Roles', async () => {
  const user = makeMember(ids.first, [support, staffPing, verified]);
  const { interaction } = makeInteraction('promote', ids.first, getRole(moderator), getRole(support),
    new Map([[ids.first, user]]));
  interaction.member.roles.cache = new Map([
    [admin, getRole(admin)],
    [config.staffManagementRoleId, getRole(config.staffManagementRoleId)]
  ]);
  interaction.member.roles.highest = getRole(admin);
  interaction.member.permissions.has = () => false;
  const result = await executeRoleOperation(interaction, 'promote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [moderator, staffPing, verified]);
});

test('Administrator without Staff Management cannot promote and delegated Staff manager cannot manage Dev', async () => {
  const user = makeMember(ids.first, [support, staffPing, developer, verified]);
  const { interaction, changes } = makeInteraction('promote', ids.first, getRole(moderator), getRole(support),
    new Map([[ids.first, user]]));
  interaction.member.roles.cache = new Map([[admin, getRole(admin)]]);
  interaction.member.roles.highest = getRole(admin);
  interaction.member.permissions.has = () => false;
  await executeRoleOperation(interaction, 'promote');
  assert.equal(user.calls.length, 0);
  assert.match(JSON.stringify(changes.at(-1)[1]), /Staff branch management/);

  const { interaction: other, changes: otherChanges } =
    makeInteraction('add', ids.first, getRole(frontend), null,
      new Map([[ids.first, user]]));
  other.member.roles.cache = new Map([
    [admin, getRole(admin)],
    [config.staffManagementRoleId, getRole(config.staffManagementRoleId)]
  ]);
  other.member.roles.highest = getRole(admin);
  other.member.permissions.has = () => false;
  await executeRoleOperation(other, 'add');
  assert.equal(user.calls.length, 0);
  assert.match(JSON.stringify(otherChanges.at(-1)[1]), /Development branch management/);
});

test('Principal Engineer can manage Developer specializations without Development Management role', async () => {
  const user = makeMember(ids.first, [developer, verified]);
  const { interaction } = makeInteraction('add', ids.first, getRole(backend), null,
    new Map([[ids.first, user]]));
  interaction.member.roles.cache = new Map([[principal, getRole(principal)]]);
  interaction.member.roles.highest = getRole(principal);
  interaction.member.permissions.has = () => false;
  const result = await executeRoleOperation(interaction, 'add');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [developer, backend, verified]);
});

test('Manager requires Development Management delegation for Development operations', async () => {
  const user = makeMember(ids.first, [developer, verified]);
  const first = makeInteraction('promote', ids.first, getRole(principal), getRole(developer),
    new Map([[ids.first, user]]));
  first.interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
  first.interaction.member.roles.highest = getRole(manager);
  await executeRoleOperation(first.interaction, 'promote');
  assert.equal(user.calls.length, 0);
  assert.match(JSON.stringify(first.changes.at(-1)[1]), /Development branch management/);

  const second = makeInteraction('promote', ids.first, getRole(principal), getRole(developer),
    new Map([[ids.first, user]]));
  second.interaction.member.roles.cache = new Map([
    [manager, getRole(manager)],
    [config.developmentManagementRoleId, getRole(config.developmentManagementRoleId)]
  ]);
  second.interaction.member.roles.highest = getRole(manager);
  const result = await executeRoleOperation(second.interaction, 'promote');
  assert.deepEqual(result.success, [ids.first]);
  same(user.member.roles.cache.keys(), [principal, verified]);
});

test('Founder alone may grant Development Management and Manager cannot self-delegate', async () => {
  const staffManagement = getRole(config.staffManagementRoleId);
  const devManagement = getRole(config.developmentManagementRoleId);
  const adminUser = makeMember(ids.first, [admin, staffPing, verified]);
  const unauthorized = makeInteraction('add', ids.first, staffManagement, null,
    new Map([[ids.first, adminUser]]));
  unauthorized.interaction.member.roles.cache = new Map([[principal, getRole(principal)]]);
  unauthorized.interaction.member.roles.highest = getRole(principal);
  unauthorized.interaction.member.permissions.has = () => false;
  await executeRoleOperation(unauthorized.interaction, 'add');
  assert.equal(adminUser.calls.length, 0);
  assert.match(JSON.stringify(unauthorized.changes.at(-1)[1]), /Only Founder or Manager/);

  const managerUser = makeMember(ids.first, [manager, staffPing, verified]);
  const authorized = makeInteraction('add', ids.first, devManagement, null,
    new Map([[ids.first, managerUser]]));
  authorized.interaction.user.id = ids.owner;
  authorized.interaction.member.roles.cache = new Map([[founder, getRole(founder)]]);
  authorized.interaction.member.roles.highest = getRole(founder);
  authorized.interaction.member.permissions.has = () => false;
  const result = await executeRoleOperation(authorized.interaction, 'add');
  assert.deepEqual(result.success, [ids.first]);
  same(managerUser.member.roles.cache.keys(), [manager, staffPing, devManagement.id, verified]);

  const own = makeInteraction('add', ids.manager, devManagement, null,
    new Map([[ids.manager, makeMember(ids.manager, [manager, staffPing, verified])]]));
  own.interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
  own.interaction.member.roles.highest = getRole(manager);
  await executeRoleOperation(own.interaction, 'add');
  assert.match(JSON.stringify(own.changes.at(-1)[1]), /Only Founder/);
});

test('Staff delegation is revoked in the same atomic update when an Administrator is demoted', async () => {
  const user = makeMember(ids.first, [admin, staffPing, config.staffManagementRoleId, verified]);
  const { interaction } = makeInteraction('demote', ids.first, getRole(support), getRole(admin),
    new Map([[ids.first, user]]));
  interaction.member.roles.cache = new Map([
    [developer, getRole(developer)],
    [config.staffManagementRoleId, getRole(config.staffManagementRoleId)]
  ]);
  interaction.member.roles.highest = getRole(developer);
  interaction.member.permissions.has = () => false;
  const result = await executeRoleOperation(interaction, 'demote');
  assert.deepEqual(result.success, [ids.first]);
  assert.equal(user.calls.length, 1);
  same(user.member.roles.cache.keys(), [support, staffPing, verified]);
  same(result.records[0].removedRoles.map(role => role.id), [admin, config.staffManagementRoleId]);
});

test('Staff team ping role syncs automatically on Support transitions and rejects manual toggles', async () => {
  const staffTarget = makeMember(ids.first, [verified]);
  const promoteSupport = makeInteraction('promote', ids.first, getRole(support), null,
    new Map([[ids.first, staffTarget]]));
  const granted = await executeRoleOperation(promoteSupport.interaction, 'promote');
  assert.deepEqual(granted.success, [ids.first]);
  same(staffTarget.member.roles.cache.keys(), [support, staffPing, verified]);
  same(granted.records[0].addedRoles.map(r => r.id), [support, staffPing]);

  const demoteSupport = makeInteraction('demote', ids.first, null, getRole(support),
    new Map([[ids.first, staffTarget]]));
  const cleared = await executeRoleOperation(demoteSupport.interaction, 'demote');
  assert.deepEqual(cleared.success, [ids.first]);
  same(staffTarget.member.roles.cache.keys(), [verified]);
  same(cleared.records[0].removedRoles.map(r => r.id), [support, staffPing]);

  const manualAdd = makeInteraction('add', ids.first, getRole(staffPing), null,
    new Map([[ids.first, staffTarget]]));
  await executeRoleOperation(manualAdd.interaction, 'add');
  assert.equal(staffTarget.calls.length, 2);
  assert.match(JSON.stringify(manualAdd.changes.at(-1)[1]), /synchronized automatically/);

  const selfTarget = makeMember(ids.manager, [manager, staffPing, verified]);
  const selfStaff = makeInteraction('add', ids.manager, getRole(staffPing), null,
    new Map([[ids.manager, selfTarget]]));
  selfStaff.interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
  selfStaff.interaction.member.roles.highest = getRole(manager);
  assert.match(targetRoleError(selfStaff.interaction, selfTarget.member, { mode: 'add', toRole: getRole(staffPing) }), /ordinary independent functional roles/);
  await executeRoleOperation(selfStaff.interaction, 'add');
  assert.equal(selfTarget.calls.length, 0);
  assert.match(JSON.stringify(selfStaff.changes.at(-1)[1]), /synchronized automatically/);
});

test('Founder owner can promote, demote, and add lower roles for a member holding a role above the bot without calling roles.set', async () => {
  const supreme = role('123456789012345699', 'Supreme Crown', 120);
  roleCache.set(supreme.id, supreme);
  try {
    const target = makeMember(ids.first, [supreme.id, verified]);
    target.member.roles.set = async () => {
      throw new Error('DiscordAPIError[50013]: Missing Permissions (PATCH members fails for higher-role target)');
    };

    const promote = makeInteraction('promote', ids.first, getRole(moderator), null, new Map([[ids.first, target]]));
    promote.interaction.user.id = ids.owner;
    const promoted = await executeRoleOperation(promote.interaction, 'promote');
    assert.deepEqual(promoted.success, [ids.first]);
    same(target.member.roles.cache.keys(), [supreme.id, moderator, staffPing, verified]);
    assert.equal(target.calls.some(c => c.type === 'set'), false);
    assert.equal(target.calls.some(c => c.type === 'add' && c.roleId === moderator), true);

    const demote = makeInteraction('demote', ids.first, null, getRole(moderator), new Map([[ids.first, target]]));
    demote.interaction.user.id = ids.owner;
    const demoted = await executeRoleOperation(demote.interaction, 'demote');
    assert.deepEqual(demoted.success, [ids.first]);
    same(target.member.roles.cache.keys(), [supreme.id, verified]);
    assert.equal(target.calls.some(c => c.type === 'remove' && c.roleId === moderator), true);
    assert.equal(target.calls.some(c => c.type === 'remove' && c.roleId === staffPing), true);

    // Lower non-owner caller still cannot modify higher-role target
    const nonOwnerAttempt = makeInteraction('add', ids.first, getRole(artist), null, new Map([[ids.first, target]]));
    nonOwnerAttempt.interaction.member.roles.cache = new Map([[manager, getRole(manager)]]);
    nonOwnerAttempt.interaction.member.roles.highest = getRole(manager);
    const blocked = await executeRoleOperation(nonOwnerAttempt.interaction, 'add');
    assert.deepEqual(blocked.success, []);
    assert.match(blocked.records[0].error, /at or above your role hierarchy/);

    // Owner still cannot add a role at or above the bot itself
    const higherRoleAttempt = makeInteraction('add', ids.first, supreme, null, new Map([[ids.first, target]]));
    higherRoleAttempt.interaction.user.id = ids.owner;
    await executeRoleOperation(higherRoleAttempt.interaction, 'add');
    assert.match(JSON.stringify(higherRoleAttempt.changes.at(-1)[1]), /role is at or above the bot/);
  } finally {
    roleCache.delete(supreme.id);
  }
});
