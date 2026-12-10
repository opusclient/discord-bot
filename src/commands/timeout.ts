import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { MAX_TIMEOUT_MS } from '../constants.js';
import { getActiveCases, setCaseStatus } from '../db.js';
import { applyTimeout, isMemberTimedOut, removeTimeout } from '../services/mutes.js';
import { formatDuration, parseDuration } from '../utils/duration.js';
import { buildActionPayload, errorPayload, quoteLine, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureBotPermissions, ensureModerator } from '../utils/permissions.js';
import { visibilityFlags } from '../utils/visibility.js';

const REMOVE_KEYWORDS = /^(off|clear|remove|untimeout|none|0)$/i;

export const data = new SlashCommandBuilder()
  .setName('timeout')
  .setDescription('Apply or remove a native Discord timeout (max 28 days)')
  .addUserOption((o) => o.setName('user').setDescription('The member to timeout').setRequired(true))
  .addStringOption((o) =>
    o
      .setName('duration')
      .setDescription('Duration: 60s, 10m, 2h, 7d (max 28d) or "off" to remove')
      .setRequired(true),
  )
  .addStringOption((o) =>
    o.setName('reason').setDescription('Reason for the timeout').setMaxLength(500),
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ModerateMembers, 'Moderate Members'))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ModerateMembers, 'Moderate Members'))) return;

  const user = interaction.options.getUser('user', true);
  const member =
    interaction.options.getMember('user') ??
    (await interaction.guild.members.fetch(user.id).catch(() => null));
  if (member && !(await canModerateMember(interaction, member))) return;

  const rawDuration = interaction.options.getString('duration', true).trim();
  const reason = interaction.options.getString('reason')?.trim() || null;

  if (REMOVE_KEYWORDS.test(rawDuration)) {
    try {
      const result = await removeTimeout(interaction.guild, {
        userId: user.id,
        member,
        moderatorId: interaction.user.id,
        reason,
        clientId: client.user?.id ?? '',
      });
      if (!result) {
        await interaction.editReply(
          withVisibility(errorPayload(`<@${user.id}> is not currently timed out.`), extraFlags),
        );
        return;
      }
      const extraLines = result.revokedCases.length
        ? [quoteLine('Updated Record', result.revokedCases.map((c) => `#${c.case_number} → \`Revoked\``).join(', '))]
        : [quoteLine('Updated Record', 'Native timeout removed (no active timeout case found)')];
      await interaction.editReply(
        withVisibility(
          buildActionPayload({
            action: 'untimeout',
            target: user,
            reason: reason || 'Timeout removed by staff',
            guildName: interaction.guild.name,
            extraLines,
          }),
          extraFlags,
        ) as Parameters<typeof interaction.editReply>[0],
      );
    } catch (err) {
      console.error('[timeout:remove]', err);
      await interaction.editReply(
        withVisibility(
          errorPayload(`Could not remove timeout: ${err instanceof Error ? err.message : String(err)}`),
          extraFlags,
        ),
      );
    }
    return;
  }

  if (!member) {
    await interaction.editReply(withVisibility(errorPayload('That user is not in this server.'), extraFlags));
    return;
  }
  if (member.permissions?.has?.(PermissionsBitField.Flags.Administrator)) {
    await interaction.editReply(withVisibility(errorPayload('Cannot timeout an administrator.'), extraFlags));
    return;
  }

  let durationMs: number | null;
  try {
    durationMs = parseDuration(rawDuration);
  } catch (err) {
    await interaction.editReply(
      withVisibility(errorPayload(err instanceof Error ? err.message : String(err)), extraFlags),
    );
    return;
  }

  if (!durationMs) {
    await interaction.editReply(
      withVisibility(
        errorPayload('Discord timeouts cannot be permanent (max 28 days). Use `/mute` for longer or permanent mutes.'),
        extraFlags,
      ),
    );
    return;
  }
  if (durationMs > MAX_TIMEOUT_MS) {
    await interaction.editReply(
      withVisibility(
        errorPayload(
          'Maximum Discord timeout duration is 28 days. Use `/mute` for longer restrictions.',
        ),
        extraFlags,
      ),
    );
    return;
  }

  const now = Date.now();
  const activeTimeouts = getActiveCases(interaction.guildId, member.id, 'timeout').filter((c) => {
    if (!c.expires_at || c.expires_at > now) return true;
    setCaseStatus(c.id, 'expired');
    return false;
  });
  if (activeTimeouts.length || isMemberTimedOut(member)) {
    const ref = activeTimeouts[0]
      ? ` (Case #${activeTimeouts[0].case_number})`
      : '';
    await interaction.editReply(
      withVisibility(
        errorPayload(`<@${member.id}> is already timed out${ref}. Use \`/timeout duration:off\` first.`),
        extraFlags,
      ),
    );
    return;
  }

  try {
    await applyTimeout(interaction.guild, member, {
      moderatorId: interaction.user.id,
      reason,
      durationMs,
      clientId: client.user?.id ?? '',
    });
    await interaction.editReply(
      withVisibility(
        buildActionPayload({
          action: 'timeout',
          target: member.user,
          durationMs,
          reason,
          guildName: interaction.guild.name,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
  } catch (err) {
    console.error('[timeout]', err);
    await interaction.editReply(
      withVisibility(errorPayload(`Could not timeout: ${err instanceof Error ? err.message : String(err)}`), extraFlags),
    );
  }
}
