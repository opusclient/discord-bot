import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { removeTicketStaffRole, ticketStaffRoleIds, logTicketActivity } from '../services/tickets.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';
import { ensureBotController, roleAssignabilityError } from '../utils/permissions.js';

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureBotController(interaction))) return;

  const role = interaction.options.getRole('role', true);

  const roleError = roleAssignabilityError(interaction.guild, role);
  if (roleError) return interaction.editReply(withVisibility(errorPayload(roleError), extraFlags));

  const result = await removeTicketStaffRole(
    interaction.guild,
    role,
    `Ticket staff role removed by ${interaction.user.tag}`,
  ).catch((err) => {
    console.error('[ticket:permanent-remove] Failed:', err.message);
    return { error: `Could not update the ticket staff roles: ${err.message}` };
  });
  if (result?.error) return interaction.editReply(withVisibility(errorPayload(result.error), extraFlags));

  if (!('revoked' in result)) {
    return interaction.editReply(withVisibility(errorPayload('Ticket staff update did not return results.'), extraFlags));
  }
  const remaining = ticketStaffRoleIds(interaction.guildId);
  const lines = [];
  if (result.revoked) {
    lines.push(`<@&${role.id}> no longer manages tickets.`);
    lines.push(
      result.ok
        ? `**Open tickets:** Revoked on **${result.ok}** ticket(s)${result.failed ? `, ${result.failed} failed` : ''}`
        : '**Open tickets:** None needed an update.',
    );
  } else {
    lines.push(`<@&${role.id}> was removed from the extensible list, but still manages tickets via the legacy staff or mod role.`);
  }
  lines.push(
    remaining.length
      ? `**Extensible staff:** ${remaining.map((id) => `<@&${id}>`).join(', ')}`
      : '**Extensible staff:** Empty',
  );

  await logTicketActivity(interaction.guild, null, 'Staff Access Revoked', interaction.user.id, '<@&' + role.id + '>');
  await interaction.editReply(withVisibility(
    successPayload(lines.join('\n'), 'Ticket staff updated'),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
