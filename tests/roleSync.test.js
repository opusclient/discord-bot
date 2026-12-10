import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Collection, MessageFlags, PermissionFlagsBits } from 'discord.js';

const dir = mkdtempSync(path.join(tmpdir(), 'opus-role-sync-'));
const cfgPath = path.join(dir, 'config.json');
copyFileSync(process.env.CONFIG_PATH || path.resolve('config.json'), cfgPath);
process.env.CONFIG_PATH = cfgPath;
process.env.DB_PATH = path.join(dir, 'rolesync.sqlite');
process.env.OPUS_SECURITY_MODE = 'enforce';

const hqGuildId = '1579372027435814962';
const ownerId = '1320303839701897230';
const devUid = '1043809717769740308';
const botUserId = '1567863507775397908';

const srcRoles = {
  founder: '1566423263243145298',
  manager: '1571862382857424968',
  principal: '1572881643771928611',
  developer: '1566425695285022831',
  backend: '1572860357888835644',
  discordDev: '1572860758935732235',
  moderator: '1567862537649918082',
  staffPing: '1578771397407408170',
  verified: '1567884601622536222',
};

const hqRoles = {
  founder: '1579374117466021888',
  manager: '1579374114899099721',
  principal: '1579374112835502171',
  developer: '1579374109144653969',
  backend: '1579374106132877322',
  discordDev: '1579374100940329071',
  moderator: '1579374095567429700',
  staffPing: '1579374093675925616',
  team: '1579374085228462160',
  muted: '1579374080958664724',
  extraCustom: '1579379999999999999',
};

const hqModLogId = '1579375116616470648';

const { config, updateFileConfig } = await import('../src/config.js');
const {
  computeRoleSyncDelta,
  getConfiguredRoleSyncPairs,
  syncAllTargetGuildMembers,
  syncMemberRolesFromSource,
  syncMemberFromSourceGuild,
  syncTargetMemberOnJoin,
  syncMemberOnDeparture,
  executeRoleSync,
} = await import('../src/services/roleSync.js');
const {
  isAwaitingOnboarding,
  notifyWaitingRoomMember,
  resolveWaitingRoomNoticeIfReady,
} = await import('../src/services/onboarding.js');
const { initializeAuthorityIntegrity, acceptCurrentAuthorityBaseline } = await import('../src/services/roleIntegrity.js');
const { loadCommands } = await import('../src/utils/loaders.js');

updateFileConfig({ guildId: config.guildId });
updateFileConfig(
  {
    guildId: hqGuildId,
    serverManagedByOpusManager: false,
    botRoleId: '1579372205681287191',
    verifiedRoleId: hqRoles.team,
    verifiedRoleName: 'Team',
    modRoleId: hqRoles.moderator,
    modLogChannelId: hqModLogId,
    moderatorRoleIds: [hqRoles.moderator, hqRoles.manager, hqRoles.principal],
    seniorModeratorRoleIds: [hqRoles.manager, hqRoles.principal],
    botControlRoleIds: [hqRoles.discordDev, hqRoles.principal],
    staffPingRoleId: hqRoles.staffPing,
    roleBranches: {
      staff: [hqRoles.founder, hqRoles.manager, '1579374097706651648', hqRoles.moderator, '1579374091993874554'],
      development: [hqRoles.principal, hqRoles.developer],
      specialties: [hqRoles.backend, '1579374102698004571', hqRoles.discordDev],
      founder: hqRoles.founder,
      manager: hqRoles.manager,
      principal: hqRoles.principal,
      developer: hqRoles.developer,
    },
    roleSync: {
      sourceGuildId: config.guildId,
      grantVerifiedOnMatch: true,
      removeMissing: true,
      roleMap: {
        [srcRoles.founder]: hqRoles.founder,
        [srcRoles.manager]: hqRoles.manager,
        [srcRoles.principal]: hqRoles.principal,
        [srcRoles.developer]: hqRoles.developer,
        [srcRoles.backend]: hqRoles.backend,
        [srcRoles.discordDev]: hqRoles.discordDev,
        [srcRoles.moderator]: hqRoles.moderator,
        [srcRoles.staffPing]: hqRoles.staffPing,
      },
    },
  },
  hqGuildId,
);

function buildMockEnv({ botPos = 25, founderPos = 18 } = {}) {
  const sentModLogs = [];
  const modLogChannel = {
    id: hqModLogId,
    isTextBased: () => true,
    send: async (payload) => {
      sentModLogs.push(payload);
      return { id: `modlog-${sentModLogs.length}`, channelId: hqModLogId, embeds: payload.embeds ?? [], attachments: new Collection(), guild: { id: hqGuildId } };
    },
  };

  const makeRolesCache = (guildId, entries) => {
    const col = new Collection(entries.map((r) => [r.id, { guild: { id: guildId }, ...r }]));
    return col;
  };

  const sourceRolesCache = makeRolesCache(config.guildId, [
    { id: config.guildId, name: '@everyone', position: 0, managed: false, permissions: { bitfield: 0n } },
    { id: srcRoles.founder, name: 'Founder', position: 26, managed: false, permissions: { bitfield: 0n } },
    { id: srcRoles.principal, name: 'Principal Engineer', position: 24, managed: false, permissions: { bitfield: 0n } },
    { id: srcRoles.developer, name: 'Developer', position: 22, managed: false, permissions: { bitfield: 0n } },
    { id: srcRoles.backend, name: 'Backend Developer', position: 20, managed: false, permissions: { bitfield: 0n } },
    { id: srcRoles.moderator, name: 'Moderator', position: 14, managed: false, permissions: { bitfield: 0n } },
    { id: srcRoles.staffPing, name: 'Staff', position: 13, managed: false, permissions: { bitfield: 0n } },
    { id: srcRoles.verified, name: 'Verified', position: 5, managed: false, permissions: { bitfield: 0n } },
  ]);

  const targetRolesCache = makeRolesCache(hqGuildId, [
    { id: hqGuildId, name: '@everyone', position: 0, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
    { id: '1579372205681287191', name: 'Opus System', position: botPos, managed: true, permissions: { bitfield: PermissionFlagsBits.Administrator }, color: 0, hoist: false, mentionable: false },
    { id: hqRoles.founder, name: 'Founder', position: founderPos, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: true, mentionable: false },
    { id: hqRoles.manager, name: 'Manager', position: 17, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: true, mentionable: false },
    { id: hqRoles.principal, name: 'Principal Engineer', position: 16, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: true, mentionable: false },
    { id: hqRoles.developer, name: 'Developer', position: 14, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: true, mentionable: false },
    { id: hqRoles.backend, name: 'Backend Developer', position: 12, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
    { id: hqRoles.discordDev, name: 'Discord Developer', position: 10, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
    { id: hqRoles.moderator, name: 'Moderator', position: 7, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
    { id: hqRoles.staffPing, name: 'Staff', position: 6, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
    { id: hqRoles.team, name: 'Team', position: 2, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
    { id: hqRoles.muted, name: 'Muted', position: 1, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
    { id: hqRoles.extraCustom, name: 'Custom Badge', position: 1, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false },
  ]);

  const makeMemberObj = (guild, rolesCache, id, roleIds, isBot = false) => {
    const member = {
      id,
      guild,
      client,
      pending: false,
      joinedTimestamp: Date.now() - 60_000,
      user: {
        id,
        bot: isBot,
        username: `user-${id.slice(-4)}`,
        tag: `user-${id.slice(-4)}`,
        createdTimestamp: Date.now() - 86_400_000 * 30,
        displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
      },
      permissions: { has: () => id === ownerId },
      roles: {
        cache: new Collection(roleIds.map((rid) => [rid, rolesCache.get(rid)]).filter(([, r]) => Boolean(r))),
        get highest() {
          const all = [...this.cache.values()];
          return all.sort((a, b) => b.position - a.position)[0] ?? { id: guild.id, position: 0 };
        },
        set: async (nextIds) => {
          member.roles.cache = new Collection(nextIds.map((rid) => [rid, rolesCache.get(rid)]).filter(([, r]) => Boolean(r)));
          return member;
        },
        add: async (ids) => {
          const arr = Array.isArray(ids) ? ids : [ids];
          for (const raw of arr) {
            const rid = typeof raw === 'string' ? raw : raw?.id;
            const r = rid ? rolesCache.get(rid) : null;
            if (r) member.roles.cache.set(rid, r);
          }
          return member;
        },
        remove: async (ids) => {
          const arr = Array.isArray(ids) ? ids : [ids];
          for (const raw of arr) {
            const rid = typeof raw === 'string' ? raw : raw?.id;
            if (rid) member.roles.cache.delete(rid);
          }
          return member;
        },
      },
    };
    return member;
  };

  const sourceMembers = new Collection();
  const targetMembers = new Collection();
  let transientFetchFailure = false;

  const client = { user: { id: botUserId }, guilds: { cache: new Collection() } };

  const botMemberMain = makeMemberObj({ id: config.guildId }, sourceRolesCache, botUserId, [], true);
  botMemberMain.roles.cache.set('1568128404174274661', { id: '1568128404174274661', name: 'System', position: 27, managed: false, permissions: { bitfield: PermissionFlagsBits.Administrator } });
  botMemberMain.permissions = { has: (flag) => flag === PermissionFlagsBits.ManageRoles || flag === PermissionFlagsBits.Administrator };

  const sourceChannels = new Collection([
    ['1573412892668068021', { id: '1573412892668068021', name: 'security-alerts', type: 0, isTextBased: () => true, send: async () => ({}) }],
  ]);

  const sourceGuild = {
    id: config.guildId,
    name: 'Opus Client',
    ownerId,
    client,
    iconURL: () => null,
    fetchAuditLogs: async () => ({ entries: new Collection() }),
    roles: { cache: sourceRolesCache, fetch: async () => sourceRolesCache },
    channels: { cache: sourceChannels, fetch: async (id) => sourceChannels.get(id) ?? null },
    members: {
      cache: sourceMembers,
      me: botMemberMain,
      fetchMe: async () => botMemberMain,
      get memberCount() { return sourceMembers.size; },
      fetch: async (arg) => {
        if (transientFetchFailure) throw Object.assign(new Error('Rate limit'), { status: 429 });
        if (arg && typeof arg === 'object' && 'user' in arg) {
          const hit = sourceMembers.get(arg.user);
          if (!hit) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
          return hit;
        }
        return sourceMembers;
      },
    },
  };
  Object.defineProperty(sourceGuild, 'memberCount', { get: () => sourceMembers.size });

  const botMemberHq = makeMemberObj({ id: hqGuildId }, targetRolesCache, botUserId, ['1579372205681287191'], true);
  botMemberHq.permissions = { has: (flag) => flag === PermissionFlagsBits.ManageRoles || flag === PermissionFlagsBits.Administrator };

  const targetChannels = new Collection([
    [hqModLogId, modLogChannel],
    ['1579375127429124198', { id: '1579375127429124198', name: 'security-alerts', type: 0, isTextBased: () => true, send: async () => ({}) }],
  ]);

  const targetGuild = {
    id: hqGuildId,
    name: 'Opus Client Headquarters',
    ownerId,
    client,
    iconURL: () => null,
    fetchAuditLogs: async () => ({ entries: new Collection() }),
    roles: { cache: targetRolesCache, fetch: async () => targetRolesCache },
    channels: {
      cache: targetChannels,
      fetch: async (id) => targetChannels.get(id) ?? null,
    },
    members: {
      cache: targetMembers,
      me: botMemberHq,
      fetchMe: async () => botMemberHq,
      fetch: async (arg) => {
        if (arg && typeof arg === 'object' && 'user' in arg) {
          const hit = targetMembers.get(arg.user);
          if (!hit) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
          return hit;
        }
        return targetMembers;
      },
    },
  };
  Object.defineProperty(targetGuild, 'memberCount', { get: () => targetMembers.size });

  client.guilds.cache.set(config.guildId, sourceGuild);
  client.guilds.cache.set(hqGuildId, targetGuild);

  return {
    client,
    sourceGuild,
    targetGuild,
    sentModLogs,
    setTransientError: (v) => { transientFetchFailure = v; },
    addSourceMember: (id, roleIds) => {
      const m = makeMemberObj(sourceGuild, sourceRolesCache, id, roleIds);
      sourceMembers.set(id, m);
      return m;
    },
    addTargetMember: (id, roleIds) => {
      const m = makeMemberObj(targetGuild, targetRolesCache, id, roleIds);
      targetMembers.set(id, m);
      return m;
    },
  };
}

test('computeRoleSyncDelta mirrors mapped team roles + Team and protects Owner against stripping', () => {
  const cfg = {
    verifiedRoleId: hqRoles.team,
    roleSync: {
      sourceGuildId: config.guildId,
      grantVerifiedOnMatch: true,
      removeMissing: true,
      roleMap: {
        [srcRoles.developer]: hqRoles.developer,
        [srcRoles.backend]: hqRoles.backend,
        [srcRoles.moderator]: hqRoles.moderator,
        [srcRoles.staffPing]: hqRoles.staffPing,
      },
    },
  };

  const addedPlan = computeRoleSyncDelta({
    currentTargetRoleIds: [hqRoles.extraCustom],
    sourceRoleIds: [srcRoles.developer, srcRoles.backend, srcRoles.verified],
    sourceMemberPresent: true,
    isTargetOwner: false,
    cfg,
  });
  assert.deepEqual(addedPlan.toAdd.sort(), [hqRoles.developer, hqRoles.backend, hqRoles.team].sort());
  assert.deepEqual(addedPlan.toRemove, []);

  const demotedPlan = computeRoleSyncDelta({
    currentTargetRoleIds: [hqRoles.developer, hqRoles.backend, hqRoles.team, hqRoles.extraCustom],
    sourceRoleIds: [srcRoles.verified],
    sourceMemberPresent: true,
    isTargetOwner: false,
    cfg,
  });
  assert.deepEqual(demotedPlan.toAdd, []);
  assert.deepEqual(demotedPlan.toRemove.sort(), [hqRoles.developer, hqRoles.backend, hqRoles.team].sort());

  const ownerPlan = computeRoleSyncDelta({
    currentTargetRoleIds: [hqRoles.founder, hqRoles.principal],
    sourceRoleIds: [],
    sourceMemberPresent: false,
    isTargetOwner: true,
    cfg,
  });
  assert.deepEqual(ownerPlan.toRemove, []);
});

test('runtime UID sync applies OSI-authorized mutations, handles demotion/departure, and guards hierarchy', async () => {
  const env = buildMockEnv({ botPos: 25, founderPos: 18 });
  env.addSourceMember(devUid, [srcRoles.developer, srcRoles.backend, srcRoles.verified]);
  const hqMember = env.addTargetMember(devUid, [hqRoles.extraCustom]);

  acceptCurrentAuthorityBaseline(env.targetGuild, { epochKey: 'sync-test-1' });
  await initializeAuthorityIntegrity(env.targetGuild);

  const first = await syncMemberRolesFromSource({
    sourceGuild: env.sourceGuild,
    targetGuild: env.targetGuild,
    userId: devUid,
  });
  assert.equal(first.status, 'updated');
  assert.deepEqual(first.added.sort(), [hqRoles.developer, hqRoles.backend, hqRoles.team].sort());
  assert.equal(hqMember.roles.cache.has(hqRoles.extraCustom), true);
  assert.equal(env.sentModLogs.length, 1);

  env.setTransientError(true);
  const transient = await syncMemberRolesFromSource({
    sourceGuild: env.sourceGuild,
    targetGuild: env.targetGuild,
    userId: devUid,
  });
  assert.equal(transient.status, 'source-unavailable');
  assert.equal(hqMember.roles.cache.has(hqRoles.developer), true);
  env.setTransientError(false);

  env.addSourceMember(devUid, [srcRoles.verified]);
  const demoted = await syncMemberRolesFromSource({
    sourceGuild: env.sourceGuild,
    targetGuild: env.targetGuild,
    userId: devUid,
  });
  assert.equal(demoted.status, 'updated');
  assert.deepEqual(demoted.removed.sort(), [hqRoles.developer, hqRoles.backend, hqRoles.team].sort());
  assert.equal(hqMember.roles.cache.has(hqRoles.extraCustom), true);

  const blockedEnv = buildMockEnv({ botPos: 1, founderPos: 1 });
  blockedEnv.addSourceMember(ownerId, [srcRoles.founder]);
  blockedEnv.addTargetMember(ownerId, []);
  const blocked = await syncMemberRolesFromSource({
    sourceGuild: blockedEnv.sourceGuild,
    targetGuild: blockedEnv.targetGuild,
    userId: ownerId,
  });
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual([...blocked.blockedHierarchy].sort(), [hqRoles.founder, hqRoles.team].sort());
});

test('/role sync exposes hide option, runs bulk sync cleanly, and enforces permissions', async () => {
  const commands = await loadCommands(path.resolve('src/commands'), new Map());
  const roleCmd = commands.get('role');
  const syncSub = roleCmd.data.toJSON().options.find((o) => o.name === 'sync');
  assert.ok(syncSub);
  assert.equal(syncSub.options.at(-1).name, 'hide');

  const env = buildMockEnv({ botPos: 25, founderPos: 18 });
  env.addSourceMember(devUid, [srcRoles.developer, srcRoles.backend]);
  const hqMember = env.addTargetMember(devUid, []);
  env.addTargetMember(ownerId, []);
  acceptCurrentAuthorityBaseline(env.targetGuild, { epochKey: 'sync-test-3' });
  await initializeAuthorityIntegrity(env.targetGuild);

  assert.equal(getConfiguredRoleSyncPairs(config.guildId).length, 1);
  const dryBatch = await syncAllTargetGuildMembers(env.sourceGuild, env.targetGuild, { dryRun: true });
  assert.equal(dryBatch.updated, 1);
  assert.equal(hqMember.roles.cache.has(hqRoles.developer), false);

  const replies = [];
  const interaction = {
    guildId: hqGuildId,
    guild: env.targetGuild,
    client: env.client,
    user: { id: '333333333333333333' },
    member: { roles: { cache: new Map() }, permissions: { has: () => false } },
    options: {
      getSubcommand: () => 'sync',
      getUser: () => null,
      getString: () => null,
      getBoolean: () => false,
    },
    deferReply: async () => {},
    editReply: async (payload) => { replies.push(payload); },
  };
  await roleCmd.execute(interaction);
  assert.match(JSON.stringify(replies[0]), /Only Founder, Manager, Discord Developer/);

  interaction.user = { id: ownerId };
  await roleCmd.execute(interaction);
  assert.equal(replies.length, 2);
  assert.equal(hqMember.roles.cache.has(hqRoles.developer), true);
  assert.equal(hqMember.roles.cache.has(hqRoles.team), true);
  assert.equal(replies[1].flags, MessageFlags.IsComponentsV2);
});

test('bidirectional latest-write-wins sync + Client Developer + HQ onboarding waiting room', async () => {
  const mainClientDevId = '1579999999999999801';
  const hqClientDevId = '1579999999999999802';
  const waitingRoomId = '1579999999999999803';
  const recruitUid = '444444444444444444';
  const conflictUid = '555555555555555555';
  const communityOnlyUid = '666666666666666666';

  updateFileConfig(
    {
      roleSync: {
        mode: 'bidirectional',
        peerGuildId: hqGuildId,
        sourceGuildId: hqGuildId,
        primaryGuildId: hqGuildId,
        grantVerifiedOnMatch: false,
        removeMissing: true,
        roleMap: {
          [hqRoles.founder]: srcRoles.founder,
          [hqRoles.manager]: srcRoles.manager,
          [hqRoles.principal]: srcRoles.principal,
          [hqRoles.developer]: srcRoles.developer,
          [hqRoles.backend]: srcRoles.backend,
          [hqRoles.discordDev]: srcRoles.discordDev,
          [hqRoles.moderator]: srcRoles.moderator,
          [hqRoles.staffPing]: srcRoles.staffPing,
          [hqClientDevId]: mainClientDevId,
        },
      },
    },
    config.guildId,
  );
  updateFileConfig(
    {
      roleSync: {
        mode: 'bidirectional',
        peerGuildId: config.guildId,
        sourceGuildId: config.guildId,
        primaryGuildId: hqGuildId,
        grantVerifiedOnMatch: true,
        removeMissing: true,
        roleMap: {
          [srcRoles.founder]: hqRoles.founder,
          [srcRoles.manager]: hqRoles.manager,
          [srcRoles.principal]: hqRoles.principal,
          [srcRoles.developer]: hqRoles.developer,
          [srcRoles.backend]: hqRoles.backend,
          [srcRoles.discordDev]: hqRoles.discordDev,
          [srcRoles.moderator]: hqRoles.moderator,
          [srcRoles.staffPing]: hqRoles.staffPing,
          [mainClientDevId]: hqClientDevId,
        },
      },
      onboarding: {
        waitingChannelId: waitingRoomId,
        waitingChannelName: 'waiting-room',
        notifyRoleIds: [],
      },
    },
    hqGuildId,
  );

  const env = buildMockEnv({ botPos: 25, founderPos: 18 });
  env.sourceGuild.roles.cache.set(mainClientDevId, { guild: { id: config.guildId }, id: mainClientDevId, name: 'Client Developer', position: 19, managed: false, permissions: { bitfield: 0n } });
  env.targetGuild.roles.cache.set(hqClientDevId, { guild: { id: hqGuildId }, id: hqClientDevId, name: 'Client Developer', position: 11, managed: false, permissions: { bitfield: 0n }, color: 0, hoist: false, mentionable: false });

  const waitingMessages = new Collection();
  let nextMsgSeq = 1;
  env.targetGuild.channels.cache.set(waitingRoomId, {
    id: waitingRoomId,
    name: 'waiting-room',
    type: 0,
    isTextBased: () => true,
    messages: { fetch: async (id) => waitingMessages.get(id) ?? null },
    send: async (payload) => {
      const id = `wait-msg-${nextMsgSeq++}`;
      const record = {
        id,
        channelId: waitingRoomId,
        editable: true,
        payload,
        edit: async (nextPayload) => {
          record.payload = nextPayload;
          return record;
        },
      };
      waitingMessages.set(id, record);
      return record;
    },
  });

  acceptCurrentAuthorityBaseline(env.sourceGuild, { epochKey: 'sync-test-bi-main' });
  await initializeAuthorityIntegrity(env.sourceGuild);
  acceptCurrentAuthorityBaseline(env.targetGuild, { epochKey: 'sync-test-bi-hq' });
  await initializeAuthorityIntegrity(env.targetGuild);

  // 1. New recruit joins HQ -> awaiting role assignment -> posts deduplicated waiting-room card.
  const recruitHq = env.addTargetMember(recruitUid, []);
  assert.equal(isAwaitingOnboarding(recruitHq), true);
  assert.equal(await notifyWaitingRoomMember(recruitHq), true);
  assert.equal(await notifyWaitingRoomMember(recruitHq), false);
  assert.equal(waitingMessages.size, 1);
  assert.equal(waitingMessages.get('wait-msg-1').payload.flags, MessageFlags.IsComponentsV2);

  // 2. Leadership grants Developer + Client Developer on HQ -> Team auto-granted, card resolved, state saved.
  await recruitHq.roles.set([hqRoles.developer, hqClientDevId]);
  await syncMemberFromSourceGuild(env.targetGuild, recruitUid, {
    client: env.client,
    sourceMember: recruitHq,
    reason: 'HQ recruitment grant',
  });
  assert.equal(recruitHq.roles.cache.has(hqRoles.team), true);
  assert.match(JSON.stringify(waitingMessages.get('wait-msg-1').payload), /Role Assigned & Synced/);

  // 3. Recruit later joins Main -> pulls Developer + Client Developer from HQ onto Main automatically.
  const recruitMain = env.addSourceMember(recruitUid, []);
  const pullOnJoin = await syncTargetMemberOnJoin(recruitMain);
  assert.equal(pullOnJoin.status, 'updated');
  assert.equal(recruitMain.roles.cache.has(srcRoles.developer), true);
  assert.equal(recruitMain.roles.cache.has(mainClientDevId), true);

  // 4. Subsequent change on Main (Manager promotes them to Moderator / removes Client Developer) pushes Main -> HQ!
  const prevMain = { roles: { cache: new Collection(recruitMain.roles.cache) } };
  await recruitMain.roles.set([srcRoles.moderator, srcRoles.staffPing]);
  await syncMemberFromSourceGuild(env.sourceGuild, recruitUid, {
    client: env.client,
    sourceMember: recruitMain,
    previousMember: prevMain,
    reason: 'Live update on Main',
  });
  assert.equal(recruitHq.roles.cache.has(hqRoles.moderator), true);
  assert.equal(recruitHq.roles.cache.has(hqRoles.developer), false);
  assert.equal(recruitHq.roles.cache.has(hqClientDevId), false);
  assert.equal(recruitHq.roles.cache.has(hqRoles.team), true);

  // 5. Offline divergence resolved by latest MemberRoleUpdate audit log timestamp (Main newer vs HQ newer).
  env.addSourceMember(conflictUid, [srcRoles.backend, srcRoles.developer]);
  env.addTargetMember(conflictUid, [hqRoles.moderator]);
  env.sourceGuild.fetchAuditLogs = async () => ({
    entries: new Collection([
      ['a1', { targetId: conflictUid, createdTimestamp: 2_000, changes: [{ key: '$add', new: [{ id: srcRoles.backend }] }] }],
    ]),
  });
  env.targetGuild.fetchAuditLogs = async () => ({
    entries: new Collection([
      ['b1', { targetId: conflictUid, createdTimestamp: 5_000, changes: [{ key: '$add', new: [{ id: hqRoles.moderator }] }] }],
    ]),
  });
  const reconcile = await syncAllTargetGuildMembers(env.targetGuild, env.sourceGuild, { reason: 'Audit tiebreak check' });
  const mainConflictMember = env.sourceGuild.members.cache.get(conflictUid);
  assert.equal(reconcile.updated >= 1, true);
  assert.equal(mainConflictMember.roles.cache.has(srcRoles.moderator), true);
  assert.equal(mainConflictMember.roles.cache.has(srcRoles.backend), false);

  // 6. Un-roled community user leaving Main does not touch anything; leaving recruit with team roles clears HQ.
  const communityMain = env.addSourceMember(communityOnlyUid, [srcRoles.verified]);
  assert.deepEqual(await syncMemberOnDeparture(communityMain), []);
  env.sourceGuild.members.cache.delete(recruitUid);
  await syncMemberOnDeparture(recruitMain);
  assert.equal(recruitHq.roles.cache.has(hqRoles.moderator), false);
  assert.equal(recruitHq.roles.cache.has(hqRoles.team), false);

  // Restore original config so test.after cleanly removes temp dir.
  assert.equal(getConfiguredRoleSyncPairs(hqGuildId).length, 1);
  assert.equal(getConfiguredRoleSyncPairs(hqGuildId)[0].mode, 'bidirectional');
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
