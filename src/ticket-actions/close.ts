import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { canManageTicket, closeTicket, getTicketForChannel } from '../services/tickets.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  const ticket = getTicketForChannel(interaction.guildId, interaction.channelId);
  if (!ticket) {
    return interaction.reply(withVisibility(errorPayload('This channel is not an open ticket.'), extraFlags) as Parameters<typeof interaction.reply>[0]);
  }
  if (!canManageTicket(ticket, interaction.member)) {
    return interaction.reply(withVisibility(
      errorPayload('Only the ticket owner or staff can close this ticket.'),
      extraFlags,
    ) as Parameters<typeof interaction.reply>[0]);
  }

  await interaction.deferReply({ flags: extraFlags });
  const result = await closeTicket(
    interaction.guild,
    ticket,
    interaction.member,
    interaction.options.getString('reason'),
    client,
  );
  if (result?.error) {
    return interaction.editReply(withVisibility(errorPayload(result.error), extraFlags));
  }
  return interaction.editReply(withVisibility(
    successPayload(
      `Ticket closed${interaction.options.getString('reason') ? ' with a note' : ''}. The channel has been deleted — the transcript went to the ticket log.`,
      'Ticket closed',
    ),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
