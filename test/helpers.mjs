import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import OmniAI from '../index.mjs';

export const OLD_ACCESS = 'fixture-console-old';
export const OLD_REFRESH = 'fixture-refresh-old';
export const NEW_ACCESS = 'fixture-console-new';
export const NEW_REFRESH = 'fixture-refresh-new';
export const PROFILE = { id: 1, email: 'fixture@example.invalid', balance: '42.5000' };
export const RENEWED = { access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 };
export const envelope = data => ({ code: 0, data });
export const jwt = exp => 'fixture.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature';

// Field names are from work/omniai-inspect/calendar.lines.txt:225-250,341-385.
export function status(overrides = {}) {
  return {
    enabled: true,
    checked_in: false,
    can_checkin: true,
    amount: '10.2500',
    streak: 2,
    month: '2026-12',
    month_count: 2,
    month_total: '20.5000',
    period_key: '2026-12-07',
    tomorrow_amount: '20.2500',
    base_amount: '10.2500',
    next_reset_at: '2026-12-07T16:00:00Z',
    registered_date: '2026-12-01',
    first_claim_date: '2026-12-01',
    history: [],
    ...overrides,
  };
}

export function session(overrides = {}) {
  const { metadata, ...rest } = overrides;
  return {
    type: 'api', key: 'omniai-session-1', ...rest,
    metadata: {
      consoleToken: OLD_ACCESS, refreshToken: OLD_REFRESH,
      expiresAt: Date.now() + 3_600_000, userId: '1',
      ...metadata,
    },
  };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function json(res, httpStatus, value) {
  res.writeHead(httpStatus, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

export async function fixture(t, { routes = {}, initialAuth = session(), checkinStatus = {}, profile = PROFILE, save } = {}) {
  const calls = [];
  const saved = [];
  const errors = [];
  let auth = structuredClone(initialAuth);
  let claimed = false;
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const call = { method: req.method, url: req.url, headers: { ...req.headers }, body };
      calls.push(call);
      const handler = routes[`${call.method} ${call.url}`];
      if (handler) return await handler(req, res, call);
      if (call.method === 'GET' && call.url === '/api/v1/user/profile')
        return json(res, 200, envelope(profile));
      if (call.method === 'GET' && call.url === '/api/checkin/status')
        return json(res, 200, envelope(status({ checked_in: claimed, can_checkin: !claimed, ...checkinStatus })));
      if (call.method === 'POST' && call.url === '/api/checkin') {
        claimed = true;
        return json(res, 200, envelope({ amount: '10.2500' }));
      }
      if (call.method === 'POST' && call.url === '/api/v1/auth/refresh')
        return json(res, 200, envelope(RENEWED));
      return json(res, 404, { code: 404, reason: 'UNEXPECTED_FIXTURE_ROUTE' });
    } catch (error) {
      errors.push(error);
      if (!res.headersSent && !res.destroyed) json(res, 500, { code: 500, reason: 'FIXTURE_HANDLER_FAILED' });
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    assert.deepEqual(errors, [], 'HTTP fixture handlers must complete without internal errors');
  });
  const root = `http://127.0.0.1:${server.address().port}`;
  const input = { client: { auth: { set: async update => {
    saved.push(structuredClone(update));
    if (save) await save(update);
    auth = structuredClone(update.body);
  } } } };
  const plugin = await OmniAI(input, { consoleBaseURL: root, timeoutMs: 1000 });
  return {
    plugin, calls, saved, root, input,
    getAuth: async () => structuredClone(auth),
    setAuth: value => { auth = structuredClone(value); },
    callsFor: (method, url) => calls.filter(call => call.method === method && call.url === url),
  };
}

export function assertBearer(call, value = OLD_ACCESS) {
  assert.equal(call.headers.authorization, 'Bearer ' + value);
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers['x-api-key'], undefined);
  assert.equal(call.headers['x-user-ui-request'], '1');
}

export function assertNoCredentials(value, secrets = [OLD_ACCESS, OLD_REFRESH, NEW_ACCESS, NEW_REFRESH]) {
  const text = value instanceof Error ? String(value.stack ?? value) : JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), 'public results must redact fixture credentials');
}
