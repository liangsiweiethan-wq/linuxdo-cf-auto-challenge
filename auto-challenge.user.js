// ==UserScript==
// @name         LINUX DO 自动过盾（Cloudflare 挑战检测与小窗验证）
// @namespace    https://linux.do/
// @version      1.4.2
// @description  监听全站请求的 cf-mitigated=challenge 响应标头并弹出同源 /challenge 小窗过盾；以 /challenge 实时响应状态与标头为权威判据，兼容 403 托管挑战、404 原站页内嵌 Turnstile 与随机 class 新版挑战页，带刷新防循环、草稿保护和顶层全页盾被动等待模式。
// @author       LINUX DO
// @match        https://linux.do/*
// @match        https://*.linux.do/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '1.4.2';

  // ----------------------------------------------------------------------- //
  // 站点范围：linux.do 及其子站（connect/cdk/credit.linux.do…）
  // ----------------------------------------------------------------------- //
  const LINUXDO_HOST_RE = /^([a-z0-9-]+\.)*linux\.do$/i;
  function isLinuxDoHost(hostname) {
    return LINUXDO_HOST_RE.test(String(hostname || ''));
  }
  if (!isLinuxDoHost(location.hostname)) return;

  // 整个脚本只初始化一次：重复注入时第二次直接退出，避免出现两份状态机、
  // 重复的 BroadcastChannel / message / visibilitychange 监听和同 ID 的弹窗。
  if (window.__bldCfLoaded) return;
  window.__bldCfLoaded = VERSION;

  // DOM 可见的运行标记：油猴的脚本世界与页面主世界隔离，dataset 是唯一跨世界可观测信号。
  // document-start 时 documentElement 可能还不存在，只能在解析出根节点时补写。
  function markDom(key, value) {
    try {
      if (document.documentElement) document.documentElement.dataset[key] = value;
    } catch (_) {}
  }
  function markScriptReady() {
    markDom('bldCfScript', VERSION);
    markDom('bldCfPhase', state.phase);
    markDom('bldCfHook', state.hooksInstalled ? 'ready' : 'pending');
  }

  // ----------------------------------------------------------------------- //
  // 时间参数：全部集中在这里，现场调参只改这一块。
  // ----------------------------------------------------------------------- //
  const PROBE_TIMEOUT_MS = 6000;      // /challenge 探测超时，防挑战期请求永久挂起
  const EVAL_INTERVAL_MS = 1500;      // 主轮询间隔
  const PROBE_INTERVAL_MS = 4000;     // /challenge 主动探测间隔（探得太勤会触发 429 限流）
  const PROBE_BACKOFF_MAX_MS = 30000; // 被 429 限流后的最长退避
  const FRAME_LOAD_SETTLE_MS = 1200;  // iframe load 后等 Cloudflare 挂件渲染
  const RELOAD_GUARD_MS = 15000;      // 刷新防循环窗口
  const TOP_LEVEL_GRACE_MS = 4000;    // 顶层挑战页自解宽限
  const TOP_LEVEL_WATCH_MS = 2000;    // 顶层挑战页轮询间隔
  const STALL_MS = 90000;             // 小窗停留多久后提示用户介入
  const CLEAR_CONFIRM_COUNT = 2;      // 连续多少次 clear 才收尾（防 404 抖动误判）
  const FRAME_BUSY_FALLBACK_MS = 6000;   // iframe 迟迟不 load 时强制释放 frameBusy
  const FRAME_REFRESH_TIMEOUT_MS = 8000; // 刷新小窗后 frameBusy 的兜底解锁时间
  const HEALTHY_DISMISS_MS = 12000;      // 小窗停留多久且主文档已正常就收起
  const FRAME_REFRESH_MIN_GAP_MS = 2500; // 两次刷新小窗之间的最小间隔
  const DISMISS_COOLDOWN_MS = 60000;     // 用户手动关掉小窗后多久内不再自动弹
  const BROADCAST_THROTTLE_MS = 3000;    // 跨标签页广播的最小间隔

  const RELOAD_GUARD_KEY = 'bld_cf_reload_at';

  // ----------------------------------------------------------------------- //
  // 若当前处于过盾小窗（iframe /challenge）内部：
  // 实时读取自身 Navigation Timing 状态码（403/429/404）与挑战特征并上报父窗口，
  // 补齐油猴环境下无 chrome.webRequest 时的 sub_frame 状态码感知。
  // ----------------------------------------------------------------------- //
  if (window.self !== window.top) {
    if (location.pathname === '/challenge') {
      const reportToParent = () => {
        try {
          let status = 0;
          const navEntries = performance.getEntriesByType && performance.getEntriesByType('navigation');
          if (navEntries && navEntries[0] && typeof navEntries[0].responseStatus === 'number') {
            status = navEntries[0].responseStatus;
          }
          window.parent.postMessage({
            __bldCfFrame: true,
            version: VERSION,
            status
          }, location.origin);
        } catch (_) {}
      };
      reportToParent();
      document.addEventListener('DOMContentLoaded', reportToParent, { once: true });
      window.addEventListener('load', reportToParent, { once: true });
      setTimeout(reportToParent, 2500);
    }
    return;
  }

  // ----------------------------------------------------------------------- //
  // 全局状态机
  // ----------------------------------------------------------------------- //
  const state = {
    phase: 'idle',            // idle | challenging | passed | stalled
    openedAt: 0,
    sawChallenge: false,
    probe: null,              // { clear, status, mitigated, at, seq, gen } —— 只由真实响应写入
    frameReport: null,        // { status, at, gen } —— iframe 自报的导航状态，仅当 probe 缺失时兜底
    probeBackoffMs: 0,        // 429 后指数退避，避免自己把 /challenge 打到限流
    pendingOpen: null,        // 后台标签页里挂起的弹窗原因，切回前台再开
    dismissedAt: 0,           // 用户手动关掉小窗的时间，冷却期内不再自动弹
    lastBroadcastAt: 0,
    frameReportIgnoreUntil: 0, // 刚刷新小窗后的一小段窗口内，忽略旧文档迟到的上报
    prevHtmlOverflow: '',
    frameBusy: false,
    frameBusyTimer: null,
    consecutiveClear: 0,
    lastClearSeq: 0,          // 已计入 consecutiveClear 的探测序号，防止同一次结果被数两次
    frameRefreshes: 0,
    lastFrameRefreshAt: 0,
    topLevelStartedAt: 0,
    topLevelWatchTimer: null,
    topLevelSuccessAt: 0,
    topLevelChallenge: false,
    hooksInstalled: false
  };
  function setPhase(p) {
    state.phase = p;
    markDom('bldCfPhase', p);
  }
  // state 已声明，这里才写运行标记（提前写会撞 const/let 的暂时性死区）。
  markScriptReady();
  if (!document.documentElement) {
    document.addEventListener('DOMContentLoaded', markScriptReady, { once: true });
  }

  // ----------------------------------------------------------------------- //
  // DOM 辅助
  // ----------------------------------------------------------------------- //
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const k in props) {
        const v = props[k];
        if (v == null) continue;
        if (k === 'class') el.className = v;
        else if (k === 'html') el.innerHTML = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v);
      }
    }
    for (const c of children) {
      if (c == null || c === false) continue;
      el.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const ICON_REFRESH =
    '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    '<polyline points="1 4 1 10 7 10"/>' +
    '<path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>' +
    '</svg>';
  const ICON_XMARK =
    '<svg viewBox="0 0 384 512" aria-hidden="true">' +
    '<path fill="currentColor" d="M55.1 73.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L147.2 256 9.9 393.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0L192.5 301.3 329.9 438.6c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L237.8 256 375.1 118.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L192.5 210.7 55.1 73.4z"/>' +
    '</svg>';

  // ----------------------------------------------------------------------- //
  // 样式：放进 Shadow DOM，和站点 CSS 完全隔离（Discourse 的 !important
  // 与设计令牌不会再影响弹窗排版）。
  // ----------------------------------------------------------------------- //
  const MODAL_CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
@keyframes bld-modal-fade { from { opacity: 0; } to { opacity: 0.5; } }
@keyframes bld-modal-enter { from { opacity: 0; transform: translateY(8px) scale(0.98); } }
@keyframes bld-modal-exit { to { opacity: 0; transform: translateY(4px) scale(0.98); } }
@keyframes bld-backdrop-out { to { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .bld-modal__container, .bld-modal__backdrop { animation-duration: 0.01ms !important; }
}
.bld-modal {
  pointer-events: none;
  display: flex;
  align-items: center;
  justify-content: center;
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  font-family: var(--font-family, system-ui, -apple-system, "Segoe UI", sans-serif);
  color: #222222;
}
.bld-modal__backdrop {
  pointer-events: auto;
  user-select: none;
  position: fixed;
  inset: 0;
  background-color: #000;
  opacity: 0.5;
  animation: bld-modal-fade 0.3s forwards;
}
.bld-modal__backdrop.is-exiting { animation: bld-backdrop-out 250ms cubic-bezier(0.4, 0, 0.2, 1) forwards; }
.bld-modal__container {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  position: relative;
  z-index: 1;
  border-radius: 4px;
  background-color: var(--secondary, #ffffff);
  box-shadow: var(--shadow-modal, 0 4px 12px rgba(0, 0, 0, 0.25));
  max-height: 80vh;
  min-width: 400px;
  max-width: 600px;
  width: 36em;
  animation: bld-modal-enter 250ms cubic-bezier(0.4, 0, 0.2, 1);
}
.bld-modal.is-exiting .bld-modal__container { animation: bld-modal-exit 250ms cubic-bezier(0.4, 0, 0.2, 1) forwards; }
.bld-modal__header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.5rem 0.5rem 0.5rem 1.5rem;
  border-bottom: 1px solid var(--content-border-color, #e9e9e9);
}
.bld-modal__title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 1.1487rem;
  line-height: 1.2;
  color: var(--primary, #222222);
}
.bld-modal__status { font-size: 12px; font-weight: normal; color: var(--primary-medium, #666666); }
.bld-modal__close {
  all: unset;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 4px;
  color: var(--primary-high, #333333);
  font-size: 13px;
  line-height: 1;
}
.bld-modal__close:hover { background-color: var(--d-hover, rgba(0, 0, 0, 0.06)); }
.bld-modal__actions { display: flex; align-items: center; gap: 2px; }
.bld-modal__refresh svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 2; }
.bld-modal__body { overflow-y: auto; padding: 1rem 1.5rem; }
.bld-modal__body iframe {
  display: block;
  width: 100%;
  height: 55vh;
  max-height: 420px;
  border: none;
  border-radius: 4px;
}
.bld-modal__footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  padding: 1rem 1.5rem;
  border-top: 1px solid var(--content-border-color, #e9e9e9);
  gap: 0.5rem;
}
.bld-modal__hint { font-size: 12px; color: var(--primary-medium, #666666); }
.bld-link-btn {
  all: unset;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0.5em 0.65em;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid transparent;
  border-radius: 4px;
  background: var(--primary-low, #eef1f4);
  color: var(--primary, #222222);
  line-height: normal;
}
.bld-link-btn:hover { background: var(--primary-medium, #909399); color: var(--secondary, #ffffff); }
.bld-challenge-notice {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translate(-50%, 12px);
  z-index: 2147483646;
  padding: 8px 14px;
  border-radius: 6px;
  background: #222222;
  color: #ffffff;
  font-size: 13px;
  opacity: 0;
  transition: opacity 0.25s, transform 0.25s;
  pointer-events: none;
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
}
.bld-challenge-notice.is-visible { opacity: 0.95; transform: translate(-50%, 0); }
@media (max-width: 767px) {
  .bld-modal { align-items: flex-end; }
  .bld-modal__container {
    position: fixed;
    width: 100%;
    max-width: 100%;
    min-width: 0;
    max-height: 85vh;
    border-radius: 4px 4px 0 0;
  }
  .bld-modal__footer { margin-top: auto; }
}
`;

  // ----------------------------------------------------------------------- //
  // 弹窗引用
  // ----------------------------------------------------------------------- //
  let hostEl = null;
  let shadowRoot = null;
  let modalEl = null;
  let backdropEl = null;
  let statusEl = null;
  let frameEl = null;
  let checkTimer = null;

  function setStatus(s) {
    if (statusEl) statusEl.textContent = s;
  }

  // Discourse 编辑器（composer）打开判定：对齐 discourse/discourse 前端
  // （models/composer.js 的 composeState —— open / minimized / fullscreen /
  // closed —— 由模板作为 class 挂到 #reply-control 上，只有 closed 才算
  // “没在编辑”；最小化/全屏同样带着没存完的草稿）。
  function isComposerDraftEditing() {
    try {
      if (document.body && document.body.classList.contains('composer-open')) return true;
      const rc = document.querySelector('#reply-control');
      if (!rc) return false;
      if (rc.classList.contains('open') || rc.classList.contains('minimized')
        || rc.classList.contains('fullscreen')) return true;
      if (rc.classList.contains('closed')) return false;
      const input = rc.querySelector('.d-editor-input, textarea');
      if (!input) return false;
      const style = getComputedStyle(rc);
      return style.display !== 'none' && style.visibility !== 'hidden'
        && rc.getBoundingClientRect().height > 0;
    } catch (_) {
      return false;
    }
  }

  // 草稿保护提示：自动刷新被跳过时给一条不打断编辑的浮层提示（自动自毁）
  function showTransientNotice(msg) {
    try {
      const notice = h('div', { class: 'bld-challenge-notice', role: 'status' }, msg);
      (document.body || document.documentElement).appendChild(notice);
      requestAnimationFrame(() => notice.classList.add('is-visible'));
      setTimeout(() => {
        notice.classList.remove('is-visible');
        setTimeout(() => { if (notice.parentNode) notice.parentNode.removeChild(notice); }, 300);
      }, 5000);
    } catch (_) {}
  }

  // 跨标签页同步：同一浏览器会话下任一标签页过完盾，通知其它标签页直接收起
  let challengeChannel = null;
  try {
    challengeChannel = new BroadcastChannel('bld_cf_challenge_sync');
    challengeChannel.onmessage = (ev) => {
      const msg = ev && ev.data;
      if (!msg || !msg.type) return;
      if (msg.type === 'CF_CHALLENGE_NEEDED' && !state.topLevelChallenge) {
        // 后台标签页不抢弹窗，等用户切回来再开。
        requestOpen('broadcast');
      } else if (msg.type === 'CF_CHALLENGE_CLEARED') {
        // 别的标签页已过盾：本页挂起的待弹请求一并作废，避免切回前台再弹一次。
        state.pendingOpen = null;
        if (modalEl) {
          setStatus('其它标签页已完成验证，正在刷新…');
          closeChallengeModal('verified');
        }
      }
    };
  } catch (_) {}

  // 统一的“请求打开小窗”入口：后台标签页只记下原因，切回前台再真正打开，
  // 避免隐藏标签页里创建 iframe、发探测、抢用户注意力。
  function requestOpen(source) {
    const src = source || 'hook';
    if (state.topLevelChallenge || modalEl) return;
    // 用户刚手动关掉小窗：冷却期内不再自动弹，避免站点轮询持续触发“关了又弹”。
    if (src !== 'debug' && state.dismissedAt
        && Date.now() - state.dismissedAt < DISMISS_COOLDOWN_MS) return;
    if (document.hidden) {
      state.pendingOpen = src;
      return;
    }
    openChallengeModal(src);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.pendingOpen) return;
    const source = state.pendingOpen;
    state.pendingOpen = null;
    if (modalEl || state.topLevelChallenge) return;
    if (state.dismissedAt && Date.now() - state.dismissedAt < DISMISS_COOLDOWN_MS) return;
    openChallengeModal(source);
  });

  // ----------------------------------------------------------------------- //
  // 刷新：防循环 + 草稿保护
  // ----------------------------------------------------------------------- //
  function reloadWithLoopGuard() {
    try {
      const now = Date.now();
      const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
      if (now - last < RELOAD_GUARD_MS) {
        setPhase('passed');
        showTransientNotice('刚刷新过仍在验证，请稍候或手动完成验证');
        return;
      }
      sessionStorage.setItem(RELOAD_GUARD_KEY, String(now));
    } catch (_) {}
    location.reload();
  }

  // reason: 'verified' 过盾确认通过 | 'skip' 用户点“强制跳过” | 'dismiss' 关闭/自动收起
  function closeChallengeModal(reason) {
    if (reason === true) reason = 'verified';
    if (reason === false || reason == null) reason = 'dismiss';
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
    clearFrameBusyTimer();
    frameEl = null;
    frameGen += 1;
    probeGen += 1;             // 让旧会话还在飞的探测结果作废
    state.frameBusy = false;
    state.consecutiveClear = 0;
    state.lastClearSeq = 0;
    state.frameReport = null;
    state.probe = null;
    state.pendingOpen = null;
    if (reason === 'dismiss') state.dismissedAt = Date.now();
    else if (reason === 'verified' || reason === 'skip') state.dismissedAt = 0;

    if (modalEl) {
      const modal = modalEl;
      const backdrop = backdropEl;
      const host = hostEl;
      modal.classList.remove('is-visible');
      modal.classList.add('is-exiting');
      if (backdrop) {
        backdrop.classList.remove('is-visible');
        backdrop.classList.add('is-exiting');
      }
      setTimeout(() => {
        if (host && host.parentNode) host.parentNode.removeChild(host);
      }, 250);
      modalEl = null;
      backdropEl = null;
      statusEl = null;
      hostEl = null;
      shadowRoot = null;
      document.documentElement.classList.remove('bld-modal-open');
      document.documentElement.style.overflow = state.prevHtmlOverflow || '';
      state.prevHtmlOverflow = '';
      try { delete document.documentElement.dataset.bldCfModal; } catch (_) {}
      document.removeEventListener('keydown', onModalKey, true);
    }

    if (reason === 'verified' || reason === 'skip') {
      // 只有“确实过盾”或用户主动要求刷新才广播已清除；普通关闭不传播状态。
      if (reason === 'verified') {
        try {
          if (challengeChannel) challengeChannel.postMessage({ type: 'CF_CHALLENGE_CLEARED' });
        } catch (_) {}
      }
      if (isComposerDraftEditing()) {
        setPhase(reason === 'verified' ? 'passed' : 'idle');
        showTransientNotice('验证完成；检测到草稿编辑中，已跳过自动刷新');
        return;
      }
      setPhase(reason === 'verified' ? 'passed' : 'idle');
      setTimeout(reloadWithLoopGuard, 200);
    } else {
      setPhase('idle');
    }
  }

  function onModalKey(e) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    closeChallengeModal('dismiss');
  }

  // ----------------------------------------------------------------------- //
  // 挑战状态判定
  //
  // 权威判据只有主动探测的 /challenge 响应：
  //   status 403/429 或响应头 cf-mitigated 含 challenge → 挑战仍生效
  //   status 404/200/3xx 且无该标头                    → 已持有 clearance
  // DOM 特征只用来判断“小窗里是不是还挂着未完成的验证”，不参与最终判定：
  // 新版挑战页 class/id 随机化，noscript 里常驻 challenge-error-text 文案，
  // 全文匹配这些字符串只会误判。
  // ----------------------------------------------------------------------- //
  const rawFetch = window.fetch;

  // 探测是全局单例：同一时刻只有一个请求；间隔与 429 退避在这里统一生效，
  // 所有调用方（主循环、顶层监控、刷新小窗）共用同一套节流。
  // 每次响应带递增 seq，供“连续两次 clear”按独立响应计数。
  // gen 是会话代号：关闭/重开弹窗时 +1，旧会话的响应回来直接丢弃。
  let probeSeq = 0;
  let probeGen = 0;
  let probeInFlight = null;   // { gen, promise }

  function probeGap() {
    return Math.max(PROBE_INTERVAL_MS, state.probeBackoffMs || 0);
  }

  function probeChallengeEndpoint(force) {
    // 同一会话的在途请求复用；上一会话遗留的在途请求不再复用，另起一次。
    if (probeInFlight && probeInFlight.gen === probeGen) return probeInFlight.promise;
    const now = Date.now();
    if (!force && state.probe && state.probe.gen === probeGen && now - state.probe.at < probeGap()) {
      return Promise.resolve(state.probe);
    }
    const gen = probeGen;
    const entry = { gen, promise: null };
    entry.promise = (async () => {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => { try { ctl.abort(); } catch (_) {} }, PROBE_TIMEOUT_MS) : null;
      let result;
      try {
        const resp = await rawFetch.call(window, location.origin + '/challenge', {
          method: 'GET',
          credentials: 'include',
          redirect: 'follow',
          cache: 'no-store',
          signal: ctl ? ctl.signal : undefined
        });
        const mitigated = String((resp.headers && resp.headers.get('cf-mitigated')) || '').toLowerCase();
        const active = resp.status === 403 || resp.status === 429 || mitigated.indexOf('challenge') !== -1;
        // 429 往往是限流而不是真被拦：逐次拉长探测间隔，别自己把自己打成 429。
        if (resp.status === 429) {
          state.probeBackoffMs = Math.min(state.probeBackoffMs ? state.probeBackoffMs * 2 : PROBE_INTERVAL_MS * 2, PROBE_BACKOFF_MAX_MS);
        } else {
          state.probeBackoffMs = 0;
        }
        result = { clear: !active, status: resp.status, mitigated, at: Date.now(), seq: ++probeSeq, gen };
      } catch (err) {
        result = {
          clear: false, status: 0, mitigated: '', at: Date.now(), seq: ++probeSeq, gen,
          error: String(err && err.message || err)
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (gen === probeGen) {
        state.probe = result;
        if (result.status === 403 || result.status === 429 || result.mitigated.indexOf('challenge') !== -1) {
          state.sawChallenge = true;
        }
      }
      if (probeInFlight === entry) probeInFlight = null;
      return result;
    })();
    probeInFlight = entry;
    return entry.promise;
  }

  // 读 iframe 里实际渲染出的 DOM（同源，可直接读）。
  // 可见文本用 innerText，noscript 与隐藏节点的常驻文案不算数。
  let frameStateCache = { key: '', at: 0, val: null };
  let frameGen = 0; // 每次刷新/重开小窗 +1，缓存跟着失效
  function readChallengeFrameState() {
    let doc = null;
    let win = null;
    try {
      win = frameEl && frameEl.contentWindow;
      doc = frameEl && frameEl.contentDocument;
    } catch (_) {
      return { unknown: true };
    }
    if (!doc || !doc.body) return { unknown: true };
    let href = '';
    try { href = String((doc.location && doc.location.href) || ''); } catch (_) {}
    if (!href || href === 'about:blank') return { unknown: true };

    // innerText 会强制排版，轮询期间每 1.5 秒跑一次太费；同一份文档 1 秒内复用上次结果。
    // 缓存键带上 frameGen，刷新或重开小窗后不会复用上一份文档的结果。
    const cacheKey = frameGen + '|' + href + '|' + doc.readyState;
    const nowTs = Date.now();
    if (frameStateCache.val && frameStateCache.key === cacheKey && nowTs - frameStateCache.at < 1000) {
      return frameStateCache.val;
    }

    let hasCfOpt = false;
    try { hasCfOpt = !!(win && win._cf_chl_opt); } catch (_) {}

    const title = String(doc.title || '').toLowerCase();
    let visibleText = '';
    try { visibleText = String(doc.body.innerText || '').slice(0, 8000).toLowerCase(); } catch (_) {}

    const activeNode = !!doc.querySelector(
      '#challenge-stage, #challenge-running, #challenge-form, .cf-turnstile, ' +
      'iframe[src*="challenges.cloudflare.com"], script[src*="/cdn-cgi/challenge-platform/"]'
    );
    const titleChallenge = /just a moment|verifying you are human|performing security verification|checking your browser|安全验证/.test(title);
    const textChallenge = /verifying you are human|verify you are human|performing security verification|确认您是真人|验证您是真人|正在检查浏览器/.test(visibleText);
    const hasChallenge = hasCfOpt || activeNode || titleChallenge || textChallenge;

    const verificationSuccessful = /verification successful|验证成功|已验证成功/.test(visibleText)
      || /verification successful|验证成功/.test(title);

    const result = { hasChallenge, hasCfOpt, verificationSuccessful };
    frameStateCache = { key: cacheKey, at: nowTs, val: result };
    return result;
  }

  // 小窗是否仍挂着未完成的验证：有挑战节点且没有成功提示。
  function frameStillChallenging() {
    const st = readChallengeFrameState();
    if (st.unknown) return true; // 读不到就别急着收尾
    if (st.verificationSuccessful) return false;
    return !!st.hasChallenge;
  }

  function currentDocumentLooksHealthy() {
    try {
      if (/just a moment|attention required|checking your browser/i.test(String(document.title || ''))) return false;
      if (document.querySelector('#challenge-form, #challenge-stage, #challenge-running, .cf-turnstile')) return false;
      let navStatus = 0;
      const navEntries = performance.getEntriesByType && performance.getEntriesByType('navigation');
      if (navEntries && navEntries[0] && typeof navEntries[0].responseStatus === 'number') navStatus = navEntries[0].responseStatus;
      if (navStatus === 403 || navStatus === 429) return false;
      return document.readyState === 'complete';
    } catch (_) {
      return false;
    }
  }

  // 主判定循环：轮询、iframe load 后、postMessage 后都走这里。
  function evaluateChallengeFrame() {
    if (!modalEl) return;
    // 后台标签页不做探测与状态推进，切回前台会立刻补一次评估。
    if (document.hidden) return;
    const now = Date.now();

    // 节流与 429 退避都在 probeChallengeEndpoint 里，这里只在允许探测时发起。
    if (!state.frameBusy) probeChallengeEndpoint();

    if (state.openedAt && now - state.openedAt > STALL_MS && state.phase !== 'stalled') {
      setPhase('stalled');
      setStatus('等待超时，可点刷新小窗或手动完成验证');
    }

    // 主动探测结果超过两个探测周期就视为过期；过期后只能靠新鲜的 iframe 自报兜底。
    const fresh = state.probe && state.probe.gen === probeGen
      && now - state.probe.at <= Math.max(PROBE_INTERVAL_MS * 2, probeGap() + PROBE_INTERVAL_MS);
    let probe = fresh ? state.probe : null;
    if (!probe && state.frameReport && state.frameReport.gen === frameGen
        && now - state.frameReport.at <= PROBE_INTERVAL_MS * 2) {
      const s = state.frameReport.status;
      probe = { clear: !(s === 403 || s === 429), status: s, mitigated: '', at: state.frameReport.at, seq: 0 };
    }
    if (!probe) {
      setStatus('正在检测验证状态…');
      return;
    }
    if (probe.status === 0) {
      // 探测被挂起：当前文档明显已是正常页面时，别让小窗挡着阅读。
      if (state.openedAt && now - state.openedAt > HEALTHY_DISMISS_MS && currentDocumentLooksHealthy()) {
        closeChallengeModal('dismiss');
        return;
      }
      setStatus('无法确认验证状态，正在重试…');
      return;
    }
    if (probe.clear) {
      // 小窗还在加载（frameBusy）或读不到文档时先等它落定：Discourse 的 404
      // 是整套 Ember 应用页，load 常超过一个轮询周期，这时候刷小窗只会白刷一次
      // 并浪费 3 次刷新额度。
      const frameState = readChallengeFrameState();
      if (state.frameBusy || frameState.unknown) {
        setStatus('正在加载验证页…');
        return;
      }
      // 探测说已放行，但小窗里还挂着旧挑战页（或还压着未完成的 Turnstile）：
      // 先把小窗自己刷一次让它拿到 404/成功页，再判定；最多刷 3 次。
      if (frameStillChallenging()) {
        // 小窗里还挂着挑战页就只刷小窗、不计数；不清零已有计数，避免
        // “探测说放行、小窗还旧”来回抖动时计数永远归零。
        if (state.frameRefreshes < 3 && now - state.lastFrameRefreshAt > FRAME_REFRESH_MIN_GAP_MS) {
          setStatus('验证已通过，正在刷新小窗确认…');
          refreshChallengeFrame();
        } else {
          setStatus('请在小窗中完成验证');
        }
        return;
      }
      // 同一次探测结果只计一次：只有拿到新的响应序号才累加。
      if (probe.seq && probe.seq > state.lastClearSeq) {
        state.lastClearSeq = probe.seq;
        state.consecutiveClear += 1;
      }
      if (state.consecutiveClear < CLEAR_CONFIRM_COUNT) {
        setStatus('验证通过，确认中…');
        return;
      }
      setStatus('验证通过，正在刷新…');
      closeChallengeModal('verified');
      return;
    }

    // 挑战仍生效
    state.sawChallenge = true;
    state.consecutiveClear = 0;

    // 主文档自己已经正常（标题/内容正常、无挑战节点、导航 200）却持续
    // 探到 challenge，多半是 /challenge 被 Cloudflare 限流（429）而不是真的被拦。
    // 小窗挂得太久就收起，别挡住正常阅读。
    // 429（限流）或 403 且响应头不是 challenge（cf-mitigated: blocked 之类）
    // 都不是“挑战仍在”，主文档又已正常，就该收起小窗。
    const notAChallenge = probe.status === 429
      || (probe.status === 403 && String(probe.mitigated || '').indexOf('challenge') === -1);
    if (state.openedAt && now - state.openedAt > HEALTHY_DISMISS_MS && currentDocumentLooksHealthy()
        && notAChallenge) {
      closeChallengeModal('dismiss');
      setPhase('passed');
      showTransientNotice('本页已可正常使用，已收起验证小窗');
      return;
    }

    if (state.frameBusy) {
      setStatus('正在过盾…');
      return;
    }
    const st = readChallengeFrameState();
    if (!st.unknown && st.verificationSuccessful) {
      setStatus('验证成功，等待站点响应…');
    } else if (!st.unknown && st.hasChallenge) {
      setStatus('正在过盾，请在小窗中完成验证');
    } else {
      setStatus('正在过盾…');
    }
  }

  // 只刷新 iframe 本身，绝不动外层页面。
  function refreshChallengeFrame() {
    if (!frameEl) return;
    state.frameBusy = true;
    state.probe = null;
    state.frameReport = null;
    frameGen += 1;
    state.frameReportIgnoreUntil = Date.now() + 1500;
    state.frameRefreshes += 1;
    state.lastFrameRefreshAt = Date.now();
    setFrameBusyTimer(FRAME_REFRESH_TIMEOUT_MS);
    probeChallengeEndpoint(true);
    try {
      if (frameEl.contentWindow) {
        frameEl.contentWindow.location.reload();
        return;
      }
    } catch (_) {}
    frameEl.src = location.origin + '/challenge?_=' + Date.now();
  }

  // frameBusy 的解锁定时器带会话归属：旧的定时器不能把新一次刷新/新弹窗的 busy 清掉。
  function setFrameBusyTimer(ms) {
    if (state.frameBusyTimer) clearTimeout(state.frameBusyTimer);
    const gen = frameGen;
    state.frameBusyTimer = setTimeout(() => {
      state.frameBusyTimer = null;
      if (gen === frameGen && modalEl) state.frameBusy = false;
    }, ms);
  }
  function clearFrameBusyTimer() {
    if (state.frameBusyTimer) clearTimeout(state.frameBusyTimer);
    state.frameBusyTimer = null;
  }

  // ----------------------------------------------------------------------- //
  // 弹窗
  // ----------------------------------------------------------------------- //
  function openChallengeModal(source) {
    if (modalEl) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', () => {
        // 推迟到 DOMContentLoaded 后要重新检查：这期间可能已经变成顶层全页盾，
        // 或者标签页被切到后台。
        if (state.topLevelChallenge) return;
        if (document.hidden) { state.pendingOpen = source || 'hook'; return; }
        openChallengeModal(source);
      }, { once: true });
      return;
    }

    state.openedAt = Date.now();
    state.sawChallenge = false;
    state.probe = null;
    state.frameReport = null;
    state.frameBusy = true;
    state.consecutiveClear = 0;
    state.lastClearSeq = 0;
    state.frameRefreshes = 0;
    state.lastFrameRefreshAt = 0;
    frameGen += 1;
    probeGen += 1;
    setPhase('challenging');

    hostEl = document.createElement('div');
    hostEl.id = 'bld-cf-modal-host';
    hostEl.style.cssText = 'position:fixed;inset:0;z-index:2147483000;pointer-events:none;';
    shadowRoot = hostEl.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = MODAL_CSS;
    shadowRoot.appendChild(style);

    statusEl = h('span', { class: 'bld-modal__status' }, '检测中…');

    frameEl = h('iframe', {
      src: location.origin + '/challenge',
      referrerpolicy: 'origin',
      title: 'Cloudflare 验证'
    });
    // 同一个 iframe 元素会在刷新时反复触发 load，所以这里不绑定打开时的代号，
    // 只绑定“本次 load 之后的 frameGen”，刷新后旧的那次 settle 自动作废。
    frameEl.addEventListener('load', () => {
      if (!frameEl) return;
      state.frameBusy = false;
      clearFrameBusyTimer();
      const gen = frameGen;
      // 挑战挂件是加载完才由 JS 画出来的，load 当下就判会把正在渲染的盾误判成没盾。
      setTimeout(() => {
        if (gen !== frameGen || !modalEl) return;
        // 网络层失败不会触发 error，只触发 load；读不到文档就当加载失败提示用户。
        const st = readChallengeFrameState();
        if (st.unknown) {
          setStatus('验证页加载失败，点刷新重试');
          return;
        }
        evaluateChallengeFrame();
      }, FRAME_LOAD_SETTLE_MS);
    });
    frameEl.addEventListener('error', () => {
      state.frameBusy = false;
      clearFrameBusyTimer();
      setStatus('小窗加载失败，点刷新重试');
    });
    // iframe 的 load 在某些情况下不触发（被 CSP/扩展拦掉），不能让它把
    // frameBusy 永远钉在 true 上，否则探测和判定都停摆。
    setFrameBusyTimer(FRAME_BUSY_FALLBACK_MS);

    backdropEl = h('div', {
      class: 'bld-modal__backdrop',
      onclick: () => closeChallengeModal('dismiss')
    });

    // DOM 顺序照 d-modal：backdrop 在前，container 在后，否则黑纱会盖在弹窗上。
    modalEl = h('div', { class: 'bld-modal' },
      backdropEl,
      h('div', {
        class: 'bld-modal__container',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': 'Cloudflare 验证'
      },
        h('div', { class: 'bld-modal__header' },
          h('h2', { class: 'bld-modal__title' }, 'Cloudflare 验证', statusEl),
          h('div', { class: 'bld-modal__actions' },
            h('button', {
              class: 'bld-modal__close bld-modal__refresh',
              type: 'button',
              title: '刷新验证页（只刷新小窗，不影响页面）',
              'aria-label': '刷新验证页',
              onclick: () => {
                setStatus('正在刷新验证页…');
                refreshChallengeFrame();
              },
              html: ICON_REFRESH
            }),
            h('button', {
              class: 'bld-modal__close',
              type: 'button',
              title: '关闭',
              'aria-label': '关闭',
              onclick: () => closeChallengeModal('dismiss'),
              html: ICON_XMARK
            })
          )
        ),
        h('div', { class: 'bld-modal__body' }, frameEl),
        h('div', { class: 'bld-modal__footer' },
          h('span', { class: 'bld-modal__hint' }, '完成验证后自动收起并刷新；正在编辑草稿时不会自动刷新'),
          h('button', {
            class: 'bld-link-btn',
            type: 'button',
            onclick: () => closeChallengeModal('skip')
          }, '强制跳过')
        )
      )
    );

    shadowRoot.appendChild(modalEl);
    document.body.appendChild(hostEl);
    document.documentElement.classList.add('bld-modal-open');
    // shadow root 里的样式管不到 <html>，滚动锁只能在宿主元素上设。
    state.prevHtmlOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    document.addEventListener('keydown', onModalKey, true);
    requestAnimationFrame(() => {
      if (modalEl) modalEl.classList.add('is-visible');
      const closeBtn = shadowRoot && shadowRoot.querySelector('.bld-modal__close');
      if (closeBtn) { try { closeBtn.focus({ preventScroll: true }); } catch (_) {} }
    });

    probeChallengeEndpoint(true);
    if (checkTimer) clearInterval(checkTimer);
    checkTimer = setInterval(() => evaluateChallengeFrame(), EVAL_INTERVAL_MS);

    markDom('bldCfModal', source || 'hook');
  }

  // 接收同源 /challenge iframe 发来的状态消息。
  // 只认当前小窗 iframe 这个窗口发来的消息，且要求版本号一致，别的同源窗口
  // （帖子里的 embed、其它标签页的弹窗）发的消息一律忽略。
  window.addEventListener('message', (ev) => {
    if (ev.origin !== location.origin) return;
    if (!frameEl || ev.source !== frameEl.contentWindow) return;
    // 刷新小窗后旧文档在卸载前可能还有一条迟到上报，短窗口内一律忽略。
    if (Date.now() < state.frameReportIgnoreUntil) return;
    const data = ev.data;
    if (!data || !data.__bldCfFrame) return;
    if (data.version !== VERSION) return;
    if (typeof data.status === 'number' && data.status > 0) {
      // iframe 自报的导航状态只做兜底：它看不到响应头，不能覆盖真实
      // 探测结果，否则 /challenge 已 404 放行时会被它反复写回 clear=false。
      // 带 frameGen 标记，刷新小窗后旧文档的消息作废。
      state.frameReport = { status: data.status, at: Date.now(), gen: frameGen };
    }
    if (modalEl) evaluateChallengeFrame();
  });

  // ----------------------------------------------------------------------- //
  // 网络层拦截：任意接口响应标头带 cf-mitigated=challenge → 立即弹过盾小窗
  // ----------------------------------------------------------------------- //
  function triggerChallengeNeeded(source) {
    if (state.topLevelChallenge) {
      // 顶层全页盾时不要弹窗盖住 Cloudflare 自己的验证组件。
      return;
    }
    requestOpen(source);
    // 站点轮询会连续带回 challenge 响应，广播做节流，避免刷屏。
    const now = Date.now();
    if (now - state.lastBroadcastAt < BROADCAST_THROTTLE_MS) return;
    state.lastBroadcastAt = now;
    try {
      if (challengeChannel) challengeChannel.postMessage({ type: 'CF_CHALLENGE_NEEDED' });
    } catch (_) {}
  }

  function isChallengeUrl(url) {
    try {
      const u = new URL(url, location.origin);
      return isLinuxDoHost(u.hostname) && u.pathname === '/challenge';
    } catch (_) {
      return false;
    }
  }

  // discourseOrigin = 响应带 x-discourse-route / x-discourse-username 等源站标头，
  // 说明这是 Discourse 自己回的 403/429（比如无权限路由），不是 Cloudflare 拦截页。
  function inspectResponseForChallenge(url, status, mitigatedHeader, contentType, discourseOrigin) {
    let reqUrl = '';
    try {
      const u = new URL(url || location.href, location.origin);
      if (!isLinuxDoHost(u.hostname)) return;
      reqUrl = u.href;
    } catch (_) {
      return;
    }

    const mitigated = String(mitigatedHeader || '').toLowerCase();
    const hasMitigatedChallenge = mitigated.indexOf('challenge') !== -1;

    // 页面自己发往 /challenge 的请求（站点脚本、其它扩展）：记录成一次探测结果，
    // 不触发新弹窗。iframe 导航不经过父窗口的 fetch/XHR 钩子，那一路由 iframe
    // 的 postMessage 上报覆盖。这条路径同样带 seq / gen，共用 clear 计数逻辑。
    if (isChallengeUrl(reqUrl)) {
      if (typeof status === 'number' && status > 0) {
        state.probe = {
          clear: !(status === 403 || status === 429 || hasMitigatedChallenge),
          status,
          mitigated: hasMitigatedChallenge ? 'challenge' : '',
          at: Date.now(),
          seq: ++probeSeq,
          gen: probeGen
        };
      }
      if (hasMitigatedChallenge || status === 403 || status === 429) state.sawChallenge = true;
      if (modalEl) evaluateChallengeFrame();
      return;
    }

    // 其它接口：响应头带 cf-mitigated=challenge 才算 Cloudflare 挑战。
    // text/html 的 403 / 429 只作兜底，且必须不是 Discourse 源站自己回的
    // （源站 403/429 是业务错误，弹窗后探到 404 两次 clear 会把整页刷掉）。
    const isHtml = /text\/html/i.test(contentType || '');
    const isCfBlocked = hasMitigatedChallenge
      || (!discourseOrigin && isHtml && (status === 403 || status === 429));
    if (isCfBlocked) triggerChallengeNeeded('fetch');
  }

  // 顶层文档本身就是 Cloudflare 挑战页时，fetch/XHR 钩子没有机会触发。
  // 这里只做被动等待：托管挑战多数在几秒内自解并自行跳转，此时若叠小窗
  // 会盖住 Cloudflare 的交互式“Verify you are human”组件，反而更难过。
  function detectDocumentChallenge() {
    let navStatus = 0;
    try {
      const navEntries = performance.getEntriesByType && performance.getEntriesByType('navigation');
      if (navEntries && navEntries[0] && typeof navEntries[0].responseStatus === 'number') {
        navStatus = navEntries[0].responseStatus;
      }
    } catch (_) {}
    let hasCfOpt = false;
    try { hasCfOpt = !!window._cf_chl_opt; } catch (_) {}
    let hasChallengeNode = false;
    try {
      hasChallengeNode = !!document.querySelector(
        '#challenge-form, #challenge-stage, #challenge-running, ' +
        'iframe[src*="challenges.cloudflare.com"]'
      );
    } catch (_) {}
    // 光凭一个 Turnstile iframe 不足以说明整页被拦（正常页也可能挂验证组件），
    // 只有导航响应码、_cf_chl_opt 或「挑战标题 + 挑战节点」才算顶层盾。
    const titleLooksChallenge = /just a moment|请稍候|verifying you are human|checking your browser|安全验证/i
      .test(String(document.title || ''));
    const isChallengeDoc = navStatus === 403 || navStatus === 429 || hasCfOpt
      || (hasChallengeNode && titleLooksChallenge);
    if (!isChallengeDoc) return;

    state.topLevelChallenge = true;
    state.topLevelStartedAt = Date.now();
    markDom('bldCfTopLevel', '1');

    setTimeout(() => {
      if (!topLevelStillChallenging()) {
        state.topLevelChallenge = false;
        return;
      }
      // 仍在挑战页：给出非阻塞提示，不弹窗、不点击。
      showTransientNotice('Cloudflare 正在验证本页，若出现“Verify you are human”请点一下');
      watchTopLevelChallenge();
    }, TOP_LEVEL_GRACE_MS);
  }

  function topLevelStillChallenging() {
    try {
      if (window._cf_chl_opt) return true;
      if (document.querySelector('#challenge-form, #challenge-stage, #challenge-running')) return true;
      const titleHit = /just a moment|请稍候|verifying you are human|checking your browser|安全验证/i
        .test(String(document.title || ''));
      if (titleHit) return true;
      // 没有挑战标题时，单独的 Turnstile iframe 不算顶层盾，避免在正常页误触发刷新。
      return false;
    } catch (_) {
      return false;
    }
  }

  // 顶层全页盾的被动监控：不弹窗、不点击、不刷新，只在 Cloudflare 自己
  // 已放行（/challenge 探测转 clear）或页面已显示验证成功时，帮它提前走完
  // “Waiting for linux.do to respond”那一段，避免卡在成功页不跳转。
  function watchTopLevelChallenge() {
    if (state.topLevelWatchTimer) clearInterval(state.topLevelWatchTimer);
    state.topLevelWatchTimer = setInterval(async () => {
      // 后台标签页不探测，切回前台下一拍会自然补上。
      if (document.hidden) return;
      if (!state.topLevelChallenge) {
        clearInterval(state.topLevelWatchTimer);
        state.topLevelWatchTimer = null;
        return;
      }
      // Cloudflare 自己已经跳走/放行时，直接收摊，别对正常页再刷一次。
      if (!topLevelStillChallenging()) {
        state.topLevelChallenge = false;
        clearInterval(state.topLevelWatchTimer);
        state.topLevelWatchTimer = null;
        return;
      }
      let successText = false;
      try {
        const text = String((document.body && document.body.innerText) || '').slice(0, 4000).toLowerCase();
        successText = /verification successful|验证成功|已验证成功|success!/.test(text);
      } catch (_) {}
      if (successText && !state.topLevelSuccessAt) state.topLevelSuccessAt = Date.now();

      const probe = await probeChallengeEndpoint();
      if (!probe || !probe.clear) { state.consecutiveClear = 0; state.lastClearSeq = 0; return; }
      // 要连续两次独立的 clear（按响应序号去重，同一次结果不重复计数），
      // 且页面要么已经显示成功、要么已经卡在挑战页很久，才帮它刷新一次，
      // 避免和 Cloudflare 自己的跳转抢跑。
      if (probe.seq && probe.seq > state.lastClearSeq) {
        state.lastClearSeq = probe.seq;
        state.consecutiveClear += 1;
      }
      if (state.consecutiveClear < CLEAR_CONFIRM_COUNT) return;
      if (!successText && !state.topLevelSuccessAt && Date.now() - state.topLevelStartedAt < 8000) return;
      state.topLevelChallenge = false;
      clearInterval(state.topLevelWatchTimer);
      state.topLevelWatchTimer = null;
      reloadWithLoopGuard();
    }, TOP_LEVEL_WATCH_MS);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', detectDocumentChallenge, { once: true });
  } else {
    detectDocumentChallenge();
  }

  // ----------------------------------------------------------------------- //
  // 钩子安装（幂等：同一页面重复注入不会二次包装）
  // ----------------------------------------------------------------------- //
  const HOOK_FLAG = '__bldCfHooked_v1';
  function installHooks() {
    if (window[HOOK_FLAG]) return;
    window[HOOK_FLAG] = true;

    // 1. Hook window.fetch（复用探测用的原始 fetch 引用，别存两份）
    if (typeof rawFetch === 'function') {
      window.fetch = async function (...args) {
        const resp = await rawFetch.apply(this, args);
        try {
          const reqUrl = (resp && resp.url)
            || (typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url))
            || '';
          const get = (name) => (resp && resp.headers && typeof resp.headers.get === 'function')
            ? resp.headers.get(name)
            : '';
          const discourseOrigin = !!(get('x-discourse-route') || get('x-discourse-username'));
          inspectResponseForChallenge(reqUrl, resp ? resp.status : 0, get('cf-mitigated'), get('content-type'), discourseOrigin);
        } catch (_) {}
        return resp;
      };
    }

    // 2. Hook XMLHttpRequest
    const rawXhrOpen = XMLHttpRequest.prototype.open;
    const rawXhrSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try { this.__bldReqUrl = url; } catch (_) {}
      return rawXhrOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      try {
        if (!this.__bldHooked) {
          this.__bldHooked = true;
          this.addEventListener('readystatechange', function () {
            if (this.readyState !== 4) return;
            try {
              const reqUrl = this.responseURL || this.__bldReqUrl || '';
              const discourseOrigin = !!(this.getResponseHeader('x-discourse-route')
                || this.getResponseHeader('x-discourse-username'));
              inspectResponseForChallenge(
                reqUrl,
                this.status,
                this.getResponseHeader('cf-mitigated') || '',
                this.getResponseHeader('content-type') || '',
                discourseOrigin
              );
            } catch (_) {}
          });
        }
      } catch (_) {}
      return rawXhrSend.apply(this, args);
    };

    state.hooksInstalled = true;
    markDom('bldCfHook', 'ready');
  }
  installHooks();

  // ----------------------------------------------------------------------- //
  // 调试接口：页面主世界可直接读（验证脚本状态用，不影响业务逻辑）
  // ----------------------------------------------------------------------- //
  // 页面主世界只拿到只读接口：version 与 state()。
  // 会改动状态的操作（探测、开关弹窗、触发评估）默认不暴露，页面脚本无法借它
  // 刷刷新或放大请求频率；排查问题时在页面脚本之前设 window.__bldCfEnableDebug = true
  // 即可打开（document-start 阶段执行，普通页面脚本抢不到这个时机）。
  try {
    const api = {
      version: VERSION,
      state: () => ({
        phase: state.phase,
        topLevelChallenge: state.topLevelChallenge,
        sawChallenge: state.sawChallenge,
        probe: state.probe ? { ...state.probe } : null,
        modalOpen: !!modalEl,
        hooksInstalled: state.hooksInstalled
      })
    };
    if (window.__bldCfEnableDebug === true) {
      api.probe = () => probeChallengeEndpoint(true);
      api.open = () => openChallengeModal('debug');
      api.close = (reload) => closeChallengeModal(reload ? 'skip' : 'dismiss');
      api.evaluate = evaluateChallengeFrame;
    }
    window.__bldCf = api;
  } catch (_) {}

  markDom('bldCfHook', 'ready');
})();
