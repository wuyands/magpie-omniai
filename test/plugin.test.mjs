import { test } from 'node:test';
import assert from 'node:assert/strict';
import OmniAI from '../index.mjs';
import {
  fixture, envelope, json, jwt, session, assertBearer, assertNoCredentials,
  OLD_ACCESS, OLD_REFRESH,
} from './helpers.mjs';

const checked = '/api/checkin/status';
const claim = '/api/checkin';
const profile = '/api/v1/user/profile';

async function nonSuccess(action) {
  let result;
  try {
    result = await action();
  } catch (error) {
    // Service failures may be surfaced as a typed error or an explicit failed result.
    assert.ok(error instanceof Error);
    assertNoCredentials(error);
    return error;
  }
  assert.notEqual(result?.type, 'success');
  assert.notEqual(result?.outcome, 'claimed');
  assert.notEqual(result?.outcome, 'done');
  return result;
}

test('factory exposes browser OAuth first and a keyless password-only session import second', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Factory must remain offline'); });
  const plugin = await OmniAI();
  assert.equal(plugin.auth.provider, 'omniai');
  assert.equal(plugin.auth.methods[0].type, 'oauth');
  const manual = plugin.auth.methods[1];
  assert.equal(manual.type, 'api');
  assert.equal(manual.keyless, true);
  const prompts = new Map(manual.prompts.map(prompt => [prompt.key, prompt]));
  assert.equal(prompts.get('consoleToken').type, 'password');
  assert.equal(prompts.get('refreshToken').type, 'password');
  assert.equal(typeof manual.authorize, 'function');
  assert.equal(typeof plugin.auth.checkin, 'function');
  assert.equal(typeof plugin.auth.usage, 'function');
});

test('manual session import validates the profile route and returns a synthetic session key', async t => {
  const f = await fixture(t);
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const access = jwt(expires);
  const result = await f.plugin.auth.methods[1].authorize({
    consoleToken: 'Bearer ' + access, refreshToken: '  fixture-manual-refresh  ',
  }, { signal: new AbortController().signal });
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'omniai-session-1');
  assert.equal(result.metadata.consoleToken, access);
  assert.equal(result.metadata.refreshToken, 'fixture-manual-refresh');
  assert.equal(result.metadata.expiresAt, expires * 1000);
  assert.equal(result.metadata.userId, '1');
  assert.equal(result.metadata.email, 'fixture@example.invalid');
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [['GET', profile]]);
  assertBearer(f.calls[0], access);
  assert.equal(f.calls[0].body, '');
  assert.equal(f.saved.length, 0, 'import returns provisional credentials to the host, not its active account');
});

test('manual import permits an omitted refresh token and email', async t => {
  const f = await fixture(t, { profile: { id: 99, balance: 0 } });
  const result = await f.plugin.auth.methods[1].authorize({ consoleToken: OLD_ACCESS });
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'omniai-session-99');
  assert.equal(result.metadata.userId, '99');
  assert.equal(result.metadata.email, undefined);
  assert.ok(!result.metadata.refreshToken);
});

test('empty console token fails locally before any request', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.methods[1].authorize({ consoleToken: '  ' });
  assert.equal(result.type, 'failed');
  assert.equal(f.calls.length, 0);
});

for (const bad of [{}, { id: 0 }, { id: -1 }, { id: 'n/a' }, { user: null }]) {
  test(`manual import rejects a profile without a valid user id: ${JSON.stringify(bad)}`, async t => {
    const f = await fixture(t, { profile: bad });
    await nonSuccess(() => f.plugin.auth.methods[1].authorize({ consoleToken: OLD_ACCESS }));
    assert.equal(f.callsFor('GET', profile).length, 1);
    assert.equal(f.saved.length, 0);
  });
}

test('manual import preserves caller cancellation and performs no request for an aborted signal', async t => {
  const f = await fixture(t);
  const ac = new AbortController();
  ac.abort(new Error('fixture-import-cancelled'));
  await nonSuccess(() => f.plugin.auth.methods[1].authorize({ consoleToken: OLD_ACCESS }, { signal: ac.signal }));
  assert.equal(f.calls.length, 0);
});

test('checkin uses the independent OmniAI paths, bearer token and an empty POST body', async t => {
  const f = await fixture(t);
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 10.25);
  assert.equal(typeof result.credit, 'number');
  assert.deepEqual(f.calls.slice(0, 2).map(call => [call.method, call.url]), [['GET', checked], ['POST', claim]]);
  for (const call of f.calls) {
    assertBearer(call);
    assert.ok(!call.url.includes('/api/v1/user/checkin'));
    assert.ok(!call.url.includes('token='));
    assert.equal(call.body, '');
  }
  assert.equal(f.callsFor('POST', claim)[0].headers['content-type'], undefined);
  assertNoCredentials(result);
});

for (const [name, state, expected] of [
  ['checked_in is true', { checked_in: true, can_checkin: false }, 'done'],
  ['enabled is false', { enabled: false, can_checkin: false }, 'inactive'],
  ['can_checkin is false without a supported reason', { can_checkin: false }, 'failed'],
]) {
  test(`status ${name} maps to ${expected} without submitting a claim`, async t => {
    const f = await fixture(t, { checkinStatus: state });
    const result = await f.plugin.auth.checkin(f.getAuth);
    assert.equal(result.outcome, expected);
    assert.equal(f.callsFor('GET', checked).length, 1);
    assert.equal(f.callsFor('POST', claim).length, 0);
  });
}

test('missing session yields ineligible without network activity', async t => {
  const f = await fixture(t, { initialAuth: { type: 'api', key: 'omniai-session-1' } });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'ineligible');
  assert.equal(f.calls.length, 0);
});

for (const amount of [0, '0.0000', 15, '123.4500']) {
  test(`claim reports a finite numeric credit for ${JSON.stringify(amount)}`, async t => {
    const f = await fixture(t, { routes: { ['POST ' + claim]: (_req, res) => json(res, 200, envelope({ amount })) } });
    const result = await f.plugin.auth.checkin(f.getAuth);
    assert.equal(result.outcome, 'claimed');
    assert.equal(result.credit, Number(amount));
    assert.equal(typeof result.credit, 'number');
  });
}

for (const amount of [null, '', ' ', true, -1, '-1', 'NaN', 'Infinity', '1e309', [], {}]) {
  test(`invalid awarded amount never creates a successful claim: ${JSON.stringify(amount)}`, async t => {
    const f = await fixture(t, { routes: { ['POST ' + claim]: (_req, res) => json(res, 200, envelope({ amount })) } });
    const result = await f.plugin.auth.checkin(f.getAuth);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.credit, undefined);
    assert.equal(f.callsFor('POST', claim).length, 1);
  });
}

for (const [name, payload] of [
  ['missing data', { code: 0 }], ['null data', { code: 0, data: null }],
  ['array data', { code: 0, data: [] }], ['empty status object', envelope({})],
  ['stock Sub2API field names', envelope({ enabled: true, claimed_today: false })],
  ['missing checked_in', envelope({ enabled: true, can_checkin: true })],
  ['missing enabled', envelope({ checked_in: false, can_checkin: true })],
  ['string flags', envelope({ enabled: 'true', checked_in: 'false', can_checkin: 'true' })],
  ['string success code', { code: '0', data: { enabled: true, checked_in: false, can_checkin: true } }],
]) {
  test(`invalid status response (${name}) is failed and never triggers POST`, async t => {
    const f = await fixture(t, { routes: { ['GET ' + checked]: (_req, res) => json(res, 200, payload) } });
    const result = await f.plugin.auth.checkin(f.getAuth);
    assert.equal(result.outcome, 'failed');
    assert.equal(f.callsFor('POST', claim).length, 0);
  });
}

for (const payload of [{ code: 0 }, envelope(null), envelope([]), envelope({}), { code: 1, data: { amount: 9 } }]) {
  test(`malformed or failed claim payload is never reported claimed: ${JSON.stringify(payload)}`, async t => {
    const f = await fixture(t, { routes: { ['POST ' + claim]: (_req, res) => json(res, 200, payload) } });
    const result = await f.plugin.auth.checkin(f.getAuth);
    assert.equal(result.outcome, 'failed');
    assert.equal(f.callsFor('POST', claim).length, 1);
  });
}

for (const [httpStatus, payload, expected] of [
  [409, { code: 409, message: '今日已签到' }, 'done'],
  [400, { code: 400, reason: 'CHECKIN_ALREADY_CLAIMED' }, 'failed'],
  [403, { code: 403, message: '每日签到已暂停' }, 'inactive'],
  [403, { code: 403, reason: 'CAPTCHA_REQUIRED' }, 'captcha'],
  [403, { code: 403, reason: 'TURNSTILE_REQUIRED' }, 'captcha'],
  [403, { code: 403, message: '账号不可用' }, 'failed'],
  [429, { code: 429 }, 'failed'],
  [503, { code: 503 }, 'failed'],
]) {
  test(`claim HTTP ${httpStatus}/${payload.reason ?? payload.message ?? payload.code} maps to ${expected}`, async t => {
    const f = await fixture(t, { routes: { ['POST ' + claim]: (_req, res) => json(res, httpStatus, payload) } });
    const result = await f.plugin.auth.checkin(f.getAuth);
    assert.equal(result.outcome, expected);
    assert.equal(f.callsFor('POST', claim).length, 1);
  });
}

test('invalid JSON produces a failed result without a claim retry', async t => {
  const f = await fixture(t, { routes: { ['POST ' + claim]: (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{malformed');
  } } });
  assert.equal((await f.plugin.auth.checkin(f.getAuth)).outcome, 'failed');
  assert.equal(f.callsFor('POST', claim).length, 1);
});

test('network failure after a POST is observed never replays the POST', async t => {
  const f = await fixture(t, { routes: { ['POST ' + claim]: req => req.socket.destroy() } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.callsFor('POST', claim).length, 1);
  assert.equal(f.callsFor('POST', '/api/v1/auth/refresh').length, 0);
  assertNoCredentials(result);
});

test('server messages containing session secrets never reach user-visible checkin results', async t => {
  const secretText = `Bearer ${OLD_ACCESS} refresh_token=${OLD_REFRESH}`;
  const f = await fixture(t, { routes: { ['POST ' + claim]: (_req, res) => json(res, 500, {
    code: 500, reason: secretText, message: secretText, error: { message: secretText },
  }) } });
  const result = await f.plugin.auth.checkin(f.getAuth);
  assert.equal(result.outcome, 'failed');
  assertNoCredentials(result);
});

test('usage reads profile balance as a numeric window and a formatted top-level balance', async t => {
  const f = await fixture(t);
  const usage = await f.plugin.auth.usage(f.getAuth);
  assert.equal(usage.balance, '42.5');
  assert.equal(usage.windows[0].balance, 42.5);
  assert.equal(usage.windows[0].used, undefined);
  assert.equal(usage.windows[0].limit, undefined);
  assert.match(usage.user, /fixture@example\.invalid/);
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [['GET', profile]]);
  assertBearer(f.calls[0]);
  assertNoCredentials(usage);
});

test('usage retains a zero balance instead of omitting it', async t => {
  const f = await fixture(t, { profile: { id: 1, balance: '0.000' } });
  const usage = await f.plugin.auth.usage(f.getAuth);
  assert.equal(usage.balance, '0');
  assert.equal(usage.windows[0].balance, 0);
});

for (const balance of [null, '', true, '-1', 'NaN', 'Infinity']) {
  test(`usage never invents zero balance from ${JSON.stringify(balance)}`, async t => {
    const f = await fixture(t, { profile: { id: 1, balance } });
    const result = await f.plugin.auth.usage(f.getAuth);
    assert.equal(result.balance, undefined);
    assert.ok(!result.windows?.some(window => Object.hasOwn(window, 'balance')));
    assertNoCredentials(result);
  });
}

for (const consoleBaseURL of ['file:///fixture', 'https://user:password@example.invalid', 'https://example.invalid?token=fixture', 'https://example.invalid#fragment']) {
  test(`rejects invalid consoleBaseURL locally: ${new URL(consoleBaseURL).protocol}`, async () => {
    await assert.rejects(OmniAI({}, { consoleBaseURL, timeoutMs: 1000 }));
  });
}
