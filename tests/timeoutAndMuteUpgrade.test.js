import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collection, PermissionsBitField } from 'discord.js';

const testDir = mkdtempSync(join(tmpdir(), 'opus-timeout-mute-'));
process.env.DB_PATH = join(testDir, 'timeout.sqlite');
const cfgPath = join(testDir, 'config.json');
const rawCfg = JSON.parse(readFileSync(process.env.CONFIG_PATH || 'tests/fixtures/config.test.json', 'utf8'));
rawCfg.logChannels.punishmentChannelId = '1900000000000000091';
writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));
process.env.CONFIG_PATH = cfgPath;

const { config } = await import('../src/config.js');
const { MAX_TIMEOUT_MS } = await import('../src/constants.js');
const { db, createCase, getActiveTempCases, getCaseById, getCaseByNumber, listCases, setCaseStatus } = await import('../src/db.js');
const { applyMute, muteOverwriteOptions } = await import('../src/services/mutes.js');
const { execute: executeTimeout } = await import('../src/commands/timeout.js');
const { execute: executePunishments } = await import('../src/commands/punishments.js');
const { execute: executeGuildMemberAdd } = await import('../src/events/guildMemberAdd.js');

const guildId = config.guildId;
const botId = '1900000000000000001';
const modId = '1900000000000000002';
const userId = '1900000000000000010';
const adminId = '1900000000000000011';
const punishChannelId = config.logChannels.punishmentChannelId;

function makeEnvironment() {
  let msgSeq = 7000n;
  const posted = new Map();
  const dms = [];
  const roleMutations = [];
  const disconnects = [];
  const timeoutCalls = [];
  const membersMap = new Map();
  let disabledUntil = null;

  function makeChannel(id, name) {
    const msgs = new Map();
    return {
      id,
      name,
      guildId,
      isTextBased: () => true,
      isVoiceBased: () => false,
      messages: { fetch: async (msgId) => msgs.get(msgId) ?? null },
      send: async (payload) => {
        const msgId = String(++msgSeq);
        const rec = {
          id: msgId,
          channelId: id,
          author: { id: botId },
          embeds: payload.embeds ?? [],
          components: payload.components ?? [],
          edits: [],
          edit: async (next) => {
            rec.embeds = next.embeds ?? rec.embeds;
            rec.components = next.components ?? rec.components;
            rec.edits.push(next);
            return rec;
          },
        };
        msgs.set(msgId, rec);
        if (!posted.has(id)) posted.set(id, []);
        posted.get(id).push(rec);
        return rec;
      },
    };
  }

  const channelsCache = new Map([
    [punishChannelId, makeChannel(punishChannelId, 'punishments')],
    [config.modLogChannelId, makeChannel(config.modLogChannelId, 'mod-logs')],
    [config.logChannels.automodChannelId, makeChannel(config.logChannels.automodChannelId, 'automod')],
    [config.welcome.channelId, makeChannel(config.welcome.channelId, 'welcome')],
  ]);

  const muteRole = {
    id: config.muteRoleId,
    name: 'Muted',
    managed: false,
    position: 10,
    guild: null,
  };
  const rolesCache = new Map([
    [muteRole.id, muteRole],
    [guildId, { id: guildId, name: '@everyone', position: 0 }],
  ]);

  const guild = {
    id: guildId,
    name: 'Opus Client',
    ownerId: '1900000000000000099',
    iconURL: () => null,
    roles: {
      everyone: rolesCache.get(guildId),
      cache: rolesCache,
      fetch: async (id) => rolesCache.get(id) ?? null,
    },
    channels: {
      cache: channelsCache,
      fetch: async (id) => channelsCache.get(id) ?? null,
    },
    members: {
      me: {
        id: botId,
        permissions: new PermissionsBitField(['ManageRoles', 'ModerateMembers', 'ManageGuild', 'MoveMembers']),
        roles: { highest: { position: 99 } },
      },
      cache: membersMap,
      fetch: async (arg) => {
        const id = typeof arg === 'string' ? arg : arg?.user;
        return membersMap.get(id) ?? null;
      },
    },
    bans: { fetch: async () => null },
    fetchAuditLogs: async () => ({ entries: new Collection() }),
  };
  muteRole.guild = guild;

  function makeMember(id, { admin = false, voiceChannelId = null } = {}) {
    const memberRoles = new Map();
    const userObj = {
      id,
      bot: false,
      username: `user_${id.slice(-3)}`,
      tag: `user_${id.slice(-3)}#0001`,
      displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
      send: async (payload) => {
        dms.push({ userId: id, payload });
        return payload;
      },
    };
    const member = {
      id,
      guild,
      pending: false,
      user: userObj,
      permissions: new PermissionsBitField(admin ? ['Administrator'] : []),
      voice: {
        channelId: voiceChannelId,
        disconnect: async (reason) => {
          disconnects.push({ id, channelId: voiceChannelId, reason });
          member.voice.channelId = null;
        },
      },
      get communicationDisabledUntilTimestamp() {
        return disabledUntil;
      },
      isCommunicationDisabled: () => Boolean(disabledUntil && disabledUntil > Date.now()),
      timeout: async (durationMs, reason) => {
        timeoutCalls.push({ id, durationMs, reason });
        disabledUntil = durationMs ? Date.now() + durationMs : null;
      },
      roles: {
        highest: { position: 5 },
        cache: memberRoles,
        add: async (roleArg, reason) => {
          const rId = typeof roleArg === 'string' ? roleArg : roleArg.id;
          roleMutations.push({ action: 'add', id, roleId: rId, reason });
          memberRoles.set(rId, rolesCache.get(rId) ?? { id: rId, name: 'Muted' });
        },
        remove: async (roleArg, reason) => {
          const rId = typeof roleArg === 'string' ? roleArg : roleArg.id;
          roleMutations.push({ action: 'remove', id, roleId: rId, reason });
          memberRoles.delete(rId);
        },
      },
      displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
      send: userObj.send,
    };
    membersMap.set(id, member);
    return member;
  }

  const target = makeMember(userId, { voiceChannelId: '1900000000000000088' });
  const adminTarget = makeMember(adminId, { admin: true });

  const client = {
    user: { id: botId, tag: 'Opus#0001' },
    guilds: { cache: new Map([[guildId, guild]]) },
  };

  function makeTimeoutInteraction({ user = target.user, member = target, duration, reason = null } = {}) {
    const replies = [];
    return {
      replies,
      interaction: {
        guildId,
        guild,
        user: { id: modId, tag: 'mod#0001' },
        member: {
          id: modId,
          permissions: new PermissionsBitField(['ModerateMembers', 'ManageRoles']),
          roles: { cache: new Map(), highest: { position: 50 } },
        },
        options: {
          getUser: (name) => (name === 'user' ? user : null),
          getMember: (name) => (name === 'user' ? member : null),
          getString: (name) => (name === 'duration' ? duration : name === 'reason' ? reason : null),
          getBoolean: () => null,
        },
        deferReply: async () => {},
        editReply: async (payload) => {
          replies.push(payload);
          return payload;
        },
      },
    };
  }

  return {
    guild,
    client,
    target,
    adminTarget,
    posted,
    dms,
    roleMutations,
    disconnects,
    timeoutCalls,
    getDisabledUntil: () => disabledUntil,
    setDisabledUntil: (v) => { disabledUntil = v; },
    makeTimeoutInteraction,
  };
}

test('upgraded Muted role blocks voice Connect while keeping reaction inheritance and kicks VC users', async () => {
  const voiceOptions = muteOverwriteOptions({ isVoiceBased: () => true });
  assert.equal(voiceOptions.Connect, false);
  assert.equal(voiceOptions.Speak, false);
  assert.equal(voiceOptions.Stream, false);
  assert.equal(voiceOptions.SendMessages, false);
  assert.equal(voiceOptions.AddReactions, null);
  assert.equal(voiceOptions.UseApplicationCommands, false);

  const textOptions = muteOverwriteOptions({ isVoiceBased: () => false });
  assert.equal(textOptions.AddReactions, null);
  assert.equal(textOptions.SendPolls, false);
  assert.equal(textOptions.SendMessagesInThreads, false);
  assert.equal(textOptions.UseApplicationCommands, false);

  const env = makeEnvironment();
  const { caseRow } = await applyMute(env.guild, env.target, {
    moderatorId: modId,
    reason: 'Long mute upgrade test',
    durationMs: 45 * 24 * 60 * 60 * 1000, // 45 days (> 28d timeout limit)
    clientId: botId,
  });

  assert.equal(caseRow.type, 'mute');
  assert.equal(env.roleMutations.filter(m => m.action === 'add').length, 1);
  assert.equal(env.disconnects.length, 1);
  assert.match(env.disconnects[0].reason, /Case #/);
});

test('/timeout enforces 28d cap, rejects admins and perm, logs to unified history and supports removal', async () => {
  const env = makeEnvironment();

  // Reject permanent timeout
  const permCall = env.makeTimeoutInteraction({ duration: 'perm', reason: 'Too long' });
  await executeTimeout(permCall.interaction, env.client);
  assert.match(JSON.stringify(permCall.replies[0].components[0].toJSON()), /cannot be permanent/i);

  // Reject > 28d timeout
  const overCap = env.makeTimeoutInteraction({ duration: '30d', reason: 'Over limit' });
  await executeTimeout(overCap.interaction, env.client);
  assert.match(JSON.stringify(overCap.replies[0].components[0].toJSON()), /28 days/i);

  // Reject Administrator target cleanly
  const adminCall = env.makeTimeoutInteraction({ user: env.adminTarget.user, member: env.adminTarget, duration: '10m' });
  await executeTimeout(adminCall.interaction, env.client);
  assert.match(JSON.stringify(adminCall.replies[0].components[0].toJSON()), /administrator/i);

  // Apply valid 2h native timeout
  const validCall = env.makeTimeoutInteraction({ duration: '2h', reason: 'Cool down in chat' });
  await executeTimeout(validCall.interaction, env.client);
  assert.equal(env.timeoutCalls.length, 1);
  assert.equal(env.timeoutCalls[0].durationMs, 2 * 3_600_000);
  assert.match(JSON.stringify(validCall.replies[0].components[0].toJSON()), /Timed out/);

  const timeoutCases = listCases({ guildId, userId, type: 'timeout' });
  assert.equal(timeoutCases.total, 1);
  const created = timeoutCases.rows[0];
  assert.equal(created.status, 'active');
  assert.equal(created.duration_ms, 2 * 3_600_000);
  assert.equal(getActiveTempCases().some(c => c.id === created.id), true);

  // Logged to punishmentChannelId & DM delivered
  assert.ok(env.posted.get(punishChannelId).some(m => m.id === created.log_message_id));
  assert.ok(env.dms.some(d => d.payload.embeds?.[0]?.data?.title === 'You Have Been Timed Out'));

  // Unified /punishments view returns mute + timeout together and filters by timeout
  const viewReplies = [];
  await executePunishments({
    guildId,
    guild: env.guild,
    user: { id: modId, tag: 'mod#0001' },
    member: {
      id: modId,
      permissions: new PermissionsBitField(['ManageMessages']),
      roles: { cache: new Map(), highest: { position: 50 } },
    },
    options: {
      getSubcommand: () => 'view',
      getUser: (name) => (name === 'user' ? env.target.user : null),
      getString: (name) => (name === 'type' ? 'timeout' : null),
      getBoolean: () => null,
    },
    deferReply: async () => {},
    editReply: async (payload) => { viewReplies.push(payload); return payload; },
  }, env.client);
  assert.match(JSON.stringify(viewReplies[0].components[0].toJSON()), /TIMEOUT/);

  // Remove via /timeout duration:off revokes case in place and keeps record
  const removeCall = env.makeTimeoutInteraction({ duration: 'off', reason: 'Resolved early' });
  await executeTimeout(removeCall.interaction, env.client);
  assert.equal(env.timeoutCalls.at(-1).durationMs, null);
  assert.equal(getCaseById(created.id).status, 'revoked');
  assert.equal(getCaseById(created.id).revoked_reason, 'Resolved early');
  assert.equal(listCases({ guildId, userId, type: 'timeout' }).total, 1);
});

test('guildMemberAdd re-applies active remaining timeout on rejoin and suppresses welcome card', async () => {
  const env = makeEnvironment();
  // Reset disabledUntil as if native timeout cleared on leave/rejoin mock
  env.setDisabledUntil(null);

  const timeoutCase = createCase({
    guildId,
    userId,
    moderatorId: modId,
    type: 'timeout',
    reason: 'Evade check',
    durationMs: 3_600_000,
  });

  // Mark existing mute from prior tests revoked so only timeout is active
  for (const row of listCases({ guildId, userId, type: 'mute' }).rows) {
    setCaseStatus(row.id, 'revoked');
  }

  await executeGuildMemberAdd(env.target, env.client);
  assert.equal(env.timeoutCalls.length, 1);
  assert.ok(env.timeoutCalls[0].durationMs > 3_500_000 && env.timeoutCalls[0].durationMs <= MAX_TIMEOUT_MS);
  assert.match(env.timeoutCalls[0].reason, new RegExp(`Case #${timeoutCase.case_number}`));
  assert.equal((env.posted.get(config.welcome.channelId) ?? []).some(m => m.embeds?.[0]?.data?.title === 'Timeout Re-applied'), true);
  assert.equal((env.posted.get(config.modLogChannelId) ?? []).some(m => m.embeds?.[0]?.data?.title === 'Timeout Re-applied'), true);
});

test.after(() => {
  db.close();
  rmSync(testDir, { recursive: true, force: true });
});
