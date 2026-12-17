// 端到端回归：用 Playwright 拦截 https://linux.do/** 模拟 Cloudflare 挑战，
// 把 auto-challenge.user.js 注入页面后验证 13 个行为场景。
//
// 用法：
//   npm install
//   npx playwright install chromium
//   npm test
//
// 可用环境变量：
//   PLAYWRIGHT_CHROMIUM  自定义 Chromium 可执行文件路径（不设则用 Playwright 自带）
//   SCRIPT_PATH          指定被测脚本路径，默认仓库根目录的 auto-challenge.user.js

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = process.env.SCRIPT_PATH || path.join(__dirname, '..', 'auto-challenge.user.js');
const script = fs.readFileSync(scriptPath, 'utf8');
const versionMatch = script.match(/@version\s+([\d.]+)/);
const VERSION = versionMatch ? versionMatch[1] : '0.0.0';

const launchOpts = {};
if (process.env.PLAYWRIGHT_CHROMIUM) launchOpts.executablePath = process.env.PLAYWRIGHT_CHROMIUM;

const browser = await chromium.launch(launchOpts);
const results = [];
const check = (name, cond, extra = '') => {
  results.push([name, cond]);
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' :: ' + extra : ''));
};

const CHALLENGE_403 = {
  status: 403,
  headers: { 'content-type': 'text/html; charset=utf-8', 'cf-mitigated': 'challenge' }
};
const CHALLENGE_HTML = '<html><head><title>Just a moment...</title></head><body><div id="challenge-stage"></div></body></html>';
const CLEARED_404_HTML = '<html><head><title>页面不存在</title></head><body>该页面不存在 Take me home</body></html>';
const NORMAL_HTML = '<html><head><title>热门话题 - LINUX DO</title></head><body><div id="main">ok</div><script>fetch("/api/foo").catch(()=>{});</script></body></html>';

async function withContext(fn) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}

// ---------- S1: 403 + cf-mitigated 触发小窗，/challenge 转 404 后自动刷新 ----------
await withContext(async (ctx) => {
  let challengeHits = 0;
  let pageLoads = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/challenge') {
      challengeHits++;
      if (challengeHits <= 2) return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
      return route.fulfill({ status: 404, headers: { 'content-type': 'text/html; charset=utf-8' }, body: CLEARED_404_HTML });
    }
    if (url.pathname === '/api/foo') {
      return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'blocked' });
    }
    pageLoads++;
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  const ds = await page.evaluate(() => ({ ...document.documentElement.dataset }));
  check('S1 script mark matches @version', ds.bldCfScript === VERSION, JSON.stringify(ds));
  check('S1 hook ready', ds.bldCfHook === 'ready', JSON.stringify(ds));
  check('S1 modal opened on cf-mitigated 403', await page.evaluate(() => !!document.getElementById('bld-cf-modal-host')));
  // 放行需要连续两次独立的 clear 响应确认，每轮间隔 4 秒，最多等 25 秒
  for (let i = 0; i < 25 && pageLoads < 2; i++) await page.waitForTimeout(1000);
  check('S1 reload happened after /challenge 404', pageLoads >= 2, 'pageLoads=' + pageLoads + ' hits=' + challengeHits);
});

// ---------- S2: /challenge 持续 403 -> 小窗停留、不刷新 ----------
await withContext(async (ctx) => {
  let pageLoads = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    if (url.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    pageLoads++;
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);
  check('S2 modal stays while challenge active', await page.evaluate(() => !!document.getElementById('bld-cf-modal-host')));
  check('S2 no reload while challenge active', pageLoads === 1, 'pageLoads=' + pageLoads);
});

// ---------- S3: 顶层全页盾不弹窗 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: '<html><body></body></html>' });
    return route.fulfill({
      ...CHALLENGE_403,
      body: '<html><head><title>Just a moment...</title></head><body><div id="challenge-stage"></div><script>window._cf_chl_opt={}</script></body></html>'
    });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);
  const r = await page.evaluate(() => ({ modal: !!document.getElementById('bld-cf-modal-host'), ds: { ...document.documentElement.dataset } }));
  check('S3 top-level challenge: no modal', r.modal === false, JSON.stringify(r.ds));
});

// ---------- S4: 草稿编辑器打开时不自动刷新 ----------
await withContext(async (ctx) => {
  let pageLoads = 0;
  let hits = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') {
      hits++;
      if (hits <= 2) return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
      return route.fulfill({ status: 404, headers: { 'content-type': 'text/html; charset=utf-8' }, body: CLEARED_404_HTML });
    }
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    pageLoads++;
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<html><head><title>热门话题</title></head><body><div id="reply-control" class="open"></div><textarea class="d-editor-input"></textarea><script>fetch("/api/foo").catch(()=>{});</script></body></html>'
    });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  let r = null;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(1000);
    r = await page.evaluate(() => ({
      notice: !!document.querySelector('.bld-challenge-notice'),
      phase: document.documentElement.dataset.bldCfPhase,
      modal: !!document.getElementById('bld-cf-modal-host')
    }));
    if (r.phase === 'passed') break;
  }
  await page.waitForTimeout(600);
  r.modal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S4 draft: no reload', pageLoads === 1, 'pageLoads=' + pageLoads + ' ' + JSON.stringify(r));
  check('S4 draft: notice shown', r.notice === true, JSON.stringify(r));
  check('S4 draft: modal closed', r.modal === false);
});

// ---------- S5: /challenge 404 但小窗里还压着 Turnstile -> 不提前收尾 ----------
await withContext(async (ctx) => {
  let pageLoads = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') {
      return route.fulfill({
        status: 404,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><title>页面不存在</title></head><body>该页面不存在<div class="cf-turnstile"></div><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x"></iframe></body></html>'
      });
    }
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    pageLoads++;
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(7000);
  const r = await page.evaluate(() => ({
    modal: !!document.getElementById('bld-cf-modal-host'),
    status: document.getElementById('bld-cf-modal-host')?.shadowRoot?.querySelector('.bld-modal__status')?.textContent
  }));
  check('S5 live turnstile in 404 frame blocks early close', r.modal === true && pageLoads === 1, 'pageLoads=' + pageLoads + ' ' + JSON.stringify(r));
});

// ---------- S6: class/id 随机化的挑战页（只剩 _cf_chl_opt）仍能识别 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') {
      return route.fulfill({
        ...CHALLENGE_403,
        body: '<html><head><title>x7f2</title></head><body><div class="a91f3c"></div><script>window._cf_chl_opt={cType:"managed"}</script></body></html>'
      });
    }
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(7000);
  const r = await page.evaluate(() => ({
    modal: !!document.getElementById('bld-cf-modal-host'),
    status: document.getElementById('bld-cf-modal-host')?.shadowRoot?.querySelector('.bld-modal__status')?.textContent,
    phase: document.documentElement.dataset.bldCfPhase
  }));
  check('S6 randomized-class challenge keeps modal', r.modal === true && r.phase === 'challenging', JSON.stringify(r));
});

// ---------- S7: 顶层全页盾放行后自动刷回原页面 ----------
await withContext(async (ctx) => {
  let cleared = false;
  let pageLoads = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') {
      if (!cleared) return route.fulfill({ ...CHALLENGE_403, body: '<html><body></body></html>' });
      return route.fulfill({ status: 404, headers: { 'content-type': 'text/html' }, body: CLEARED_404_HTML });
    }
    pageLoads++;
    if (!cleared) {
      setTimeout(() => { cleared = true; }, 3000);
      return route.fulfill({
        ...CHALLENGE_403,
        body: '<html><head><title>请稍候…</title></head><body><script>window._cf_chl_opt={cType:"managed"}</script><div id="challenge-stage"></div><p id="s">Verification successful. Waiting for linux.do to respond</p></body></html>'
      });
    }
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<html><head><title>热门话题 - LINUX DO</title></head><body>ok</body></html>' });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(14000);
  const title = await page.title();
  check('S7 top-level clearance triggers reload', pageLoads >= 2 && title.indexOf('热门') !== -1, 'pageLoads=' + pageLoads + ' title=' + title);
});

// ---------- S8: 顶层一直不放行 -> 不刷新、不弹窗 ----------
await withContext(async (ctx) => {
  let pageLoads = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: '<html><body></body></html>' });
    pageLoads++;
    return route.fulfill({
      ...CHALLENGE_403,
      body: '<html><head><title>请稍候…</title></head><body><script>window._cf_chl_opt={}</script><div id="challenge-stage"></div></body></html>'
    });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(12000);
  const modal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S8 top-level never clears: no reload, no modal', pageLoads === 1 && modal === false, 'pageLoads=' + pageLoads + ' modal=' + modal);
});

// ---------- S9: 非 linux.do 主机完全不受影响 ----------
await withContext(async (ctx) => {
  await ctx.route('https://example.com/**', (r) => r.fulfill({
    status: 200,
    headers: { 'content-type': 'text/html' },
    body: '<html><head><title>x</title></head><body>hi</body></html>'
  }));
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://example.com/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  const ds = await page.evaluate(() => ({ ...document.documentElement.dataset }));
  check('S9 non-linux.do host untouched', !ds.bldCfScript, JSON.stringify(ds));
});

// ---------- S10: /challenge 返回 429 限流且主文档健康 -> 小窗自收、不刷新 ----------
await withContext(async (ctx) => {
  let pageLoads = 0;
  let probeHits = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') {
      probeHits++;
      return route.fulfill({ ...CHALLENGE_403, status: 429, body: '<html><body></body></html>' });
    }
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    pageLoads++;
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  check('S10 modal opens on 429 challenge', await page.evaluate(() => !!document.getElementById('bld-cf-modal-host')));
  await page.waitForTimeout(14000);
  const after = await page.evaluate(() => ({
    modal: !!document.getElementById('bld-cf-modal-host'),
    phase: document.documentElement.dataset.bldCfPhase
  }));
  check('S10 429 on healthy doc self-closes modal', after.modal === false, JSON.stringify(after));
  check('S10 no reload in that path', pageLoads === 1, 'pageLoads=' + pageLoads + ' probeHits=' + probeHits);
});

// ---------- S11: 连续 429 时探测间隔指数退避 ----------
await withContext(async (ctx) => {
  const stamps = [];
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') {
      stamps.push(Date.now());
      return route.fulfill({ ...CHALLENGE_403, status: 429, body: '' });
    }
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(12000);
  const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
  check('S11 probe backoff widens gaps', gaps.length >= 2 && gaps[gaps.length - 1] > gaps[0], 'gaps=' + JSON.stringify(gaps));
});

// ---------- S12: 后台标签页不抢弹窗，切回前台再开 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<html><head><title>热门话题</title></head><body>ok</body></html>' });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    new BroadcastChannel('bld_cf_challenge_sync').postMessage({ type: 'CF_CHALLENGE_NEEDED' });
  });
  await page.waitForTimeout(1200);
  const hiddenModal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S12 hidden tab does not pop modal', hiddenModal === false, String(hiddenModal));
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(800);
  const shownModal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S12 modal opens on visibilitychange', shownModal === true, String(shownModal));
});

// ---------- S13: 正常页挂 Turnstile iframe 不算顶层盾，接口 403 仍弹窗 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<html><head><title>热门话题 - LINUX DO</title></head><body><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x"></iframe><script>fetch("/api/foo").catch(()=>{});</script></body></html>'
    });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);
  const r = await page.evaluate(() => ({
    ds: { ...document.documentElement.dataset },
    modal: !!document.getElementById('bld-cf-modal-host')
  }));
  check('S13 turnstile iframe on normal page is not a top-level shield', !r.ds.bldCfTopLevel, JSON.stringify({ top: r.ds.bldCfTopLevel || '-', modal: r.modal }));
  check('S13 api challenge still opens modal', r.modal === true, String(r.modal));
});

// ---------- S14: 单次 clear 响应只计一次，不重复计数 ----------
await withContext(async (ctx) => {
  let hits = 0;
  let pageLoads = 0;
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') {
      hits++;
      if (hits === 1) {
        return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
      }
      if (hits === 2) {
        return route.fulfill({ status: 404, headers: { 'content-type': 'text/html' }, body: CLEARED_404_HTML });
      }
      // 之后的探测全部挂起（超时后 abort），不再产生新的 clear 响应
      return new Promise(() => {});
    }
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    pageLoads++;
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(9000);
  const r = await page.evaluate(() => ({
    modal: !!document.getElementById('bld-cf-modal-host'),
    phase: document.documentElement.dataset.bldCfPhase
  }));
  check('S14 single clear response does not trigger reload', pageLoads === 1 && r.phase === 'challenging', 'pageLoads=' + pageLoads + ' hits=' + hits + ' ' + JSON.stringify(r));
});

// ---------- S15: 后台标签页的 fetch 触发也不弹窗，切回前台才弹 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<html><head><title>热门话题</title></head><body>ok</body></html>' });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  await page.evaluate(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    await fetch('/api/foo').catch(() => {});
  });
  await page.waitForTimeout(800);
  const hiddenModal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S15 hidden tab fetch hook does not pop modal', hiddenModal === false, String(hiddenModal));
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(800);
  const shownModal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S15 modal opens after tab becomes visible', shownModal === true, String(shownModal));
});

// ---------- S16: 重复注入只初始化一次，不产生重复弹窗 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.addInitScript({ content: script }); // 同一页面注入两次
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  const r = await page.evaluate(() => ({
    hosts: document.querySelectorAll('#bld-cf-modal-host').length,
    loaded: window.__bldCfLoaded,
    version: window.__bldCf && window.__bldCf.version
  }));
  check('S16 double injection keeps a single modal', r.hosts === 1 && r.loaded === VERSION, JSON.stringify(r));
});

// ---------- S17: 同源其它窗口伪造 __bldCfFrame 消息被忽略 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    // 同源页面脚本自己发一条“已放行”消息，source 不是小窗 iframe
    window.postMessage({ __bldCfFrame: true, version: '0', status: 404, mitigated: false }, location.origin);
  });
  await page.waitForTimeout(800);
  const r = await page.evaluate(() => ({
    modal: !!document.getElementById('bld-cf-modal-host'),
    phase: document.documentElement.dataset.bldCfPhase
  }));
  check('S17 spoofed frame message ignored (no modal from it)', r.modal === true && r.phase === 'challenging', JSON.stringify(r));
});

// ---------- S18: 手动关闭后冷却期内不再自动弹 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    if (u.pathname === '/api/foo') return route.fulfill({ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, body: 'x' });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: NORMAL_HTML });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const opened = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  // 模拟用户点关闭（shadow root 里的关闭按钮）
  await page.evaluate(() => {
    const host = document.getElementById('bld-cf-modal-host');
    const btn = host && host.shadowRoot.querySelector('.bld-modal__actions .bld-modal__close:last-child');
    if (btn) btn.click();
  });
  await page.waitForTimeout(800);
  const closed = await page.evaluate(() => !document.getElementById('bld-cf-modal-host'));
  // 站点轮询再次带回 challenge 响应
  await page.evaluate(() => fetch('/api/foo').catch(() => {}));
  await page.waitForTimeout(1500);
  const reopened = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S18 manual close sets cooldown (no instant reopen)', opened === true && closed === true && reopened === false,
    JSON.stringify({ opened, closed, reopened }));
});

// ---------- S19: Discourse 源站自己的 403/429 不触发弹窗 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    if (u.pathname === '/api/forbidden') {
      return route.fulfill({
        status: 403,
        headers: { 'content-type': 'text/html', 'x-discourse-route': 'topics/show' },
        body: '<html><body>你无权访问该主题</body></html>'
      });
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<html><head><title>热门话题</title></head><body><script>fetch("/api/forbidden").catch(()=>{});</script></body></html>'
    });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const modal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S19 discourse-origin 403 does not open modal', modal === false, String(modal));
});

// ---------- S20: 别的标签页过盾后，本页挂起的待弹请求作废 ----------
await withContext(async (ctx) => {
  await ctx.route('https://linux.do/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/challenge') return route.fulfill({ ...CHALLENGE_403, body: CHALLENGE_HTML });
    return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<html><head><title>热门话题</title></head><body>ok</body></html>' });
  });
  const page = await ctx.newPage();
  await page.addInitScript({ content: script });
  await page.goto('https://linux.do/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    new BroadcastChannel('bld_cf_challenge_sync').postMessage({ type: 'CF_CHALLENGE_NEEDED' });
  });
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    new BroadcastChannel('bld_cf_challenge_sync').postMessage({ type: 'CF_CHALLENGE_CLEARED' });
  });
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(800);
  const modal = await page.evaluate(() => !!document.getElementById('bld-cf-modal-host'));
  check('S20 pending open cleared by cross-tab CLEARED', modal === false, String(modal));
});

await browser.close();
const failed = results.filter((r) => !r[1]).length;
console.log('TOTAL ' + results.length + ' FAILED ' + failed);
process.exit(failed ? 1 : 0);
