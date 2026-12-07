# OmniAI 每日签到 · Magpie 插件

为 [OmniAI](https://sub.omniai.cc/) 提供每日自动签到、连续签到天数和站内余额显示。支持多账号、网页登录、手动导入会话和 refresh token 自动续期。插件仅注册签到供应商，不需要推理 API Key，也不会创建模型调用。

## 安装与启用

使用支持 `auth.checkin`、`keyless` 登录的新版 [Magpie](https://github.com/yetone/magpie) 和 Bun。Git 需要具有该私有仓库的读取权限。

```sh
magpie plugin add "git+https://github.com/wuyands/magpie-omniai.git"
magpie plugin login omniai
```

选择「网页登录（推荐）」，在插件打开的独立 Edge / Chrome / Chromium 窗口登录 OmniAI。完成网站验证后，插件验证会话、导入账号并关闭登录窗口。

然后在 **Magpie → Settings → Usage → Plugins → OmniAI 每日签到** 开启自动签到；新装插件默认关闭该开关。首次可点击签到按钮验证结果。Magpie 需要保持运行，电脑休眠或程序退出期间不会执行签到。

Magpie 使用自己的每日调度和失败重试；默认按北京时间自然日处理。插件同时返回网站的 `next_reset_at`，跟随网站重置时间。签到奖励和连续天数均取实际响应，界面中的 `$` 是 OmniAI 站内调用额度。

私有仓库认证可使用 Git credential helper，或 SSH：

```sh
magpie plugin add "git+ssh://git@github.com/wuyands/magpie-omniai.git"
```

也可以先通过 GitHub CLI 克隆，再添加本地路径：

```sh
gh repo clone wuyands/magpie-omniai
magpie plugin add /absolute/path/to/magpie-omniai
magpie plugin login omniai
```

Windows 本地示例：`magpie plugin add "D:\DSH CODE\magpie-omniai"`。

## 无桌面环境：手动导入签到会话

在自己的浏览器登录 [OmniAI 控制台](https://sub.omniai.cc/login)，打开开发者工具 → Application / Storage → Local Storage → `https://sub.omniai.cc`。

执行 `magpie plugin login omniai`，选择「手动导入签到会话」，填入：

| 登录字段 | 对应的网站存储键 | 用途 |
| --- | --- | --- |
| 控制台会话 | `auth_token` | 必填，访问个人资料和签到接口 |
| 刷新令牌 | `refresh_token` | 可选，保持会话自动续期 |

输入字段按密码处理。插件会读取个人资料验证会话，返回的账号标识是 `omniai-session-用户ID`。真实会话保存在 Magpie 本机的认证存储中。新增其他账号时再次登录即可。

## 更新

```sh
magpie plugin update "git+https://github.com/wuyands/magpie-omniai.git"
```

更新后重新启动 Magpie，使插件主机加载新版代码。本地路径安装时先在克隆目录执行 `git pull`，然后重新启动 Magpie。

## 可选配置

通常保留默认配置即可。插件接收以下 Magpie provider plugin options：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `consoleBaseURL` | `https://sub.omniai.cc` | 控制台地址，主要用于开发测试 |
| `timeoutMs` | `20000` | 单次 HTTP 请求超时，1000–120000 毫秒 |
| `loginTimeoutMs` | `300000` | 网页登录超时，30000–900000 毫秒 |
| `browserPath` | 自动查找 | Edge / Chrome / Chromium 可执行文件路径 |

网页登录使用临时浏览器配置目录和仅监听本机的调试端口，仅采集 OmniAI 域名下的 `auth_token`、`refresh_token`、`token_expires_at`。结束后关闭独立窗口并清理临时目录。

## 常见状态

| 显示 | 含义与处理 |
| --- | --- |
| 签到成功 | 服务器确认领取，显示实际奖励 |
| 今日已签到 | 状态已领取，或提交时服务器返回 409 |
| 每日签到已暂停 | 站点关闭活动，等待重新开放 |
| 会话已过期 | 重新执行登录；填写刷新令牌后可自动续期 |
| 请求被限流（429） | 等待 Magpie 后续重试 |
| 网站验证 | 在 OmniAI 网页完成验证后重试 |
| 返回异常响应 | 在网站查看签到记录；插件保留失败状态供后续重试 |

提交签到后的网络错误不会立即重复发送 POST。下一次任务先读取状态，降低响应丢失后重复提交的可能。401 会在具备刷新令牌时续期并重试一次。

## 开发与验证

零运行时第三方依赖，Node.js 22.8+。普通测试全部使用本机 HTTP 测试服务和虚构会话，不读取真实账号。

```sh
npm run check
npm test
```

官方主机集成测试：

```sh
MAGPIE_HOST_JS=/path/to/magpie/internal/plugin/host.js BUN_BIN=/path/to/bun npm run test:host
```

PowerShell：

```powershell
$env:MAGPIE_HOST_JS = 'D:\path\to\host.js'
$env:BUN_BIN = 'D:\path\to\bun.exe'
npm run test:host
```

测试脚本固定官方 Magpie 提交及 host 文件 SHA-256，验证插件导入、密码输入、会话持久化、零模型供应商、余额、签到、续期及多账号隔离。没有网站账号时，真实账号领取结果仍需在登录后点击一次签到确认。

适配依据：[官方 provider plugin 契约](https://github.com/yetone/magpie/blob/08a0c64c4ade7072791266e0a92798b9d7d8fd6d/docs/subsystems/provider-plugins.md)；OmniAI 公开签到页于 2026-12-07 提供的 `GET /api/checkin/status`、`POST /api/checkin`。本站使用独立签到接口。
