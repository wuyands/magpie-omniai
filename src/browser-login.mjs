import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { importSession, token } from './client.mjs';

export async function findBrowser(configured, env = process.env, platform = process.platform) {
  const candidates = configured ? [resolve(configured)] : platform === 'win32' ? [
    join(env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    join(env.PROGRAMFILES || 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
    join(env.PROGRAMFILES || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')] : []),
  ] : platform === 'darwin' ? [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : (env.PATH || '').split(delimiter).filter(Boolean).flatMap(dir =>
    ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser'].map(name => join(dir, name)));
  for (const path of candidates) { try { await access(path); return path; } catch {} }
  throw new Error('网页登录需要本机 Edge/Chrome/Chromium；可用 browserPath 指定浏览器可执行文件');
}

// This connection belongs to the temporary login browser only, never a user's existing browser.
export class CDP {
  constructor(socket) {
    this.socket = socket;
    this.serial = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      let message; try { message = JSON.parse(String(event.data)); } catch { return; }
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id); clearTimeout(call.timer);
      if (message.error) call.reject(new Error('登录浏览器操作失败')); else call.resolve(message.result);
    });
    const closed = () => {
      for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(new Error('登录窗口已关闭')); }
      this.pending.clear();
    };
    socket.addEventListener('close', closed);
    socket.addEventListener('error', closed);
  }
  static async connect(url, signal) {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1') throw new Error('登录调试连接须为本机地址');
    const socket = new WebSocket(url);
    signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
    await new Promise((resolve, reject) => {
      const cleanup = () => { socket.removeEventListener('open', opened); socket.removeEventListener('error', failed); signal?.removeEventListener('abort', aborted); };
      const opened = () => { cleanup(); resolve(); };
      const failed = () => { cleanup(); reject(new Error('连接登录浏览器失败')); };
      const aborted = () => { cleanup(); socket.close(); reject(signal.reason); };
      socket.addEventListener('open', opened, { once: true });
      socket.addEventListener('error', failed, { once: true });
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
    });
    return new CDP(socket);
  }
  call(method, params = {}, sessionId) {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('登录窗口已关闭'));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('登录浏览器响应超时')); }, 5000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch {
        clearTimeout(timer); this.pending.delete(id);
        reject(new Error('登录浏览器连接已关闭'));
      }
    });
  }
  close() { this.socket.close(); }
}

export async function launchBrowser(options, signal) {
  const executable = await findBrowser(options.browserPath);
  const profile = await mkdtemp(join(tmpdir(), 'magpie-omniai-login-'));
  let child, cdp, spawnError;
  let disposing;
  function dispose() {
    if (disposing) return disposing;
    disposing = (async () => {
      signal?.removeEventListener('abort', aborted);
      try { await cdp?.call('Browser.close'); } catch {}
      cdp?.close();
      if (child && child.exitCode === null) child.kill();
      // profile is the exact directory returned by mkdtemp above.
      await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
    })();
    return disposing;
  }
  const aborted = () => { dispose().catch(() => {}); };
  try {
    signal?.throwIfAborted();
    child = spawn(executable, [
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      '--disable-sync', '--new-window', options.consoleBaseURL + '/login',
    ], { stdio: 'ignore', windowsHide: false });
    child.on('error', error => { spawnError = error; });
    signal?.addEventListener('abort', aborted, { once: true });
    const until = Date.now() + 20000;
    let endpoint;
    while (!endpoint) {
      signal?.throwIfAborted();
      if (spawnError) throw new Error('启动登录浏览器失败，请检查 browserPath');
      if (Date.now() > until) throw new Error('登录浏览器启动超时，请检查浏览器调试策略');
      try {
        const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
        if (/^\d+$/.test(port) && path?.startsWith('/devtools/browser/')) endpoint = `ws://127.0.0.1:${port}${path}`;
      } catch {}
      if (!endpoint) await delay(100, undefined, { signal });
    }
    cdp = await CDP.connect(endpoint, signal);
    const attached = new Map();
    return {
      async credentials() {
        const { targetInfos } = await cdp.call('Target.getTargets');
        const base = new URL(options.consoleBaseURL);
        for (const target of targetInfos || []) {
          if (target.type !== 'page') continue;
          let url; try { url = new URL(target.url); } catch { continue; }
          if (url.origin !== base.origin || !(url.pathname === base.pathname || url.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/'))) continue;
          try {
            let sessionId = attached.get(target.targetId);
            if (!sessionId) {
              ({ sessionId } = await cdp.call('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
              attached.set(target.targetId, sessionId);
            }
            const result = await cdp.call('Runtime.evaluate', { returnByValue: true, expression:
              `location.origin === ${JSON.stringify(base.origin)} ? ({consoleToken:localStorage.getItem('auth_token'),refreshToken:localStorage.getItem('refresh_token'),expiresAt:Number(localStorage.getItem('token_expires_at'))||0}) : null` }, sessionId);
            const value = result.result?.value;
            if (token(value?.consoleToken)) return { ...value, targetId: target.targetId };
          } catch {
            attached.delete(target.targetId); // Navigation can invalidate a page's execution context.
          }
        }
        return null;
      },
      dispose,
    };
  } catch (error) { await dispose(); throw error; }
}

export async function browserLogin(options, { signal, launch = launchBrowser } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('OmniAI 网页登录超时，请重新登录')), options.loginTimeoutMs ?? 300000);
  timeout.unref?.();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let browser;
  try { browser = await launch(options, combined); }
  catch (error) { clearTimeout(timeout); throw error; }
  let used = false;
  return {
    url: options.consoleBaseURL + '/login', opened: true, method: 'auto',
    instructions: '请在独立浏览器窗口登录 OmniAI。登录后自动导入签到会话并关闭窗口，无需 API Key。',
    async callback(_code, { signal: callbackSignal } = {}) {
      if (used) return { type: 'failed', error: '此登录流程已结束，请重新登录' };
      used = true;
      const waiting = callbackSignal ? AbortSignal.any([combined, callbackSignal]) : combined;
      try {
        for (;;) {
          waiting.throwIfAborted();
          const captured = await browser.credentials();
          if (captured) {
            try {
              const result = await importSession(options, captured, { signal: waiting });
              const latest = await browser.credentials();
              waiting.throwIfAborted();
              if (result.type === 'success' && latest?.consoleToken === captured.consoleToken) return result;
            } catch (error) {
              if (error.status !== 401) throw error;
            }
          }
          await delay(750, undefined, { signal: waiting });
        }
      } finally {
        clearTimeout(timeout);
        controller.abort();
        await browser.dispose();
      }
    },
  };
}
