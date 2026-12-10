import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Collection, MessageFlags } from 'discord.js';

const dir = mkdtempSync(path.join(tmpdir(), 'opus-team-updates-'));
const cfgPath = path.join(dir, 'config.json');
copyFileSync(process.env.CONFIG_PATH || path.resolve('tests/fixtures/config.test.json'), cfgPath);
process.env.CONFIG_PATH = cfgPath;
process.env.DB_PATH = path.join(dir, 'teamupdates.sqlite');

const { execute: executeGuildMemberUpdate } = await import('../src/events/guildMemberUpdate.js');
const { config, updateFileConfig } = await import('../src/config.js');
const {
  announceTeamUpdate,
  announceTeamUpdateFromMemberDiff,
  announceTeamDeparture,
  buildTeamUpdatePayload,
  extractPersonnelRoleIds,
} = await import('../src/services/teamUpdates.js');

const teamUpdatesChannelId = '1900000000000000777';
updateFileConfig({
  teamUpdates: { channelId: teamUpdatesChannelId },
});

function buildMockGuild() {
  const sent = [];
  const rolesCache = new Collection([
    [config.guildId, { id: config.guildId, name: '@everyone' }],
    [config.verifiedRoleId, { id: config.verifiedRoleId, name: 'Verified' }],
    [config.muteRoleId, { id: config.muteRoleId, name: 'Muted' }],
    [config.staffPingRoleId, { id: config.staffPingRoleId, name: 'Staff' }],
    [config.roleBranches.founder, { id: config.roleBranches.founder, name: 'Founder' }],
    [config.roleBranches.manager, { id: config.roleBranches.manager, name: 'Manager' }],
    [config.roleBranches.principal, { id: config.roleBranches.principal, name: 'Principal Engineer' }],
    [config.roleBranches.developer, { id: config.roleBranches.developer, name: 'Developer' }],
    [config.roleBranches.staff[3], { id: config.roleBranches.staff[3], name: 'Moderator' }],
    [config.roleBranches.specialties[0], { id: config.roleBranches.specialties[0], name: 'Backend Developer' }],
    [config.developmentManagementRoleId, { id: config.developmentManagementRoleId, name: 'Development Management' }],
  ]);
  const channel = {
    id: teamUpdatesChannelId,
    name: 'team-updates',
    isTextBased: () => true,
    send: async (payload) => {
      sent.push(payload);
      return { id: `tu-${sent.length}` };
    },
  };
  const guild = {
    id: config.guildId,
    name: 'Opus Client',
    client: { user: { id: '1567863507775397908' } },
    roles: { cache: rolesCache },
    channels: {
      cache: new Collection([[teamUpdatesChannelId, channel]]),
      fetch: async (id) => (id === teamUpdatesChannelId ? channel : null),
    },
    fetchAuditLogs: async () => ({ entries: new Collection() }),
  };
  return { guild, sent, rolesCache };
}

function makeMember(guild, rolesCache, id, roleIds) {
  return {
    id,
    guild,
    user: {
      id,
      bot: false,
      username: `member-${id.slice(-4)}`,
      displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
    },
    roles: {
      cache: new Collection(roleIds.map((rid) => [rid, rolesCache.get(rid)]).filter(([, r]) => Boolean(r))),
    },
  };
}

test('team updates build minimal Components V2 notices without leaking reason, actor, source, or extra roles', () => {
  const { guild } = buildMockGuild();
  const userId = '111111111111111111';
  const payload = buildTeamUpdatePayload({
    guild,
    userId,
    addedIds: [config.roleBranches.developer],
    removedIds: [],
    currentIds: [config.roleBranches.developer, config.roleBranches.staff[3]],
    mode: 'promote',
    actorId: '222222222222222222',
    sourceLabel: 'Internal Source Detail',
    reason: 'Secret internal promotion note',
  });

  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(payload.allowedMentions, { parse: [], users: [], roles: [] });
  const text = JSON.stringify(payload.components.map(c => c.toJSON()));
  assert.match(text, /TEAM UPDATES/);
  assert.match(text, /PROMOTION/);
  assert.match(text, /was promoted to \*\*Developer\*\*/);
  assert.doesNotMatch(text, /Secret internal promotion note/);
  assert.doesNotMatch(text, /222222222222222222/);
  assert.doesNotMatch(text, /Authorized by|Reason|Current Team Roles|Moderator|Internal Source Detail/);
  assert.doesNotMatch(text, /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđĐ]/i);

  const demoteText = JSON.stringify(buildTeamUpdatePayload({
    guild,
    userId,
    addedIds: [],
    removedIds: [config.roleBranches.staff[3]],
    currentIds: [],
    mode: 'demote',
    actorId: '222222222222222222',
    reason: 'Private reason must not leak',
  }).components.map(c => c.toJSON()));
  assert.match(demoteText, /DEMOTION/);
  assert.match(demoteText, /was demoted from \*\*Moderator\*\*/);
  assert.doesNotMatch(demoteText, /Private reason|222222222222222222/);

  const addText = JSON.stringify(buildTeamUpdatePayload({
    guild,
    userId,
    addedIds: [config.roleBranches.specialties[0]],
    removedIds: [],
    currentIds: [config.roleBranches.specialties[0]],
    mode: 'add',
  }).components.map(c => c.toJSON()));
  assert.match(addText, /ROLE ADDED/);
  assert.match(addText, /was given \*\*Backend Developer\*\*/);
});

test('extractPersonnelRoleIds excludes internal access/management roles and manual member role edits stay out of team updates', async () => {
  const { guild, sent, rolesCache } = buildMockGuild();
  const userId = '333333333333333333';

  assert.deepEqual(
    extractPersonnelRoleIds(config.guildId, [
      config.verifiedRoleId,
      config.muteRoleId,
      config.staffPingRoleId,
      config.developmentAccessRoleId,
      config.staffManagementRoleId,
      config.developmentManagementRoleId,
    ]),
    [],
  );

  // Explicit command announcement posts once, and gateway echo or manual edit does not post.
  const okFirst = await announceTeamUpdate({
    guild,
    userId,
    beforeIds: [],
    addedIds: [config.roleBranches.developer],
    removedIds: [],
    currentIds: [config.roleBranches.developer],
    mode: 'promote',
    actorId: '999999999999999999',
    reason: 'New developer appointment',
  });
  assert.equal(okFirst, true);
  assert.equal(sent.length, 1);

  const prev = makeMember(guild, rolesCache, userId, [config.verifiedRoleId]);
  const curr = makeMember(guild, rolesCache, userId, [config.verifiedRoleId, config.roleBranches.developer]);
  const deduped = await announceTeamUpdateFromMemberDiff(prev, curr);
  assert.equal(deduped, false);
  assert.equal(sent.length, 1);

  // Manual Discord UI role add/remove via GuildMemberUpdate must NOT post to #team-updates.
  const userB = '444444444444444444';
  guild.members = {
    fetch: async () => currB,
  };
  const prevB = makeMember(guild, rolesCache, userB, [config.roleBranches.developer]);
  const currB = makeMember(guild, rolesCache, userB, [config.roleBranches.developer, config.roleBranches.specialties[0]]);
  currB.client = guild.client;
  await executeGuildMemberUpdate(prevB, currB);
  assert.equal(sent.length, 1);
});

test('team departure posts concisely when departing member holds personnel roles', async () => {
  const { guild, sent, rolesCache } = buildMockGuild();

  const regularLeaver = makeMember(guild, rolesCache, '555555555555555555', [config.verifiedRoleId]);
  assert.equal(await announceTeamDeparture(regularLeaver), false);
  assert.equal(sent.length, 0);

  const staffLeaver = makeMember(guild, rolesCache, '666666666666666666', [config.verifiedRoleId, config.roleBranches.staff[3]]);
  assert.equal(await announceTeamDeparture(staffLeaver), true);
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0].components.map(c => c.toJSON())), /DEPARTURE/);
  assert.match(JSON.stringify(sent[0].components.map(c => c.toJSON())), /left the server/);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], users: [], roles: [] });
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
