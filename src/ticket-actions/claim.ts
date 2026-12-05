import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { claimTicket, getTicketForChannel } from '../services/tickets.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client, action: 'toggle' | 'claim' | 'unclaim' = 'toggle') {
  const extraFlags = visibilityFlags(interaction);
  const ticket = getTicketForChannel(interaction.guildId, interaction.channelId);
  if (!ticket) {
    await interaction.reply(withVisibility(errorPayload('This channel is not an open ticket.'), extraFlags) as Parameters<typeof interaction.reply>[0]);
    return;
  }
  await interaction.deferReply({ flags: extraFlags });
  const result = await claimTicket(interaction.guild, ticket, interaction.member, client, action);
  const payload = result.error
    ? errorPayload(result.error)
    : successPayload(result.claimed ? 'You claimed this ticket.' : 'You unclaimed this ticket.', result.claimed ? 'Ticket claimed' : 'Ticket unclaimed');
  await interaction.editReply(withVisibility(payload, extraFlags) as Parameters<typeof interaction.editReply>[0]);
}
