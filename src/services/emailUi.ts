import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
} from 'discord.js';
import type { Client, GuildMember, Interaction, InteractionEditReplyOptions } from 'discord.js';
import { COLORS } from '../constants.js';
import { config } from '../config.js';
import { getEmailAccountByUser, listPendingEmailAccounts } from '../db.js';
import type { CloudflareEmailRuleRecord, EmailAccountRecord, EmailLifecycleStatus } from '../db.js';
import { buildV2Payload, errorPayload, infoPayload, quoteLine, ts, withVisibility } from '../utils/embeds.js';
import type { V2Payload } from '../utils/embeds.js';
import {
  claimMemberEmail,
  changeMemberDestination,
  emailDomain,
  isCloudflareEmailReady,
  isEligibleTeamMember,
  maskEmailAddress,
  syncAllPendingEmailVerifications,
  reconcileReviewSuspendedEmails,
  syncCloudflareEmailRecords,
  verifyMemberEmail,
} from './emailService.js';

export type EmailDirectoryEntry =
  | { kind: 'account'; account: EmailAccountRecord }
  | { kind: 'cloudflare'; rule: CloudflareEmailRuleRecord };

type EphemeralEditableInteraction = {
  editReply: (payload: InteractionEditReplyOptions) => Promise<unknown>;
};

type PendingCardWatcher = {
  interaction: EphemeralEditableInteraction;
  guildId: string;
  userId: string;
  mode: 'status' | 'verify';
  expiresAt: number;
};

const POLL_INTERVAL_MS = 15_000;
const FULL_SYNC_INTERVAL_MS = 60_000;
const INTERACTION_TOKEN_TTL_MS = 14 * 60 * 1000;
const pendingCardWatchers = new Map<string, PendingCardWatcher>();
let pollTimer: NodeJS.Timeout | null = null;
let pollingInFlight = false;
let lastFullSyncAt = 0;

export function trackPendingEmailCard({
  interaction,
  guildId,
  userId,
  mode,
}: {
  interaction: EphemeralEditableInteraction;
  guildId: string;
  userId: string;
  mode: 'status' | 'verify';
}): void {
  pendingCardWatchers.set(`${guildId}:${userId}`, {
    interaction,
    guildId,
    userId,
    mode,
    expiresAt: Date.now() + INTERACTION_TOKEN_TTL_MS,
  });
}

export function clearPendingEmailCard(guildId: string, userId: string): void {
  pendingCardWatchers.delete(`${guildId}:${userId}`);
}

export const EMAIL_CLAIM_MODAL_ID = 'email:claim_modal';
export const EMAIL_CHANGE_MODAL_ID = 'email:change_modal';
export const EMAIL_INPUT_ID = 'email_destination_input';
export const EMAIL_VERIFY_BTN_PREFIX = 'email:verify:';
export const EMAIL_LIST_PAGE_SIZE = 6;

const STATUS_LABELS: Record<EmailLifecycleStatus, string> = {
  UNCLAIMED: '`UNCLAIMED` · Assigned, awaiting `/email claim`',
  PENDING_VERIFICATION: '`PENDING_VERIFICATION` · Awaiting Cloudflare verification',
  ACTIVE: '`ACTIVE` · Forwarding live',
  SUSPENDED: '`SUSPENDED` · Routing temporarily disabled',
};

export function emailVerifyButtonId(userId: string): string {
  return `${EMAIL_VERIFY_BTN_PREFIX}${userId}`;
}

export function buildVerifyActionRow(userId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(emailVerifyButtonId(userId))
      .setLabel('Verify Now')
      .setStyle(ButtonStyle.Primary),
  );
}

export function buildDestinationModal(mode: 'claim' | 'change', assignedEmail: string): ModalBuilder {
  const isClaim = mode === 'claim';
  return new ModalBuilder()
    .setCustomId(isClaim ? EMAIL_CLAIM_MODAL_ID : EMAIL_CHANGE_MODAL_ID)
    .setTitle(isClaim ? 'Claim Opus Client Email' : 'Change Forwarding Email')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId(EMAIL_INPUT_ID)
          .setLabel(
            isClaim
              ? `Personal inbox to receive ${assignedEmail}`.slice(0, 45)
              : 'New personal forwarding email address',
          )
          .setPlaceholder('name@gmail.com')
          .setStyle(TextInputStyle.Short)
          .setMinLength(5)
          .setMaxLength(254)
          .setRequired(true),
      ),
    );
}

export function buildEmailStatusPayload(
  account: EmailAccountRecord,
  member: GuildMember,
  { autoVerified = false }: { autoVerified?: boolean } = {},
): V2Payload {
  const lines = [
    quoteLine('Opus Email', `\`${account.email}\``),
    quoteLine('Lifecycle', STATUS_LABELS[account.status] ?? `\`${account.status}\``),
    quoteLine(
      'Forwarding To',
      account.destination_email ? `\`${account.destination_email}\`` : '_Not claimed yet — run `/email claim`_',
    ),
    account.pending_destination_email
      ? quoteLine('Pending Change', `\`${account.pending_destination_email}\` (awaiting \`/email verify\`)`)
      : null,
    account.status === 'SUSPENDED' && account.suspended_reason
      ? quoteLine('Suspension Note', escapeMarkdown(account.suspended_reason))
      : null,
  ].filter(Boolean) as string[];

  const timeline = [
    quoteLine('Assigned', `${ts(account.assigned_at, 'R')} by <@${account.assigned_by}>`),
    account.claimed_at ? quoteLine('Claimed', ts(account.claimed_at, 'R')) : null,
    account.verified_at ? quoteLine('Verified', ts(account.verified_at, 'R')) : null,
    account.activated_at ? quoteLine('Activated', ts(account.activated_at, 'R')) : null,
  ].filter(Boolean) as string[];

  const accent =
    account.status === 'ACTIVE'
      ? COLORS.success
      : account.status === 'SUSPENDED'
        ? COLORS.error
        : account.status === 'PENDING_VERIFICATION'
          ? COLORS.warn
          : COLORS.info;

  const payload = buildV2Payload({
    color: accent,
    eyebrow: 'OPUS CLIENT  ·  EMAIL MANAGEMENT',
    title: 'Personal Email Status',
    subtitle: autoVerified
      ? `Verified automatically via Cloudflare — forwarding is now live for \`${account.email}\`.`
      : `Private view for <@${account.user_id}>. Keep your forwarding address confidential.`,
    thumbnailUrl: member.user.displayAvatarURL({ extension: 'png', size: 128 }),
    blocks: [lines.join('\n'), timeline.join('\n')],
    footer: `Cloudflare Email Routing  ·  @${emailDomain()}`,
  });

  if (
    account.status === 'PENDING_VERIFICATION' ||
    (account.status === 'ACTIVE' && Boolean(account.pending_destination_email))
  ) {
    payload.components[0].addActionRowComponents(buildVerifyActionRow(account.user_id));
  }
  return payload;
}

export function buildEmailVerifyResultPayload({
  state,
  account,
  checkedEmail,
  autoVerified = false,
}: {
  state: 'verified_activated' | 'verified_changed' | 'pending' | 'already_active';
  account: EmailAccountRecord;
  checkedEmail: string;
  autoVerified?: boolean;
}): V2Payload {
  if (state === 'pending') {
    const payload = buildV2Payload({
      color: COLORS.warn,
      eyebrow: 'OPUS CLIENT  ·  EMAIL VERIFICATION',
      title: 'Verification Still Pending',
      subtitle: 'Cloudflare has not confirmed ownership of your destination inbox yet.',
      blocks: [
        [
          quoteLine('Opus Email', `\`${account.email}\``),
          quoteLine('Pending Destination', `\`${checkedEmail}\``),
          quoteLine(
            'Current Routing',
            account.status === 'ACTIVE' && account.destination_email
              ? `Preserved on \`${account.destination_email}\` until verified`
              : 'Not active yet',
          ),
          quoteLine('Next Step', 'Open the verification email from Cloudflare, click verify, then press **Verify Now**.'),
        ].join('\n'),
      ],
      footer: `Cloudflare Email Routing  ·  @${emailDomain()}`,
    });
    payload.components[0].addActionRowComponents(buildVerifyActionRow(account.user_id));
    return payload;
  }

  if (state === 'already_active') {
    return infoPayload(
      'Email Routing Active',
      [
        quoteLine('Opus Email', `\`${account.email}\``),
        quoteLine('Forwarding To', `\`${checkedEmail}\``),
        quoteLine('Status', STATUS_LABELS.ACTIVE),
      ].join('\n'),
    );
  }

  const isChange = state === 'verified_changed';
  const subtitle = isChange
    ? autoVerified
      ? `Verified automatically via Cloudflare — forwarding for \`${account.email}\` now points to your new address.`
      : `Forwarding for \`${account.email}\` now points to your new verified address.`
    : autoVerified
      ? `Verified automatically via Cloudflare — routing is now live for \`${account.email}\`.`
      : `Cloudflare routing is now live for \`${account.email}\`.`;
  return buildV2Payload({
    color: COLORS.success,
    eyebrow: 'OPUS CLIENT  ·  EMAIL VERIFICATION',
    title: isChange ? 'Destination Updated & Active' : 'Email Routing Activated',
    subtitle,
    blocks: [
      [
        quoteLine('Opus Email', `\`${account.email}\``),
        quoteLine('Forwarding To', `\`${checkedEmail}\``),
        quoteLine('Status', STATUS_LABELS.ACTIVE),
      ].join('\n'),
    ],
    footer: `Cloudflare Email Routing  ·  ${ts(Date.now(), 'f')}`,
  });
}

export function buildEmailListPagePayload(
  entries: EmailDirectoryEntry[],
  page: number,
  totalPages: number,
  filterLabel: string,
): V2Payload {
  const slice = entries.slice(page * EMAIL_LIST_PAGE_SIZE, (page + 1) * EMAIL_LIST_PAGE_SIZE);
  const blocks = slice.map((entry, index) => {
    const position = page * EMAIL_LIST_PAGE_SIZE + index + 1;
    if (entry.kind === 'cloudflare') {
      const r = entry.rule;
      const stateLabel = r.enabled ? 'Enabled' : 'Disabled';
      const destText = r.destination_email
        ? `\`${maskEmailAddress(r.destination_email)}\``
        : `_${escapeMarkdown(r.action_type)}_`;
      const detailLines = [
        quoteLine('Source', 'Pre-existing Cloudflare rule (not linked to a Discord member)'),
        quoteLine('Destination', destText),
        quoteLine('Link', `\`/email assign user:@member alias:${r.email.split('@')[0]} adopt:Yes\``),
      ];
      return [`**${position}. \`${r.email}\`**  ·  \`CLOUDFLARE\` (${stateLabel})`, ...detailLines].join('\n');
    }

    const row = entry.account;
    const maskedDest = row.destination_email ? `\`${maskEmailAddress(row.destination_email)}\`` : '_Not claimed_';
    const detailLines = [
      quoteLine('Member', `<@${row.user_id}> (\`${row.user_id}\`)`),
      quoteLine('Destination', maskedDest),
      row.pending_destination_email
        ? quoteLine('Pending', `\`${maskEmailAddress(row.pending_destination_email)}\``)
        : null,
      row.status === 'SUSPENDED' && row.suspended_reason
        ? quoteLine('Reason', escapeMarkdown(row.suspended_reason))
        : null,
      quoteLine('Updated', ts(row.updated_at, 'R')),
    ].filter(Boolean) as string[];
    return [`**${position}. \`${row.email}\`**  ·  \`${row.status}\``, ...detailLines].join('\n');
  });

  const managedCount = entries.filter((e) => e.kind === 'account').length;
  const externalCount = entries.length - managedCount;
  const countSummary = externalCount
    ? `**${managedCount}** managed · **${externalCount}** Cloudflare unlinked`
    : `**${entries.length}** account(s)`;

  return buildV2Payload({
    color: COLORS.info,
    eyebrow: 'OPUS CLIENT  ·  EMAIL DIRECTORY',
    title: 'Team & Cloudflare Email Directory',
    subtitle: `Filter: **${filterLabel}**  ·  ${countSummary}${totalPages > 1 ? `  ·  Page **${page + 1}/${totalPages}**` : ''}`,
    blocks: blocks.length ? blocks : [quoteLine('Result', 'No email records match this filter.')],
    footer: `Synced with Cloudflare · Destinations masked for privacy  ·  @${emailDomain()}`,
  });
}

export async function handleEmailInteraction(interaction: Interaction<'cached'>): Promise<boolean> {
  if (typeof interaction.isModalSubmit === 'function' && interaction.isModalSubmit() && (interaction.customId === EMAIL_CLAIM_MODAL_ID || interaction.customId === EMAIL_CHANGE_MODAL_ID)) {
    const isClaim = interaction.customId === EMAIL_CLAIM_MODAL_ID;
    const rawEmail = interaction.fields.getTextInputValue(EMAIL_INPUT_ID).trim();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const member = interaction.member as GuildMember;
    if (isClaim) {
      const result = await claimMemberEmail({ guild: interaction.guild, member, rawPersonalEmail: rawEmail });
      if (!result.ok) {
        await interaction.editReply(withVisibility(errorPayload(result.error), MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0]);
        return true;
      }
      const payload = buildV2Payload({
        color: COLORS.warn,
        eyebrow: 'OPUS CLIENT  ·  EMAIL CLAIM',
        title: 'Verification Email Sent',
        subtitle: `Registered forwarding destination for \`${result.account.email}\`.`,
        blocks: [
          [
            quoteLine('Opus Email', `\`${result.account.email}\``),
            quoteLine('Personal Email', `\`${result.account.destination_email}\``),
            quoteLine('Status', STATUS_LABELS.PENDING_VERIFICATION),
            quoteLine(
              'Next Step',
              result.alreadyVerifiedInCloudflare
                ? 'This destination is already verified in Cloudflare — status will update automatically, or click **Verify Now**.'
                : 'Confirm the verification link Cloudflare sent to your inbox. Your status will update automatically within ~15 seconds (or click **Verify Now**).',
            ),
          ].join('\n'),
        ],
        footer: `Cloudflare Email Routing  ·  ${ts(Date.now(), 'f')}`,
      });
      payload.components[0].addActionRowComponents(buildVerifyActionRow(member.id));
      await interaction.editReply(withVisibility(payload, MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0]);
      trackPendingEmailCard({ interaction, guildId: interaction.guildId, userId: member.id, mode: 'verify' });
      return true;
    }

    const result = await changeMemberDestination({ guild: interaction.guild, member, rawNewEmail: rawEmail });
    if (!result.ok) {
      await interaction.editReply(withVisibility(errorPayload(result.error), MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0]);
      return true;
    }

    const payload = buildV2Payload({
      color: COLORS.warn,
      eyebrow: 'OPUS CLIENT  ·  DESTINATION CHANGE',
      title: 'New Destination Pending Verification',
      subtitle: result.preservedActive
        ? `Your existing forwarding for \`${result.account.email}\` stays active until the new address is verified.`
        : `Verify your replacement address to activate \`${result.account.email}\`.`,
      blocks: [
        [
          quoteLine('Opus Email', `\`${result.account.email}\``),
          quoteLine('Current Destination', result.account.destination_email ? `\`${result.account.destination_email}\`` : '_None_'),
          quoteLine('Pending Destination', `\`${result.account.pending_destination_email}\``),
          quoteLine(
            'Next Step',
            result.alreadyVerifiedInCloudflare
              ? 'Status will update automatically, or click **Verify Now** to switch immediately.'
              : 'Confirm the verification link sent to your new inbox. Routing updates automatically once confirmed (or click **Verify Now**).',
          ),
        ].join('\n'),
      ],
      footer: `Cloudflare Email Routing  ·  ${ts(Date.now(), 'f')}`,
    });
    payload.components[0].addActionRowComponents(buildVerifyActionRow(member.id));
    await interaction.editReply(withVisibility(payload, MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0]);
    trackPendingEmailCard({ interaction, guildId: interaction.guildId, userId: member.id, mode: 'verify' });
    return true;
  }

  if (typeof interaction.isButton === 'function' && interaction.isButton() && interaction.customId.startsWith(EMAIL_VERIFY_BTN_PREFIX)) {
    const ownerId = interaction.customId.slice(EMAIL_VERIFY_BTN_PREFIX.length);
    if (interaction.user.id !== ownerId) {
      await interaction
        .reply(withVisibility(errorPayload('Only the assigned owner can verify this email.'), MessageFlags.Ephemeral) as Parameters<typeof interaction.reply>[0])
        .catch(() => {});
      return true;
    }

    const supportsUpdate = typeof interaction.deferUpdate === 'function';
    if (supportsUpdate) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
    const result = await verifyMemberEmail({ guild: interaction.guild, member: interaction.member as GuildMember });
    const payload = result.ok ? buildEmailVerifyResultPayload(result) : errorPayload(result.error);
    if (supportsUpdate) {
      await interaction.editReply({
        components: payload.components,
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: payload.allowedMentions,
      } as Parameters<typeof interaction.editReply>[0]);
    } else {
      await interaction.editReply(withVisibility(payload, MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0]);
    }
    if (result.ok && result.state === 'pending') {
      trackPendingEmailCard({ interaction, guildId: interaction.guildId, userId: ownerId, mode: 'verify' });
    } else if (result.ok) {
      clearPendingEmailCard(interaction.guildId, ownerId);
    }
    return true;
  }

  return false;
}

export async function runEmailVerificationPoll(client: Client, { forceFullSync = false }: { forceFullSync?: boolean } = {}): Promise<number> {
  if (pollingInFlight) return 0;
  pollingInFlight = true;
  try {
    const now = Date.now();
    for (const [key, watcher] of pendingCardWatchers.entries()) {
      if (watcher.expiresAt <= now) pendingCardWatchers.delete(key);
    }

    const guild = client.guilds.cache.get(config.guildId);
    if (!guild || !isCloudflareEmailReady()) return 0;
    const hasPending = listPendingEmailAccounts(guild.id).length > 0;
    const dueFullSync = forceFullSync || now - lastFullSyncAt >= FULL_SYNC_INTERVAL_MS;
    if (!hasPending && !dueFullSync) return 0;

    let activated: Array<{ state: 'verified_activated' | 'verified_changed'; account: EmailAccountRecord; checkedEmail: string }> = [];
    if (dueFullSync) {
      await reconcileReviewSuspendedEmails(guild);
      const summary = await syncCloudflareEmailRecords(guild, { actorId: 'system' });
      lastFullSyncAt = Date.now();
      activated = summary?.autoActivated ?? [];
    } else {
      activated = await syncAllPendingEmailVerifications(guild, { actorId: 'system' });
    }

    for (const item of activated) {
      const key = `${guild.id}:${item.account.user_id}`;
      const watcher = pendingCardWatchers.get(key);
      pendingCardWatchers.delete(key);

      const member = await guild.members.fetch(item.account.user_id).catch(() => null);
      let updatedInPlace = false;

      if (watcher && watcher.expiresAt > Date.now()) {
        const payload =
          watcher.mode === 'status' && member
            ? buildEmailStatusPayload(item.account, member, { autoVerified: true })
            : buildEmailVerifyResultPayload({ ...item, autoVerified: true });
        await watcher.interaction
          .editReply({
            components: payload.components,
            flags: MessageFlags.IsComponentsV2,
            allowedMentions: payload.allowedMentions,
          } as InteractionEditReplyOptions)
          .then(() => {
            updatedInPlace = true;
          })
          .catch(() => {});
      }

      if (!updatedInPlace && member) {
        const dmPayload = buildEmailVerifyResultPayload({ ...item, autoVerified: true });
        await member.user.send(dmPayload as Parameters<typeof member.user.send>[0]).catch(() => {});
      }
    }

    return activated.length;
  } finally {
    pollingInFlight = false;
  }
}

export function startEmailVerificationPoller(client: Client, intervalMs: number = POLL_INTERVAL_MS): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void runEmailVerificationPoll(client).catch((error) => {
      console.warn('[email] Verification poller tick failed:', error instanceof Error ? error.message : String(error));
    });
  }, intervalMs);
  pollTimer.unref?.();
}

export function stopEmailVerificationPoller(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  pendingCardWatchers.clear();
  lastFullSyncAt = 0;
}

export function validateModalPreconditions(
  mode: 'claim' | 'change',
  guildId: string,
  member: GuildMember,
  guild: { ownerId: string },
): { ok: true; assignedEmail: string } | { ok: false; error: string } {
  if (!isEligibleTeamMember(member, guild)) {
    return { ok: false, error: 'Only Staff Team and Development Team members can manage a personal Opus Client email.' };
  }
  if (!isCloudflareEmailReady()) {
    return {
      ok: false,
      error: 'Cloudflare Email Routing credentials are not fully configured on this bot yet.',
    };
  }
  const account = getEmailAccountByUser(guildId, member.id);
  if (!account) {
    return { ok: false, error: 'No `@opusclient.com` email has been assigned to your account yet.' };
  }
  if (account.status === 'SUSPENDED') {
    return { ok: false, error: 'Your email assignment is currently `SUSPENDED` and cannot be modified.' };
  }
  if (mode === 'claim' && account.status !== 'UNCLAIMED') {
    return {
      ok: false,
      error: `Your email (\`${account.email}\`) is already \`${account.status}\`. Use \`/email verify\` or \`/email change\`.`,
    };
  }
  if (mode === 'change' && account.status === 'UNCLAIMED') {
    return { ok: false, error: 'Claim your email first using `/email claim` before changing the destination.' };
  }
  return { ok: true, assignedEmail: account.email };
}
