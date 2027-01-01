import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { autoGrantMemberIfVerifyOff, completeVerification, syncAccountLinkStatus, reconcileVerifiedMembers } from '../src/services/accountRoles.js';

function makeGuild(initial = [], { includeUnlinked = false, memberRoleName = 'Member' } = {}) {
  const originalUnlinked = config.unlinkedRoleId;
  const originalName = config.verifiedRoleName;
  config.verifiedRoleName = memberRoleName;
  config.unlinkedRoleId = includeUnlinked ? (originalUnlinked || '1900000000000000025') : '';

  const found = new Set(initial);
  const rolesObj = {
    verified: { id: config.verifiedRoleId, name: memberRoleName, managed: false },
    linked: { id: config.linkedRoleId, name: 'Linked', managed: false },
  };
  if (includeUnlinked) {
    rolesObj.unlinked = { id: config.unlinkedRoleId, name: 'Unlinked', managed: false };
  }
  const assigned = new Map(Object.values(rolesObj).filter(role => found.has(role.id)).map(role => [role.id, role]));
  const member = {
    id: '1474773518963970158',
    user: { bot: false },
    roles: {
      cache: assigned,
      add: async role => {
        const id = typeof role === 'string' ? role : role.id;
        const obj = Object.values(rolesObj).find(r => r.id === id) ?? role;
        found.add(id);
        assigned.set(id, obj);
      },
      remove: async role => {
        const id = typeof role === 'string' ? role : role.id;
        found.delete(id);
        assigned.delete(id);
      },
    },
  };
  const guild = {
    id: config.guildId,
    roles: {
      cache: new Map(Object.values(rolesObj).map(role => [role.id, role])),
      fetch: async id => Object.values(rolesObj).find(role => role.id === id) ?? null,
    },
    members: { fetch: async args => args?.user ? member : new Map([[member.id, member]]) },
  };
  member.guild = guild;
  const restore = () => {
    config.unlinkedRoleId = originalUnlinked;
    config.verifiedRoleName = originalName;
  };
  return { guild, member, found, roles: rolesObj, restore };
}

test('verify grants Member only (no Unlinked) and is idempotent', async () => {
  const { member, found, roles, restore } = makeGuild();
  try {
    const first = await completeVerification(member);
    assert.equal(first.verified, true);
    assert.equal(found.has(roles.verified.id), true);
    assert.equal(found.has(roles.linked.id), false);
    const second = await completeVerification(member);
    assert.equal(second.already, true);
    assert.equal(found.size, 1);
  } finally {
    restore();
  }
});

test('existing Member + Linked user retains Linked on re-verify', async () => {
  const { member, found, roles, restore } = makeGuild([config.verifiedRoleId, config.linkedRoleId]);
  try {
    const result = await completeVerification(member);
    assert.equal(result.already, true);
    assert.equal(found.has(roles.verified.id), true);
    assert.equal(found.has(roles.linked.id), true);
  } finally {
    restore();
  }
});

test('trusted link status toggles Linked only when Unlinked is retired', async () => {
  const { member, found, roles, restore } = makeGuild([config.verifiedRoleId]);
  try {
    const on = await syncAccountLinkStatus(member, true);
    assert.equal(on.linked, true);
    assert.equal(found.has(roles.linked.id), true);
    const off = await syncAccountLinkStatus(member, false);
    assert.equal(off.linked, false);
    assert.equal(off.roleId, null);
    assert.equal(found.has(roles.linked.id), false);
    assert.equal(found.size, 1);
  } finally {
    restore();
  }
});

test('unverified users cannot be granted Linked', async () => {
  const { member, restore } = makeGuild();
  try {
    await assert.rejects(syncAccountLinkStatus(member, true), /must be verified/);
  } finally {
    restore();
  }
});

test('reconciliation is a no-op when Unlinked is retired and strips legacy Unlinked when present', async () => {
  const modern = makeGuild([config.verifiedRoleId]);
  try {
    assert.equal(await reconcileVerifiedMembers(modern.guild), 0);
  } finally {
    modern.restore();
  }

  const legacy = makeGuild([config.verifiedRoleId, config.linkedRoleId, '1900000000000000025'], { includeUnlinked: true, memberRoleName: 'Verified' });
  try {
    assert.equal(await reconcileVerifiedMembers(legacy.guild), 1);
    assert.equal(legacy.found.has(legacy.roles.unlinked.id), false);
    assert.equal(legacy.found.has(legacy.roles.linked.id), true);
  } finally {
    legacy.restore();
  }
});

test('autoGrantMemberIfVerifyOff assigns Member only when verification is OFF', async () => {
  const originalVerify = config.verify;
  const ctx = makeGuild();
  try {
    config.verify = { ...originalVerify, enabled: true, channelId: '1900000000000000001' };
    assert.equal(await autoGrantMemberIfVerifyOff(ctx.member), false);
    assert.equal(ctx.found.size, 0);

    config.verify = { ...originalVerify, enabled: false, channelId: '1900000000000000001' };
    assert.equal(await autoGrantMemberIfVerifyOff(ctx.member), true);
    assert.equal(ctx.found.has(ctx.roles.verified.id), true);
  } finally {
    config.verify = originalVerify;
    ctx.restore();
  }
});
