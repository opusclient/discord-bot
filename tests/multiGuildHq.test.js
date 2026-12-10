import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Collection } from 'discord.js';

const dir = mkdtempSync(path.join(tmpdir(), 'opus-multiguild-'));
const cfgPath = path.join(dir, 'config.json');
copyFileSync(process.env.CONFIG_PATH || path.resolve('config.json'), cfgPath);
process.env.CONFIG_PATH = cfgPath;
process.env.DB_PATH = path.join(dir, 'multiguild.sqlite');
process.env.OPUS_SECURITY_MODE = 'enforce';

const hqGuildId = '1579372027435814962';
const hqRoles = {
  founder: '1579374117466021888',
  manager: '1579374114899099721',
  administrator: '1579374097706651648',
  moderator: '1579374095567429700',
  support: '1579374091993874554',
  staffPing: '1579374093675925616',
  principal: '1579374112835502171',
  developer: '1579374109144653969',
  backend: '1579374106132877322',
  frontend: '1579374102698004571',
  discordDev: '1579374100940329071',
  staffMgmt: '1579374107391168632',
  devMgmt: '1579374110360862784',
  devAccess: '1579374099291963513',
  team: '1579374085228462160',
  muted: '1579374080958664724',
  botRole: '1579372205681287191',
};
const hqChannels = {
  audit: '1579375112451268690',
  mod: '1579375116616470648',
  automod: '1579375120718372944',
  punishment: '1579375123922944032',
  security: '1579375127429124198',
};

const {
  config,
  configuredGuildIds,
  getGuildConfig,
  isConfiguredGuildId,
  updateFileConfig,
} = await import('../src/config.js');

updateFileConfig(
  {
    guildId: hqGuildId,
    serverManagedByOpusManager: false,
    botRoleId: hqRoles.botRole,
    verifiedRoleId: hqRoles.team,
    verifiedRoleName: 'Team',
    muteRoleId: hqRoles.muted,
    modRoleId: hqRoles.moderator,
    moderatorRoleIds: [hqRoles.moderator, hqRoles.administrator, hqRoles.manager, hqRoles.principal],
    seniorModeratorRoleIds: [hqRoles.manager, hqRoles.principal],
    botControlRoleIds: [hqRoles.discordDev, hqRoles.principal],
    staffPingRoleId: hqRoles.staffPing,
    staffManagementRoleId: hqRoles.staffMgmt,
    developmentAccessRoleId: hqRoles.devAccess,
    developmentManagementRoleId: hqRoles.devMgmt,
    roleBranches: {
      staff: [hqRoles.founder, hqRoles.manager, hqRoles.administrator, hqRoles.moderator, hqRoles.support],
      development: [hqRoles.principal, hqRoles.developer],
      specialties: [hqRoles.backend, hqRoles.frontend, hqRoles.discordDev],
      founder: hqRoles.founder,
      manager: hqRoles.manager,
      principal: hqRoles.principal,
      developer: hqRoles.developer,
    },
    auditLogChannelId: hqChannels.audit,
    modLogChannelId: hqChannels.mod,
    logChannels: {
      automodChannelId: hqChannels.automod,
      blacklistChannelId: '',
      punishmentChannelId: hqChannels.punishment,
    },
    osi: {
      trustedBotIds: ['1567863507775397908', '1567844942599168121'],
      exemptExecutorIds: [],
      windowSeconds: 15,
      autoRecoverChannels: true,
      guardChannelPermissions: true,
    },
  },
  hqGuildId,
);

const {
  getRoleBranches,
  normalizeMemberRoles,
  planRoleChange,
  validateRoleBranchConfig,
} = await import('../src/services/roleBranchPolicy.js');
const { isBotController, isModRole, isSeniorModerator } = await import('../src/utils/permissions.js');
const { isProtectedLogChannel, protectedLogChannelIds } = await import('../src/services/logIntegrity.js');
const { getAlertChannelId, protectedRoleIds, setAlertChannelId } = await import('../src/services/osiCore.js');
const { syncGuildSlashCommands } = await import('../src/services/slashSync.js');
const { ticketPanelUrl } = await import('../src/services/roleEmbeds.js');
const { createCase } = await import('../src/db.js');
const { logCase } = await import('../src/services/log.js');

test('configuredGuildIds registers both Main and HQ without leaking Main channel/role IDs', () => {
  assert.ok(configuredGuildIds().includes(config.guildId));
  assert.ok(configuredGuildIds().includes(hqGuildId));
  assert.equal(isConfiguredGuildId(hqGuildId), true);
  assert.equal(isConfiguredGuildId('999999999999999999'), false);

  const mainCfg = getGuildConfig(config.guildId);
  const hqCfg = getGuildConfig(hqGuildId);
  assert.notEqual(hqCfg.modLogChannelId, mainCfg.modLogChannelId);
  assert.notEqual(hqCfg.auditLogChannelId, mainCfg.auditLogChannelId);
  assert.equal(hqCfg.tickets.panelChannelId, '');
  assert.equal(hqCfg.verify.enabled, false);
  assert.equal(hqCfg.doNotType.channelId, '');
  assert.equal(hqCfg.serverManagedByOpusManager, false);

  const persisted = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.equal(persisted.guilds[hqGuildId].auditLogChannelId, hqChannels.audit);
});

test('validateRoleBranchConfig accepts proper HQ Administrator spelling alongside Main Adminstrator', () => {
  const makeRoleMap = (entries) => {
    const map = new Map(entries.map(([id, name]) => [id, { id, name, managed: false }]));
    return map;
  };
  const hqPolicy = getRoleBranches(hqGuildId);
  const hqMap = makeRoleMap([
    [hqRoles.founder, 'Founder'],
    [hqRoles.manager, 'Manager'],
    [hqRoles.administrator, 'Administrator'],
    [hqRoles.moderator, 'Moderator'],
    [hqRoles.support, 'Support'],
    [hqRoles.principal, 'Principal Engineer'],
    [hqRoles.developer, 'Developer'],
    [hqRoles.backend, 'Backend Developer'],
    [hqRoles.frontend, 'Frontend Developer'],
    [hqRoles.discordDev, 'Discord Developer'],
    [hqRoles.staffPing, 'Staff'],
  ]);
  assert.equal(validateRoleBranchConfig(hqMap, hqPolicy, hqGuildId), true);
});

test('HQ role-branch planning and permission checks isolate strictly by guildId', () => {
  const promoted = planRoleChange([], {
    mode: 'promote',
    toId: hqRoles.moderator,
    guildId: hqGuildId,
  });
  assert.ok(promoted.roles.has(hqRoles.moderator));
  assert.ok(promoted.roles.has(hqRoles.staffPing));
  assert.equal(promoted.roles.has(config.staffPingRoleId), false);

  const normalized = normalizeMemberRoles([hqRoles.developer, hqRoles.backend], { guildId: hqGuildId });
  assert.equal(normalized.changed, false);

  const hqDiscordDev = {
    guild: { id: hqGuildId },
    roles: { cache: new Set([hqRoles.discordDev]) },
    permissions: { has: () => false },
  };
  const mainMemberWithHqRole = {
    guild: { id: config.guildId },
    roles: { cache: new Set([hqRoles.discordDev, hqRoles.moderator, hqRoles.manager]) },
    permissions: { has: () => false },
  };
  assert.equal(isBotController(hqDiscordDev), true);
  assert.equal(isBotController(mainMemberWithHqRole), false);
  assert.equal(isModRole(mainMemberWithHqRole), false);
  assert.equal(isSeniorModerator(mainMemberWithHqRole), false);
});

test('log protection, OSI alert channels, and punishment routing remain isolated per guild', async () => {
  assert.deepEqual(
    protectedLogChannelIds(hqGuildId).sort(),
    [hqChannels.audit, hqChannels.mod, hqChannels.automod, hqChannels.punishment].sort(),
  );
  assert.equal(isProtectedLogChannel(hqChannels.punishment, hqGuildId), true);
  assert.equal(isProtectedLogChannel(hqChannels.punishment, config.guildId), false);

  setAlertChannelId(hqChannels.security, hqGuildId);
  assert.equal(getAlertChannelId(hqGuildId), hqChannels.security);
  assert.notEqual(getAlertChannelId(config.guildId), hqChannels.security);

  const hqProtectedRoles = protectedRoleIds(hqGuildId);
  assert.equal(hqProtectedRoles.has(hqRoles.founder), true);
  assert.equal(hqProtectedRoles.has(config.roleBranches.founder), false);

  const sent = [];
  const fakeChannel = {
    id: hqChannels.punishment,
    isTextBased: () => true,
    send: async (payload) => {
      const msg = { id: 'msg-hq-1', channelId: hqChannels.punishment, embeds: payload.embeds, guild: { id: hqGuildId } };
      sent.push(msg);
      return msg;
    },
  };
  const fakeHqGuild = {
    id: hqGuildId,
    channels: {
      cache: new Map([[hqChannels.punishment, fakeChannel]]),
      fetch: async (id) => (id === hqChannels.punishment ? fakeChannel : null),
    },
  };
  const row = createCase({
    guildId: hqGuildId,
    userId: '222222222222222222',
    moderatorId: '333333333333333333',
    type: 'warn',
    reason: 'HQ policy test',
  });
  await logCase(fakeHqGuild, row, { clientId: '1567863507775397908' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channelId, hqChannels.punishment);

  assert.equal(ticketPanelUrl(hqGuildId), null);
  assert.ok(ticketPanelUrl('1566400594267213887')?.includes('1566400594267213887/'));
});

test('syncGuildSlashCommands synchronizes slash commands across all configured guilds', async () => {
  const syncedGuilds = [];
  const makeGuild = (id) => ({
    id,
    commands: {
      _current: [],
      fetch: async function () {
        return new Collection(this._current.map((c) => [c.name, { ...c, toJSON: () => c }]));
      },
      set: async function (data) {
        this._current = data;
        syncedGuilds.push(id);
      },
    },
  });
  const client = {
    commands: new Map([
      ['info', { data: { toJSON: () => ({ name: 'info', description: 'Info', options: [] }) } }],
    ]),
    guilds: {
      cache: new Collection([
        [config.guildId, makeGuild(config.guildId)],
        [hqGuildId, makeGuild(hqGuildId)],
      ]),
    },
  };
  const summary = await syncGuildSlashCommands(client);
  assert.deepEqual(syncedGuilds.sort(), [config.guildId, hqGuildId].sort());
  assert.equal(summary.changed, true);
  assert.equal(summary.guilds.length, 2);
});

test.after(() => {
  rmSync(dir, { recursive: true, force: true });
});
