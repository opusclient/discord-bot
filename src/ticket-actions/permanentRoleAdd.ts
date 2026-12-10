import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { getGuildConfig } from '../config.js';
import { addTicketStaffRole, ticketStaffRoleIds, logTicketActivity } from '../services/tickets.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';
import { ensureBotController, roleAssignabilityError } from '../utils/permissions.js';

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureBotController(interaction))) return;

  const role = interaction.options.getRole('role', true);

  const roleError = roleAssignabilityError(interaction.guild, role);
  if (roleError) return interaction.editReply(withVisibility(errorPayload(roleError), extraFlags));

  const result = await addTicketStaffRole(
    interaction.guild,
    role,
    `Ticket staff role added by ${interaction.user.tag}`,
  ).catch((err) => {
    console.error('[ticket:permanent-add] Failed:', err.message);
    return { error: `Could not update the ticket staff roles: ${err.message}` };
  });
  if (result?.error) return interaction.editReply(withVisibility(errorPayload(result.error), extraFlags));

  if (!('stats' in result) || !result.stats) {
    return interaction.editReply(withVisibility(errorPayload('Ticket staff update did not return results.'), extraFlags));
  }
  const staff = ticketStaffRoleIds(interaction.guildId);
  const modRoleId = getGuildConfig(interaction.guildId).modRoleId;
  const lines = [
    `<@&${role.id}> can now view and manage every **open and future** ticket.`,
    `**Staff roles:** ${staff.map((id) => `<@&${id}>`).join(', ') || '(none)'}` +
      (modRoleId ? ` + <@&${modRoleId}> (mod)` : ''),
    result.stats.ok
      ? `**Open tickets:** Re-applied to **${result.stats.ok}** ticket(s)${result.stats.failed ? `, **${result.stats.failed}** failed` : ''}`
      : '**Open tickets:** None to update — new tickets receive access on creation.',
    'Remove permanent access with `/ticket remove role:@Role scope:All tickets`.',
  ];

  await logTicketActivity(interaction.guild, null, 'Staff Access Granted', interaction.user.id, '<@&' + role.id + '>');
  await interaction.editReply(withVisibility(
    successPayload(lines.join('\n'), 'Ticket staff updated'),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
