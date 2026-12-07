import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fixture, deferred, envelope, json, session, status, assertBearer, assertNoCredentials,
  OLD_ACCESS, OLD_REFRESH, NEW_ACCESS, NEW_REFRESH, RENEWED,
} from './helpers.mjs';

const checked = '/api/checkin/status';
const claim = '/api/checkin';
const profile = '/api/v1/user/profile';
const refresh = '/api/v1/auth/refresh';
const expired = () => session({ metadata: { expiresAt: Date.now() - 1000, email: 'preserved@example.invalid', fixtureCustom: 'preserve-me' } });

function assertRotation(f, started) {
  assert.equal(f.callsFor('POST', refresh).length, 1);
  const call = f.callsFor('POST', refresh)[0];
  assert.equal(call.headers.authorization, undefined, 'refresh authenticates with its refresh_token JSON body');
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers['x-api-key'], undefined);
  assert.equal(call.headers['x-user-ui-request'], '1');
  assert.match(call.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(call.body), { refresh_token: OLD_REFRESH });
  assert.equal(f.saved.length, 1);
  const update = f.saved[0];
  assert.deepEqual(update.path, { id: 'omniai' });
  assert.equal(update.body.type, 'api');
  assert.equal(update.body.key, 'omniai-session-1');
  assert.equal(update.body.metadata.consoleToken, NEW_ACCESS);
  assert.equal(update.body.metadata.refreshToken, NEW_REFRESH);
  assert.equal(update.body.metadata.userId, '1');
  assert.ok(update.body.metadata.expiresAt >= started + RENEWED.expires_in * 1000);
  assert.ok(update.body.metadata.expiresAt <= Date.now() + RENEWED.expires_in * 1000);
}

test('expired session refreshes first, persists the rotated session and uses the new bearer', async t => {
  const started = Date.now();
  const f = await fixture(t, { initialAuth: expired() });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'claimed');
  assertRotation(f, started);
  assert.equal(f.saved[0].body.metadata.email, 'preserved@example.invalid');
  assert.equal(f.saved[0].body.metadata.fixtureCustom, 'preserve-me');
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [
    ['POST', refresh], ['GET', checked], ['POST', claim],
  ]);
  assertBearer(f.callsFor('GET', checked)[0], NEW_ACCESS);
  assertBearer(f.callsFor('POST', claim)[0], NEW_ACCESS);
  assert.equal(f.callsFor('POST', claim)[0].body, '');
  assertNoCredentials(result);
});

test('a status 401 refreshes once and retries GET with the new bearer', async t => {
  const started = Date.now();
  const f = await fixture(t, { routes: { ['GET ' + checked]: (_req, res, call) => {
    if (call.headers.authorization === 'Bearer ' + OLD_ACCESS) return json(res, 401, { code: 401 });
    json(res, 200, envelope(status()));
  } } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'claimed');
  assertRotation(f, started);
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [
    ['GET', checked], ['POST', refresh], ['GET', checked], ['POST', claim],
  ]);
  assertBearer(f.callsFor('GET', checked)[0]);
  assertBearer(f.callsFor('GET', checked)[1], NEW_ACCESS);
});

test('an explicit POST 401 may refresh once and retry only with the new bearer', async t => {
  const started = Date.now();
  const f = await fixture(t, { routes: { ['POST ' + claim]: (_req, res, call) => {
    if (call.headers.authorization === 'Bearer ' + OLD_ACCESS) return json(res, 401, { code: 401 });
    json(res, 200, envelope({ amount: '3.1250' }));
  } } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 3.125);
  assertRotation(f, started);
  assert.equal(f.callsFor('POST', claim).length, 2);
  assertBearer(f.callsFor('POST', claim)[0]);
  assertBearer(f.callsFor('POST', claim)[1], NEW_ACCESS);
  for (const call of f.callsFor('POST', claim)) assert.equal(call.body, '');
});

test('a second 401 fails after one rotation rather than entering a refresh loop', async t => {
  const f = await fixture(t, { routes: { ['GET ' + checked]: (_req, res) => json(res, 401, { code: 401 }) } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.callsFor('GET', checked).length, 2);
  assert.equal(f.callsFor('POST', refresh).length, 1);
  assert.equal(f.callsFor('POST', claim).length, 0);
  assert.equal(f.saved.length, 1);
  assertNoCredentials(result);
});

test('an expired session without a refresh token never invokes refresh', async t => {
  const f = await fixture(t, { initialAuth: session({ metadata: { refreshToken: '', expiresAt: 1 } }), routes: {
    ['GET ' + checked]: (_req, res) => json(res, 401, { code: 401 }),
  } });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'failed');
  assert.equal(f.callsFor('GET', checked).length, 1);
  assert.equal(f.callsFor('POST', refresh).length, 0);
  assert.equal(f.callsFor('POST', claim).length, 0);
});

for (const [name, payload] of [
  ['missing data', { code: 0 }], ['null data', envelope(null)], ['empty data', envelope({})],
  ['missing access token', envelope({ refresh_token: NEW_REFRESH, expires_in: 3600 })],
  ['missing refresh token', envelope({ access_token: NEW_ACCESS, expires_in: 3600 })],
  ['missing expiry', envelope({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH })],
  ['zero expiry', envelope({ ...RENEWED, expires_in: 0 })],
  ['negative expiry', envelope({ ...RENEWED, expires_in: -1 })],
  ['string expiry', envelope({ ...RENEWED, expires_in: '3600' })],
  ['empty token', envelope({ ...RENEWED, access_token: ' ' })],
  ['failed envelope', { code: 1, data: RENEWED }],
]) {
  test(`invalid refresh response (${name}) neither persists credentials nor submits a claim`, async t => {
    const f = await fixture(t, { initialAuth: expired(), routes: { ['POST ' + refresh]: (_req, res) => json(res, 200, payload) } });
    const result = await f.plugin.auth.checkin(f.getAuth);
    assert.equal(result.outcome, 'failed');
    assert.equal(f.callsFor('POST', refresh).length, 1);
    assert.equal(f.callsFor('GET', checked).length, 0);
    assert.equal(f.callsFor('POST', claim).length, 0);
    assert.equal(f.saved.length, 0);
    assertNoCredentials(result);
  });
}

test('refresh authentication failure is not recursively refreshed', async t => {
  const f = await fixture(t, { initialAuth: expired(), routes: { ['POST ' + refresh]: (_req, res) => json(res, 401, { code: 401 }) } });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'failed');
  assert.equal(f.calls.length, 1);
  assert.equal(f.saved.length, 0);
});

test('a dropped refresh POST is not replayed', async t => {
  const f = await fixture(t, { initialAuth: expired(), routes: { ['POST ' + refresh]: req => req.socket.destroy() } });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'failed');
  assert.equal(f.callsFor('POST', refresh).length, 1);
  assert.equal(f.callsFor('POST', claim).length, 0);
  assert.equal(f.saved.length, 0);
});

test('failed credential persistence prevents claiming with an unpersisted token and redacts the save error', async t => {
  const f = await fixture(t, { initialAuth: expired(), save: () => { throw new Error(`fixture-save-error ${NEW_ACCESS} ${NEW_REFRESH}`); } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.callsFor('POST', refresh).length, 1);
  assert.equal(f.callsFor('GET', checked).length, 0);
  assert.equal(f.callsFor('POST', claim).length, 0);
  assertNoCredentials(result);
});

test('concurrent checkins for one session issue one status request and one claim POST', { timeout: 5000 }, async t => {
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, { routes: { ['GET ' + checked]: async (_req, res) => {
    entered.resolve();
    await release.promise;
    json(res, 200, envelope(status()));
  } } });
  const pending = Array.from({ length: 12 }, () => f.plugin.auth.checkin(f.getAuth));
  await entered.promise;
  release.resolve();
  const results = await Promise.all(pending);
  assert.ok(results.every(result => result.outcome === 'claimed' && result.credit === 10.25));
  assert.equal(f.callsFor('GET', checked).length, 1);
  assert.equal(f.callsFor('POST', claim).length, 1);
  assertNoCredentials(results);
});

test('concurrent usage and checkin share one refresh and one durable update', { timeout: 5000 }, async t => {
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, { initialAuth: expired(), routes: { ['POST ' + refresh]: async (_req, res) => {
    entered.resolve();
    await release.promise;
    json(res, 200, envelope(RENEWED));
  } } });
  const pending = [f.plugin.auth.usage(f.getAuth), f.plugin.auth.usage(f.getAuth), f.plugin.auth.checkin(f.getAuth)];
  await entered.promise;
  release.resolve();
  const [one, two, claimResult] = await Promise.all(pending);
  assert.equal(one.balance, '42.5');
  assert.equal(two.balance, '42.5');
  assert.equal(claimResult.outcome, 'claimed');
  assert.equal(f.callsFor('POST', refresh).length, 1);
  assert.equal(f.saved.length, 1);
  assert.equal(f.callsFor('GET', profile).length, 2);
  assert.equal(f.callsFor('POST', claim).length, 1);
  for (const call of f.calls.filter(call => call.url !== refresh)) assertBearer(call, NEW_ACCESS);
  assertNoCredentials([one, two, claimResult]);
});

test('successive checkins observe the fresh server status and do not claim twice', async t => {
  const f = await fixture(t);
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'claimed');
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'done');
  assert.equal(f.callsFor('GET', checked).length, 2);
  assert.equal(f.callsFor('POST', claim).length, 1);
});

test('distinct accounts are not incorrectly merged by checkin deduplication', { timeout: 5000 }, async t => {
  const first = session({ key: 'omniai-session-11', metadata: { consoleToken: 'fixture-account-eleven', userId: '11' } });
  const second = session({ key: 'omniai-session-22', metadata: { consoleToken: 'fixture-account-twenty-two', userId: '22' } });
  // Each separate identity remains eligible in this stateless route.
  const independent = await fixture(t, { routes: { ['GET ' + checked]: (_req, res) => json(res, 200, envelope(status())) } });
  const results = await Promise.all([
    independent.plugin.auth.checkin(async () => first), independent.plugin.auth.checkin(async () => second),
  ]);
  assert.ok(results.every(result => result.outcome === 'claimed'));
  assert.equal(independent.callsFor('POST', claim).length, 2);
  assert.deepEqual(new Set(independent.callsFor('POST', claim).map(call => call.headers.authorization)),
    new Set(['Bearer fixture-account-eleven', 'Bearer fixture-account-twenty-two']));
});

test('manual import rotates an expired supplied session in memory and returns the validated new session', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.methods[1].authorize({ consoleToken: OLD_ACCESS, refreshToken: OLD_REFRESH, expiresAt: 1 });
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'omniai-session-1');
  assert.equal(result.metadata.consoleToken, NEW_ACCESS);
  assert.equal(result.metadata.refreshToken, NEW_REFRESH);
  assert.equal(f.callsFor('POST', refresh).length, 1);
  assertBearer(f.callsFor('GET', profile)[0], NEW_ACCESS);
  assert.equal(f.saved.length, 0);
});
