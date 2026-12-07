import { PROVIDER, settings, consoleClient, importSession, creditNumber } from './src/client.mjs';
import { browserLogin } from './src/browser-login.mjs';

function nextReset(value) {
  const at = typeof value === 'number' ? value : Date.parse(value);
  if (Number.isFinite(at) && at > Date.now() && at < Date.now() + 48 * 3600000) return at;
  const offset = 8 * 3600000;
  return (Math.floor((Date.now() + offset) / 86400000) + 1) * 86400000 - offset;
}
const streakOf = value => Number.isInteger(value) && value >= 0 ? { streak: value } : {};

function failed(error) {
  if (error.paused) return { outcome: 'inactive', message: 'OmniAI 每日签到已暂停', until: nextReset() };
  if (/TURNSTILE|CAPTCHA/.test(error.reason ?? '')) return { outcome: 'captcha', message: '请在 OmniAI 网站完成验证后再签到' };
  if (error.status === 401) return { outcome: 'failed', message: 'OmniAI 控制台会话已过期，请重新登录' };
  if (error.status === 403) return { outcome: 'failed', message: 'OmniAI 返回 403，请在网站确认账号状态' };
  if (error.status === 429) return { outcome: 'failed', message: 'OmniAI 请求被限流（429），稍后由 Magpie 重试' };
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return { outcome: 'failed', message: 'OmniAI 请求超时，稍后由 Magpie 重试' };
  if (error.status) return { outcome: 'failed', message: `OmniAI 返回异常响应（HTTP ${error.status}），请查看网站签到状态` };
  return { outcome: 'failed', message: 'OmniAI 网络请求失败，请检查 Magpie 的网络或供应商代理设置' };
}

export default async function OmniAI(input = {}, options = {}) {
  const opts = settings(options);
  const api = consoleClient(input, opts);
  const inFlight = new Map();
  async function claim(getAuth) {
    let status;
    try {
      status = await api.request(getAuth, '/api/checkin/status');
      const until = nextReset(status.next_reset_at);
      if (status.enabled === false) return { outcome: 'inactive', message: 'OmniAI 每日签到已暂停', until };
      if (status.enabled !== true || typeof status.checked_in !== 'boolean')
        return { outcome: 'failed', message: 'OmniAI 签到状态字段异常，请查看网站签到状态' };
      if (status.checked_in) return { outcome: 'done', message: '今日已签到', until, ...streakOf(status.streak) };
      if (status.can_checkin !== true)
        return { outcome: 'failed', message: 'OmniAI 当前未允许签到，请查看网站签到状态' };
    } catch (error) { return failed(error); }
    try {
      // Only a definite 401 may trigger one refresh/retry in consoleClient.
      // Transport errors never replay this state-changing POST.
      const result = await api.request(getAuth, '/api/checkin', { method: 'POST' });
      const credit = creditNumber(result.amount);
      if (credit === undefined) return { outcome: 'failed', message: 'OmniAI 签到响应缺少有效奖励金额，请查看网站领取记录' };
      return { outcome: 'claimed', credit, message: `签到成功，获得 $${credit} 站内调用额度`,
        until: nextReset(result.next_reset_at ?? status.next_reset_at), ...streakOf(result.streak) };
    } catch (error) {
      if (error.status === 409) return { outcome: 'done', message: '今日已签到', until: nextReset(status.next_reset_at) };
      return failed(error);
    }
  }
  return {
    config: async config => {
      config.provider ??= {};
      config.provider[PROVIDER] = { ...config.provider[PROVIDER], name: 'OmniAI 每日签到',
        website: opts.consoleBaseURL, models: {} };
    },
    auth: {
      provider: PROVIDER,
      rotating: true,
      methods: [
        { type: 'oauth', label: '网页登录（推荐）', authorize: ({ signal } = {}) => browserLogin(opts, { signal }) },
        { type: 'api', keyless: true, label: '手动导入签到会话',
          prompts: [
            { type: 'password', key: 'consoleToken', message: 'OmniAI 网站 localStorage 的 auth_token' },
            { type: 'password', key: 'refreshToken', message: 'localStorage 的 refresh_token（可留空，用于自动续期）' },
          ],
          authorize: (inputs, context = {}) => importSession(opts, inputs, context),
        },
      ],
      async usage(getAuth, _provider, { signal } = {}) {
        if (!(await getAuth())?.metadata?.consoleToken)
          return { windows: [{ name: '站内余额', display: '登录 OmniAI 后显示站内余额' }] };
        try {
          const result = await api.request(getAuth, '/api/v1/user/profile', { signal });
          const user = result.user ?? result;
          const balance = creditNumber(user.balance);
          return { ...(typeof user.email === 'string' ? { user: user.email } : {}),
            ...(balance !== undefined ? { balance: String(balance),
              windows: [{ name: '站内余额', display: `$${balance} 站内调用额度`, balance, unit: 'USD' }] } : { windows: [] }) };
        } catch (error) { return { windows: [{ name: '站内余额', display: failed(error).message }] }; }
      },
      async checkin(getAuth) {
        const auth = await getAuth();
        if (!auth?.metadata?.consoleToken) return { outcome: 'ineligible', message: '请先登录 OmniAI 或导入签到会话' };
        const key = input?.magpie?.account?.(PROVIDER) ?? auth.key ?? auth.metadata.consoleToken;
        let pending = inFlight.get(key);
        if (!pending) {
          pending = claim(getAuth);
          inFlight.set(key, pending);
          pending.finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key); }).catch(() => {});
        }
        return pending;
      },
    },
  };
}
