import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import { getGuildConfig } from '../config.js';
import { db } from '../db.js';
import { getActiveQuarantine, listActiveQuarantines, releaseQuarantine } from '../services/osiAntiNuke.js';
import { getAlertChannelId, isTrustedSupremeAuthority, osiMode } from '../services/osiCore.js';
import { restoreMissingStructure, snapshotAllGuildStructure, structureStats } from '../services/osiStructure.js';
import { acceptCurrentAuthorityBaseline } from '../services/roleIntegrity.js';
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
    const alertId = getAlertChannelId(interaction.guildId);

    const blocks = [
      [
        '**Engine & Mode**',
        quoteLine('Mode', `\`${mode.toUpperCase()}\``),
        quoteLine('Alert Channel', alertId ? `<#${alertId}>` : 'Not initialized'),
        quoteLine('Pending Reviews', `**${pendingIncidents}**`),
        quoteLine('Active Quarantines', `**${quarantines.length}**`),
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
  }
}
