import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ChannelType, Collection, PermissionsBitField } from 'discord.js';

const dir = mkdtempSync(path.join(tmpdir(), 'opus-admin-mcp-'));
const cfgPath = path.join(dir, 'config.json');
copyFileSync(process.env.CONFIG_PATH || path.resolve('config.json'), cfgPath);
process.env.CONFIG_PATH = cfgPath;
process.env.DB_PATH = path.join(dir, 'admin-mcp.sqlite');

const hqGuildId = '1579372027435814962';
const rogueGuildId = '999999999999999999';
const logChannelId = '1566426410372042782';
const apiKey = 'test-admin-mcp-bearer-key-1234567890abcdef';

const { config, updateFileConfig } = await import('../src/config.js');
const { db } = await import('../src/db.js');
const {
  ADMIN_MCP_TOOLS,
  executeAdminMcpTool,
  getAdminAuditLog,
  getAdminMcpAllowedGuildIds,
} = await import('../src/services/adminMcp.js');
const { createAdminMcpHttpServer, verifyAdminMcpBearer } = await import('../src/services/adminMcpServer.js');

updateFileConfig({ modLogChannelId: logChannelId });
updateFileConfig({
  guildId: hqGuildId,
  modLogChannelId: '1579375116616470648',
}, hqGuildId);

function makeRole(guild, id, name, position, { perms = 0n, primaryColor = 0, secondaryColor = null, hoist = false, mentionable = false, managed = false } = {}) {
  const role = {
    guild,
    id,
    name,
    position,
    permissions: { bitfield: BigInt(perms) },
    color: primaryColor,
    colors: { primaryColor, secondaryColor, tertiaryColor: null },
    hoist,
    mentionable,
    managed,
    edit: async (patch) => {
      if (patch.name !== undefined) role.name = patch.name;
      if (patch.colors) {
        role.colors = { ...patch.colors };
        role.color = patch.colors.primaryColor;
      }
      if (patch.hoist !== undefined) role.hoist = Boolean(patch.hoist);
      if (patch.mentionable !== undefined) role.mentionable = Boolean(patch.mentionable);
      if (patch.permissions !== undefined) role.permissions = { bitfield: BigInt(patch.permissions) };
      return role;
    },
  };
  return role;
}

function makeGuild({ id, name, features = [], botPos = 25 }) {
  const roles = new Collection();
  const channels = new Collection();
  let seq = 1000n;
  const guild = {
    id,
    name,
    description: `${name} desc`,
    ownerId: '1320303839701897230',
    verificationLevel: 2,
    features,
    preferredLocale: 'en-US',
    roles: {
      cache: roles,
      fetch: async () => roles,
      create: async (input) => {
        const rid = String(700000000000000000n + (++seq));
        const r = makeRole(guild, rid, input.name, input.position ?? 5, {
          perms: input.permissions ?? 0n,
          primaryColor: input.colors?.primaryColor ?? input.color ?? 0,
          secondaryColor: input.colors?.secondaryColor ?? null,
          hoist: Boolean(input.hoist),
          mentionable: Boolean(input.mentionable),
        });
        roles.set(rid, r);
        return r;
      },
      setPositions: async (list) => {
        for (const item of list) {
          const r = roles.get(item.role);
          if (r) r.position = item.position;
        }
        return guild;
      },
    },
    channels: {
      cache: channels,
      fetch: async (cid) => (cid ? channels.get(cid) ?? null : channels),
      create: async (input) => {
        const cid = String(800000000000000000n + (++seq));
        const ows = new Collection();
        const ch = {
          id: cid,
          guild,
          name: input.name,
          type: input.type,
          rawPosition: channels.size,
          parentId: input.parent ?? null,
          topic: input.topic ?? null,
          nsfw: Boolean(input.nsfw),
          rateLimitPerUser: input.rateLimitPerUser ?? 0,
          permissionOverwrites: {
            cache: ows,
            set: async (rows) => {
              ows.clear();
              for (const row of rows) {
                ows.set(row.id, {
                  id: row.id,
                  type: row.type ?? 0,
                  allow: { bitfield: BigInt(row.allow ?? 0n) },
                  deny: { bitfield: BigInt(row.deny ?? 0n) },
                });
              }
            },
          },
          permissionsFor: () => ({ bitfield: PermissionsBitField.Flags.ViewChannel | PermissionsBitField.Flags.SendMessages }),
          edit: async (patch) => {
            if (patch.name !== undefined) ch.name = patch.name;
            if (patch.parent !== undefined) ch.parentId = patch.parent;
            if (patch.topic !== undefined) ch.topic = patch.topic;
            if (patch.rateLimitPerUser !== undefined) ch.rateLimitPerUser = patch.rateLimitPerUser;
            if (patch.nsfw !== undefined) ch.nsfw = Boolean(patch.nsfw);
            return ch;
          },
        };
        channels.set(cid, ch);
        return ch;
      },
    },
    members: {
      me: { roles: { highest: { position: botPos } } },
      fetchMe: async () => guild.members.me,
      fetch: async () => ({ id: '123456789012345678', roles: { cache: new Collection() } }),
    },
  };

  roles.set(id, makeRole(guild, id, '@everyone', 0, { perms: PermissionsBitField.Flags.MentionEveryone }));
  return guild;
}

const mainGuild = makeGuild({ id: config.guildId, name: 'Opus Client', features: ['ENHANCED_ROLE_COLORS'], botPos: 28 });
const hqGuild = makeGuild({ id: hqGuildId, name: 'Opus Client Headquarters', features: [], botPos: 22 });

// Populate Main branch roles & a protected log channel
mainGuild.roles.cache.set(config.roleBranches.founder, makeRole(mainGuild, config.roleBranches.founder, 'Founder', 27));
mainGuild.roles.cache.set(config.roleBranches.manager, makeRole(mainGuild, config.roleBranches.manager, 'Manager', 25, { perms: PermissionsBitField.Flags.Administrator }));
mainGuild.roles.cache.set(config.roleBranches.staff[2], makeRole(mainGuild, config.roleBranches.staff[2], 'Administrator', 16));
mainGuild.roles.cache.set(config.roleBranches.staff[3], makeRole(mainGuild, config.roleBranches.staff[3], 'Moderator', 15));
mainGuild.roles.cache.set(config.roleBranches.staff[4], makeRole(mainGuild, config.roleBranches.staff[4], 'Support', 13));
mainGuild.roles.cache.set(config.roleBranches.principal, makeRole(mainGuild, config.roleBranches.principal, 'Principal Engineer', 26));
mainGuild.roles.cache.set(config.roleBranches.developer, makeRole(mainGuild, config.roleBranches.developer, 'Developer', 22));
mainGuild.roles.cache.set(config.roleBranches.specialties[0], makeRole(mainGuild, config.roleBranches.specialties[0], 'Backend Developer', 21));
mainGuild.roles.cache.set(config.roleBranches.specialties[1], makeRole(mainGuild, config.roleBranches.specialties[1], 'Frontend Developer', 20));
mainGuild.roles.cache.set(config.roleBranches.specialties[2], makeRole(mainGuild, config.roleBranches.specialties[2], 'Discord Developer', 18));
mainGuild.roles.cache.set(config.staffPingRoleId, makeRole(mainGuild, config.staffPingRoleId, 'Staff', 14));
mainGuild.roles.cache.set('700000000000000099', makeRole(mainGuild, '700000000000000099', 'Muted', 12));
mainGuild.roles.cache.set('700000000000000088', makeRole(mainGuild, '700000000000000088', 'Crown', 29));
mainGuild.channels.cache.set(logChannelId, {
  id: logChannelId,
  guild: mainGuild,
  name: 'moderation-logs',
  type: ChannelType.GuildText,
  rawPosition: 1,
  parentId: null,
  topic: 'Logs',
  nsfw: false,
  rateLimitPerUser: 0,
  permissionOverwrites: { cache: new Collection(), set: async () => {} },
});

const client = { guilds: { cache: new Collection([[mainGuild.id, mainGuild], [hqGuild.id, hqGuild]]) } };
const writeOpts = { writeEnabled: true, allowPrivilegedPermissions: false };

test('Admin MCP whitelists both Main and HQ and rejects unconfigured guilds', async () => {
  const allowed = getAdminMcpAllowedGuildIds();
  assert.ok(allowed.includes(config.guildId));
  assert.ok(allowed.includes(hqGuildId));

  const res = await executeAdminMcpTool(client, 'list_allowed_guilds', {}, writeOpts);
  assert.equal(res.guilds.length, 2);
  assert.equal(res.guilds.find((g) => g.id === hqGuildId).supportsEnhancedColors, false);
  assert.equal(res.guilds.find((g) => g.id === config.guildId).supportsEnhancedColors, true);

  await assert.rejects(
    executeAdminMcpTool(client, 'get_server_info', { guildId: rogueGuildId }, writeOpts),
    /not whitelisted/,
  );
});

test('Admin MCP enforces write gate, confirm, gradient fallback, hierarchy, branch guard, and log protection', async () => {
  // Write disabled
  await assert.rejects(
    executeAdminMcpTool(client, 'create_role', { name: 'Advisor', reason: 'Add advisor', confirm: true }, { writeEnabled: false }),
    /Write operations disabled/,
  );
  // Missing confirm
  await assert.rejects(
    executeAdminMcpTool(client, 'create_role', { name: 'Advisor', reason: 'Add advisor' }, writeOpts),
    /confirm: true/,
  );
  // Create gradient role on Main (keeps secondaryColor)
  const mainAdvisor = await executeAdminMcpTool(client, 'create_role', {
    guildId: config.guildId,
    name: 'Advisor',
    colors: { primaryColor: 0xc255c8, secondaryColor: 0x35144d },
    hoist: true,
    position: 24,
    reason: 'Create Advisor role on Main',
    confirm: true,
  }, writeOpts);
  assert.equal(mainAdvisor.colors.secondaryColor, 0x35144d);

  // Create gradient role on HQ (auto-falls back to flat primaryColor)
  const hqAdvisor = await executeAdminMcpTool(client, 'create_role', {
    guildId: hqGuildId,
    name: 'Advisor',
    colors: { primaryColor: 0xc255c8, secondaryColor: 0x35144d },
    hoist: true,
    reason: 'Create Advisor role on HQ',
    confirm: true,
  }, writeOpts);
  assert.equal(hqAdvisor.colors.primaryColor, 0xc255c8);
  assert.equal(hqAdvisor.colors.secondaryColor, null);

  // Blocks privileged permissions by default
  await assert.rejects(
    executeAdminMcpTool(client, 'create_role', {
      guildId: config.guildId,
      name: 'Unsafe',
      permissions: ['Administrator'],
      reason: 'Should fail',
      confirm: true,
    }, writeOpts),
    /Privileged permission blocked/,
  );

  // Blocks modifying role >= bot highest
  await assert.rejects(
    executeAdminMcpTool(client, 'update_role', {
      guildId: config.guildId,
      roleId: '700000000000000088',
      name: 'NewCrown',
      reason: 'Above bot',
      confirm: true,
    }, writeOpts),
    /at or above bot highest role/,
  );

  // Blocks renaming Manager into an unlisted alias that would fail validateRoleBranchConfig
  await assert.rejects(
    executeAdminMcpTool(client, 'update_role', {
      guildId: config.guildId,
      roleId: config.roleBranches.manager,
      name: 'Community Lead',
      reason: 'Should be blocked until alias exists',
      confirm: true,
    }, writeOpts),
    /roleBranchPolicy/,
  );

  // Allows renaming Manager -> Community Manager now that the alias exists
  const cmRes = await executeAdminMcpTool(client, 'update_role', {
    guildId: config.guildId,
    roleId: config.roleBranches.manager,
    name: 'Community Manager',
    reason: 'Rename to Community Manager',
    confirm: true,
  }, writeOpts);
  assert.equal(cmRes.name, 'Community Manager');

  // set_role_positions moves allowed role and blocks >= botPos
  const posRes = await executeAdminMcpTool(client, 'set_role_positions', {
    guildId: config.guildId,
    positions: [{ roleId: mainAdvisor.id, position: 23 }],
    reason: 'Move Advisor below Manager',
    confirm: true,
  }, writeOpts);
  assert.equal(posRes.updated[0].position, 23);

  await assert.rejects(
    executeAdminMcpTool(client, 'set_role_positions', {
      guildId: config.guildId,
      positions: [{ roleId: mainAdvisor.id, position: 28 }],
      reason: 'Too high',
      confirm: true,
    }, writeOpts),
    /must both stay below bot highest role/,
  );

  // Channel creation & protected log channel guard
  const cat = await executeAdminMcpTool(client, 'create_channel', {
    guildId: hqGuildId,
    name: 'Test Category',
    kind: 'category',
    reason: 'Create test category',
    confirm: true,
  }, writeOpts);
  const ch = await executeAdminMcpTool(client, 'create_channel', {
    guildId: hqGuildId,
    name: 'advisor-chat',
    kind: 'text',
    parentId: cat.id,
    topic: 'Advisor discussion',
    reason: 'Create advisor channel',
    confirm: true,
  }, writeOpts);
  assert.equal(ch.parentId, cat.id);

  await assert.rejects(
    executeAdminMcpTool(client, 'set_role_channel_permissions', {
      guildId: config.guildId,
      channelId: logChannelId,
      roleId: mainAdvisor.id,
      allow: ['SendMessages'],
      deny: [],
      reason: 'Attempt opening log channel',
      confirm: true,
    }, writeOpts),
    /Protected log channel/,
  );

  const audit = await executeAdminMcpTool(client, 'audit_permissions', { guildId: config.guildId }, writeOpts);
  assert.ok(audit.findings.some((f) => f.severity === 'high' && f.target === 'Community Manager'));
  assert.ok(audit.findings.some((f) => f.severity === 'medium' && f.target === '@everyone'));

  assert.ok(getAdminAuditLog(10).length >= 5);
});

test('Admin MCP HTTP JSON-RPC server enforces bearer auth, host/origin, and handles MCP lifecycle', async () => {
  assert.equal(verifyAdminMcpBearer(`Bearer ${apiKey}`, apiKey), true);
  assert.equal(verifyAdminMcpBearer('Bearer wrong', apiKey), false);

  const server = createAdminMcpHttpServer(client, {
    apiKey,
    port: 0,
    options: writeOpts,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(health.status, 'ok');
    assert.ok(health.allowedGuildIds.includes(hqGuildId));

    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauth.status, 401);

    const badOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badOrigin.status, 403);

    const init = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    }).then((r) => r.json());
    assert.equal(init.result.serverInfo.name, 'opus-system-admin-mcp');

    const notif = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notif.status, 202);

    const tools = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    }).then((r) => r.json());
    assert.equal(tools.result.tools.length, ADMIN_MCP_TOOLS.length);

    const call = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_allowed_guilds', arguments: {} },
      }),
    }).then((r) => r.json());
    assert.equal(call.result.isError, false);
    assert.match(call.result.content[0].text, new RegExp(hqGuildId));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
