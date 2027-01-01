import { MessageFlags, SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import type { ChatInputCommandInteraction, GuildMember } from 'discord.js';
import { COLORS } from '../constants.js';
import { getEmailAccountByUser, listEmailAccounts } from '../db.js';
import type { EmailLifecycleStatus } from '../db.js';
import {
  assignMemberEmail,
  emailDomain,
  isEligibleTeamMember,
  isEmailManager,
  maskEmailAddress,
  renameMemberEmail,
  revokeMemberEmail,
  suspendMemberEmail,
  syncCloudflareEmailRecords,
  syncPendingEmailVerification,
  listSyncedUnlinkedCloudflareRules,
  unsuspendMemberEmail,
  verifyMemberEmail,
} from '../services/emailService.js';
import {
  EMAIL_LIST_PAGE_SIZE,
  buildDestinationModal,
  buildEmailListPagePayload,
  buildEmailStatusPayload,
  buildEmailVerifyResultPayload,
  clearPendingEmailCard,
  trackPendingEmailCard,
  validateModalPreconditions,
} from '../services/emailUi.js';
import type { EmailDirectoryEntry } from '../services/emailUi.js';
import { buildV2Payload, errorPayload, infoPayload, quoteLine, ts, withVisibility } from '../utils/embeds.js';
import { paginateInteraction } from '../utils/paginate.js';
import { visibilityFlags } from '../utils/visibility.js';

const LIST_STATUS_CHOICES: Array<{ name: string; value: EmailLifecycleStatus | 'CLOUDFLARE_UNLINKED' }> = [
  { name: 'UNCLAIMED', value: 'UNCLAIMED' },
  { name: 'PENDING_VERIFICATION', value: 'PENDING_VERIFICATION' },
  { name: 'ACTIVE', value: 'ACTIVE' },
  { name: 'SUSPENDED', value: 'SUSPENDED' },
  { name: 'CLOUDFLARE_UNLINKED', value: 'CLOUDFLARE_UNLINKED' },
];

export const data = new SlashCommandBuilder()
  .setName('email')
  .setDescription('Provision, claim, verify, and manage @opusclient.com team emails')
  .addSubcommand((s) =>
    s
      .setName('assign')
      .setDescription('Assign an @opusclient.com email address to a Staff or Development member')
      .addUserOption((o) => o.setName('user').setDescription('Staff or Development member').setRequired(true))
      .addStringOption((o) => o.setName('alias').setDescription('Email alias (before @opusclient.com)').setRequired(true).setMaxLength(64))
      .addBooleanOption((o) => o.setName('adopt').setDescription('Bind an existing Cloudflare routing rule for this alias (default: No)'))
      .addStringOption((o) => o.setName('reason').setDescription('Optional note for the audit log').setMaxLength(300)),
  )
  .addSubcommand((s) =>
    s
      .setName('revoke')
      .setDescription('Permanently revoke and delete a member email rule and record')
      .addUserOption((o) => o.setName('user').setDescription('Target member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Reason for revocation').setMaxLength(300)),
  )
  .addSubcommand((s) =>
    s
      .setName('rename')
      .setDescription('Change a member @opusclient.com address (removes old email rule; rare operation)')
      .addUserOption((o) => o.setName('user').setDescription('Target member').setRequired(true))
      .addStringOption((o) => o.setName('alias').setDescription('New alias (before @opusclient.com)').setRequired(true).setMaxLength(64))
      .addStringOption((o) => o.setName('reason').setDescription('Justification required for email rename').setRequired(true).setMaxLength(300)),
  )
  .addSubcommand((s) =>
    s
      .setName('suspend')
      .setDescription('Temporarily disable forwarding while investigating a member')
      .addUserOption((o) => o.setName('user').setDescription('Target member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Investigation or suspension reason').setRequired(true).setMaxLength(300)),
  )
  .addSubcommand((s) =>
    s
      .setName('unsuspend')
      .setDescription('Re-enable a temporarily suspended team email')
      .addUserOption((o) => o.setName('user').setDescription('Target member').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('Optional note for lifting suspension').setMaxLength(300)),
  )
  .addSubcommand((s) =>
    s
      .setName('list')
      .setDescription('List provisioned team email accounts and synced Cloudflare rules')
      .addStringOption((o) =>
        o
          .setName('status')
          .setDescription('Filter by lifecycle state or unlinked Cloudflare rules')
          .addChoices(...LIST_STATUS_CHOICES),
      ),
  )
  .addSubcommand((s) => s.setName('sync').setDescription('Synchronize database records bidirectionally with Cloudflare Email Routing'))
  .addSubcommand((s) => s.setName('claim').setDescription('Claim your assigned @opusclient.com email with a personal inbox'))
  .addSubcommand((s) => s.setName('verify').setDescription('Check Cloudflare verification status and activate forwarding'))
  .addSubcommand((s) => s.setName('status').setDescription('View your personal @opusclient.com email status privately'))
  .addSubcommand((s) => s.setName('change').setDescription('Change the personal email address receiving your forwarded mail'));

async function handlePersonalSubcommand(interaction: ChatInputCommandInteraction<'cached'>, sub: string): Promise<void> {
  const member = interaction.member as GuildMember;

  if (sub === 'claim' || sub === 'change') {
    const check = validateModalPreconditions(sub, interaction.guildId, member, interaction.guild);
    if (!check.ok) {
      await interaction.reply(withVisibility(errorPayload(check.error), MessageFlags.Ephemeral) as Parameters<typeof interaction.reply>[0]);
      return;
    }
    await interaction.showModal(buildDestinationModal(sub, check.assignedEmail));
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (!isEligibleTeamMember(member, interaction.guild)) {
    await interaction.editReply(
      withVisibility(
        errorPayload('Only Staff Team and Development Team members can manage a personal Opus Client email.'),
        MessageFlags.Ephemeral,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  if (sub === 'status') {
    let account = getEmailAccountByUser(interaction.guildId, member.id);
    if (!account) {
      await syncCloudflareEmailRecords(interaction.guild, { actorId: 'system' }).catch(() => null);
      account = getEmailAccountByUser(interaction.guildId, member.id);
    }
    if (!account) {
      await interaction.editReply(
        withVisibility(
          infoPayload(
            'No Team Email Assigned',
            'You do not have an `@opusclient.com` address assigned yet. Contact Founder, Community Manager, or Principal Engineer to request one.',
          ),
          MessageFlags.Ephemeral,
        ) as Parameters<typeof interaction.editReply>[0],
      );
      return;
    }
    let autoVerified = false;
    if (account.status === 'PENDING_VERIFICATION' || Boolean(account.pending_destination_email)) {
      const synced = await syncPendingEmailVerification(interaction.guild, member.id, member.id).catch(() => null);
      if (synced?.ok && (synced.state === 'verified_activated' || synced.state === 'verified_changed')) {
        account = synced.account;
        autoVerified = true;
      } else {
        account = getEmailAccountByUser(interaction.guildId, member.id) ?? account;
      }
    }
    await interaction.editReply(
      withVisibility(buildEmailStatusPayload(account, member, { autoVerified }), MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0],
    );
    if (account.status === 'PENDING_VERIFICATION' || Boolean(account.pending_destination_email)) {
      trackPendingEmailCard({ interaction, guildId: interaction.guildId, userId: member.id, mode: 'status' });
    } else {
      clearPendingEmailCard(interaction.guildId, member.id);
    }
    return;
  }

  // sub === 'verify'
  const result = await verifyMemberEmail({ guild: interaction.guild, member });
  const payload = result.ok ? buildEmailVerifyResultPayload(result) : errorPayload(result.error);
  await interaction.editReply(withVisibility(payload, MessageFlags.Ephemeral) as Parameters<typeof interaction.editReply>[0]);
  if (result.ok && result.state === 'pending') {
    trackPendingEmailCard({ interaction, guildId: interaction.guildId, userId: member.id, mode: 'verify' });
  } else if (result.ok) {
    clearPendingEmailCard(interaction.guildId, member.id);
  }
}

export async function execute(interaction: ChatInputCommandInteraction<'cached'>): Promise<void> {
  const sub = interaction.options.getSubcommand();
  if (sub === 'claim' || sub === 'verify' || sub === 'status' || sub === 'change') {
    await handlePersonalSubcommand(interaction, sub);
    return;
  }

  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  const actor = interaction.member as GuildMember;
  if (!isEmailManager(actor, interaction.guild)) {
    await interaction.editReply(
      withVisibility(
        errorPayload(
          'Email management commands are restricted to **Founder**, **Community Manager**, and **Principal Engineer**.',
        ),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  if (sub === 'assign') {
    const targetUser = interaction.options.getUser('user', true);
    const alias = interaction.options.getString('alias', true);
    const adopt = interaction.options.getBoolean('adopt') === true;
    const reason = interaction.options.getString('reason')?.trim() || null;
    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);

    const result = await assignMemberEmail({
      guild: interaction.guild,
      actorId: interaction.user.id,
      targetMember,
      rawAlias: alias,
      reason,
      adopt,
    });
    if (!result.ok) {
      await interaction.editReply(withVisibility(errorPayload(result.error), extraFlags) as Parameters<typeof interaction.editReply>[0]);
      return;
    }

    const lifecycleSummary = result.adopted
      ? `\`${result.account.status}\` · Linked existing Cloudflare routing rule`
      : '`UNCLAIMED` · Reserved on Cloudflare; member may run `/email claim`';
    const blocks = [
      [
        quoteLine('Member', `<@${result.account.user_id}> (\`${result.account.user_id}\`)`),
        quoteLine('Assigned Email', `\`${result.account.email}\``),
        quoteLine('Lifecycle', lifecycleSummary),
        result.account.destination_email
          ? quoteLine('Destination', `\`${maskEmailAddress(result.account.destination_email)}\``)
          : null,
        reason ? quoteLine('Note', escapeMarkdown(reason)) : null,
      ]
        .filter(Boolean)
        .join('\n'),
    ];
    await interaction.editReply(
      withVisibility(
        buildV2Payload({
          color: COLORS.success,
          eyebrow: 'OPUS CLIENT  ·  EMAIL MANAGEMENT',
          title: result.adopted ? 'Cloudflare Rule Linked' : 'Team Email Assigned',
          subtitle: result.adopted
            ? `Linked existing Cloudflare routing rule \`${result.account.email}\` to <@${result.account.user_id}>.`
            : `Provisioned \`${result.account.email}\` on Cloudflare and Discord for <@${result.account.user_id}>.`,
          thumbnailUrl: targetUser.displayAvatarURL({ extension: 'png', size: 128 }),
          blocks,
          footer: `Assigned by ${escapeMarkdown(interaction.user.tag)}  ·  ${ts(Date.now(), 'f')}`,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  if (sub === 'revoke') {
    const targetUser = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason')?.trim() || 'Permanently revoked by management';
    const result = await revokeMemberEmail({
      guild: interaction.guild,
      actorId: interaction.user.id,
      targetUserId: targetUser.id,
      reason,
    });
    if (!result.ok) {
      await interaction.editReply(withVisibility(errorPayload(result.error), extraFlags) as Parameters<typeof interaction.editReply>[0]);
      return;
    }

    await interaction.editReply(
      withVisibility(
        buildV2Payload({
          color: COLORS.error,
          eyebrow: 'OPUS CLIENT  ·  EMAIL MANAGEMENT',
          title: 'Email Permanently Revoked',
          subtitle: `Deleted routing rule and email record for <@${targetUser.id}>.`,
          blocks: [
            [
              quoteLine('Member', `<@${targetUser.id}> (\`${targetUser.id}\`)`),
              quoteLine('Removed Email', `\`${result.deletedEmail}\``),
              quoteLine('Status', '`REVOKED` · Record deleted permanently'),
              quoteLine('Reason', escapeMarkdown(reason)),
            ].join('\n'),
          ],
          footer: `Revoked by ${escapeMarkdown(interaction.user.tag)}  ·  ${ts(Date.now(), 'f')}`,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  if (sub === 'rename') {
    const targetUser = interaction.options.getUser('user', true);
    const alias = interaction.options.getString('alias', true);
    const reason = interaction.options.getString('reason', true).trim();
    const result = await renameMemberEmail({
      guild: interaction.guild,
      actorId: interaction.user.id,
      targetUserId: targetUser.id,
      rawNewAlias: alias,
      reason,
    });
    if (!result.ok) {
      await interaction.editReply(withVisibility(errorPayload(result.error), extraFlags) as Parameters<typeof interaction.editReply>[0]);
      return;
    }

    const blocks = [
      [
        quoteLine('Member', `<@${targetUser.id}> (\`${targetUser.id}\`)`),
        quoteLine('Previous Email', `\`${result.previousEmail}\` (removed)`),
        quoteLine('New Email', `\`${result.account.email}\``),
        quoteLine('Lifecycle', `\`${result.account.status}\``),
        result.account.destination_email
          ? quoteLine('Forwarding To', `\`${maskEmailAddress(result.account.destination_email)}\``)
          : null,
        quoteLine('Reason', escapeMarkdown(reason)),
      ]
        .filter(Boolean)
        .join('\n'),
    ];
    await interaction.editReply(
      withVisibility(
        buildV2Payload({
          color: COLORS.warn,
          eyebrow: 'OPUS CLIENT  ·  EMAIL MANAGEMENT',
          title: 'Team Email Renamed',
          subtitle: `Old address \`${result.previousEmail}\` removed; switched to \`${result.account.email}\`.`,
          blocks,
          footer: `Rename #${result.account.rename_count} · Restricted operational action  ·  ${ts(Date.now(), 'f')}`,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  if (sub === 'suspend') {
    const targetUser = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason', true).trim();
    const result = await suspendMemberEmail({
      guild: interaction.guild,
      actorId: interaction.user.id,
      targetUserId: targetUser.id,
      reason,
      byReview: false,
    });
    if (!result.ok) {
      await interaction.editReply(withVisibility(errorPayload(result.error), extraFlags) as Parameters<typeof interaction.editReply>[0]);
      return;
    }

    await interaction.editReply(
      withVisibility(
        buildV2Payload({
          color: COLORS.warn,
          eyebrow: 'OPUS CLIENT  ·  EMAIL MANAGEMENT',
          title: 'Team Email Suspended',
          subtitle: `Temporarily disabled forwarding for \`${result.account.email}\`.`,
          blocks: [
            [
              quoteLine('Member', `<@${targetUser.id}> (\`${targetUser.id}\`)`),
              quoteLine('Opus Email', `\`${result.account.email}\``),
              quoteLine('Status', '`SUSPENDED` · Routing disabled during review'),
              quoteLine('Reason', escapeMarkdown(reason)),
            ].join('\n'),
          ],
          footer: `Suspended by ${escapeMarkdown(interaction.user.tag)}  ·  ${ts(Date.now(), 'f')}`,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  if (sub === 'unsuspend') {
    const targetUser = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason')?.trim() || 'Suspension lifted by management';
    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    const result = await unsuspendMemberEmail({
      guild: interaction.guild,
      actorId: interaction.user.id,
      targetUserId: targetUser.id,
      targetMember,
      reason,
    });
    if (!result.ok) {
      await interaction.editReply(withVisibility(errorPayload(result.error), extraFlags) as Parameters<typeof interaction.editReply>[0]);
      return;
    }

    await interaction.editReply(
      withVisibility(
        buildV2Payload({
          color: COLORS.success,
          eyebrow: 'OPUS CLIENT  ·  EMAIL MANAGEMENT',
          title: 'Email Suspension Lifted',
          subtitle: `Restored \`${result.account.email}\` to \`${result.account.status}\`.`,
          blocks: [
            [
              quoteLine('Member', `<@${targetUser.id}> (\`${targetUser.id}\`)`),
              quoteLine('Opus Email', `\`${result.account.email}\``),
              quoteLine('Status', `\`${result.account.status}\``),
              quoteLine('Detail', escapeMarkdown(reason)),
            ].join('\n'),
          ],
          footer: `Restored by ${escapeMarkdown(interaction.user.tag)}  ·  ${ts(Date.now(), 'f')}`,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  if (sub === 'sync') {
    const summary = await syncCloudflareEmailRecords(interaction.guild, { actorId: interaction.user.id }).catch((error) => {
      return error instanceof Error ? error.message : String(error);
    });
    if (typeof summary === 'string') {
      await interaction.editReply(withVisibility(errorPayload(`Cloudflare sync failed: ${summary}`), extraFlags) as Parameters<typeof interaction.editReply>[0]);
      return;
    }
    if (!summary) {
      await interaction.editReply(
        withVisibility(errorPayload('Cloudflare Email Routing credentials are not configured on this bot.'), extraFlags) as Parameters<typeof interaction.editReply>[0],
      );
      return;
    }

    await interaction.editReply(
      withVisibility(
        buildV2Payload({
          color: COLORS.success,
          eyebrow: 'OPUS CLIENT  ·  CLOUDFLARE SYNC',
          title: 'Cloudflare Email Records Synchronized',
          subtitle: `Synchronized \`@${emailDomain()}\` records between Cloudflare Email Routing and Opus System.`,
          blocks: [
            [
              quoteLine('Cloudflare Rules', `**${summary.totalCloudflareRules}** literal rule(s) scanned`),
              quoteLine('Cloudflare Destinations', `**${summary.verifiedDestinations}/${summary.totalDestinations}** verified`),
              quoteLine('Opus Accounts', `**${summary.opusAccountsSynced}** managed account(s) checked`),
              quoteLine('Recovered from Cloudflare', `**${summary.recoveredFromCloudflare}**`),
              quoteLine('Reserved on Cloudflare', `**${summary.backfilledOnCloudflare}**`),
              quoteLine('Auto-Verified', `**${summary.autoActivated.length}**`),
              quoteLine('Drift Repaired', `**${summary.driftUpdated}**`),
              quoteLine('Unlinked Cloudflare Rules', `**${summary.unlinkedCloudflareRules}**`),
            ].join('\n'),
          ],
          footer: `Synced by ${escapeMarkdown(interaction.user.tag)}  ·  ${ts(Date.now(), 'f')}`,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0],
    );
    return;
  }

  // sub === 'list'
  await syncCloudflareEmailRecords(interaction.guild, { actorId: 'system' }).catch(() => null);
  const rawFilter = interaction.options.getString('status') as EmailLifecycleStatus | 'CLOUDFLARE_UNLINKED' | null;
  const entries: EmailDirectoryEntry[] = [];
  if (rawFilter === 'CLOUDFLARE_UNLINKED') {
    for (const rule of listSyncedUnlinkedCloudflareRules(interaction.guildId)) {
      entries.push({ kind: 'cloudflare', rule });
    }
  } else {
    const accounts = listEmailAccounts(interaction.guildId, rawFilter);
    for (const account of accounts) {
      entries.push({ kind: 'account', account });
    }
    if (!rawFilter) {
      for (const rule of listSyncedUnlinkedCloudflareRules(interaction.guildId)) {
        entries.push({ kind: 'cloudflare', rule });
      }
    }
  }

  const filterLabel = rawFilter ?? `All (@${emailDomain()})`;
  const totalPages = Math.max(1, Math.ceil(entries.length / EMAIL_LIST_PAGE_SIZE));
  await paginateInteraction(interaction, {
    totalPages,
    render: (page) => buildEmailListPagePayload(entries, page, totalPages, filterLabel),
  });
}
