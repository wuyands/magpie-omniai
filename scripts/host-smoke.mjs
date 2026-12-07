// Integration with the unmodified official Magpie plugin host; fixture accounts only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HOST_COMMIT = '08a0c64c4ade7072791266e0a92798b9d7d8fd6d';
const HOST_SHA256 = 'a972f89ed3651096e47574b0a9deb74eedbd26386a6f664e199a4770fa833b4f';
const project = fileURLToPath(new URL('../', import.meta.url));
const pending = new Map();
const checks = [];
const calls = [];
let temporary, child, lines, deadline, closed;
let serial = 0;
let invalidateFirst = false;
let refreshes = 0;
const claimed = new Set();
const oldToken = 'host-fixture-access-one';
const newToken = 'host-fixture-access-one-renewed';
const secondToken = 'host-fixture-access-two';
const oldRefresh = 'host-fixture-refresh-one';
const newRefresh = 'host-fixture-refresh-one-renewed';
const sendJSON = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};
const server = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const bytes of req) body += bytes;
    calls.push({ method: req.method, path: req.url });
    if (req.url === '/api/v1/auth/refresh' && req.method === 'POST') {
      assert.equal(JSON.parse(body).refresh_token, oldRefresh);
      refreshes++;
      return sendJSON(res, 200, { code: 0, data: { access_token: newToken, refresh_token: newRefresh, expires_in: 3600 } });
    }
    const bearer = req.headers.authorization;
    const id = bearer === 'Bearer ' + secondToken ? 2 : bearer === 'Bearer ' + newToken ||
      (!invalidateFirst && bearer === 'Bearer ' + oldToken) ? 1 : 0;
    if (!id) return sendJSON(res, 401, { code: 401 });
    assert.equal(req.headers['x-user-ui-request'], '1');
    if (req.url === '/api/v1/user/profile' && req.method === 'GET')
      return sendJSON(res, 200, { code: 0, data: { id, email: `host-${id}@example.invalid`, balance: id === 1 ? 42.5 : 9 } });
    if (req.url === '/api/checkin/status' && req.method === 'GET')
      return sendJSON(res, 200, { code: 0, data: { enabled: true, checked_in: claimed.has(id),
        can_checkin: !claimed.has(id), streak: id === 1 ? 3 : 1, next_reset_at: new Date(Date.now() + 3600000).toISOString() } });
    if (req.url === '/api/checkin' && req.method === 'POST') {
      assert.equal(body, '');
      if (claimed.has(id)) return sendJSON(res, 409, { code: 409 });
      claimed.add(id);
      return sendJSON(res, 200, { code: 0, data: { amount: '10.25', streak: id === 1 ? 3 : 1 } });
    }
    return sendJSON(res, 404, { code: 404 });
  } catch { sendJSON(res, 500, { code: 500, reason: 'FIXTURE_FAILED' }); }
});
function rejectAll(error) {
  for (const call of pending.values()) { clearTimeout(call.timer); call.reject(error); }
  pending.clear();
}
function rpc(method, params = {}) {
  const id = ++serial;
  return new Promise((resolveCall, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' RPC timed out')); }, 10000);
    pending.set(id, { resolve: resolveCall, reject, timer });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}
try {
  if (!process.env.MAGPIE_HOST_JS || !process.env.BUN_BIN)
    throw new Error('Set MAGPIE_HOST_JS and BUN_BIN; official host commit: ' + HOST_COMMIT);
  const host = resolve(process.env.MAGPIE_HOST_JS);
  assert.equal(createHash('sha256').update(await readFile(host)).digest('hex'), HOST_SHA256, 'official host must match pinned commit');
  await mkdir(join(project, '.smoke'), { recursive: true });
  temporary = await mkdtemp(join(project, '.smoke', 'host-'));
  const authPath = join(temporary, 'auth.json');
  const home = join(temporary, 'home');
  await mkdir(home);
  await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
  const root = 'http://127.0.0.1:' + server.address().port;
  const guard = join(temporary, 'fixture-only-fetch.mjs');
  await writeFile(guard, `const original = globalThis.fetch;\nconst allowed = ${JSON.stringify(root)};\nglobalThis.fetch = function(input, init) {\nconst url = new URL(input instanceof Request ? input.url : input);\nif (url.origin !== allowed) throw new Error('Non-fixture fetch blocked');\nreturn original(input, init);\n};\n`);
  child = spawn(resolve(process.env.BUN_BIN), ['--no-install', '--preload', guard, host], {
    cwd: temporary, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, USERPROFILE: home,
      XDG_CONFIG_HOME: join(temporary, 'config'), XDG_CACHE_HOME: join(temporary, 'cache') },
  });
  closed = new Promise(yes => child.once('close', yes));
  child.once('error', rejectAll);
  child.once('exit', () => rejectAll(new Error('Official host exited')));
  child.stdin.on('error', rejectAll);
  child.stderr.on('data', () => {});
  lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const call = pending.get(msg.id);
    if (!call || (!Object.hasOwn(msg, 'result') && !msg.error)) return;
    clearTimeout(call.timer); pending.delete(msg.id);
    if (msg.error) call.reject(new Error('Official host RPC failed')); else call.resolve(msg.result);
  });
  deadline = setTimeout(() => { rejectAll(new Error('Host smoke exceeded 25 seconds')); child.kill(); }, 25000);
  const initial = await rpc('init', { authPath, directory: temporary,
    plugins: [{ spec: 'magpie-omniai', target: project, options: { consoleBaseURL: root, timeoutMs: 3000 } }] });
  assert.equal(initial.plugins.length, 1);
  assert.equal(initial.plugins[0].error, undefined);
  checks.push('unmodified official host imports plugin');
  const prompt = await rpc('prompt', { provider: 'omniai', method: 1 });
  assert.equal(prompt.prompt.type, 'password');
  assert.equal(prompt.prompt.key, 'consoleToken');
  const first = await rpc('apiKey', { provider: 'omniai', method: 1,
    inputs: { consoleToken: oldToken, refreshToken: oldRefresh } });
  assert.equal(first.ok, true);
  assert.ok(first.account);
  const stored = JSON.parse(await readFile(authPath, 'utf8'));
  assert.equal(stored[first.account].key, 'omniai-session-1');
  assert.equal(stored[first.account].metadata.consoleToken, oldToken);
  checks.push('keyless password import persists verified session');
  const before = (await rpc('providers')).find(row => row.id === 'omniai');
  assert.equal(before.signedIn, true);
  assert.equal(before.checkin, true);
  assert.equal(before.usage, true);
  assert.equal(before.methods[1].keyless, true);
  assert.deepEqual(before.models, []);
  checks.push('signed-in checkin-only provider with zero models');
  invalidateFirst = true;
  const result = await rpc('checkin', { provider: 'omniai', account: first.account });
  assert.equal(result.outcome, 'claimed');
  assert.equal(result.credit, 10.25);
  assert.equal(result.streak, 3);
  assert.ok(Date.parse(result.until) > Date.now());
  assert.equal(refreshes, 1);
  const rotated = JSON.parse(await readFile(authPath, 'utf8'));
  assert.equal(rotated[first.account].metadata.consoleToken, newToken);
  assert.equal(rotated[first.account].metadata.refreshToken, newRefresh);
  checks.push('401 refresh rotates and persists the account before successful claim');
  assert.equal((await rpc('checkin', { provider: 'omniai', account: first.account })).outcome, 'done');
  assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/api/checkin').length, 1);
  const usage = await rpc('usage', { provider: 'omniai', account: first.account });
  assert.equal(usage.balance, '42.5');
  assert.equal(usage.windows[0].balance, 42.5);
  assert.equal(usage.windows[0].used, null);
  checks.push('duplicate check is read-only and usage retains a numeric balance');
  const second = await rpc('apiKey', { provider: 'omniai', method: 1, inputs: { consoleToken: secondToken } });
  assert.equal(second.ok, true);
  assert.notEqual(second.account, first.account);
  assert.equal((await rpc('checkin', { provider: 'omniai', account: second.account })).outcome, 'claimed');
  const after = (await rpc('providers')).find(row => row.id === 'omniai');
  assert.equal(after.accounts.length, 2);
  const accounts = JSON.parse(await readFile(authPath, 'utf8'));
  assert.equal(accounts[first.account].metadata.consoleToken, newToken);
  assert.equal(accounts[second.account].metadata.consoleToken, secondToken);
  assert.equal(refreshes, 1);
  checks.push('two account sessions and claims remain isolated');
  console.log(JSON.stringify({ status: 'PASS', officialCommit: HOST_COMMIT, checks }, null, 2));
} finally {
  clearTimeout(deadline);
  rejectAll(new Error('Test complete'));
  lines?.close();
  if (child) { child.stdin.end(); child.kill(); await closed; }
  await new Promise(yes => { server.close(yes); server.closeAllConnections(); });
  // temporary is the exact directory created by mkdtemp under this project.
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
