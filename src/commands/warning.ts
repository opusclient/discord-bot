import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { countActiveByType, createCase } from '../db.js';
import { applyWarnEscalation } from '../services/escalation.js';
import { logCase } from '../services/log.js';
import { sendPunishmentDm } from '../services/notify.js';
import { buildActionPayload, quoteLine, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureModerator } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('warning')
  .setDescription('Warn a user')
  .addUserOption((o) => o.setName('user').setDescription('The user to warn').setRequired(true))
  .addStringOption((o) => o.setName('reason').setDescription('Reason for the warning').setRequired(true).setMaxLength(500));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageMessages, 'Manage Messages'))) {
    return;
  }

  const user = interaction.options.getUser('user', true);
  const member = interaction.options.getMember('user') ?? await interaction.guild.members.fetch(user.id).catch(() => null);
  if (member && !(await canModerateMember(interaction, member))) return;
  const reason = interaction.options.getString('reason');
  const guild = interaction.guild;

  const caseRow = createCase({
    guildId: guild.id,
    userId: user.id,
    moderatorId: interaction.user.id,
    type: 'warn',
    reason,
  });
  await logCase(guild, caseRow, { clientId: client.user?.id ?? '' });
  await sendPunishmentDm(user, { guild, caseRow, clientId: client.user?.id ?? '' });

  const activeWarns = countActiveByType(guild.id, user.id, 'warn');
  const extraLines = [quoteLine('Active warnings', activeWarns)];

  try {
    const escalated = await applyWarnEscalation(guild, user.id, client);
    if (escalated) {
      extraLines.push(
        quoteLine('Automatic mute', `Reached ${escalated.threshold} warning(s) — mute applied (Case #${escalated.caseRow.case_number}).`),
      );
    }
  } catch (err) {
    console.error('[warn] Escalation failed:', err);
  }

  await interaction.editReply(withVisibility(
    buildActionPayload({
      action: 'warn',
      target: user,
      reason,
      guildName: guild.name,
      extraLines,
    }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
