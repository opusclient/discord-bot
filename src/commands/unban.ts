import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { getActiveCases, revokeCase } from '../db.js';
import { sendModLog, updateCaseLogMessage } from '../services/log.js';
import { cancelCaseTimer } from '../services/scheduler.js';
import { buildActionPayload, buildAuditEmbed, errorPayload, quoteLine, withVisibility } from '../utils/embeds.js';
import { ensureBotPermissions, ensureModerator } from '../utils/permissions.js';
import { COLORS } from '../constants.js';

export const data = new SlashCommandBuilder()
  .setName('unban')
  .setDescription('Remove a ban and mark active ban record(s) as Revoked')
  .addStringOption((o) => o.setName('user_id').setDescription('The banned user ID').setRequired(true))
  .addStringOption((o) =>
    o.setName('reason').setDescription('Reason for revoking the ban').setRequired(true).setMinLength(1).setMaxLength(500),
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.BanMembers, 'Ban Members'))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.BanMembers, 'Ban Members'))) return;

  const userId = interaction.options.getString('user_id', true).trim();
  if (!/^\d{17,20}$/.test(userId)) {
    await interaction.editReply(withVisibility(errorPayload('Invalid user ID (must be a numeric ID).'), extraFlags));
    return;
  }

  const existing = await interaction.guild.bans.fetch(userId).catch(() => null);
  if (!existing) {
    await interaction.editReply(withVisibility(errorPayload(`<@${userId}> is not banned.`), extraFlags));
    return;
  }

  const reason = interaction.options.getString('reason', true).trim();
  if (!reason) {
    await interaction.editReply(withVisibility(errorPayload('A specific revoke reason is required.'), extraFlags));
    return;
  }

  try {
    await interaction.guild.bans.remove(
      userId,
      `Unban by ${interaction.user.tag}: ${reason}`.slice(0, 512),
    );
  } catch (err) {
    await interaction.editReply(withVisibility(errorPayload(`Could not unban: ${(err instanceof Error ? err.message : String(err))}`), extraFlags));
    return;
  }

  const activeBans = getActiveCases(interaction.guildId, userId, 'ban');
  const revokedCases = [];
  for (const c of activeBans) {
    cancelCaseTimer(c.id);
    const updated = revokeCase(c.id, { moderatorId: interaction.user.id, reason });
    if (updated) {
      revokedCases.push(updated);
      await updateCaseLogMessage(interaction.guild, updated, { clientId: client.user?.id ?? '' });
    }
  }

  if (!revokedCases.length) {
    await sendModLog(
      interaction.guild,
      buildAuditEmbed({
        title: 'User Unbanned (Out-of-Band Ban)',
        description: `<@${userId}> (\`${userId}\`) was unbanned by <@${interaction.user.id}>.\n**Reason:** ${reason}`,
        color: COLORS.unban,
      }),
    );
  }

  const extraLines = revokedCases.length
    ? [quoteLine('Updated Record', revokedCases.map((c) => `#${c.case_number} → \`Revoked\``).join(', '))]
    : [quoteLine('Updated Record', 'Guild ban removed (no active DB ban case found)')];
  await interaction.editReply(withVisibility(
    buildActionPayload({ action: 'unban', target: existing.user, reason, guildName: interaction.guild.name, extraLines }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
