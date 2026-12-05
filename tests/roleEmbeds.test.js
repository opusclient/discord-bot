import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { buildRoleNotification, buildRoleOperationAuditEmbed, buildRoleOperationResult, ROLE_RESULTS_PER_PAGE, ticketPanelUrl } from '../src/services/roleEmbeds.js';
import { buildActionPayload, buildCasePayload, buildPunishmentsPayload, errorPayload, successPayload } from '../src/utils/embeds.js';
import { buildSetupSummaryPayload } from '../src/services/install.js';
import { paginateInteraction } from '../src/utils/paginate.js';

const guild = {
  id: '1566400594267213887',
  name: 'Opus Client',
  iconURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png'
};
const moderator = { id: '123456789012345670', username: 'zvwgvx' };
const developer = { id: '123456789012345671', name: 'Developer', position: 50 };
const linked = { id: '123456789012345672', name: 'Linked', position: 10 };
const tester = { id: '123456789012345673', name: 'Beta Tester', position: 20 };
const member = { id: '123456789012345674', user: { id: '123456789012345674' } };

const allText = value => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(allText).join('\n');
  if (value && typeof value === 'object') return Object.values(value).map(allText).join('\n');
  return '';
};

test('demotion DM renders an official, high contrast Components V2 notification', () => {
  const payload = buildRoleNotification({
    member,
    fromRole: developer,
    toRole: linked,
    mode: 'demote',
    guild,
    moderator,
    reason: 'Internal reorganization',
    referenceId: '123456789012345675',
    timestamp: Date.UTC(2026, 10, 19, 5, 58)
  });
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.equal(payload.embeds, undefined);
  assert.equal(payload.components.length, 1);
  const container = payload.components[0].toJSON();
  const text = allText(container);
  assert.match(text, /Staff demotion/);
  assert.match(text, /POSITION UPDATE/);
  assert.match(text, /Developer/);
  assert.match(text, /Linked/);
  assert.match(text, new RegExp(developer.id));
  assert.match(text, new RegExp(linked.id));
  assert.match(text, /zvwgvx/);
  assert.match(text, /Internal reorganization/);
  assert.match(text, /123456789012345675/);
  assert.doesNotMatch(text, /<@&|unknown-role/);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.match(text, /Open Support Ticket/);
  assert.match(text, /https:\/\/discord.com\/channels\//);
});

test('promotion without from_role retains previous roles and shows the new role prominently', () => {
  const payload = buildRoleNotification({
    member, fromRole: null, toRole: developer, mode: 'promote', guild, moderator
  });
  const text = allText(payload.components[0].toJSON());
  assert.match(text, /Staff promotion/);
  assert.match(text, /POSITION UPDATE/);
  assert.match(text, /Developer/);
  assert.match(text, /Other independent roles were retained/);
  assert.doesNotMatch(text, /Not specified/);
});

test('demotion without to_role displays Regular Member and all removed staff roles', () => {
  const payload = buildRoleNotification({
    member, fromRole: tester, toRole: null, removedRoles: [tester, developer],
    mode: 'demote', guild, moderator, regularMember: true
  });
  const text = allText(payload.components[0].toJSON());
  assert.match(text, /Regular Member/);
  assert.match(text, /Beta Tester/);
  assert.match(text, /Roles removed \(2\)/);
  assert.match(text, /Developer/);
  assert.doesNotMatch(text, /Not specified|undefined/);
});

test('role add and remove use compact Components V2 notifications', () => {
  for (const [mode, title, section] of [
    ['add', 'Role assigned', 'ASSIGNED ROLE'],
    ['remove', 'Role removed', 'REMOVED ROLE']
  ]) {
    const payload = buildRoleNotification({ member, toRole: linked, mode, guild, moderator });
    const text = allText(payload.components[0].toJSON());
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.match(text, new RegExp(title));
    assert.match(text, new RegExp(section));
    assert.match(text, /Linked/);
    assert.match(text, new RegExp(linked.id));
    assert.doesNotMatch(text, /No additional reason|<@&/);
  }
});

test('ticket link uses only a real configured channel and guild', () => {
  assert.equal(ticketPanelUrl(guild.id, '1566420401578315846'), 'https://discord.com/channels/1566400594267213887/1566420401578315846');
  assert.equal(ticketPanelUrl(guild.id, 'invalid'), null);
  assert.equal(ticketPanelUrl('invalid', '1566420401578315846'), null);
});

const collectTextDisplays = (node, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 10 && typeof node.content === 'string') out.push(node.content);
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) val.forEach(item => collectTextDisplays(item, out));
    else if (val && typeof val === 'object') collectTextDisplays(val, out);
  }
  return out;
};

test('requester response uses Components V2 with blockquote layout and useful corrections', () => {
  const records = [
    { id: member.id, name: 'Minh Anh', status: 'success', fromRole: developer, toRole: linked, dmDelivered: true },
    { id: '123456789012345676', name: 'Another user', status: 'failed', fromRole: tester, toRole: linked, dmDelivered: false, error: 'Member does not have the source role.' }
  ];
  const payload = buildRoleOperationResult({
    mode: 'demote', guild, moderator, records, page: 0, reason: 'Staff review', referenceId: '123456789012345675'
  });
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.equal(payload.embeds, undefined);
  assert.equal(payload.components.length, 1);
  const container = payload.components[0].toJSON();
  const text = allText(container);
  assert.match(text, /Partial Success/);
  assert.match(text, /1 \/ 2.*changes applied/);
  assert.match(text, /> \*\*Reason:\*\* Staff review/);
  assert.match(text, /> \*\*Change:\*\* .*Developer.*Linked/);
  assert.match(text, /> \*\*Notify:\*\* Delivered via DM/);
  assert.match(text, /> \*\*Status:\*\* No role changes applied/);
  assert.match(text, /> \*\*Next step:\*\* .*from_role/);
  assert.match(text, /Page 1\/1.*Ref.*123456789012345675/);
  assert.ok(collectTextDisplays(container).join('\n').length <= 4000);

  const auditEmbed = buildRoleOperationAuditEmbed({
    mode: 'demote', guild, moderator, records, page: 0, reason: 'Staff review', referenceId: '123456789012345675', audit: true
  }).toJSON();
  assert.match(auditEmbed.title, /Partial Success/);
  assert.match(auditEmbed.fields[0].value, /> \*\*Change:\*\* .*Developer.*Linked/);
  assert.ok(auditEmbed.fields.every(field => field.name.length <= 256 && field.value.length <= 1024));
});

test('result messages explain additive promotions and complete staff removal', () => {
  const records = [
    { id: member.id, name: 'Minh Anh', status: 'success', fromRole: null, toRole: developer, dmDelivered: true },
    { id: tester.id, name: 'Tester', status: 'success', fromRole: tester, toRole: null, removedRoles: [tester, developer], dmDelivered: true }
  ];
  const a = allText(buildRoleOperationResult({
    mode: 'promote', guild, moderator, records: [records[0]]
  }).components[0].toJSON());
  assert.match(a, /> \*\*Change:\*\* Assigned/);
  records[1].regularMember = true;
  const b = allText(buildRoleOperationResult({
    mode: 'demote', guild, moderator, records: [records[1]]
  }).components[0].toJSON());
  assert.match(b, /Regular Member/);
  assert.match(b, /> \*\*Roles removed \(2\):\*\*/);
});

test('large batches produce valid distinct V2 result pages within Discord limits', () => {
  const records = Array.from({ length: 50 }, (_, index) => ({
    id: String(123456789012345670n + BigInt(index)),
    name: 'Team member ' + index,
    status: 'success',
    toRole: linked,
    dmDelivered: index % 2 === 0
  }));
  assert.equal(ROLE_RESULTS_PER_PAGE, 5);
  for (let page = 0; page < 10; page++) {
    const payload = buildRoleOperationResult({ mode: 'add', guild, moderator, records, page });
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    const container = payload.components[0].toJSON();
    const text = allText(container);
    assert.match(text, new RegExp('Page ' + (page + 1) + '/10'));
    assert.match(text, new RegExp('Team member ' + page * ROLE_RESULTS_PER_PAGE));
    assert.ok(collectTextDisplays(container).join('\n').length <= 4000);
  }
});

test('shared Components V2 notice, action, case and punishments builders use clean blockquote layout', () => {
  const err = errorPayload('Missing permission');
  assert.equal(err.flags, MessageFlags.IsComponentsV2);
  assert.match(allText(err.components[0].toJSON()), /> Missing permission/);

  const ok = successPayload('Operation complete.\n**Target:** <@123456789012345674>', 'Done');
  assert.equal(ok.flags, MessageFlags.IsComponentsV2);
  assert.match(allText(ok.components[0].toJSON()), /> \*\*Target:\*\*/);

  const action = buildActionPayload({
    action: 'mute',
    target: { id: member.id, displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png' },
    durationMs: 60_000,
    reason: 'Spam',
    guildName: 'Opus Client'
  });
  assert.equal(action.flags, MessageFlags.IsComponentsV2);
  const actionText = allText(action.components[0].toJSON());
  assert.match(actionText, /> \*\*Target:\*\*/);
  assert.match(actionText, /> \*\*Duration:\*\*/);
  assert.match(actionText, /> \*\*Reason:\*\* Spam/);

  const caseCard = buildCasePayload({
    type: 'warn', status: 'active', moderator_id: moderator.id, case_number: 7,
    created_at: Date.UTC(2026, 10, 20), user_id: member.id, reason: 'Off-topic'
  });
  assert.equal(caseCard.flags, MessageFlags.IsComponentsV2);
  assert.match(allText(caseCard.components[0].toJSON()), /> \*\*Status:\*\* Active/);

  const history = buildPunishmentsPayload({
    user: { username: 'MinhAnh', displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png' },
    cases: [{
      type: 'warn', status: 'active', moderator_id: moderator.id, case_number: 7,
      created_at: Date.UTC(2026, 10, 20), user_id: member.id, reason: 'Off-topic'
    }],
    page: 0, totalPages: 1, total: 1, guildName: 'Opus Client'
  });
  assert.equal(history.flags, MessageFlags.IsComponentsV2);
  assert.match(allText(history.components[0].toJSON()), /> \*\*Reason:\*\* Off-topic/);

  const setup = buildSetupSummaryPayload([
    { label: 'Verify panel', status: 'Updated', detail: 'Refreshed.' }
  ], { title: 'Install', description: 'Panels refreshed.', report: true });
  assert.equal(setup.flags, MessageFlags.IsComponentsV2);
  assert.match(allText(setup.components[0].toJSON()), /> \*\*Verify panel:\*\* `Updated`/);
});

test('paginateInteraction embeds navigation buttons in Components V2 containers and strips them on timeout', async () => {
  const edits = [];
  const updates = [];
  const handlers = new Map();
  const fakeMessage = {
    createMessageComponentCollector: () => ({
      on: (event, fn) => handlers.set(event, fn)
    })
  };
  const interaction = {
    user: { id: moderator.id },
    options: { getBoolean: () => true },
    editReply: async payload => {
      edits.push(payload);
      return fakeMessage;
    }
  };
  await paginateInteraction(interaction, {
    totalPages: 2,
    render: page => successPayload(`Page ${page + 1}`, 'Result')
  });
  assert.equal(edits.length, 1);
  assert.equal(edits[0].flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
  assert.equal(edits[0].components[0].toJSON().components.at(-1).type, 1);

  await handlers.get('collect')({
    user: { id: moderator.id },
    customId: 'pg_next',
    update: async payload => updates.push(payload)
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].flags, MessageFlags.IsComponentsV2);
  assert.match(allText(updates[0].components[0].toJSON()), /Page 2/);

  handlers.get('end')();
  assert.equal(edits.length, 2);
  assert.equal(edits[1].flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
  assert.notEqual(edits[1].components[0].toJSON().components.at(-1).type, 1);
});
