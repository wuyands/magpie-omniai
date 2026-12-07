export const PROVIDER = 'omniai';
export const DEFAULT_CONSOLE = 'https://sub.omniai.cc';

export function settings(options = {}) {
  const root = new URL(options.consoleBaseURL || DEFAULT_CONSOLE);
  if (!['http:', 'https:'].includes(root.protocol) || root.username || root.password || root.search || root.hash)
    throw new Error('consoleBaseURL 须为不含认证信息、查询参数或片段的 HTTP(S) 地址');
  const timeoutMs = options.timeoutMs ?? 20000;
  const loginTimeoutMs = options.loginTimeoutMs ?? 300000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000)
    throw new Error('timeoutMs 须为 1000–120000 的整数');
  if (!Number.isInteger(loginTimeoutMs) || loginTimeoutMs < 30000 || loginTimeoutMs > 900000)
    throw new Error('loginTimeoutMs 须为 30000–900000 的整数');
  if (options.browserPath !== undefined && (typeof options.browserPath !== 'string' || !options.browserPath.trim()))
    throw new Error('browserPath 须为浏览器可执行文件路径');
  return { consoleBaseURL: root.href.replace(/\/+$/, ''), timeoutMs, loginTimeoutMs, browserPath: options.browserPath };
}

export function token(value) {
  return typeof value === 'string' ? value.trim().replace(/^Bearer\s+/i, '') : '';
}

export function jwtExpiry(value) {
  try {
    const { exp } = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : 0;
  } catch { return 0; }
}

export class ServiceError extends Error {
  constructor(status, reason = '', paused = false) {
    super(`OmniAI 请求失败（HTTP ${status}${reason ? ', ' + reason : ''}）`);
    this.status = status;
    this.reason = reason;
    this.paused = paused;
  }
}

// Remote message text can contain credentials. Only preserve enumerated reasons.
export async function jsonRequest(url, { bearer, method = 'GET', body, signal, timeoutMs = 20000 } = {}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const headers = new Headers({ accept: 'application/json', 'x-user-ui-request': '1', 'accept-language': 'zh' });
  if (bearer) headers.set('authorization', 'Bearer ' + token(bearer));
  if (body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(url, { method, headers, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let value;
  try { value = await response.json(); }
  catch { throw new ServiceError(response.status, 'INVALID_JSON'); }
  const rawReason = value?.reason ?? value?.error?.reason ?? value?.code;
  const reason = typeof rawReason === 'string' && /^[A-Z0-9_]{1,80}$/.test(rawReason) ? rawReason : '';
  if (!response.ok || value?.code !== 0)
    throw new ServiceError(response.status, reason, value?.message === '每日签到已暂停');
  if (value.data === null || typeof value.data !== 'object' || Array.isArray(value.data))
    throw new ServiceError(response.status, 'INVALID_DATA');
  return value.data;
}

function waitFor(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => { signal.removeEventListener('abort', aborted); reject(signal.reason); };
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(value => { signal.removeEventListener('abort', aborted); resolve(value); },
      error => { signal.removeEventListener('abort', aborted); reject(error); });
  });
}

export function consoleClient(input, options) {
  const refreshing = new Map();
  const saving = new Map();
  async function renew(getAuth, stale, signal) {
    const auth = await getAuth();
    if (!auth?.metadata?.consoleToken) throw new ServiceError(401, 'SESSION_REMOVED');
    if (auth.metadata.consoleToken !== stale.metadata.consoleToken) return auth;
    const md = auth.metadata;
    if (!md.refreshToken) throw new ServiceError(401, 'SESSION_EXPIRED');
    const sessionKey = JSON.stringify([md.refreshToken, md.consoleToken]);
    const account = input?.magpie?.account?.(PROVIDER) ?? auth.key;
    const saveKey = JSON.stringify([account, sessionKey]);
    let pendingSave = saving.get(saveKey);
    if (!pendingSave) {
      for (const [key, entry] of refreshing) if (entry.until < Date.now()) refreshing.delete(key);
      let entry = refreshing.get(sessionKey);
      if (!entry) {
        const promise = jsonRequest(options.consoleBaseURL + '/api/v1/auth/refresh', {
          method: 'POST', body: { refresh_token: md.refreshToken }, timeoutMs: options.timeoutMs,
        }).then(data => {
          const access = token(data.access_token), refresh = token(data.refresh_token);
          const seconds = data.expires_in;
          if (!access || !refresh || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
            throw new ServiceError(401, 'INVALID_REFRESH_RESPONSE');
          return { consoleToken: access, refreshToken: refresh, expiresAt: Date.now() + seconds * 1000 };
        });
        entry = { promise, until: Date.now() + 60000 };
        refreshing.set(sessionKey, entry);
        promise.catch(() => { if (refreshing.get(sessionKey) === entry) refreshing.delete(sessionKey); });
      }
      pendingSave = (async () => {
        const rotated = await entry.promise;
        const latest = await getAuth();
        if (!latest?.metadata?.consoleToken) throw new ServiceError(401, 'SESSION_REMOVED');
        if (latest.key !== auth.key || latest.metadata.consoleToken !== md.consoleToken) return latest;
        if (!input?.client?.auth?.set) throw new ServiceError(401, 'AUTH_PERSISTENCE_REQUIRED');
        const updated = { ...latest, metadata: { ...latest.metadata, ...rotated } };
        await input.client.auth.set({ path: { id: PROVIDER }, body: updated });
        return updated;
      })();
      saving.set(saveKey, pendingSave);
      pendingSave.finally(() => { if (saving.get(saveKey) === pendingSave) saving.delete(saveKey); }).catch(() => {});
    }
    return waitFor(pendingSave, signal);
  }
  async function request(getAuth, path, { method = 'GET', signal } = {}) {
    signal?.throwIfAborted();
    let auth = await getAuth();
    signal?.throwIfAborted();
    if (!token(auth?.metadata?.consoleToken)) throw new ServiceError(401, 'SESSION_REQUIRED');
    const expiresAt = auth.metadata.expiresAt || jwtExpiry(auth.metadata.consoleToken);
    let renewed = false;
    if (auth.metadata.refreshToken && expiresAt && expiresAt <= Date.now() + 30000) {
      auth = await renew(getAuth, auth, signal); renewed = true;
    }
    const call = current => jsonRequest(options.consoleBaseURL + path, {
      bearer: current.metadata.consoleToken, method, signal, timeoutMs: options.timeoutMs,
    });
    try { return await call(auth); }
    catch (error) {
      if (error.status !== 401 || !auth.metadata.refreshToken || renewed) throw error;
      const latest = await getAuth();
      auth = latest?.metadata?.consoleToken !== auth.metadata.consoleToken ? latest : await renew(getAuth, auth, signal);
      return call(auth);
    }
  }
  return { request };
}

export async function importSession(options, credentials, { signal } = {}) {
  const consoleToken = token(credentials?.consoleToken);
  if (!consoleToken) return { type: 'failed', error: '请填写控制台 auth_token' };
  let auth = { type: 'api', key: 'omniai-session-pending', metadata: {
    consoleToken, refreshToken: token(credentials?.refreshToken),
    expiresAt: Number(credentials?.expiresAt) || jwtExpiry(consoleToken),
  } };
  const client = consoleClient({ client: { auth: { set: async ({ body }) => { auth = body; } } } }, options);
  const result = await client.request(async () => auth, '/api/v1/user/profile', { signal });
  const user = result.user ?? result;
  if (!/^\d+$/.test(String(user?.id ?? '')) || Number(user.id) <= 0)
    throw new ServiceError(200, 'INVALID_PROFILE');
  return { type: 'success', key: 'omniai-session-' + user.id,
    metadata: { ...auth.metadata, userId: String(user.id),
      ...(typeof user.email === 'string' ? { email: user.email } : {}) } };
}

export function creditNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()))) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}
