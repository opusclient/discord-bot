import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { getTicketForChannel, isTicketStaff, renameTicket } from '../services/tickets.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  const ticket = getTicketForChannel(interaction.guildId, interaction.channelId);
  if (!ticket) {
    return interaction.reply(withVisibility(errorPayload('This channel is not an open ticket.'), extraFlags) as Parameters<typeof interaction.reply>[0]);
  }
  if (!isTicketStaff(interaction.member, ticket)) {
    return interaction.reply(withVisibility(
      errorPayload('Only ticket staff can rename this ticket.'),
      extraFlags,
    ) as Parameters<typeof interaction.reply>[0]);
  }

  const name = interaction.options.getString('name', true).trim();
  const result = await renameTicket(interaction.guild, ticket, name, interaction.member);
  const payload = result?.error ? errorPayload(result.error) : successPayload('Ticket renamed.', 'Ticket updated');

  return interaction.reply(withVisibility(payload, extraFlags) as Parameters<typeof interaction.reply>[0]);
}
