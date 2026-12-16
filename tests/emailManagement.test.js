import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collection, MessageFlags, PermissionsBitField } from 'discord.js';

const testDir = mkdtempSync(join(tmpdir(), 'opus-email-mgmt-'));
process.env.DB_PATH = join(testDir, 'email.sqlite');
process.env.CLOUDFLARE_API_TOKEN = 'cfut_test_secret_token_should_never_leak';
process.env.CLOUDFLARE_ACCOUNT_ID = 'acct_test_123';
process.env.CLOUDFLARE_ZONE_ID = 'zone_test_456';
process.env.CLOUDFLARE_EMAIL_DOMAIN = 'opusclient.com';

const { config, updateFileConfig } = await import('../src/config.js');
const {
  db,
  getEmailAccountByEmail,
  getEmailAccountByUser,
  listEmailAuditLogs,
} = await import('../src/db.js');
const { authorityDecisionStore } = await import('../src/services/roleIntegrity.js');
const {
  handleMemberLeaveEmail,
  maskEmailAddress,
  setCloudflareEmailClientForTests,
  syncMemberEmailOnRoleUpdate,
  reconcileReviewSuspendedEmails,
} = await import('../src/services/emailService.js');
const {
  EMAIL_INPUT_ID,
  runEmailVerificationPoll,
  stopEmailVerificationPoller,
} = await import('../src/services/emailUi.js');
const { execute: executeEmailCommand } = await import('../src/commands/email.js');
const { execute: handleInteraction } = await import('../src/events/interactionCreate.js');

const guildId = config.guildId;
const ownerId = '1900000000000000900';
const managerId = '1900000000000000901';
const principalId = '1900000000000000902';
const delegatedMgrId = '1900000000000000903';
const staffUserId = '1900000000000000904';
const devUserId = '1900000000000000905';
const regularUserId = '1900000000000000906';

const founderRole = config.roleBranches.founder;
const managerRole = config.roleBranches.manager;
const principalRole = config.roleBranches.principal;
const devRole = config.roleBranches.developer;
const modRole = config.roleBranches.staff[3];
const staffMgmtRole = config.staffManagementRoleId;

function createMockCloudflare() {
  let seq = 0;
  const destinations = new Map();
  const rules = new Map();

  return {
    destinations,
    rules,
    missingConfig: () => [],
    isConfigured: () => true,
    listDestinationAddresses: async () => [...destinations.values()],
    findDestinationAddressByEmail: async (email) =>
      [...destinations.values()].find((d) => d.email === email.toLowerCase()) ?? null,
    getDestinationAddress: async (id) => destinations.get(id) ?? null,
    createOrGetDestinationAddress: async (email) => {
      const normalized = email.trim().toLowerCase();
      const existing = [...destinations.values()].find((d) => d.email === normalized);
      if (existing) return { address: existing, created: false };
      const id = `dest_${++seq}`;
      const record = { id, email: normalized, verified: null };
      destinations.set(id, record);
      return { address: record, created: true };
    },
    deleteDestinationAddress: async (id) => destinations.delete(id),
    listRoutingRules: async () => [...rules.values()],
    getRoutingRule: async (id) => rules.get(id) ?? null,
    findRoutingRuleByEmail: async (sourceEmail) => {
      const lower = sourceEmail.toLowerCase();
      return (
        [...rules.values()].find((r) =>
          r.matchers.some((m) => m.type === 'literal' && m.field === 'to' && m.value?.toLowerCase() === lower),
        ) ?? null
      );
    },
    createRoutingRule: async ({ name, sourceEmail, destinationEmail = null, actionType = 'forward', enabled }) => {
      const id = `rule_${++seq}`;
      const isDrop = actionType === 'drop' || !destinationEmail;
      const rule = {
        id,
        name,
        enabled: isDrop ? false : enabled,
        matchers: [{ type: 'literal', field: 'to', value: sourceEmail.toLowerCase() }],
        actions: isDrop ? [{ type: 'drop' }] : [{ type: 'forward', value: [destinationEmail.toLowerCase()] }],
      };
      rules.set(id, rule);
      return rule;
    },
    updateRoutingRule: async (id, { name, sourceEmail, destinationEmail = null, actionType = 'forward', enabled }) => {
      if (!rules.has(id)) throw new Error('Unknown rule ' + id);
      const isDrop = actionType === 'drop' || !destinationEmail;
      const updated = {
        id,
        name,
        enabled: isDrop ? false : enabled,
        matchers: [{ type: 'literal', field: 'to', value: sourceEmail.toLowerCase() }],
        actions: isDrop ? [{ type: 'drop' }] : [{ type: 'forward', value: [destinationEmail.toLowerCase()] }],
      };
      rules.set(id, updated);
      return updated;
    },
    deleteRoutingRule: async (id) => rules.delete(id),
    markVerified(email) {
      const entry = [...destinations.values()].find((d) => d.email === email.toLowerCase());
      if (!entry) throw new Error('Missing mock destination: ' + email);
      entry.verified = '2026-12-05T10:00:00Z';
      return entry;
    },
    reset() {
      seq = 0;
      destinations.clear();
      rules.clear();
    },
  };
}

function makeMember(id, roles = [], bot = false) {
  const roleMap = new Map(roles.map((r) => [r, { id: r, name: r }]));
  const dms = [];
  return {
    id,
    dms,
    user: {
      id,
      bot,
      tag: `user_${id}#0001`,
      displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
      send: async (payload) => {
        dms.push(payload);
        return payload;
      },
    },
    roles: {
      cache: roleMap,
      highest: { position: 10 },
    },
  };
}

function createHarness() {
  const membersMap = new Map([
    [ownerId, makeMember(ownerId, [founderRole])],
    [managerId, makeMember(managerId, [managerRole])],
    [principalId, makeMember(principalId, [principalRole])],
    [delegatedMgrId, makeMember(delegatedMgrId, [modRole, staffMgmtRole])],
    [staffUserId, makeMember(staffUserId, [modRole])],
    [devUserId, makeMember(devUserId, [devRole])],
    [regularUserId, makeMember(regularUserId, [])],
  ]);

  const auditMessages = [];
  const auditChannel = {
    id: config.auditLogChannelId,
    isTextBased: () => true,
    send: async (payload) => {
      const msg = { id: `msg_${auditMessages.length + 1}`, channelId: config.auditLogChannelId, ...payload };
      auditMessages.push(msg);
      return msg;
    },
  };
  const channelsMap = new Map([[config.auditLogChannelId, auditChannel]]);

  const guild = {
    id: guildId,
    name: 'Opus Client',
    ownerId,
    client: { user: { id: '1900000000000000001', tag: 'Opus#0001' } },
    channels: { cache: channelsMap, fetch: async (id) => channelsMap.get(id) ?? null },
    members: {
      cache: membersMap,
      me: { id: '1900000000000000001', permissions: new PermissionsBitField(['ManageGuild']) },
      fetch: async (arg) => {
        const id = typeof arg === 'string' ? arg : arg?.user;
        const m = membersMap.get(id);
        if (!m) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return m;
      },
    },
    fetchAuditLogs: async () => ({ entries: new Collection() }),
  };

  for (const m of membersMap.values()) {
    m.guild = guild;
  }

  const client = {
    user: guild.client.user,
    guilds: { cache: new Map([[guildId, guild]]) },
    commands: new Map([['email', { execute: executeEmailCommand }]]),
  };

  async function runSlash({ actorId, sub, targetUserId = null, alias = null, reason = null, status = null, adopt = null, hide = null }) {
    const actor = membersMap.get(actorId);
    const target = targetUserId ? membersMap.get(targetUserId) : null;
    const targetUser = target
      ? target.user
      : targetUserId
        ? { id: targetUserId, tag: `departed_${targetUserId}`, displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/1.png' }
        : null;

    let reply = null;
    const editReplies = [];
    let modal = null;
    let deferred = false;
    let replied = false;
    let deferFlags = 0;

    const interaction = {
      inGuild: () => true,
      isGuild: () => true,
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isChatInputCommand: () => true,
      isRepliable: () => true,
      commandName: 'email',
      guildId,
      guild,
      user: actor.user,
      member: actor,
      deferred,
      replied,
      options: {
        getSubcommand: () => sub,
        getUser: (name) => (name === 'user' ? targetUser : null),
        getString: (name) => {
          if (name === 'alias') return alias;
          if (name === 'reason') return reason;
          if (name === 'status') return status;
          return null;
        },
        getBoolean: (name) => {
          if (name === 'adopt') return adopt;
          if (name === 'hide') return hide;
          return null;
        },
      },
      deferReply: async (opts = {}) => {
        deferred = true;
        interaction.deferred = true;
        deferFlags = opts.flags ?? 0;
      },
      editReply: async (payload) => {
        replied = true;
        interaction.replied = true;
        reply = { ...payload, deferFlags };
        editReplies.push(reply);
        return reply;
      },
      reply: async (payload) => {
        replied = true;
        interaction.replied = true;
        reply = { ...payload, deferFlags: payload.flags ?? 0 };
        return reply;
      },
      showModal: async (built) => {
        modal = built;
      },
    };

    await handleInteraction(interaction, client);
    return { reply, editReplies, modal, deferFlags };
  }

  async function submitModal({ actorId, customId, value }) {
    const actor = membersMap.get(actorId);
    let reply = null;
    const editReplies = [];
    let deferFlags = 0;
    const interaction = {
      inGuild: () => true,
      isButton: () => false,
      isModalSubmit: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isChatInputCommand: () => false,
      isRepliable: () => true,
      customId,
      guildId,
      guild,
      user: actor.user,
      member: actor,
      deferred: false,
      replied: false,
      fields: {
        getTextInputValue: (fieldId) => (fieldId === EMAIL_INPUT_ID ? value : ''),
      },
      deferReply: async (opts = {}) => {
        interaction.deferred = true;
        deferFlags = opts.flags ?? 0;
      },
      editReply: async (payload) => {
        interaction.replied = true;
        reply = { ...payload, deferFlags };
        editReplies.push(reply);
        return reply;
      },
      reply: async (payload) => {
        interaction.replied = true;
        reply = { ...payload, deferFlags: payload.flags ?? 0 };
        return reply;
      },
    };
    await handleInteraction(interaction, client);
    return { reply, editReplies, deferFlags };
  }

  async function clickButton({ actorId, customId }) {
    const actor = membersMap.get(actorId);
    let reply = null;
    let updatedInPlace = false;
    const interaction = {
      inGuild: () => true,
      isButton: () => true,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isChatInputCommand: () => false,
      isRepliable: () => true,
      customId,
      guildId,
      guild,
      user: actor.user,
      member: actor,
      deferred: false,
      replied: false,
      deferUpdate: async () => {
        interaction.deferred = true;
        updatedInPlace = true;
      },
      editReply: async (payload) => {
        interaction.replied = true;
        reply = payload;
        return reply;
      },
      reply: async (payload) => {
        interaction.replied = true;
        reply = payload;
        return reply;
      },
    };
    await handleInteraction(interaction, client);
    return { reply, updatedInPlace };
  }

  return { client, guild, membersMap, auditMessages, runSlash, submitModal, clickButton };
}

const mockCf = createMockCloudflare();
setCloudflareEmailClientForTests(mockCf);

function clearEmailDb() {
  stopEmailVerificationPoller();
  db.exec('DELETE FROM email_accounts; DELETE FROM email_audit_logs; DELETE FROM cloudflare_email_rules; DELETE FROM authority_incidents;');
  mockCf.reset();
}

test('permissions enforce Founder, Manager, Principal Engineer and exclude delegated management roles', async () => {
  clearEmailDb();
  const h = createHarness();

  const delegatedTry = await h.runSlash({ actorId: delegatedMgrId, sub: 'assign', targetUserId: staffUserId, alias: 'moduser' });
  assert.match(JSON.stringify(delegatedTry.reply.components[0].toJSON()), /Founder.*Manager.*Principal/);

  const staffTry = await h.runSlash({ actorId: staffUserId, sub: 'assign', targetUserId: devUserId, alias: 'devuser' });
  assert.match(JSON.stringify(staffTry.reply.components[0].toJSON()), /Founder.*Manager.*Principal/);

  const nonTeamClaim = await h.runSlash({ actorId: regularUserId, sub: 'claim' });
  assert.equal((nonTeamClaim.reply.flags & MessageFlags.Ephemeral) !== 0, true);
  assert.match(JSON.stringify(nonTeamClaim.reply.components[0].toJSON()), /Staff Team and Development Team/);

  const nonTeamAssign = await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: regularUserId, alias: 'outsider' });
  assert.match(JSON.stringify(nonTeamAssign.reply.components[0].toJSON()), /does not belong/);

  const principalAssign = await h.runSlash({ actorId: principalId, sub: 'assign', targetUserId: devUserId, alias: 'krox' });
  assert.equal(getEmailAccountByUser(guildId, devUserId).email, 'krox@opusclient.com');
  assert.equal(getEmailAccountByUser(guildId, devUserId).status, 'UNCLAIMED');

  const mgrAssign = await h.runSlash({ actorId: managerId, sub: 'assign', targetUserId: staffUserId, alias: 'helper@opusclient.com' });
  assert.equal(getEmailAccountByUser(guildId, staffUserId).email, 'helper@opusclient.com');
  assert.match(JSON.stringify(mgrAssign.reply.components[0].toJSON()), /Team Email Assigned/);
});

test('assign rejects invalid domains, reserved aliases, duplicate users/aliases, and external Cloudflare rules', async () => {
  clearEmailDb();
  const h = createHarness();

  const badDomain = await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: staffUserId, alias: 'alice@gmail.com' });
  assert.match(JSON.stringify(badDomain.reply.components[0].toJSON()), /opusclient\.com/);

  const reserved = await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: staffUserId, alias: 'postmaster' });
  assert.match(JSON.stringify(reserved.reply.components[0].toJSON()), /reserved/);

  // Simulate an external Cloudflare routing rule NOT owned by Opus System
  mockCf.rules.set('ext_rule_1', {
    id: 'ext_rule_1',
    name: 'Manual Support Forward',
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: 'support@opusclient.com' }],
    actions: [{ type: 'forward', value: ['shared-ext@gmail.com'] }],
  });

  const externalConflict = await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: staffUserId, alias: 'support' });
  assert.match(JSON.stringify(externalConflict.reply.components[0].toJSON()), /already exists/);
  assert.equal(getEmailAccountByUser(guildId, staffUserId), null);
});

test('full personal lifecycle: claim modal, pending check, verify activation, destination change continuity, and masked audit logs', async () => {
  clearEmailDb();
  const h = createHarness();

  await h.runSlash({ actorId: managerId, sub: 'assign', targetUserId: devUserId, alias: 'devmember' });

  // Open claim modal
  const openClaim = await h.runSlash({ actorId: devUserId, sub: 'claim' });
  assert.ok(openClaim.modal);
  assert.equal(openClaim.modal.toJSON().custom_id, 'email:claim_modal');

  // Loop forwarding rejection
  const loopSubmit = await h.submitModal({ actorId: devUserId, customId: 'email:claim_modal', value: 'loop@opusclient.com' });
  assert.equal((loopSubmit.reply.flags & MessageFlags.Ephemeral) !== 0, true);
  assert.match(JSON.stringify(loopSubmit.reply.components[0].toJSON()), /cannot forward/i);

  // Submit valid personal email
  const claimSubmit = await h.submitModal({ actorId: devUserId, customId: 'email:claim_modal', value: 'secret.dev@gmail.com' });
  assert.equal((claimSubmit.reply.flags & MessageFlags.Ephemeral) !== 0, true);
  let row = getEmailAccountByUser(guildId, devUserId);
  assert.equal(row.status, 'PENDING_VERIFICATION');
  assert.equal(row.destination_email, 'secret.dev@gmail.com');

  // /verify before confirming Cloudflare email keeps PENDING_VERIFICATION and disabled reservation rule on Cloudflare
  const verifyPending = await h.runSlash({ actorId: devUserId, sub: 'verify' });
  assert.equal((verifyPending.deferFlags & MessageFlags.Ephemeral) !== 0, true);
  assert.match(JSON.stringify(verifyPending.reply.components[0].toJSON()), /Verification Still Pending/);
  assert.equal(mockCf.rules.size, 1);
  assert.equal(mockCf.rules.get(row.cf_rule_id).enabled, false);
  assert.equal(mockCf.rules.get(row.cf_rule_id).actions[0].type, 'drop');

  // Simulate confirming Cloudflare verification email, then /verify
  mockCf.markVerified('secret.dev@gmail.com');
  const verifyOk = await h.runSlash({ actorId: devUserId, sub: 'verify' });
  assert.match(JSON.stringify(verifyOk.reply.components[0].toJSON()), /Email Routing Activated/);
  row = getEmailAccountByUser(guildId, devUserId);
  assert.equal(row.status, 'ACTIVE');
  assert.ok(row.cf_rule_id);
  const createdRule = mockCf.rules.get(row.cf_rule_id);
  assert.equal(createdRule.enabled, true);
  assert.deepEqual(createdRule.actions[0].value, ['secret.dev@gmail.com']);

  // Also add an external rule forwarding to the SAME destination, or check cleanup safety on /email change
  const openChange = await h.runSlash({ actorId: devUserId, sub: 'change' });
  assert.equal(openChange.modal.toJSON().custom_id, 'email:change_modal');
  await h.submitModal({ actorId: devUserId, customId: 'email:change_modal', value: 'newbox.dev@proton.me' });

  // Old routing stays ACTIVE until verified
  row = getEmailAccountByUser(guildId, devUserId);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.destination_email, 'secret.dev@gmail.com');
  assert.equal(row.pending_destination_email, 'newbox.dev@proton.me');
  assert.deepEqual(mockCf.rules.get(row.cf_rule_id).actions[0].value, ['secret.dev@gmail.com']);

  // Verify pending change swaps routing & cleans up unused old destination
  mockCf.markVerified('newbox.dev@proton.me');
  const verifySwap = await h.runSlash({ actorId: devUserId, sub: 'verify' });
  assert.match(JSON.stringify(verifySwap.reply.components[0].toJSON()), /Destination Updated/);
  row = getEmailAccountByUser(guildId, devUserId);
  assert.equal(row.destination_email, 'newbox.dev@proton.me');
  assert.equal(row.pending_destination_email, null);
  assert.deepEqual(mockCf.rules.get(row.cf_rule_id).actions[0].value, ['newbox.dev@proton.me']);
  // Unused old destination removed
  assert.equal([...mockCf.destinations.values()].some((d) => d.email === 'secret.dev@gmail.com'), false);

  // Audit logs and management list NEVER reveal plaintext personal email or API token
  const listRes = await h.runSlash({ actorId: ownerId, sub: 'list' });
  const listJson = JSON.stringify(listRes.reply.components[0].toJSON());
  assert.equal(listJson.includes('newbox.dev@proton.me'), false);
  assert.match(listJson, /ne\*\*\*@p\*\*\*\.me/);
  const allAuditText = JSON.stringify(h.auditMessages);
  assert.equal(allAuditText.includes('newbox.dev@proton.me'), false);
  assert.equal(allAuditText.includes('secret.dev@gmail.com'), false);
  assert.equal(allAuditText.includes(process.env.CLOUDFLARE_API_TOKEN), false);

  // Confirm personal /status is ephemeral
  const statusRes = await h.runSlash({ actorId: devUserId, sub: 'status' });
  assert.equal((statusRes.deferFlags & MessageFlags.Ephemeral) !== 0, true);
  assert.match(JSON.stringify(statusRes.reply.components[0].toJSON()), /newbox\.dev@proton\.me/);

  // Verify config serialization does NOT persist Cloudflare token into config.json
  updateFileConfig({ email: { logChannelId: config.auditLogChannelId } });
  const writtenConfig = readFileSync(process.env.CONFIG_PATH, 'utf8');
  assert.equal(writtenConfig.includes('cfut_'), false);
});

test('rename deletes old rule and switches alias; destination shared with external rule is preserved on revoke', async () => {
  clearEmailDb();
  const h = createHarness();

  await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: staffUserId, alias: 'alpha' });
  await h.submitModal({ actorId: staffUserId, customId: 'email:claim_modal', value: 'shared.dest@gmail.com' });
  mockCf.markVerified('shared.dest@gmail.com');
  await h.runSlash({ actorId: staffUserId, sub: 'verify' });

  const oldRuleId = getEmailAccountByUser(guildId, staffUserId).cf_rule_id;
  await h.runSlash({ actorId: ownerId, sub: 'rename', targetUserId: staffUserId, alias: 'beta', reason: 'Handle typo fix' });

  assert.equal(mockCf.rules.has(oldRuleId), false);
  assert.equal(getEmailAccountByEmail(guildId, 'alpha@opusclient.com'), null);
  const renamed = getEmailAccountByUser(guildId, staffUserId);
  assert.equal(renamed.email, 'beta@opusclient.com');
  assert.equal(renamed.status, 'ACTIVE');
  assert.equal(renamed.rename_count, 1);
  assert.equal(mockCf.rules.get(renamed.cf_rule_id).matchers[0].value, 'beta@opusclient.com');

  // External rule also points to shared.dest@gmail.com -> revoke MUST NOT delete that Cloudflare destination!
  mockCf.rules.set('ext_keep', {
    id: 'ext_keep',
    name: 'External Marketing Forward',
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: 'press@opusclient.com' }],
    actions: [{ type: 'forward', value: ['shared.dest@gmail.com'] }],
  });

  await h.runSlash({ actorId: ownerId, sub: 'revoke', targetUserId: staffUserId, reason: 'Offboarded' });
  assert.equal(getEmailAccountByUser(guildId, staffUserId), null);
  assert.equal(mockCf.rules.has(renamed.cf_rule_id), false);
  assert.equal(mockCf.rules.has('ext_keep'), true);
  assert.equal([...mockCf.destinations.values()].some((d) => d.email === 'shared.dest@gmail.com'), true);

  const logs = listEmailAuditLogs(guildId, staffUserId);
  assert.equal(logs.some((l) => l.event_type === 'EMAIL_RENAMED'), true);
  assert.equal(logs.some((l) => l.event_type === 'EMAIL_REVOKED'), true);
});

test('demote off team deletes rule and record permanently, while OAI investigation only suspends and restores cleanly', async () => {
  clearEmailDb();
  const h = createHarness();

  await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: staffUserId, alias: 'investigate' });
  await h.submitModal({ actorId: staffUserId, customId: 'email:claim_modal', value: 'staff@example.net' });
  mockCf.markVerified('staff@example.net');
  await h.runSlash({ actorId: staffUserId, sub: 'verify' });

  const member = h.membersMap.get(staffUserId);
  const ruleId = getEmailAccountByUser(guildId, staffUserId).cf_rule_id;

  // 1. Open OAI pending incident for staffUserId, remove role -> should ONLY SUSPEND
  const incident = authorityDecisionStore.open({
    guildId,
    incidentKey: 'oai-test-1',
    level: 2,
    executorId: null,
    targetId: staffUserId,
    beneficiaryId: staffUserId,
    beforeRoles: [modRole],
    afterRoles: [],
    context: { source: 'live', severity: 2, changed: [modRole] },
  });
  member.roles.cache.delete(modRole);
  const suspendOutcome = await syncMemberEmailOnRoleUpdate(member);
  assert.equal(suspendOutcome, 'suspended');
  assert.equal(getEmailAccountByUser(guildId, staffUserId).status, 'SUSPENDED');
  assert.equal(mockCf.rules.get(ruleId).enabled, false);

  // Resolve OAI incident & restore role -> automatically re-activates
  db.prepare("UPDATE authority_incidents SET status = 'restored' WHERE id = ?").run(incident.id);
  member.roles.cache.set(modRole, { id: modRole, name: 'Mod' });
  const recovered = await reconcileReviewSuspendedEmails(h.guild);
  assert.equal(recovered, 1);
  assert.equal(getEmailAccountByUser(guildId, staffUserId).status, 'ACTIVE');
  assert.equal(mockCf.rules.get(ruleId).enabled, true);

  // 2. Normal authorized demote off team (NO OAI review) -> deletes rule and DB record permanently!
  member.roles.cache.delete(modRole);
  const revokeOutcome = await syncMemberEmailOnRoleUpdate(member);
  assert.equal(revokeOutcome, 'revoked');
  assert.equal(getEmailAccountByUser(guildId, staffUserId), null);
  assert.equal(mockCf.rules.has(ruleId), false);
  assert.equal(mockCf.destinations.size, 0);

  // 3. Manual /email suspend & /email unsuspend while still on team, plus guildMemberRemove cleanup
  await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: devUserId, alias: 'devcheck' });
  await h.submitModal({ actorId: devUserId, customId: 'email:claim_modal', value: 'dev@example.net' });
  mockCf.markVerified('dev@example.net');
  await h.runSlash({ actorId: devUserId, sub: 'verify' });
  const devRuleId = getEmailAccountByUser(guildId, devUserId).cf_rule_id;

  await h.runSlash({ actorId: ownerId, sub: 'suspend', targetUserId: devUserId, reason: 'Security review' });
  assert.equal(getEmailAccountByUser(guildId, devUserId).status, 'SUSPENDED');
  assert.equal(mockCf.rules.get(devRuleId).enabled, false);

  await h.runSlash({ actorId: ownerId, sub: 'unsuspend', targetUserId: devUserId, reason: 'Cleared' });
  assert.equal(getEmailAccountByUser(guildId, devUserId).status, 'ACTIVE');
  assert.equal(mockCf.rules.get(devRuleId).enabled, true);

  const leaveOutcome = await handleMemberLeaveEmail(h.membersMap.get(devUserId));
  assert.equal(leaveOutcome, 'revoked');
  assert.equal(getEmailAccountByUser(guildId, devUserId), null);
  assert.equal(mockCf.rules.has(devRuleId), false);
});

test('auto-sync updates /email status immediately and background poller updates open cards without clicking verify', async () => {
  clearEmailDb();
  const h = createHarness();

  await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: staffUserId, alias: 'autostatus' });
  await h.submitModal({ actorId: staffUserId, customId: 'email:claim_modal', value: 'auto1@example.net' });

  // Running /email status while still unverified shows PENDING_VERIFICATION and registers live card watcher
  const statusPending = await h.runSlash({ actorId: staffUserId, sub: 'status' });
  assert.match(JSON.stringify(statusPending.reply.components[0].toJSON()), /PENDING_VERIFICATION/);
  assert.equal(statusPending.editReplies.length, 1);

  // Simulate user clicking Cloudflare's email confirmation link; background poller updates the open card in-place!
  mockCf.markVerified('auto1@example.net');
  const activatedCount = await runEmailVerificationPoll(h.client);
  assert.equal(activatedCount, 1);
  assert.equal(getEmailAccountByUser(guildId, staffUserId).status, 'ACTIVE');
  assert.equal(statusPending.editReplies.length, 2);
  assert.match(JSON.stringify(statusPending.editReplies[1].components[0].toJSON()), /Verified automatically via Cloudflare/);
  assert.match(JSON.stringify(statusPending.editReplies[1].components[0].toJSON()), /Forwarding live/);

  // Running /email status right after Cloudflare verifies a pending destination auto-activates synchronously without clicking Verify Now!
  await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: devUserId, alias: 'autodirect' });
  await h.submitModal({ actorId: devUserId, customId: 'email:claim_modal', value: 'auto2@example.net' });
  mockCf.markVerified('auto2@example.net');
  const statusAuto = await h.runSlash({ actorId: devUserId, sub: 'status' });
  assert.equal(getEmailAccountByUser(guildId, devUserId).status, 'ACTIVE');
  assert.match(JSON.stringify(statusAuto.reply.components[0].toJSON()), /Forwarding live/);
  assert.equal(JSON.stringify(statusAuto.reply.components[0].toJSON()).includes('Verify Now'), false);

  // Clicking Verify Now button on a pending card updates the existing card in-place via deferUpdate
  await h.submitModal({ actorId: devUserId, customId: 'email:change_modal', value: 'auto3@example.net' });
  mockCf.markVerified('auto3@example.net');
  const btnRes = await h.clickButton({ actorId: devUserId, customId: `email:verify:${devUserId}` });
  assert.equal(btnRes.updatedInPlace, true);
  assert.match(JSON.stringify(btnRes.reply.components[0].toJSON()), /Destination Updated/);
});

test('bidirectional Cloudflare sync mirrors pre-existing rules, adopts existing rules, recovers Opus records, and syncs dashboard drift', async () => {
  clearEmailDb();
  const h = createHarness();

  // Pre-existing rules directly on Cloudflare (never touched unless adopt:true)
  const destId = (await mockCf.createOrGetDestinationAddress('founder.box@gmail.com')).address.id;
  mockCf.markVerified('founder.box@gmail.com');
  mockCf.rules.set('ext_contact', {
    id: 'ext_contact',
    name: '',
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: 'contact@opusclient.com' }],
    actions: [{ type: 'forward', value: ['founder.box@gmail.com'] }],
  });
  mockCf.rules.set('ext_founder', {
    id: 'ext_founder',
    name: '',
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: 'founder@opusclient.com' }],
    actions: [{ type: 'forward', value: ['founder.box@gmail.com'] }],
  });
  // Existing Opus-named rule on Cloudflare missing from local SQLite (recovery test)
  mockCf.destinations.set('dest_rec', { id: 'dest_rec', email: 'recovered@gmail.com', verified: '2026-12-05T10:00:00Z' });
  mockCf.rules.set('cf_opus_rec', {
    id: 'cf_opus_rec',
    name: `Opus System: recovered@opusclient.com (${devUserId})`,
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: 'recovered@opusclient.com' }],
    actions: [{ type: 'forward', value: ['recovered@gmail.com'] }],
  });
  // Unrelated domain rules and unrelated account destination MUST be ignored during @opusclient.com sync
  mockCf.destinations.set('dest_other_domain', { id: 'dest_other_domain', email: 'otherdomain@gmail.com', verified: '2026-12-05T10:00:00Z' });
  mockCf.rules.set('ext_other_domain', {
    id: 'ext_other_domain',
    name: '',
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: 'hello@otherdomain.org' }],
    actions: [{ type: 'forward', value: ['otherdomain@gmail.com'] }],
  });
  mockCf.rules.set('opus_other_domain', {
    id: 'opus_other_domain',
    name: `Opus System: fake@otherdomain.org (${staffUserId})`,
    enabled: true,
    matchers: [{ type: 'literal', field: 'to', value: 'fake@otherdomain.org' }],
    actions: [{ type: 'forward', value: ['otherdomain@gmail.com'] }],
  });

  // 1. /email sync recovers @opusclient.com Opus-named rule into SQLite & ignores otherdomain.org
  const syncRes = await h.runSlash({ actorId: ownerId, sub: 'sync' });
  const syncJson = JSON.stringify(syncRes.reply.components[0].toJSON());
  assert.match(syncJson, /Cloudflare Email Records Synchronized/);
  assert.match(syncJson, /\*\*3\*\* literal rule\(s\) scanned/);
  assert.match(syncJson, /\*\*2\/2\*\* verified/);
  assert.equal(getEmailAccountByUser(guildId, staffUserId), null);
  const recoveredAcc = getEmailAccountByUser(guildId, devUserId);
  assert.ok(recoveredAcc);
  assert.equal(recoveredAcc.email, 'recovered@opusclient.com');
  assert.equal(recoveredAcc.status, 'ACTIVE');
  assert.equal(recoveredAcc.cf_rule_id, 'cf_opus_rec');

  // 2. /email list displays ONLY @opusclient.com records (both managed and unlinked), never otherdomain.org
  const listAll = await h.runSlash({ actorId: ownerId, sub: 'list' });
  const listAllJson = JSON.stringify(listAll.reply.components[0].toJSON());
  assert.match(listAllJson, /contact@opusclient\.com/);
  assert.match(listAllJson, /founder@opusclient\.com/);
  assert.match(listAllJson, /recovered@opusclient\.com/);
  assert.equal(listAllJson.includes('otherdomain.org'), false);
  assert.equal(listAllJson.includes('founder.box@gmail.com'), false);

  // 3. Adopt an existing Cloudflare rule via /email assign adopt:true
  const adoptRes = await h.runSlash({ actorId: ownerId, sub: 'assign', targetUserId: staffUserId, alias: 'founder', adopt: true });
  assert.match(JSON.stringify(adoptRes.reply.components[0].toJSON()), /Cloudflare Rule Linked/);
  const adoptedAcc = getEmailAccountByUser(guildId, staffUserId);
  assert.equal(adoptedAcc.status, 'ACTIVE');
  assert.equal(adoptedAcc.destination_email, 'founder.box@gmail.com');
  assert.equal(adoptedAcc.cf_destination_id, destId);
  assert.equal(mockCf.rules.get('ext_founder').name, `Opus System: founder@opusclient.com (${staffUserId})`);

  // 4. Dashboard drift: disabling & re-enabling directly on Cloudflare syncs DB status cleanly
  mockCf.rules.get('cf_opus_rec').enabled = false;
  await h.runSlash({ actorId: ownerId, sub: 'sync' });
  assert.equal(getEmailAccountByUser(guildId, devUserId).status, 'SUSPENDED');

  mockCf.rules.get('cf_opus_rec').enabled = true;
  await h.runSlash({ actorId: ownerId, sub: 'sync' });
  assert.equal(getEmailAccountByUser(guildId, devUserId).status, 'ACTIVE');

  // External untouched contact@ rule remains intact and enabled
  assert.equal(mockCf.rules.get('ext_contact').name, '');
  assert.equal(mockCf.rules.get('ext_contact').enabled, true);
});

test('maskEmailAddress formats short and long email addresses privately', () => {
  assert.equal(maskEmailAddress('a@b.io'), 'a***@b***.io');
  assert.equal(maskEmailAddress('nguyen.an@gmail.com'), 'ng***@g***.com');
  assert.equal(maskEmailAddress(null), null);
});

test.after(() => {
  stopEmailVerificationPoller();
  setCloudflareEmailClientForTests(null);
  db.close();
  rmSync(testDir, { recursive: true, force: true });
});
