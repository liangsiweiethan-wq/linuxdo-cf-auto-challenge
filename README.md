# LINUX DO 自动过盾

Tampermonkey 用户脚本：在 linux.do 及其子站上监听 Cloudflare 挑战响应，弹出同源 `/challenge` 小窗完成验证，验证通过后自动收起并刷新页面。

- 当前版本：`1.4.2`
- 适用站点：`https://linux.do/*`、`https://*.linux.do/*`
- 运行环境：Tampermonkey（`@run-at document-start`，`@grant none`）

## 安装

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展。
2. 打开 `auto-challenge.user.js`（本地文件或原始 URL），Tampermonkey 会弹出安装页，点「安装」。
3. 确认脚本列表里「LINUX DO 自动过盾」为启用状态。

更新：重复第 2 步，Tampermonkey 会显示「更新」。

## 它做什么

| 场景 | 行为 |
| --- | --- |
| 任意接口响应带 `cf-mitigated: challenge`，或网页格式的 403 / 429 | 右下角弹出小窗，iframe 指向同源 `/challenge` |
| 小窗内挑战完成，`/challenge` 返回 404 / 200 且无 `cf-mitigated` | 连续确认两次后收起小窗并刷新当前页 |
| 主文档本身是 Cloudflare 全页盾 | 不弹窗、不点击，只做被动监控；Cloudflare 放行后帮它刷回原页面 |
| 正在写 Discourse 帖子（composer 打开） | 不自动刷新，只弹一条提示，草稿不丢 |
| `/challenge` 返回 429 限流且当前页已正常 | 小窗自动收起，探测间隔指数退避到 30 秒 |
| 多个标签页同时被拦 | 通过 `BroadcastChannel` 同步，任一标签页过盾后其余自动收起 |
| 后台标签页 | 不抢弹窗，切回前台才开 |

## 判定逻辑

核心原则：**只有 `/challenge` 的真实响应是权威判据**。

- 触发：`fetch` / `XHR` 响应头带 `cf-mitigated: challenge`，或 `text/html` 的 403 / 429。
- 放行：`/challenge` 返回 404 / 200 / 3xx 且没有 `cf-mitigated: challenge`。
- DOM 特征（`window._cf_chl_opt`、`#challenge-stage`、`challenges.cloudflare.com` iframe、`/cdn-cgi/challenge-platform/` 脚本）只用来判断小窗里是不是还挂着未完成的验证，不参与“过没过”的最终判定。
- 文本匹配统一走 `innerText`，避免 `noscript` 里常驻的挑战提示文案造成误判；新版挑战页随机化的 class / id 不参与识别。

### 可调参数

脚本顶部集中定义：

| 常量 | 默认 | 含义 |
| --- | --- | --- |
| `PROBE_TIMEOUT_MS` | 6000 | `/challenge` 探测超时 |
| `EVAL_INTERVAL_MS` | 1500 | 主轮询间隔 |
| `PROBE_INTERVAL_MS` | 4000 | 主动探测间隔 |
| `PROBE_BACKOFF_MAX_MS` | 30000 | 429 限流退避上限 |
| `FRAME_LOAD_SETTLE_MS` | 1200 | iframe load 后等待挑战挂件渲染 |
| `RELOAD_GUARD_MS` | 15000 | 刷新防循环窗口 |
| `TOP_LEVEL_GRACE_MS` | 4000 | 顶层全页盾自解宽限 |
| `TOP_LEVEL_WATCH_MS` | 2000 | 顶层全页盾轮询间隔 |
| `STALL_MS` | 90000 | 小窗停留多久后提示用户介入 |
| `CLEAR_CONFIRM_COUNT` | 2 | 连续多少次 clear 才收尾 |

## 调试

脚本在页面主世界暴露 `window.__bldCf`：

```js
window.__bldCf.version            // '1.4.2'
window.__bldCf.state()            // { phase, probe, modalOpen, hooksInstalled, ... }
```

默认只暴露只读接口。需要手动探测、开关小窗时，在页面脚本之前打开调试开关：

```js
window.__bldCfEnableDebug = true  // document-start 阶段设置
window.__bldCf.probe()            // 立刻探测一次 /challenge，返回 { clear, status, mitigated }
window.__bldCf.open()             // 手动打开小窗
window.__bldCf.close(false)       // 关闭小窗，不刷新
window.__bldCf.evaluate()         // 立刻跑一次状态判定
```

DOM 上的运行标记（跨 JS 世界可读）：

- `document.documentElement.dataset.bldCfScript`：脚本版本
- `document.documentElement.dataset.bldCfHook`：`ready` 表示 fetch / XHR 钩子已挂
- `document.documentElement.dataset.bldCfPhase`：`idle` / `challenging` / `passed` / `stalled`
- `document.documentElement.dataset.bldCfTopLevel`：`1` 表示当前文档是顶层全页盾

## 测试

```bash
npm install
npx playwright install chromium
npm test
```

`tests/e2e.mjs` 用 Playwright 拦截 `https://linux.do/**` 模拟 Cloudflare 挑战，覆盖 20 个场景（31 项断言）：403 触发与放行刷新、持续挑战不刷新、顶层全页盾不弹窗、草稿保护、404 内嵌 Turnstile 不提前收尾、随机 class 挑战页识别、顶层放行后自动刷回、顶层不放行不刷新、非目标主机不受影响、429 自收与退避、后台标签页不抢弹窗、正常页 Turnstile 组件不误判、单次 clear 不重复计数、隐藏标签页 fetch 触发不弹窗、重复注入只留一个弹窗、伪造 frame 消息被忽略、手动关闭后的冷却期、Discourse 源站 403 不弹窗、跨标签 CLEARED 清挂起请求。

环境变量：

- `PLAYWRIGHT_CHROMIUM`：指定 Chromium 可执行文件路径（不设则用 Playwright 自带）
- `SCRIPT_PATH`：指定被测脚本路径，默认仓库根目录的 `auto-challenge.user.js`

## 已知边界

- 顶层出现交互式「Verify you are human」时需要人工点一下：Turnstile 组件在跨域 iframe 里，页面脚本无法代点。脚本会在旁边提示并等待 Cloudflare 自己放行。
- 只对 `linux.do` 及其子域生效；其它站点完全不受影响（脚本开头有主机校验）。
- 不读取、不上传任何用户数据；所有请求都是同源 `/challenge` 探测，`credentials: 'include'` 仅用于携带站点自身的 Cloudflare 放行 cookie。

## 目录结构

```
auto-challenge.user.js   用户脚本本体
tests/e2e.mjs            Playwright 端到端回归
package.json             npm 脚本与测试依赖
CHANGELOG.md             版本记录
LICENSE                  MIT
```

## 许可

MIT
