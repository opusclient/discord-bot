import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import { getGuildConfig } from '../config.js';
import { db } from '../db.js';
import { getActiveQuarantine, listActiveQuarantines, releaseQuarantine } from '../services/osiAntiNuke.js';
import {
  getAlertChannelId,
  isTrustedSupremeAuthority,
  listOsiWhitelistActors,
  osiMode,
  parseWhitelistDurationMs,
  recordOsiEvent,
  removeOsiWhitelistActor,
  sendSecurityAlertEmbed,
  upsertOsiWhitelistActor,
} from '../services/osiCore.js';
import type { OsiWhitelistScope } from '../services/osiCore.js';
import { restoreMissingStructure, snapshotAllGuildStructure, structureStats } from '../services/osiStructure.js';
import { acceptCurrentAuthorityBaseline } from '../services/roleIntegrity.js';
import { isVerifyEnabled, setVerificationEnabled } from '../services/verify.js';
import { buildV2Payload, errorPayload, quoteLine, successPayload, withVisibility } from '../utils/embeds.js';
import { visibilityFlags } from '../utils/visibility.js';

export const data = new SlashCommandBuilder()
  .setName('security')
  .setDescription('Opus Security Integrity (OSI) monitoring, anti-nuke quarantine, and structure recovery')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addSubcommand(s =>
    s
      .setName('status')
      .setDescription('View current OSI mode, trusted baselines, active quarantines, and pending incidents')
  )
  .addSubcommand(s =>
    s
      .setName('snapshot')
      .setDescription('Capture a fresh trusted OSI baseline for roles, members, and server channels')
  )
  .addSubcommand(s =>
    s
      .setName('unquarantine')
      .setDescription('Release an active OSI quarantine and restore stripped roles')
      .addUserOption(o => o.setName('user').setDescription('Quarantined member').setRequired(true))
      .addStringOption(o => o.setName('reason').setDescription('Optional release note').setMaxLength(300))
  )
  .addSubcommand(s =>
    s
      .setName('restore')
      .setDescription('Inspect or recreate missing persistent server categories and channels from snapshot')
      .addBooleanOption(o => o.setName('apply').setDescription('Actually recreate missing channels (default: preview only)'))
  )
  .addSubcommand(s =>
    s
      .setName('whitelist-add')
      .setDescription('Allow a trusted user to perform OSI-monitored actions without alerts or auto-revert')
      .addUserOption(o => o.setName('user').setDescription('User to whitelist').setRequired(true))
      .addStringOption(o =>
        o
          .setName('scope')
          .setDescription('Allowed action scope (default: all)')
          .addChoices(
            { name: 'All OSI checks', value: 'all' },
            { name: 'Roles (create/edit/delete)', value: 'roles' },
            { name: 'Channels & overwrites', value: 'channels' },
            { name: 'Member role changes', value: 'members' },
            { name: 'Protected log deletion', value: 'logs' },
            { name: 'Anti-nuke actions (kick/ban/webhook/bot)', value: 'antinuke' },
          )
      )
      .addStringOption(o =>
        o
          .setName('duration')
          .setDescription('How long this exemption remains active (default: permanent)')
          .addChoices(
            { name: '15 minutes', value: '15m' },
            { name: '1 hour', value: '1h' },
            { name: '6 hours', value: '6h' },
            { name: '24 hours', value: '24h' },
            { name: '7 days', value: '7d' },
            { name: 'Permanent', value: 'permanent' },
          )
      )
      .addStringOption(o => o.setName('reason').setDescription('Audit reason').setMaxLength(300))
  )
  .addSubcommand(s =>
    s
      .setName('whitelist-remove')
      .setDescription('Revoke a dynamic OSI user whitelist exemption')
      .addUserOption(o => o.setName('user').setDescription('User to remove from whitelist').setRequired(true))
      .addStringOption(o => o.setName('reason').setDescription('Audit reason').setMaxLength(300))
  )
  .addSubcommand(s =>
    s
      .setName('whitelist-list')
      .setDescription('List static and dynamic OSI whitelisted users')
  )
  .addSubcommand(s =>
    s
      .setName('verify-mode')
      .setDescription('Turn member verification ON (0 roles until verified -> Member) or OFF (auto-assign Member)')
      .addBooleanOption(o => o.setName('enabled').setDescription('true = require Verify button; false = auto-assign Member on join').setRequired(true))
      .addBooleanOption(o => o.setName('apply_existing').setDescription('When turning OFF, also grant Member to existing unverified humans'))
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>): Promise<void> {
  const flags = visibilityFlags(interaction);
  await interaction.deferReply({ flags });

  const sub = interaction.options.getSubcommand(true);
  const independentReview = ['status', 'unquarantine'].includes(sub) && await isTrustedSupremeAuthority(interaction.guild, interaction.user.id);
  if (interaction.user.id !== interaction.guild.ownerId && !independentReview) {
    await interaction.editReply(withVisibility(
      errorPayload('Only the Server Owner (Founder) may control Opus Security Integrity (OSI).'),
      flags
    ) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'status') {
    const mode = osiMode();
    const roleCount = Number(db.prepare('SELECT COUNT(*) AS n FROM authority_role_snapshots WHERE guild_id = ?').get(interaction.guildId)?.n ?? 0);
    const memberCount = Number(db.prepare('SELECT COUNT(*) AS n FROM authority_member_snapshots WHERE guild_id = ?').get(interaction.guildId)?.n ?? 0);
    const pendingIncidents = Number(db.prepare("SELECT COUNT(*) AS n FROM authority_incidents WHERE guild_id = ? AND status IN ('pending','restore_pending','restore_failed')").get(interaction.guildId)?.n ?? 0);
    const struct = structureStats(interaction.guildId);
    const quarantines = listActiveQuarantines(interaction.guildId);
    const cfg = getGuildConfig(interaction.guildId);
    const trustedBots = cfg.osi?.trustedBotIds ?? [];
    const staticExempt = cfg.osi?.exemptExecutorIds ?? [];
    const dynamicWhitelist = listOsiWhitelistActors(interaction.guildId);
    const alertId = getAlertChannelId(interaction.guildId);

    const blocks = [
      [
        '**Engine & Mode**',
        quoteLine('Mode', `\`${mode.toUpperCase()}\``),
        quoteLine('Alert Channel', alertId ? `<#${alertId}>` : 'Not initialized'),
        quoteLine('Pending Reviews', `**${pendingIncidents}**`),
        quoteLine('Active Quarantines', `**${quarantines.length}**`),
        quoteLine('Whitelisted Users', `**${dynamicWhitelist.length}** dynamic · **${staticExempt.length}** config`),
        quoteLine('Bot Auto-Ban', cfg.osi?.autoBanUnapprovedBots === true ? '`ON` (allows PE+ & trusted bots only)' : '`OFF`'),
        quoteLine('Enforce Buckets', cfg.osi?.enforceBuckets?.length ? `\`${cfg.osi.enforceBuckets.join(', ')}\`` : '`ALL`'),
        quoteLine('Verification', isVerifyEnabled(interaction.guildId) ? '`ON` (0 roles → verify → Member)' : '`OFF` (auto-Member on join)'),
      ].join('\n'),
      [
        '**Trusted Baselines**',
        quoteLine('Role Snapshots', `**${roleCount}**`),
        quoteLine('Member Snapshots', `**${memberCount}**`),
        quoteLine('Persistent Channels', `**${struct.channels}** (+ **${struct.categories}** categories)`),
        quoteLine('Trusted Bot IDs', trustedBots.length ? trustedBots.map(id => `<@${id}>`).join(', ') : 'Opus System only'),
      ].join('\n'),
    ];
    if (quarantines.length) {
      blocks.push([
        '**Active Quarantines**',
        ...quarantines.slice(0, 8).map(q => `• \`#${q.id}\` <@${q.user_id}> — \`${q.bucket}\` (${q.outcome})`),
      ].join('\n'));
    }

    await interaction.editReply(withVisibility(buildV2Payload({
      color: mode === 'off' ? 0xf0ad4e : 0x57f287,
      eyebrow: 'OPUS CLIENT  ·  OPUS SECURITY INTEGRITY',
      title: 'OSI Security Console',
      blocks,
      footer: 'Owner-only runtime protection (Anti-Nuke · Role Integrity · Channel Recovery)',
    }), flags) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'snapshot') {
    await interaction.guild.roles.fetch().catch(() => {});
    await interaction.guild.members.fetch().catch(() => {});
    await interaction.guild.channels.fetch().catch(() => {});
    const epochKey = `osi-manual-${Date.now()}`;
    const authRes = acceptCurrentAuthorityBaseline(interaction.guild, { epochKey });
    const structRes = snapshotAllGuildStructure(interaction.guild);
    await interaction.editReply(withVisibility(
      successPayload(
        [
          `Accepted trusted baseline (\`${epochKey}\`).`,
          `• **Roles snapshotted:** ${authRes.roles}`,
          `• **Members snapshotted:** ${authRes.members}`,
          `• **Categories & channels:** ${structRes.categories} categories, ${structRes.channels} channels`,
          `• **Prior pending incidents closed:** ${authRes.incidents}`,
        ].join('\n'),
        'OSI baseline snapshot saved'
      ),
      flags
    ) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'unquarantine') {
    const user = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason')?.trim() || 'Released via /security unquarantine';
    const active = getActiveQuarantine(interaction.guildId, user.id);
    if (!active) {
      await interaction.editReply(withVisibility(
        errorPayload(`<@${user.id}> does not have an active OSI quarantine.`),
        flags
      ) as Parameters<typeof interaction.editReply>[0]);
      return;
    }
    const res = await releaseQuarantine(interaction.guild, active.id, interaction.user.id, reason);
    if (!res.ok) {
      await interaction.editReply(withVisibility(errorPayload(res.error), flags) as Parameters<typeof interaction.editReply>[0]);
      return;
    }
    await interaction.editReply(withVisibility(
      successPayload(
        `Released quarantine \`#${active.id}\` for <@${user.id}>. Restored **${res.restored.length}** role(s)` +
        `. Email reconciliation: \`${res.emailRecovery}\`.`,
        'OSI quarantine released'
      ),
      flags
    ) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'restore') {
    const apply = interaction.options.getBoolean('apply') ?? false;
    const outcome = await restoreMissingStructure(interaction.guild, { apply });
    if (!outcome.missing.length) {
      await interaction.editReply(withVisibility(
        successPayload('All snapshotted categories and persistent channels are already present on the server.', 'Structure intact'),
        flags
      ) as Parameters<typeof interaction.editReply>[0]);
      return;
    }
    const summary = !apply
      ? [
          `Found **${outcome.missing.length}** missing snapshotted channel(s)/category(ies):`,
          ...outcome.missing.slice(0, 15).map(r => `• \`${r.name}\` (\`${r.channel_id}\`, type ${r.type})`),
          '\nRun `/security restore apply:True` to recreate them.',
        ].join('\n')
      : [
          `Recreated **${outcome.recreated.length}** channel(s): ${outcome.recreated.map(id => `<#${id}>`).join(', ') || 'None'}`,
          outcome.failed.length ? `Failed **${outcome.failed.length}**: ${outcome.failed.join(', ')}` : '',
        ].filter(Boolean).join('\n');

    await interaction.editReply(withVisibility(
      successPayload(summary, apply ? 'OSI structure recovery completed' : 'OSI structure recovery preview'),
      flags
    ) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'whitelist-add') {
    const user = interaction.options.getUser('user', true);
    if (user.bot) {
      await interaction.editReply(withVisibility(
        errorPayload('Bots cannot be added to user whitelist. Manage bots via `osi.trustedBotIds` in `config.json`.'),
        flags
      ) as Parameters<typeof interaction.editReply>[0]);
      return;
    }
    const scope = (interaction.options.getString('scope') ?? 'all') as OsiWhitelistScope;
    const duration = interaction.options.getString('duration') ?? 'permanent';
    const reason = interaction.options.getString('reason')?.trim() || 'Whitelisted by Server Owner';
    const ttlMs = parseWhitelistDurationMs(duration);
    const expiresAt = ttlMs === null ? null : Date.now() + ttlMs;
    const record = upsertOsiWhitelistActor({
      guildId: interaction.guildId,
      userId: user.id,
      scopes: [scope],
      reason,
      addedBy: interaction.user.id,
      expiresAt,
    });
    recordOsiEvent({
      guildId: interaction.guildId,
      category: 'whitelist',
      bucket: scope,
      actorId: interaction.user.id,
      targetId: user.id,
      severity: 2,
      actionTaken: 'whitelist_added',
      details: { scopes: record.scopes, duration, expiresAt, reason },
    });
    await sendSecurityAlertEmbed(interaction.guild, {
      title: 'OPUS SECURITY INTEGRITY  ·  USER WHITELISTED',
      level: 2,
      description: [
        `**User:** <@${user.id}> (\`${user.id}\`)`,
        `**Scope:** \`${record.scopes.join(', ')}\``,
        `**Expires:** ${expiresAt ? `<t:${Math.floor(expiresAt / 1000)}:R>` : '`Permanent`'}`,
        `**By:** <@${interaction.user.id}>`,
        `**Reason:** ${reason}`,
      ].join('\n'),
    });
    await interaction.editReply(withVisibility(
      successPayload(
        `Whitelisted <@${user.id}> for scope \`${record.scopes.join(', ')}\` (${expiresAt ? `expires <t:${Math.floor(expiresAt / 1000)}:R>` : 'permanent'}).\nActive quarantines still override whitelist exemptions.`,
        'OSI user whitelist updated'
      ),
      flags
    ) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'whitelist-remove') {
    const user = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason')?.trim() || 'Removed by Server Owner';
    const removed = removeOsiWhitelistActor(interaction.guildId, user.id);
    const staticExempt = getGuildConfig(interaction.guildId).osi?.exemptExecutorIds ?? [];
    if (!removed) {
      const note = staticExempt.includes(user.id)
        ? ` <@${user.id}> is still whitelisted statically in \`config.json\` (\`osi.exemptExecutorIds\`).`
        : '';
      await interaction.editReply(withVisibility(
        errorPayload(`<@${user.id}> is not in the dynamic OSI whitelist.${note}`),
        flags
      ) as Parameters<typeof interaction.editReply>[0]);
      return;
    }
    recordOsiEvent({
      guildId: interaction.guildId,
      category: 'whitelist',
      bucket: 'all',
      actorId: interaction.user.id,
      targetId: user.id,
      severity: 2,
      actionTaken: 'whitelist_removed',
      details: { reason },
    });
    await sendSecurityAlertEmbed(interaction.guild, {
      title: 'OPUS SECURITY INTEGRITY  ·  USER WHITELIST REMOVED',
      level: 2,
      description: [
        `**User:** <@${user.id}> (\`${user.id}\`)`,
        `**By:** <@${interaction.user.id}>`,
        `**Reason:** ${reason}`,
      ].join('\n'),
    });
    await interaction.editReply(withVisibility(
      successPayload(
        `Removed <@${user.id}> from the dynamic OSI whitelist.` +
        (staticExempt.includes(user.id) ? '\nNote: This ID is still listed in static `config.json` `osi.exemptExecutorIds`.' : ''),
        'OSI user whitelist updated'
      ),
      flags
    ) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'whitelist-list') {
    const staticExempt = getGuildConfig(interaction.guildId).osi?.exemptExecutorIds ?? [];
    const dynamicWhitelist = listOsiWhitelistActors(interaction.guildId);
    const blocks = [
      [
        '**Dynamic Whitelist (Owner-managed, instant)**',
        dynamicWhitelist.length
          ? dynamicWhitelist.slice(0, 20).map(r =>
              `• <@${r.user_id}> (\`${r.user_id}\`) — \`${r.scopes.join(', ')}\` · ${r.expires_at ? `expires <t:${Math.floor(r.expires_at / 1000)}:R>` : 'permanent'}\n  _${r.reason}_`
            ).join('\n')
          : 'None',
      ].join('\n'),
      [
        '**Static Config (`osi.exemptExecutorIds`)**',
        staticExempt.length ? staticExempt.map(id => `• <@${id}> (\`${id}\`) — \`all\` · permanent`).join('\n') : 'None',
      ].join('\n'),
    ];
    await interaction.editReply(withVisibility(buildV2Payload({
      color: 0x57f287,
      eyebrow: 'OPUS CLIENT  ·  OPUS SECURITY INTEGRITY',
      title: 'OSI Whitelisted Users',
      blocks,
      footer: 'Owner-only · Active quarantines always override whitelist exemptions',
    }), flags) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  if (sub === 'verify-mode') {
    const enabled = interaction.options.getBoolean('enabled', true);
    const applyExisting = interaction.options.getBoolean('apply_existing') ?? false;
    try {
      const outcome = await setVerificationEnabled(interaction.guild, enabled, { applyExisting });
      const memberRoleName = getGuildConfig(interaction.guildId).verifiedRoleName || 'Member';
      recordOsiEvent({
        guildId: interaction.guildId,
        category: 'verification',
        bucket: 'verifyMode',
        actorId: interaction.user.id,
        targetId: interaction.guildId,
        severity: 2,
        actionTaken: enabled ? 'verify_enabled' : 'verify_disabled',
        details: outcome,
      });
      await sendSecurityAlertEmbed(interaction.guild, {
        title: enabled ? 'OPUS SECURITY INTEGRITY  ·  VERIFICATION ENABLED' : 'OPUS SECURITY INTEGRITY  ·  VERIFICATION DISABLED',
        level: enabled ? 2 : 3,
        description: enabled
          ? `**By:** <@${interaction.user.id}>\nNew joins receive **0 roles** until clicking Verify (grants **${memberRoleName}**).\nPanel refreshed: \`${outcome.panelRefreshed}\``
          : `**By:** <@${interaction.user.id}>\nNew joins automatically receive **${memberRoleName}** without verification.` +
            (applyExisting ? `\nExisting unverified granted: **${outcome.grantedExisting}** (failed: **${outcome.failedExisting}**)` : ''),
      });
      await interaction.editReply(withVisibility(
        successPayload(
          enabled
            ? `Verification is now **ON**.\nNew members join with **0 roles** and unlock access after clicking Verify (**${memberRoleName}**).` +
              (outcome.panelRefreshed ? '\nVerification panel refreshed.' : '')
            : `Verification is now **OFF**.\nNew members automatically receive **${memberRoleName}** on join.` +
              (applyExisting ? `\nGranted **${memberRoleName}** to **${outcome.grantedExisting}** existing member(s)` + (outcome.failedExisting ? ` (${outcome.failedExisting} failed).` : '.') : ''),
          enabled ? 'Verification enabled' : 'Verification disabled',
        ),
        flags,
      ) as Parameters<typeof interaction.editReply>[0]);
    } catch (error) {
      await interaction.editReply(withVisibility(
        errorPayload(error instanceof Error ? error.message : String(error)),
        flags,
      ) as Parameters<typeof interaction.editReply>[0]);
    }
  }
}
