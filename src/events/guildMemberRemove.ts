import type { Client, ClientEvents } from 'discord.js';
import { registerAuthorityMemberDeparture } from '../services/roleIntegrity.js';
import { Events } from 'discord.js';
import { isConfiguredGuildId } from '../config.js';
import { revokeOverlayAccess } from '../services/overlayBridge.js';
import { inviteTracker } from '../services/inviteTracker.js';
import { handleMemberLeaveEmail } from '../services/emailService.js';
import { syncMemberOnDeparture } from '../services/roleSync.js';
import { closeWaitingRoomNoticeOnLeave } from '../services/onboarding.js';
import { announceTeamDeparture } from '../services/teamUpdates.js';

export const name = Events.GuildMemberRemove;

export function execute(member: ClientEvents['guildMemberRemove'][0]) {
  if (!isConfiguredGuildId(member.guild.id)) return;
  registerAuthorityMemberDeparture(member);
  try { inviteTracker.onLeave(member); } catch (error) { console.error('[invites] Leave tracking failed:', (error instanceof Error ? error.message : String(error))); }
  revokeOverlayAccess(member.id);
  void handleMemberLeaveEmail(member).catch(error =>
    console.error('[email] Leave handling failed:', member.id, (error instanceof Error ? error.message : String(error)))
  );
  if ('user' in member && 'roles' in member) {
    const guildMember = member as import('discord.js').GuildMember;
    void announceTeamDeparture(guildMember).catch(error =>
      console.error('[team-updates] Member leave announcement failed:', member.id, (error instanceof Error ? error.message : String(error)))
    );
    void syncMemberOnDeparture(guildMember).catch(error =>
      console.error('[role-sync] Member leave sync failed:', member.id, (error instanceof Error ? error.message : String(error)))
    );
    void closeWaitingRoomNoticeOnLeave(guildMember).catch(error =>
      console.error('[onboarding] Leave waiting notice close failed:', member.id, (error instanceof Error ? error.message : String(error)))
    );
  }
}
