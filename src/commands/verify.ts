import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';
import { verifyMember, sweepVerifyPings } from '../services/verify.js';
import { sendSelfRolePing } from '../services/selfroles.js';

export const data = new SlashCommandBuilder()
  .setName('verify')
  .setDescription('Verify your membership to access Opus Client channels');

export async function execute(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await verifyMember(interaction);
  if ('error' in result && result.error) {
    return interaction.editReply(withVisibility(errorPayload(result.error), MessageFlags.Ephemeral));
  }
  if ('verified' in result && result.verified && result.member) {
    await sendSelfRolePing(result.member).catch(error =>
      console.error('[verify] Could not send self-role reminder:', error.message)
    );
    await sweepVerifyPings(result.member).catch(error =>
      console.error('[verify] Could not clear previous verification mentions:', error.message)
    );
  }
  const payload = ('already' in result && result.already)
    ? successPayload('You are already verified — nothing to do.', 'Already verified')
    : successPayload('Your verification is complete.', 'Verified');
  return interaction.editReply(withVisibility(payload, MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0]);
}
