import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { countActiveByType, getActiveCases, getCaseByNumber, revokeCase } from '../db.js';
import { updateCaseLogMessage } from '../services/log.js';
import { buildActionPayload, errorPayload, quoteLine, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureModerator } from '../utils/permissions.js';
import { visibilityFlags } from '../utils/visibility.js';

export const data = new SlashCommandBuilder()
  .setName('unwarn')
  .setDescription('Revoke an active warning in place with a specific reason')
  .addUserOption((o) => o.setName('user').setDescription('User whose warning will be revoked').setRequired(true))
  .addStringOption((o) =>
    o.setName('reason').setDescription('Specific reason for revoking this warning').setRequired(true).setMinLength(1).setMaxLength(500),
  )
  .addIntegerOption((o) =>
    o.setName('caseid').setDescription('Specific warning case number (defaults to the latest active warning)').setMinValue(1),
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageMessages, 'Manage Messages'))) {
    return;
  }

  const user = interaction.options.getUser('user', true);
  const member = interaction.options.getMember('user') ?? await interaction.guild.members.fetch(user.id).catch(() => null);
  if (member && !(await canModerateMember(interaction, member))) return;

  const reason = interaction.options.getString('reason', true).trim();
  if (!reason) {
    await interaction.editReply(withVisibility(errorPayload('A specific revoke reason is required.'), extraFlags));
    return;
  }

  const caseNumber = interaction.options.getInteger('caseid');
  const targetCase = caseNumber !== null
    ? getCaseByNumber(interaction.guildId, caseNumber)
    : getActiveCases(interaction.guildId, user.id, 'warn')[0] ?? null;

  if (!targetCase || targetCase.hidden) {
    await interaction.editReply(withVisibility(
      errorPayload(caseNumber !== null ? `Warning Case #${caseNumber} was not found.` : `<@${user.id}> has no active warnings to revoke.`),
      extraFlags,
    ));
    return;
  }
  if (targetCase.user_id !== user.id) {
    await interaction.editReply(withVisibility(
      errorPayload(`Case #${targetCase.case_number} belongs to <@${targetCase.user_id}>, not <@${user.id}>.`),
      extraFlags,
    ));
    return;
  }
  if (targetCase.type !== 'warn') {
    await interaction.editReply(withVisibility(
      errorPayload(`Case #${targetCase.case_number} is \`${targetCase.type}\`, not a warning.`),
      extraFlags,
    ));
    return;
  }
  if (targetCase.status !== 'active') {
    await interaction.editReply(withVisibility(
      errorPayload(`Warning Case #${targetCase.case_number} is already \`${targetCase.status}\`.`),
      extraFlags,
    ));
    return;
  }

  const updated = revokeCase(targetCase.id, { moderatorId: interaction.user.id, reason });
  if (!updated) {
    await interaction.editReply(withVisibility(errorPayload('Could not revoke warning record.'), extraFlags));
    return;
  }

  await updateCaseLogMessage(interaction.guild, updated, { clientId: client.user?.id ?? '' });
  const remaining = countActiveByType(interaction.guildId, user.id, 'warn');

  await interaction.editReply(withVisibility(
    buildActionPayload({
      action: 'unwarn',
      target: user,
      reason,
      guildName: interaction.guild.name,
      extraLines: [
        quoteLine('Updated Record', `Case #${updated.case_number} → \`Revoked\``),
        quoteLine('Active warnings', remaining),
      ],
    }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
