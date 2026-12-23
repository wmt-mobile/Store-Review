// Developer rejected / store rejected / resubmitted, and which version counts as current or live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { buildDashboard } from '../src/dashboard/view.js';
import { withDeveloperReject } from '../src/apple/poller.js';
import { deriveTrackState, lifecycleStatus, publishedVersion, pulledBefore, keepsPolicyNotice } from '../src/google/play.js';

const H = 3_600_000;
const mk = () => {
  const sent = [];
  const store = memoryStore();
  const tracker = new Tracker({
    store,
    accountById: (id) => ({ id, name: id }),
    config: { silentFirstRun: false, chatWebhook: 'https://example.invalid', apps: [] },
    send: async (m) => sent.push(m.chatText),
  });
  return { tracker, store, sent };
};
const rel = (code, status = 'completed') => ({ name: code ? `${code} (1.0.0)` : undefined, versionCodes: code ? [String(code)] : undefined, status });
const track = (...releases) => ({ track: 'production', releases });
const lc = (code, state) => ({ releaseName: `${code} (1.0.0)`, activeArtifacts: [{ versionCode: code }], releaseLifecycleState: `RELEASE_LIFECYCLE_STATE_${state}` });

test('apple: pulled from review, new build, resubmitted → both are posted with the build change', async () => {
  const { tracker, store, sent } = mk();
  const key = tracker.registerApp({ store: 'apple', accountId: 'a', appId: '1', name: 'App' });
  const t0 = Date.now() - 50 * H;
  const poll = (status, build, at, submittedAt = null) =>
    tracker.update(key, 'appstore', withDeveloperReject(store.data.channels[key]?.appstore, { version: '1.0', status, submittedAt, at, extra: { build } }));
  await poll('WAITING_FOR_REVIEW', '5', t0, t0);
  await poll('PREPARE_FOR_SUBMISSION', '5', t0 + H); // DEVELOPER_REJECTED was never seen
  assert.equal(store.data.channels[key].appstore.status, 'DEVELOPER_REJECTED');
  assert.equal(store.data.channels[key].appstore.reviewMs, null);
  await poll('PREPARE_FOR_SUBMISSION', '6', t0 + 2 * H); // new build attached: still pulled, no new post
  assert.equal(sent.length, 2);
  assert.match(sent[1], /\*Developer rejected\*[\s\S]*Developer · build removed from review/);
  await poll('WAITING_FOR_REVIEW', '6', t0 + 3 * H, t0 + 3 * H);
  assert.equal(sent.length, 3);
  assert.match(sent[2], /\*Resubmitted for review\*[\s\S]*1\.0 \(6\)[\s\S]*5 → 6/);
  await poll('IN_REVIEW', '6', t0 + 4 * H, t0 + 3 * H);
  await poll('PENDING_DEVELOPER_RELEASE', '6', t0 + 5 * H);
  const dash = buildDashboard(store.data, [{ id: 'a', store: 'apple' }]);
  assert.equal(dash.apps[0].channels.appstore.reviewMs, 2 * H, 'review time counts from the resubmission');
  assert.equal(dash.stats.rejected30, 0, 'developer rejections are not store rejections');
});

test('apple: build swapped between two polls is a new submission even without a new submission time', async () => {
  const { tracker, store, sent } = mk();
  const key = tracker.registerApp({ store: 'apple', accountId: 'a', appId: '1', name: 'App' });
  const t0 = Date.now() - 50 * H;
  const up = (build, at) => tracker.update(key, 'appstore', { version: '1.0', status: 'WAITING_FOR_REVIEW', submittedAt: t0, at, extra: { build } });
  await up('5', t0);
  await up('6', t0 + 5 * H);
  await up('6', t0 + 6 * H);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /Resubmitted[\s\S]*5 → 6/);
  assert.equal(store.data.channels[key].appstore.submittedAt, t0 + 5 * H);
});

test('apple: a plain draft and a new version are not developer rejections', () => {
  const draft = { version: '1.1', status: 'PREPARE_FOR_SUBMISSION' };
  assert.equal(withDeveloperReject(undefined, draft).status, 'PREPARE_FOR_SUBMISSION');
  assert.equal(withDeveloperReject({ version: '1.0', status: 'IN_REVIEW' }, draft).status, 'PREPARE_FOR_SUBMISSION');
  assert.equal(withDeveloperReject({ version: '1.1', status: 'PREPARE_FOR_SUBMISSION' }, draft).status, 'PREPARE_FOR_SUBMISSION');
});

test('play: a pulled build is developer rejected; the older build is not announced again', () => {
  const prev = { version: '10 (1.0.0)', status: 'READY_TO_PUBLISH', extra: { versionCodes: '10', releaseStatus: 'completed' } };
  const pulled = deriveTrackState(track({ status: 'draft' }, rel(4)), prev, { initialized: true });
  assert.equal(pulled.status, 'DEVELOPER_REJECTED');
  assert.equal(pulled.version, '10 (1.0.0)');
  assert.equal(lifecycleStatus([lc(4, 'NOT_APPROVED')], pulled), null);
  assert.equal(deriveTrackState(track(rel(4)), pulled, { initialized: true }).status, 'DEVELOPER_REJECTED', 'stays');
  assert.equal(deriveTrackState(track({ status: 'draft' }), prev, { initialized: true }).status, 'DEVELOPER_REJECTED', 'first release pulled');
  assert.equal(deriveTrackState(track(rel(10), rel(4)), pulled, { initialized: true }).status, 'SENT_FOR_REVIEW', 'same build sent again');
  assert.equal(deriveTrackState(track(rel(4), rel(11)), pulled, { initialized: true }).version, '11 (1.0.0)', 'newest build wins');
});

test('play: wrongly recorded old rejection is repaired from the history', () => {
  const next = { version: '4 (1.0.0)', status: 'REJECTED' };
  const h = (version, to) => ({ channel: 'production', version, to });
  const fixed = pulledBefore([h('4 (1.0.0)', 'REJECTED'), h('10 (1.0.0)', 'READY_TO_PUBLISH')], 'production', next);
  assert.equal(fixed.version, '10 (1.0.0)');
  assert.equal(fixed.status, 'DEVELOPER_REJECTED');
  assert.equal(pulledBefore([h('4 (1.0.0)', 'REJECTED'), h('4 (1.0.0)', 'IN_REVIEW')], 'production', next), null, 'a real rejection stays');
  assert.equal(pulledBefore([h('4 (1.0.0)', 'REJECTED'), h('3 (1.0.0)', 'IN_REVIEW')], 'production', next), null);
});

test('play: live version is known while a newer build is in review; policy notices are not replaced by "Live"', () => {
  const releases = [lc(12, 'IN_REVIEW'), lc(11, 'PUBLISHED')];
  assert.equal(publishedVersion(releases, { extra: { versionCodes: '12' } }), '1.0.0 (11)');
  assert.equal(publishedVersion(releases, { extra: { versionCodes: '11' } }), null);
  assert.equal(keepsPolicyNotice({ status: 'POLICY_ACTION' }, 'LIVE'), true);
  assert.equal(keepsPolicyNotice({ status: 'POLICY_ACTION' }, 'IN_REVIEW'), false);
  assert.equal(keepsPolicyNotice({ status: 'READY_TO_PUBLISH' }, 'LIVE'), false);
});

test('rejection reason that arrives later by email is posted once', async () => {
  const { tracker, sent } = mk();
  const key = tracker.registerApp({ store: 'google', accountId: 'g', appId: 'com.x', name: 'X' });
  await tracker.update(key, 'production', { version: '4 (1.0.0)', status: 'REJECTED' });
  const mail = { version: '4 (1.0.0)', status: 'REJECTED', reason: 'Data safety form', eventId: 'gmail:1' };
  await tracker.update(key, 'production', mail);
  await tracker.update(key, 'production', { ...mail, eventId: 'gmail:2' });
  assert.equal(sent.length, 2);
  assert.match(sent[0], /\*Store rejected\*[\s\S]*Google Play review/);
  assert.match(sent[1], /\*Store rejected · details\*[\s\S]*Data safety form/);
});
