# Changelog

## 1.4.2

第二轮审阅（Kimi）修复：

- 手动关闭小窗（Esc / 黑纱 / ×）后进入 60 秒冷却，期间 fetch / XHR / 广播触发的自动弹窗一律忽略，站点轮询不会造成“关了又弹”。
- 只有响应头带 `cf-mitigated: challenge` 才当作 Cloudflare 挑战；`text/html` 的 403 / 429 兜底排除带 `x-discourse-route` / `x-discourse-username` 的 Discourse 源站响应，业务 403 不再误弹并刷新整页。
- 放行判定前先看小窗状态：iframe 还在加载（`frameBusy`）或读不到文档时不再白刷一次小窗，改为显示「正在加载验证页…」。
- 跨标签页收到 `CF_CHALLENGE_CLEARED` 时清掉本页挂起的待弹请求，切回前台不会再弹一次。
- 探测在途请求带会话代号：关闭后快速重开时另起一次探测，不再复用上一会话的在途请求导致最长 7 秒停在“正在检测验证状态…”。
- `state()` 返回 `probe` 的副本，页面脚本改返回值不再影响内部状态。
- 滚动锁改到 `documentElement.style.overflow`（原先写在 shadow root 的 `html.bld-modal-open` 规则永远匹配不到 `<html>`）。
- iframe 加载失败提示补上：`load` 后仍读不到文档就显示「验证页加载失败，点刷新重试」。
- 顶层监控跳过后台标签页；`CLEAR_CONFIRM_COUNT` 与各处超时值全部收进顶部常量块；`cf-mitigated: blocked` 这类非挑战 403 在主文档已正常时也会收起小窗。
- 广播节流（3 秒一次）；刷新小窗后 1.5 秒内忽略旧文档迟到的 `postMessage`。
- 清理死代码：`h()` 未用的 style/dataset 分支、重复的 fetch 引用、iframe 上报里父窗口不读的 `mitigated` 字段、无用的 `bld-modal__title-text` 包装；关闭弹窗时清除 `data-bld-cf-modal` 标记。
- 测试从 28 项扩到 31 项，新增：手动关闭冷却期、Discourse 源站 403 不弹窗、跨标签 CLEARED 清挂起请求。

## 1.4.1

审阅后修复（GLM 审阅 findings）：

- “连续两次 clear”改为按探测序号去重：同一次 404 响应只计一次，必须拿到新的响应才算第二次（修复 S1 类误放行）。
- 探测节流、429 指数退避、在途请求复用统一收进 `probeChallengeEndpoint()`，主循环、顶层监控、刷新小窗共用一套；顶层监控不再绕过退避。
- 引入 `probeGen` / `frameGen` 会话代号：关闭或重开小窗后，旧会话仍在飞的响应、旧 iframe 发来的 `postMessage` 一律丢弃，不再覆盖新状态。
- `postMessage` 校验 `ev.source === frameEl.contentWindow` 与版本号；`frameReport` 带有效期，刷新/重开/关闭时清空。
- 后台标签页限制覆盖所有入口：新增 `requestOpen()`，隐藏状态下任何来源（fetch 钩子、XHR、广播）都只挂起，切回前台再开。
- 脚本级幂等：入口 `window.__bldCfLoaded` 标记，重复注入直接退出，不再产生第二份状态机和重复弹窗。
- `frameBusy` 解锁定时器带会话归属并在关闭/刷新时清理，旧定时器不会提前解锁新会话。
- `closeChallengeModal(reason)` 区分 `verified` / `skip` / `dismiss`，只有确认过盾才广播 `CF_CHALLENGE_CLEARED`；“强制跳过”不再让其它标签页误以为已验证。
- `window.__bldCf` 只保留只读接口（`version`、`state()`）；会改状态的操作需在页面脚本之前设 `window.__bldCfEnableDebug = true` 才暴露。
- 429 健康页自收后 `phase` 保持 `passed`，不再被随后的关闭流程覆写成 `idle`。
- iframe DOM 读取缓存键加入 `frameGen`；删除未使用的 `frameLoadedAt`、`has404` 与错字注释。
- 测试从 23 项扩到 28 项，新增：单次 clear 不重复计数、隐藏标签页 fetch 触发不弹窗、重复注入只留一个弹窗、伪造 frame 消息被忽略。

## 1.4.0

- `/challenge` 返回 429 时对探测间隔做指数退避（上限 30 秒），不再自己把端点打到限流；非 429 时清零。
- `frameBusy`（iframe 加载中）期间跳过主动探测，避免与 iframe 抢同一条 `/challenge`。
- iframe 的 `load` 事件被 CSP 或扩展拦掉时，6 秒后自动释放 `frameBusy`，判定不会永久停摆。
- 跨标签页广播触发的弹窗在后台标签页先挂起，切回前台再打开；隐藏状态下跳过轮询。
- 顶层全页盾判定收紧：单独的 `challenges.cloudflare.com` iframe 不再算顶层盾，需要导航码 403/429、`_cf_chl_opt`，或「挑战标题 + 挑战节点」。
- 同一文档 1 秒内复用 `innerText` 读取结果，减少轮询开销。
- 弹窗补充 `role="dialog"` / `aria-modal`，打开时焦点落到关闭按钮。

## 1.3.2

- iframe `postMessage` 上报的导航状态改为兜底，不再覆盖主动探测结果（此前会在已放行时被反复写回 `clear=false`）。
- `/challenge` 返回 429 且主文档健康、小窗停留超过 12 秒时自动收起并提示。

## 1.3.1

- 挑战页 404 文案补充「找不到页面」。
- 主动探测间隔与 429 退避的基础实现。

## 1.3.0

- 重写判定逻辑：以 `/challenge` 的响应状态与 `cf-mitigated` 标头为权威判据，兼容 403 托管挑战、404 原站页内嵌 Turnstile 与随机 class 挑战页。
- 弹窗改用 Shadow DOM，隔离站点样式。
- 引入显式状态机（`idle` / `challenging` / `passed` / `stalled`）与 `window.__bldCf` 调试接口。
- 探测加 6 秒超时；过盾需连续两次 clear 确认。
- 顶层全页盾改为被动监控，放行后自动刷回原页面。
- 钩子安装幂等化（`__bldCfHooked_v1`）。

## 1.2.5

- 探测 `/challenge` 增加超时；修复 `evaluateChallengeFrame` 被 `challengeFrameBusy` 挡住的问题。
- 顶层挑战页按导航响应码与挑战节点做入口判定。
- 脚本运行标记改用 `markDom`，`document-start` 阶段根节点未就绪时不抛错。

## 1.1.0

- 区分 403 / 429 / 404 与“已验证成功”等状态，增加刷新防循环与编辑器草稿保护。

## 1.0.0

- 初始版本：监听 `cf-mitigated` 响应头，弹出同源 `/challenge` 小窗。
