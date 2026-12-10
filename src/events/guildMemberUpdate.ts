import type { ClientEvents, GuildMember } from 'discord.js';
import { evaluateMemberRoleUpdate } from '../services/roleIntegrity.js';
import { Events } from 'discord.js';
import { syncStaffNickname } from '../services/staffNicknames.js';
import { reconcileRoleBranches } from '../services/roleBranchService.js';
import { syncMemberEmailOnRoleUpdate } from '../services/emailService.js';
import { syncMemberFromSourceGuild, syncTargetMemberOnJoin } from '../services/roleSync.js';
import { notifyWaitingRoomMember, resolveWaitingRoomNoticeIfReady } from '../services/onboarding.js';
import { announceTeamUpdateFromMemberDiff } from '../services/teamUpdates.js';

export const name = Events.GuildMemberUpdate;

export async function execute(previous: ClientEvents['guildMemberUpdate'][0], member: ClientEvents['guildMemberUpdate'][1]) {
  const before = [...previous.roles.cache.keys()].sort().join(',');
  const after = [...member.roles.cache.keys()].sort().join(',');
  const pendingCleared = Boolean(previous.pending && !member.pending);
  if (!pendingCleared && before === after && previous.nickname === member.nickname) return;

  if (pendingCleared) {
    await syncTargetMemberOnJoin(member).catch((error) =>
      console.error('[role-sync] Pending clear join sync failed:', member.id, error instanceof Error ? error.message : String(error)),
    );
    const refreshed = await member.guild.members.fetch({ user: member.id, force: true, cache: true }).catch(() => member);
    await notifyWaitingRoomMember(refreshed).catch((error) =>
      console.error('[onboarding] Pending approval waiting-room failed:', member.id, error instanceof Error ? error.message : String(error)),
    );
  }

  let effectiveMember: GuildMember = member;
  if (before !== after) {
    await evaluateMemberRoleUpdate(previous as GuildMember, member).catch(error =>
      console.error('[OAI] Member update failed:', member.id, (error instanceof Error ? error.message : String(error)))
    );
    effectiveMember = await member.guild.members.fetch({ user: member.id, force: true, cache: true }).catch(() => member);
    const effectiveAfter = [...effectiveMember.roles.cache.keys()].sort().join(',');
    if (effectiveAfter !== before) {
      await reconcileRoleBranches(effectiveMember).catch(error =>
        console.error('[role-branch] Member update failed:', effectiveMember.id, (error instanceof Error ? error.message : String(error)))
      );
      await syncMemberEmailOnRoleUpdate(effectiveMember).catch(error =>
        console.error('[email] Member update sync failed:', effectiveMember.id, (error instanceof Error ? error.message : String(error)))
      );
      await syncMemberFromSourceGuild(effectiveMember.guild, effectiveMember.id, {
        client: effectiveMember.client,
        sourceMember: effectiveMember,
        previousMember: previous as GuildMember,
        reason: 'Source guild member role update',
      }).catch(error =>
        console.error('[role-sync] Member update sync failed:', effectiveMember.id, (error instanceof Error ? error.message : String(error)))
      );
      await resolveWaitingRoomNoticeIfReady(effectiveMember).catch(error =>
        console.error('[onboarding] Resolve waiting notice failed:', effectiveMember.id, error instanceof Error ? error.message : String(error)),
      );
      await announceTeamUpdateFromMemberDiff(previous as GuildMember, effectiveMember).catch(error =>
        console.error('[team-updates] Member update announcement failed:', effectiveMember.id, error instanceof Error ? error.message : String(error)),
      );
    }
  }
  await syncStaffNickname(effectiveMember).catch(error =>
    console.error('[staff-nicknames] Member update failed:', (error instanceof Error ? error.message : String(error)))
  );
}
