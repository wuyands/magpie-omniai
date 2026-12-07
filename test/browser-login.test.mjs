import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserLogin } from '../src/browser-login.mjs';
import { fixture, deferred, json, envelope, assertBearer, assertNoCredentials, OLD_ACCESS, OLD_REFRESH } from './helpers.mjs';

const profile = '/api/v1/user/profile';
const credentials = () => ({ consoleToken: OLD_ACCESS, refreshToken: OLD_REFRESH, expiresAt: Date.now() + 3_600_000 });

async function loginFixture(t, fixtureOptions = {}, loginOptions = {}) {
  const f = await fixture(t, fixtureOptions);
  const captures = [];
  let disposed = 0;
  let launched = 0;
  let observedSignal;
  const options = { consoleBaseURL: f.root, timeoutMs: 1000, loginTimeoutMs: 30000 };
  const fake = {
    credentials: loginOptions.credentials ?? (async () => { const value = credentials(); captures.push(value); return value; }),
    dispose: async () => { disposed++; },
  };
  const result = await browserLogin(options, { signal: loginOptions.signal, launch: async (actual, signal) => {
    launched++;
    assert.deepEqual(actual, options);
    assert.ok(signal instanceof AbortSignal);
    observedSignal = signal;
    return fake;
  } });
  return { ...f, result, captures, launches: () => launched, disposals: () => disposed, launchSignal: () => observedSignal };
}

test('injected browser login validates a captured session locally and closes its fake browser once', async t => {
  const f = await loginFixture(t);
  assert.equal(f.launches(), 1);
  assert.equal(f.result.opened, true);
  assert.equal(f.result.method, 'auto');
  assert.equal(f.result.url, f.root + '/login');
  assert.equal(f.calls.length, 0, 'opening the login contract must not pre-validate an absent session');
  const result = await f.result.callback();
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'omniai-session-1');
  assert.equal(result.metadata.consoleToken, OLD_ACCESS);
  assert.equal(result.metadata.refreshToken, OLD_REFRESH);
  assert.equal(result.metadata.userId, '1');
  assert.equal(f.captures.length, 2, 're-read the capture to avoid accepting a stale login');
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [['GET', profile]]);
  assertBearer(f.calls[0]);
  assert.equal(f.disposals(), 1);
  assert.ok(f.launchSignal().aborted);
  assert.equal(f.saved.length, 0, 'the host persists an imported account after callback success');
  const duplicate = await f.result.callback();
  assert.equal(duplicate.type, 'failed');
  assert.equal(f.calls.length, 1);
  assert.equal(f.disposals(), 1);
  assertNoCredentials(duplicate);
});

test('caller cancellation before capture closes the fake browser without a profile request', async t => {
  const controller = new AbortController();
  const f = await loginFixture(t, {}, { signal: controller.signal });
  controller.abort(new Error('fixture-login-cancelled'));
  await assert.rejects(f.result.callback(), /fixture-login-cancelled/);
  assert.equal(f.captures.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.disposals(), 1);
});

test('callback cancellation during capture never validates the cancelled credentials', async t => {
  const started = deferred();
  const release = deferred();
  t.after(() => release.resolve(credentials()));
  const f = await loginFixture(t, {}, { credentials: async () => { started.resolve(); return release.promise; } });
  const controller = new AbortController();
  const pending = f.result.callback(undefined, { signal: controller.signal });
  const rejected = assert.rejects(pending, /fixture-callback-cancelled/);
  await started.promise;
  controller.abort(new Error('fixture-callback-cancelled'));
  release.resolve(credentials());
  await rejected;
  assert.equal(f.calls.length, 0);
  assert.equal(f.disposals(), 1);
});

test('malformed profile data during browser import fails and disposes the fake browser', async t => {
  const f = await loginFixture(t, { profile: {} });
  await assert.rejects(f.result.callback(), error => {
    assertNoCredentials(error);
    return error instanceof Error;
  });
  assert.equal(f.callsFor('GET', profile).length, 1);
  assert.equal(f.disposals(), 1);
  assert.equal((await f.result.callback()).type, 'failed');
});

test('a nonzero browser profile envelope is never accepted even when it contains a user', async t => {
  const f = await loginFixture(t, { routes: { ['GET ' + profile]: (_req, res) => json(res, 200, { code: 1, data: { id: 1 } }) } });
  await assert.rejects(f.result.callback());
  assert.equal(f.disposals(), 1);
  assert.equal(f.saved.length, 0);
});

test('login deadline aborts a fake browser callback and releases its resources', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await loginFixture(t);
  t.mock.timers.tick(30001);
  await assert.rejects(f.result.callback(), /登录超时/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.disposals(), 1);
});

test('a failing injected launcher propagates the launch failure without a profile request', async t => {
  const f = await fixture(t);
  let launches = 0;
  await assert.rejects(browserLogin({ consoleBaseURL: f.root, timeoutMs: 1000, loginTimeoutMs: 30000 }, {
    launch: async () => { launches++; throw new Error('fixture-launch-failed'); },
  }), /fixture-launch-failed/);
  assert.equal(launches, 1);
  assert.equal(f.calls.length, 0);
});
