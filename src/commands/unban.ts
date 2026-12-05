import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { createCase, getActiveCases, setActiveCasesStatus } from '../db.js';
import { logCase } from '../services/log.js';
import { cancelCaseTimer } from '../services/scheduler.js';
import { buildActionPayload, errorPayload, withVisibility } from '../utils/embeds.js';
import { ensureBotPermissions, ensureModerator } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('unban')
  .setDescription('Remove a ban by user ID')
  .addStringOption((o) => o.setName('user_id').setDescription('The banned user ID').setRequired(true))
  .addStringOption((o) => o.setName('reason').setDescription('Reason for the unban'));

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

  const reason = interaction.options.getString('reason');
  for (const c of getActiveCases(interaction.guildId, userId, 'ban')) cancelCaseTimer(c.id);
  setActiveCasesStatus(interaction.guildId, userId, 'ban', 'removed');

  try {
    await interaction.guild.bans.remove(
      userId,
      `Unban by ${interaction.user.tag}${reason ? `: ${reason}` : ''}`.slice(0, 512),
    );
  } catch (err) {
    await interaction.editReply(withVisibility(errorPayload(`Could not unban: ${(err instanceof Error ? err.message : String(err))}`), extraFlags));
    return;
  }

  const caseRow = createCase({
    guildId: interaction.guildId,
    userId,
    moderatorId: interaction.user.id,
    type: 'unban',
    reason,
  });
  await logCase(interaction.guild, caseRow, { clientId: client.user?.id ?? '' });
  await interaction.editReply(withVisibility(
    buildActionPayload({ action: 'unban', target: existing.user, reason, guildName: interaction.guild.name }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
