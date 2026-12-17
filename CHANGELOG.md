# Changelog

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
