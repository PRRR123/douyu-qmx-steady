// ==UserScript==
// @name         斗鱼全民星推荐 · 稳健领取助手
// @namespace    https://github.com/PRRR123/douyu-qmx-steady
// @version      1.2.0
// @description  单标签、低频、带随机节奏与风险熔断的全民星推荐红包助手；超过3分钟自动跳过、大额红包优先、识别每次获得的金币与星光棒并统计；影子 DOM 隔离界面，适配 DouyuEx-RL。
// @author       PRRR123
// @license      MIT
// @match        https://www.douyu.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // ───────────────────────────── 基础配置 ─────────────────────────────

  const APP = { name: '星荐助手', fullName: '全民星推荐 · 稳健助手', version: '1.2.0', prefix: '[星荐助手]' };
  const KEYS = {
    settings: 'dyqmx.steady.settings.v1',
    stats: 'dyqmx.steady.stats.v1',
    risk: 'dyqmx.steady.risk.v1',
    seen: 'dyqmx.steady.seen.v1',
  };
  const SESSION_KEY = 'dyqmx.steady.session.v1';
  const LOCK_NAME = 'dyqmx-steady-engine-singleton';
  const HOST_ID = 'dyqmx-steady-host';
  const BJ_OFFSET_MS = 8 * 3600 * 1000;

  const DEFAULTS = Object.freeze({
    pauseWhenHidden: true,
    quietEnabled: true,
    quietStart: '00:30',
    quietEnd: '07:00',
    dailyClaimCap: 20,
    maxRoomSwitches: 12,
    maxWaitSec: 180,
    preferBigReward: true,
    tourIdleMinSec: 35,
    tourIdleMaxSec: 60,
    readyGraceMinMs: 1200,
    readyGraceMaxMs: 3800,
    afterClaimRestMinMs: 20000,
    afterClaimRestMaxMs: 45000,
  });

  // 所有选择器都只描述官网当前/旧版活动组件的语义，不依赖元素坐标或兄弟顺序。
  // DouyuEx 会把 activeBar 改成 flex 反排并隐藏其他推广位，这里的定位不受影响。
  const SEL = {
    activeItem: '[class*="activeItem__"], [class*="activeItem-"]',
    boxIcon: '[class*="boxIcon__"], [class*="boxIcon-"]',
    boxWrap: '[class*="boxIconWrap"]',
    clickable: '[class*="container__"]',
    headline: '[class*="boxHeadline"]',
    content: '[class*="boxContent"]',
    boxNum: '[class*="boxNum"]',
    popup: '[class*="LiveNewAnchorSupportT-pop--inner"], [class*="pop--inner"]',
    opened: '[class*="singleBagOpened"]',
    exhaust: '[class*="singleBagExhaust"]',
    btnOpen: '[class*="singleBag--btnOpen"]',
    btnCountdown: '[class*="singleBag--btn"]',
    close: '[class*="pop--close"]',
  };

  const PHASES = {
    idle: { title: '待机', short: '待机', hint: '点击「开启守候」，脚本才会开始观察当前直播间。' },
    starting: { title: '正在启动', short: '启动中', hint: '正在获取单标签运行锁…' },
    blocked: { title: '已有标签页在运行', short: '其他标签运行中', hint: '同一时间只允许一个标签页领取，避免并发请求。' },
    paused_hidden: { title: '后台暂停', short: '后台暂停', hint: '页面不可见时不点击；回到直播间后自动继续。' },
    quiet: { title: '夜间休眠', short: '夜间休眠', hint: '北京时间休息时段不进行任何领取操作。' },
    waiting_widget: { title: '守候中', short: '守候中', hint: '当前房间暂未出现红包组件，低频率等待中。' },
    countdown: { title: '红包倒计时', short: '倒计时', hint: '只读取页面倒计时，不提前点开红包、不切换标签页。' },
    waiting_ready: { title: '可领取', short: '等待领取', hint: '红包已就绪，等待一小段随机反应时间。' },
    claiming: { title: '领取处理中', short: '领取中', hint: '正在按页面正常流程打开红包…' },
    cooldown: { title: '领取后缓冲', short: '缓冲中', hint: '两次操作之间留出休息时间，模拟正常阅读停顿。' },
    exhausted: { title: '本轮已结束', short: '本轮结束', hint: '页面显示红包已抢完或失效，等待下一轮。' },
    observing: { title: '观察页面', short: '观察中', hint: '活动组件存在，但状态暂未识别。' },
    risk: { title: '安全冷却', short: '冷却中', hint: '页面出现风险或验证信号，已停止点击并进入递增冷却。' },
    limit: { title: '今日停手', short: '今日停手', hint: '达到今日领取上限，等待北京时间次日重置。' },
    attention: { title: '需要处理', short: '需处理', hint: '连续异常，已暂停自动操作。' },
    switching: { title: '智能巡房', short: '换房中', hint: '正在按等待上限与金币奖励筛选下一间；会接管当前标签页。' },
    stopped: { title: '已暂停', short: '已暂停', hint: '守候已暂停，随时可以重新开启。' },
    unsupported: { title: '当前不是直播间', short: '不可用', hint: '请打开任意斗鱼直播间后再使用助手。' },
  };

  // ───────────────────────────── 通用工具 ─────────────────────────────

  const gmGet = (key, fallback) => {
    try { return typeof GM_getValue === 'function' ? GM_getValue(key, fallback) : fallback; } catch { return fallback; }
  };
  const gmSet = (key, value) => {
    try { if (typeof GM_setValue === 'function') GM_setValue(key, value); } catch (e) { console.warn(APP.prefix, '写入设置失败', e); }
  };
  const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
  const clampNum = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const nativeDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const abortError = () => { const e = new Error('aborted'); e.name = 'AbortError'; return e; };
  function delay(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(0, ms));
      const onAbort = () => { clearTimeout(timer); cleanup(); reject(abortError()); };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  const normalize = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
  const beijingDateKey = (ts = Date.now()) => new Date(ts + BJ_OFFSET_MS).toISOString().slice(0, 10);
  const beijingTimeKey = (ts = Date.now()) => new Date(ts + BJ_OFFSET_MS).toISOString().slice(11, 19);
  function beijingMinutes() {
    const d = new Date(Date.now() + BJ_OFFSET_MS);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  function parseHm(value, fallback) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
    if (!m) return fallback;
    return Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2]));
  }
  function inQuietHours() {
    const s = parseHm(S.settings.quietStart, 30), e = parseHm(S.settings.quietEnd, 420);
    if (s === e) return false;
    const now = beijingMinutes();
    return s < e ? now >= s && now < e : now >= s || now < e;
  }
  function fmtMMSS(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }
  function fmtDuration(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    if (total >= 3600) return `${Math.floor(total / 3600)}小时${Math.floor((total % 3600) / 60)}分`;
    if (total >= 60) return `${Math.floor(total / 60)}分${String(total % 60).padStart(2, '0')}秒`;
    return `${total}秒`;
  }

  // ───────────────────────────── 设置与持久状态 ─────────────────────────────

  function loadSettings() {
    const raw = gmGet(KEYS.settings, {});
    const merged = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
    merged.pauseWhenHidden = merged.pauseWhenHidden !== false;
    merged.quietEnabled = merged.quietEnabled !== false;
    merged.quietStart = /^\d{1,2}:\d{2}$/.test(merged.quietStart) ? merged.quietStart : DEFAULTS.quietStart;
    merged.quietEnd = /^\d{1,2}:\d{2}$/.test(merged.quietEnd) ? merged.quietEnd : DEFAULTS.quietEnd;
    merged.dailyClaimCap = clampNum(merged.dailyClaimCap, 1, 100, DEFAULTS.dailyClaimCap);
    merged.maxRoomSwitches = clampNum(merged.maxRoomSwitches, 1, 100, DEFAULTS.maxRoomSwitches);
    merged.maxWaitSec = clampNum(merged.maxWaitSec, 30, 3600, DEFAULTS.maxWaitSec);
    merged.preferBigReward = merged.preferBigReward !== false;
    merged.tourIdleMinSec = clampNum(merged.tourIdleMinSec, 20, 180, DEFAULTS.tourIdleMinSec);
    merged.tourIdleMaxSec = clampNum(Math.max(merged.tourIdleMaxSec, merged.tourIdleMinSec), merged.tourIdleMinSec, 240, DEFAULTS.tourIdleMaxSec);
    merged.readyGraceMinMs = clampNum(merged.readyGraceMinMs, 500, 10000, DEFAULTS.readyGraceMinMs);
    merged.readyGraceMaxMs = clampNum(Math.max(merged.readyGraceMaxMs, merged.readyGraceMinMs), merged.readyGraceMinMs, 15000, DEFAULTS.readyGraceMaxMs);
    merged.afterClaimRestMinMs = clampNum(merged.afterClaimRestMinMs, 3000, 120000, DEFAULTS.afterClaimRestMinMs);
    merged.afterClaimRestMaxMs = clampNum(Math.max(merged.afterClaimRestMaxMs, merged.afterClaimRestMinMs), merged.afterClaimRestMinMs, 180000, DEFAULTS.afterClaimRestMaxMs);
    return merged;
  }
  function saveSettings() { gmSet(KEYS.settings, { ...S.settings }); }

  function freshStats(day = beijingDateKey(), previous = null) {
    return { day, claims: 0, attempts: 0, switches: 0, coins: 0, starSticks: 0, siteLimitDay: previous?.siteLimitDay || '' };
  }
  function loadStats() {
    const raw = gmGet(KEYS.stats, null);
    const today = beijingDateKey();
    if (!raw || typeof raw !== 'object') return freshStats(today);
    if (raw.day !== today) return freshStats(today, raw);
    return {
      day: today,
      claims: Math.max(0, Number(raw.claims) || 0),
      attempts: Math.max(0, Number(raw.attempts) || 0),
      switches: Math.max(0, Number(raw.switches) || 0),
      coins: Math.max(0, Number(raw.coins) || 0),
      starSticks: Math.max(0, Number(raw.starSticks) || 0),
      siteLimitDay: typeof raw.siteLimitDay === 'string' ? raw.siteLimitDay : '',
    };
  }
  function saveStats() { gmSet(KEYS.stats, { ...S.stats }); }
  function rollStatsDay() {
    const today = beijingDateKey();
    if (S.stats.day !== today) {
      S.stats = freshStats(today, S.stats);
      saveStats();
      log('已跨入新的一天，今日统计与本地额度已重置。', 'info');
    }
  }
  function loadRisk() {
    const raw = gmGet(KEYS.risk, null);
    if (!raw || typeof raw !== 'object') return { day: '', strikes: 0, until: 0, reason: '' };
    return {
      day: typeof raw.day === 'string' ? raw.day : '',
      strikes: Math.max(0, Number(raw.strikes) || 0),
      until: Math.max(0, Number(raw.until) || 0),
      reason: typeof raw.reason === 'string' ? raw.reason : '',
    };
  }
  function enterRiskCooldown(reason) {
    const today = beijingDateKey();
    const strikes = (S.risk.day === today ? S.risk.strikes : 0) + 1;
    const minutes = [10, 30, 120, 360][Math.min(strikes - 1, 3)];
    S.risk = { day: today, strikes, until: Date.now() + minutes * 60000, reason: reason || '页面出现风险提示' };
    gmSet(KEYS.risk, { ...S.risk });
    R.cooldownUntil = 0;
    R.readySince = 0;
    R.lastSig = '';
    log(`触发安全熔断：${S.risk.reason}。暂停点击 ${minutes} 分钟（今日第 ${strikes} 次）。`, 'danger');
    setPhase('risk', `${S.risk.reason} · 冷却剩余 ${fmtDuration(S.risk.until - Date.now())}`);
  }

  function loadSession() {
    let raw = null;
    try { raw = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { raw = null; }
    const visited = Array.isArray(raw?.visited) ? raw.visited.filter((v) => v && /^\d+$/.test(String(v.rid)) && Number.isFinite(v.at)).slice(-60) : [];
    // v1 会话没有版本号：升级到 1.1.0 时默认开启巡房；用户手动关闭后会以 v2 记住 false。
    const tour = raw?.v === 2 ? raw.tour === true : true;
    return { wantOn: raw?.wantOn === true, tour, visited };
  }
  function saveSession() {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ v: 2, wantOn: S.session.wantOn, tour: S.session.tour, visited: S.session.visited.slice(-60) })); } catch { /* sessionStorage 不可用时仅失去刷新续跑 */ }
  }

  function getRoomId(href = location.href) {
    try {
      const u = new URL(href);
      if (!/(^|\.)douyu\.com$/i.test(u.hostname)) return null;
      let m = u.pathname.match(/^\/(?:beta\/)?(\d+)(?:\/|$)/);
      if (m) return m[1];
      if (/^\/topic\//.test(u.pathname)) {
        const rid = u.searchParams.get('rid');
        if (rid && /^\d+$/.test(rid)) return rid;
      }
      return null;
    } catch { return null; }
  }

  // ───────────────────────────── 运行状态与日志 ─────────────────────────────

  const S = {
    settings: loadSettings(),
    stats: loadStats(),
    risk: loadRisk(),
    session: loadSession(),
  };

  const R = {
    running: false,
    uiOpen: !gmGet(KEYS.seen, false),
    phase: 'idle',
    detail: PHASES.idle.hint,
    countdownEndAt: 0,
    cooldownUntil: 0,
    readySince: 0,
    lastSig: '',
    consecutiveFailures: 0,
    lastReward: null,
    capturedAwards: null,
    capturedAt: 0,
    captureInstalled: false,
    claimStartedAt: 0,
    lastActionAt: 0,
  };
  gmSet(KEYS.seen, true);

  const logs = [];
  let logVersion = 0;
  let renderedLogVersion = -1;
  function log(message, level = 'info') {
    logs.push({ ts: Date.now(), level, message });
    if (logs.length > 80) logs.shift();
    logVersion++;
    renderedLogVersion = -1;
    try { console.info(APP.prefix, message); } catch { /* ignore */ }
    renderLogs();
  }
  function setPhase(phase, detail) {
    R.phase = phase;
    R.detail = detail ?? PHASES[phase]?.detail ?? PHASES[phase]?.hint ?? '';
    render();
  }

  // ───────────────────────────── 页面观察（只读 DOM） ─────────────────────────────

  const isElementVisible = (el) => {
    if (!(el instanceof Element) || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
    if (Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  function pickVisible(selector, root = document, clipEl = null) {
    let clip = null;
    if (clipEl) {
      const r = clipEl.getBoundingClientRect();
      clip = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }
    for (const el of root.querySelectorAll(selector)) {
      if (!isElementVisible(el)) continue;
      if (clip) {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        if (cx < clip.left || cx > clip.right || cy < clip.top || cy > clip.bottom) continue;
      }
      return el;
    }
    return null;
  }
  function parseClock(text) {
    const m = /(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/.exec(text || '');
    if (!m) return null;
    if (m[3] !== undefined) return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
    return (Number(m[1]) * 60 + Number(m[2])) * 1000;
  }
  function readWidget() {
    const icons = [];
    for (const el of document.querySelectorAll(SEL.boxIcon)) icons.push(el);
    if (!icons.length) for (const el of document.querySelectorAll(SEL.boxWrap)) icons.push(el);
    const states = [];
    for (const icon of icons) {
      const item = icon.closest(SEL.activeItem) || icon.closest('[class*="activeItem"]');
      if (!item || !isElementVisible(item)) continue;
      const clickTarget = icon.closest(SEL.clickable) || item.querySelector(SEL.clickable) || item;
      const headline = normalize(item.querySelector(SEL.headline)?.textContent);
      const content = normalize(item.querySelector(SEL.content)?.textContent);
      const boxNum = normalize(item.querySelector(SEL.boxNum)?.textContent);
      const text = normalize(item.innerText || item.textContent);
      if (!text && !headline) continue;
      let kind = 'unknown';
      let remainingMs = null;
      if (/(已领完|已抢完|已领光|抢光|已结束|已过期)/.test(headline || text)) {
        kind = 'exhausted';
      } else if (/可领取|立即领取|立即开抢|领取红包/.test(headline) || (/可领取|立即领取/.test(text) && !/已领/.test(text))) {
        kind = 'ready';
      } else {
        remainingMs = parseClock(content) ?? parseClock(headline);
        if (/倒计时|可领取|开抢/.test(headline) || remainingMs !== null) kind = 'countdown';
      }
      states.push({ kind, headline, content, boxNum, text, remainingMs, clickTarget, element: item, key: `${kind}|${headline}|${boxNum}` });
    }
    return states.find((s) => s.kind === 'ready') || states.find((s) => s.kind === 'countdown') || states.find((s) => s.kind === 'unknown') || states[0] || null;
  }
  function findPopup() { return pickVisible(SEL.popup); }
  function collectFeedbackText(popup) {
    const parts = [];
    if (popup && popup.isConnected) parts.push(normalize(popup.innerText || popup.textContent));
    for (const el of document.querySelectorAll('.dy-Message, [class*="dy-Message"], .mantine-Notification-root, [role="alert"]')) {
      if (isElementVisible(el)) parts.push(normalize(el.innerText || el.textContent).slice(0, 240));
    }
    return [...new Set(parts.filter(Boolean))].join(' ');
  }
  function classifyFeedback(text) {
    if (!text) return null;
    if (/已达(?:今日)?(?:领取)?上限|今日.{0,8}(?:已达|达到).{0,4}上限|领取次数.{0,8}(?:用完|已达上限|上限)/.test(text)) {
      return { kind: 'daily_limit', reason: '页面提示今日已达领取上限' };
    }
    const m = text.match(/(?:操作|请求|访问|领取|点击|参与)(?:过于|太)?频繁|频繁(?:操作|请求|访问|领取)|账号.{0,10}(?:异常|受限|风控|存在风险)|活动.{0,8}(?:异常|受限)|存在风险|安全验证|人机验证|滑块验证|验证码|请完成验证|稍后再试|系统繁忙|领取失败，请稍后再试/);
    if (m) return { kind: 'risk', reason: m[0].slice(0, 24) };
    return null;
  }
  function clickElement(el) {
    if (!(el instanceof Element) || !isElementVisible(el)) return false;
    try { el.click(); return true; } catch { return false; }
  }
  // ───────────────────────────── 奖励明细捕获与统计 ─────────────────────────────

  const PRIZE_TYPE = Object.freeze({ STARLIGHT: 2, COIN: 9 });
  const formatAmount = (value) => Math.max(0, Number(value) || 0).toLocaleString('en-US');

  function parseJsonMaybe(value) {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
  }

  function normalizePrizeEntry(item) {
    if (!item || typeof item !== 'object') return null;
    const rawType = item.prizeType ?? item.ptype ?? item.type;
    const typeNumber = Number(rawType);
    const type = rawType === undefined || rawType === null || rawType === '' || !Number.isFinite(typeNumber) ? null : typeNumber;
    const rawNum = item.num ?? item.prizeNum ?? item.count ?? item.numValue;
    const num = Number(String(rawNum ?? '').replace(/,/g, ''));
    if (!Number.isFinite(num) || num < 0) return null;
    return {
      type,
      num: Math.floor(num),
      name: normalize(item.name ?? item.prizeName ?? item.displayName ?? ''),
      img: String(item.img ?? item.icon ?? ''),
    };
  }

  // 官方开红包成功响应：{ error: 0, data: { prizeList: [{ prizeType, num, img }] } }（data 可能是 JSON 字符串）。
  function parseSnatchPayload(raw) {
    let payload = parseJsonMaybe(raw);
    if (!payload || typeof payload !== 'object') return null;
    const errorCode = payload.error ?? payload.errno ?? payload.code;
    if (errorCode !== undefined && errorCode !== null && Number(errorCode) !== 0) return null;
    let data = parseJsonMaybe(payload.data);
    if (!data || typeof data !== 'object') {
      if (Array.isArray(payload.prizeList) || Array.isArray(payload.awardList)) data = payload; else return null;
    }
    const list = Array.isArray(data) ? data : (Array.isArray(data.prizeList) ? data.prizeList : (Array.isArray(data.awardList) ? data.awardList : null));
    if (!list) return null;
    return { awards: list.map(normalizePrizeEntry).filter(Boolean) };
  }

  function summarizeAwards(awards) {
    const totals = { coins: 0, starSticks: 0, other: [] };
    for (const award of Array.isArray(awards) ? awards : []) {
      if (award.type === PRIZE_TYPE.COIN) totals.coins += award.num;
      else if (award.type === PRIZE_TYPE.STARLIGHT) totals.starSticks += award.num;
      else totals.other.push(award);
    }
    return totals;
  }

  function buildRewardRecord(awards, source) {
    const totals = summarizeAwards(awards);
    const parts = [];
    if (totals.coins > 0) parts.push(`金币 +${formatAmount(totals.coins)}`);
    if (totals.starSticks > 0) parts.push(`星光棒 +${formatAmount(totals.starSticks)}`);
    const others = new Map();
    for (const award of totals.other) {
      if (!award.num) continue;
      const label = award.name || (award.type !== null ? `其他奖励(${award.type})` : '其他奖励');
      others.set(label, (others.get(label) || 0) + award.num);
    }
    for (const [label, num] of others) parts.push(`${label} +${formatAmount(num)}`);
    const recognized = Array.isArray(awards) && awards.length > 0;
    return {
      coins: totals.coins,
      starSticks: totals.starSticks,
      others: totals.other,
      recognized,
      source,
      text: parts.length ? parts.join(' · ') : (recognized ? '已领取（奖励数量为 0）' : '已领取（奖励明细未识别）'),
    };
  }

  // SVGA 动画加载失败时官方才渲染文字回退层：第一个 --coin 是金币，超级红包的第二个是星光棒。
  function parseAwardsFromDom(opened) {
    const rows = [...opened.querySelectorAll('[class*="singleBagOpened--coin"]:not([class*="singleBagOpened--coinS"])')];
    const awards = [];
    rows.forEach((row, index) => {
      const match = /[X×x]\s*([\d,]+)/.exec(normalize(row.textContent));
      if (!match) return;
      const num = Number(match[1].replace(/,/g, ''));
      if (!Number.isFinite(num)) return;
      awards.push({ type: index === 0 ? PRIZE_TYPE.COIN : PRIZE_TYPE.STARLIGHT, num, name: '', img: '' });
    });
    return awards;
  }

  function acceptSnatchPayload(raw) {
    const parsed = parseSnatchPayload(raw);
    if (!parsed) return;
    R.capturedAwards = parsed.awards;
    R.capturedAt = Date.now();
  }

  function installRewardCapture() {
    let pageWindow;
    try { pageWindow = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window; } catch { pageWindow = window; }
    if (!pageWindow) return;
    const isSnatchRequest = (url, method) => String(method || '').toUpperCase() === 'POST' && /\/redbag\/snatch(?:\?|#|$)/.test(String(url || ''));
    let installed = false;
    try {
      const proto = pageWindow.XMLHttpRequest && pageWindow.XMLHttpRequest.prototype;
      if (proto && !proto.__dyqmxSnatchHooked) {
        const nativeOpen = proto.open;
        const nativeSend = proto.send;
        proto.open = function (method, url, ...rest) {
          try { this.__dyqmxMethod = String(method || 'GET').toUpperCase(); this.__dyqmxUrl = String(url || ''); } catch { /* ignore */ }
          return nativeOpen.call(this, method, url, ...rest);
        };
        proto.send = function () {
          try {
            if (isSnatchRequest(this.__dyqmxUrl, this.__dyqmxMethod)) {
              const settle = () => {
                try {
                  const raw = this.responseType === 'json' ? this.response : this.responseText;
                  acceptSnatchPayload(raw);
                } catch { /* 忽略其他响应类型 */ }
              };
              this.addEventListener('load', settle, { once: true });
            }
          } catch { /* ignore */ }
          return nativeSend.apply(this, arguments);
        };
        Object.defineProperty(proto, '__dyqmxSnatchHooked', { value: true });
        installed = true;
      }
    } catch { /* 其他请求方式仍可能由 fetch 捕获 */ }
    try {
      const nativeFetch = pageWindow.fetch;
      if (typeof nativeFetch === 'function' && !nativeFetch.__dyqmxSnatchHooked) {
        const boundFetch = nativeFetch.bind(pageWindow);
        const wrappedFetch = function (input, init) {
          let url = '', method = 'GET';
          try {
            url = typeof input === 'string' ? input : (input && typeof input === 'object' && 'url' in input ? String(input.url) : String(input));
            method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
          } catch { /* ignore */ }
          const pending = boundFetch(input, init);
          if (isSnatchRequest(url, method) && pending && typeof pending.then === 'function') {
            pending.then((response) => {
              try {
                if (response && typeof response.clone === 'function') {
                  response.clone().text().then((text) => acceptSnatchPayload(text)).catch(() => {});
                }
              } catch { /* 响应已被消费时忽略 */ }
            }).catch(() => {});
          }
          return pending;
        };
        wrappedFetch.__dyqmxSnatchHooked = true;
        try { Object.defineProperty(pageWindow, 'fetch', { value: wrappedFetch, writable: true, configurable: true }); } catch { pageWindow.fetch = wrappedFetch; }
        installed = true;
      }
    } catch { /* XHR 捕获与 DOM 回退仍然可用 */ }
    R.captureInstalled = installed;
  }

  async function resolveRewardAfterSuccess(opened) {
    if (!Array.isArray(R.capturedAwards) && R.captureInstalled) {
      // 官方先拿到接口结果再渲染成功态；克隆响应/load 回调可能晚一个微任务或事件循环。
      const until = Date.now() + 450;
      while (!Array.isArray(R.capturedAwards) && Date.now() < until) await nativeDelay(35);
    }
    const captured = Array.isArray(R.capturedAwards) ? R.capturedAwards : null;
    if (captured && captured.length) return buildRewardRecord(captured, 'network');
    const domAwards = parseAwardsFromDom(opened);
    if (domAwards.length) return buildRewardRecord(domAwards, 'dom');
    return buildRewardRecord([], 'none');
  }

  async function closePopup(popup) {
    try {
      await nativeDelay(randInt(650, 1400));
      let current = popup && popup.isConnected ? popup : findPopup();
      if (!current) return;
      let btn = pickVisible(SEL.close, current);
      if (!btn) btn = pickVisible(SEL.close, document);
      if (btn) btn.click();
      await nativeDelay(randInt(280, 520));
      current = findPopup();
      if (current) {
        btn = pickVisible(SEL.close, current) || pickVisible(SEL.close, document);
        if (btn) btn.click();
      }
    } catch { /* 关闭失败不影响下一次静默观察 */ }
  }

  // ───────────────────────────── 领取状态机 ─────────────────────────────

  let controller = null;
  let generation = 0;

  async function performClaim(widget, signal) {
    if (R.claiming) return { kind: 'busy' };
    R.claiming = true;
    R.capturedAwards = null;
    R.capturedAt = 0;
    R.claimStartedAt = Date.now();
    let popupToClose = null;
    try {
      S.stats.attempts++;
      saveStats();
      setPhase('claiming', '随机停顿后点击红包入口…');
      const preDelay = randInt(140, 360);
      await delay(preDelay, signal);
      if (!clickElement(widget.clickTarget)) {
        log('红包入口不可点击（可能已被页面移除）。', 'warn');
        return { kind: 'no_popup' };
      }
      log('红包已到可领取状态，已点击活动入口。', 'info');
      await delay(randInt(520, 1100), signal);

      // 等待官方弹窗；同时留意没弹窗、只弹了风险提示的情况。
      let popup = null;
      const popupDeadline = Date.now() + randInt(6500, 8500);
      while (Date.now() < popupDeadline) {
        const feedback = classifyFeedback(collectFeedbackText(null));
        if (feedback) return feedback;
        popup = findPopup();
        if (popup) break;
        await delay(randInt(280, 400), signal);
      }
      if (!popup) {
        log('点击后未出现官方红包弹窗。可能是未登录、页面组件已变化，或当前账号不可参与。', 'warn');
        return { kind: 'no_popup' };
      }
      popupToClose = popup;
      log('红包弹窗已出现，等待官方按钮就绪。', 'info');
      setPhase('claiming', '已打开弹窗，等待可开启状态…');

      const deadline = Date.now() + randInt(27000, 33000);
      let openClicked = false;
      let buttonSeenAt = 0;
      let buttonDelay = 0;
      while (Date.now() < deadline) {
        if (!findPopup()) {
          const feedback = classifyFeedback(collectFeedbackText(null));
          if (feedback) return feedback;
          return { kind: 'vanished' };
        }
        const feedback = classifyFeedback(collectFeedbackText(popup));
        if (feedback) return feedback;

        const opened = pickVisible(SEL.opened, popup, popup);
        if (opened) {
          const reward = await resolveRewardAfterSuccess(opened);
          R.lastReward = reward;
          return { kind: 'success', reward };
        }
        const exhaust = pickVisible(SEL.exhaust, popup, popup);
        if (exhaust) return { kind: 'exhausted', message: normalize(exhaust.innerText || exhaust.textContent).slice(0, 80) };

        if (!openClicked) {
          const button = pickVisible(SEL.btnOpen, popup, popup);
          if (button) {
            if (!buttonSeenAt) {
              buttonSeenAt = Date.now();
              buttonDelay = randInt(850, 2100);
              setPhase('claiming', '确认开红包按钮已就绪…');
            }
            if (Date.now() - buttonSeenAt >= buttonDelay && button.isConnected && isElementVisible(button)) {
              // 只点当前屏内真正的 btnOpen；倒计时用的 btn 是另一个元素，不能提前点也不能点旧引用。
              openClicked = clickElement(button);
              if (openClicked) log('已点击官方「开红包」按钮，等待结果。', 'info');
              else log('开红包按钮点击失败。', 'warn');
              await delay(randInt(260, 460), signal);
              continue;
            }
          } else {
            buttonSeenAt = 0;
            let waitEl = pickVisible(SEL.btnCountdown, popup, popup);
            if (waitEl && waitEl.matches(SEL.btnOpen)) waitEl = null;
            const waitText = normalize(waitEl?.textContent);
            const m = /(\d+)\s*秒后/.exec(waitText);
            if (m) setPhase('claiming', `弹窗动画中，还需约 ${Number(m[1])} 秒（继续等待，不提前点）`);
          }
        }
        await delay(randInt(260, 390), signal);
      }
      log(openClicked ? '已点击开红包，但等待结果超时。' : '弹窗出现，但未等到可点击的开红包按钮。', 'warn');
      return { kind: openClicked ? 'timeout_after_open' : 'timeout_before_open' };
    } catch (error) {
      if (error?.name === 'AbortError') return { kind: 'aborted' };
      log(`领取流程异常：${error?.message || error}`, 'danger');
      return { kind: 'error', message: String(error?.message || error) };
    } finally {
      if (popupToClose) await closePopup(popupToClose);
      R.claiming = false;
    }
  }

  function finishAttempt(result) {
    R.lastActionAt = Date.now();
    R.readySince = 0;
    R.lastSig = '';
    R.cooldownUntil = 0;
    switch (result.kind) {
      case 'success': {
        const reward = result.reward && typeof result.reward === 'object' ? result.reward : buildRewardRecord([], 'none');
        S.stats.claims++;
        if (reward.recognized) {
          S.stats.coins = Math.max(0, Number(S.stats.coins) || 0) + reward.coins;
          S.stats.starSticks = Math.max(0, Number(S.stats.starSticks) || 0) + reward.starSticks;
        }
        saveStats();
        R.consecutiveFailures = 0;
        R.cooldownUntil = Date.now() + randInt(S.settings.afterClaimRestMinMs, S.settings.afterClaimRestMaxMs);
        if (reward.recognized) {
          log(`领取成功：${reward.text}。今日累计 金币 ${formatAmount(S.stats.coins)}、星光棒 ${formatAmount(S.stats.starSticks)}；成功 ${S.stats.claims}/${S.settings.dailyClaimCap} 次。`, 'success');
        } else {
          log(`领取成功，但未能识别本次奖励明细（${reward.source === 'none' ? '接口与页面均未取到数量' : '数量为空'}）；今日累计保持 金币 ${formatAmount(S.stats.coins)}、星光棒 ${formatAmount(S.stats.starSticks)}。`, 'warn');
        }
        break;
      }
      case 'exhausted': {
        R.consecutiveFailures = 0;
        R.cooldownUntil = Date.now() + randInt(10000, 18000);
        log('这轮红包已被抢完或已过期。', 'warn');
        break;
      }
      case 'daily_limit': {
        S.stats.siteLimitDay = beijingDateKey();
        saveStats();
        R.readySince = 0;
        R.lastSig = '';
        log('斗鱼页面提示今日已达领取上限，今日停手，等待次日。', 'warn');
        setPhase('limit', '站点提示今日已达上限，已自动停手等待次日。');
        break;
      }
      case 'risk': {
        R.consecutiveFailures++;
        enterRiskCooldown(result.reason);
        break;
      }
      case 'no_popup': {
        R.consecutiveFailures++;
        R.cooldownUntil = Date.now() + randInt(45000, 90000);
        log(`未出现红包弹窗（连续异常 ${R.consecutiveFailures}/3），先休息一会儿。`, 'warn');
        break;
      }
      case 'timeout_before_open':
      case 'timeout_after_open':
      case 'vanished':
      case 'error': {
        R.consecutiveFailures++;
        R.cooldownUntil = Date.now() + randInt(35000, 75000);
        log(`本次结果未能确认（${result.kind}），保守进入缓冲。`, 'warn');
        break;
      }
      default: break;
    }
    render();
  }

  function attentionStop(message) {
    S.session.wantOn = false;
    saveSession();
    log(message, 'danger');
    setPhase('attention', message);
  }

  // ───────────────────────────── 智能慢速巡房 ─────────────────────────────

  const TOUR_MAX_DETAIL_PROBES = 12;
  const BIG_REWARD_WEIGHTS = [0.65, 0.25, 0.10];

  async function fetchSameOriginJson(path, signal, timeoutMs = 12000) {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    const forwardAbort = () => timeoutController.abort();
    if (signal.aborted) { clearTimeout(timer); throw abortError(); }
    signal.addEventListener('abort', forwardAbort, { once: true });
    try {
      const response = await fetch(path, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal: timeoutController.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const json = await response.json();
      if (!json || json.error !== 0 || !Array.isArray(json.data?.redBagList)) throw new Error(json?.msg || '返回格式异常');
      return json.data.redBagList;
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (error?.name === 'AbortError') throw new Error('请求超时');
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', forwardAbort);
    }
  }

  async function fetchSquareRooms(currentRoom, signal) {
    const list = await fetchSameOriginJson(`/japi/livebiznc/web/anchorstardiscover/redbag/square/list?rid=${encodeURIComponent(currentRoom)}`, signal);
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const rid = String(item?.rid ?? '');
      if (!/^\d+$/.test(rid) || rid === currentRoom || seen.has(rid)) continue;
      seen.add(rid);
      out.push({ rid, rbType: Number(item.rbType) || 0 });
    }
    return out;
  }

  async function fetchRoomOffers(rid, signal) {
    return fetchSameOriginJson(`/japi/livebiznc/web/anchorstardiscover/redbag/room/list?rid=${encodeURIComponent(rid)}`, signal, 8000);
  }

  function summarizeBag(bag) {
    const rawWait = Number(bag?.waitSec);
    const waitSec = Number.isFinite(rawWait) ? Math.max(0, rawWait) : null;
    let coins = 0;
    let other = 0;
    for (const prize of Array.isArray(bag?.prizeList) ? bag.prizeList : []) {
      const num = Number(prize?.num) || 0;
      // ptype=9 是活动金币；其余类型不混入金币排序。
      if (Number(prize?.ptype) === 9) coins += num; else other += num;
    }
    return { id: String(bag?.id ?? ''), rbType: Number(bag?.rbType) || 0, status: Number(bag?.status), waitSec, coins, other };
  }

  function eligibleOffersForRoom(bags, maxWaitSec) {
    const offers = [];
    for (const bag of Array.isArray(bags) ? bags : []) {
      const offer = summarizeBag(bag);
      // 只考虑尚未结束(status=0)且页面倒计时不会超过上限的包；过久或状态未知的一律跳过。
      if (offer.status !== 0 || offer.waitSec === null || offer.waitSec > maxWaitSec) continue;
      offers.push(offer);
    }
    offers.sort((a, b) => a.waitSec - b.waitSec || b.coins - a.coins || b.other - a.other);
    return offers;
  }

  function pickRoomByPreference(pool, preferBigReward) {
    const sorted = [...pool].sort((a, b) => b.bestReward - a.bestReward || a.bestWaitSec - b.bestWaitSec || b.offers.length - a.offers.length);
    if (sorted.length === 1) return sorted[0];
    const allSame = sorted.every((c) => c.bestReward === sorted[0].bestReward);
    if (!preferBigReward || sorted[0].bestReward <= 0 || allSame) return sorted[randInt(0, sorted.length - 1)];
    // 只在前三名里加权随机：最高额权重最高，但保留一点随机性，避免行为过于固定。
    const top = sorted.slice(0, Math.min(3, sorted.length));
    const total = top.reduce((sum, _, i) => sum + BIG_REWARD_WEIGHTS[i], 0);
    let roll = Math.random() * total;
    for (let i = 0; i < top.length; i++) {
      roll -= BIG_REWARD_WEIGHTS[i];
      if (roll <= 0) return top[i];
    }
    return top[0];
  }

  async function maybeTour(signal, reason = '') {
    if (!S.session.tour || R.consecutiveFailures >= 2) return false;
    if (R.tourRetryAt && Date.now() < R.tourRetryAt) return false;
    rollStatsDay();
    if (S.stats.switches >= S.settings.maxRoomSwitches) {
      S.session.tour = false;
      saveSession();
      log(`今日智能巡房已达上限 ${S.settings.maxRoomSwitches} 次，转为在本房静默守候。`, 'warn');
      renderSettingsForm();
      return false;
    }
    const currentRoom = getRoomId();
    if (!currentRoom) return false;
    if (reason) log(`${reason}，开始按「等待≤${S.settings.maxWaitSec}秒${S.settings.preferBigReward ? '、金币优先' : ''}」挑选下一间。`, 'info');
    setPhase('switching', '正在低频获取活跃房间列表…');
    let candidates;
    try {
      candidates = await fetchSquareRooms(currentRoom, signal);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      R.tourRetryAt = Date.now() + randInt(120000, 300000);
      log(`获取房间列表失败：${error?.message || error}，稍后再试。`, 'warn');
      render();
      return false;
    }
    if (!candidates.length) {
      R.tourRetryAt = Date.now() + randInt(120000, 240000);
      log('活动列表暂未给出其他房间，稍后再看。', 'warn');
      render();
      return false;
    }
    const now = Date.now();
    const recentWindow = 25 * 60000;
    const visited = S.session.visited.filter((v) => now - v.at < recentWindow);
    const recentIds = new Set(visited.map((v) => String(v.rid)));
    const pool = candidates.filter((c) => !recentIds.has(c.rid));
    if (!pool.length) {
      // 所有候选都在冷却窗口内：不急着重复刷，先等几分钟再重新取榜单。
      R.tourRetryAt = now + randInt(90000, 180000);
      log('候选直播间都在本轮访问冷却中，保持原位等待。', 'info');
      render();
      return false;
    }
    // 先核对榜单里标记为普通红包的短时房，再核对其他；每间只读公开列表，不打开弹窗。
    const ordered = [...pool].sort((a, b) => (a.rbType === 7 ? 0 : 1) - (b.rbType === 7 ? 0 : 1));
    const probes = ordered.slice(0, TOUR_MAX_DETAIL_PROBES);
    const scored = [];
    let failed = 0;
    for (let i = 0; i < probes.length; i++) {
      if (signal.aborted) throw abortError();
      const base = probes[i];
      setPhase('switching', `正在核对候选红包（${i + 1}/${probes.length}）：等待时长与金币奖励…`);
      try {
        const bags = await fetchRoomOffers(base.rid, signal);
        const offers = eligibleOffersForRoom(bags, S.settings.maxWaitSec);
        if (offers.length) {
          scored.push({
            rid: base.rid,
            squareType: base.rbType,
            offers,
            bestWaitSec: offers[0].waitSec,
            bestReward: offers.reduce((max, offer) => Math.max(max, offer.coins), 0),
          });
        }
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        failed++;
      }
      if (i < probes.length - 1) await delay(randInt(180, 420), signal);
    }
    if (!scored.length) {
      R.tourRetryAt = Date.now() + randInt(60000, 120000);
      log(`已核对 ${probes.length} 间候选，暂未找到等待不超过 ${S.settings.maxWaitSec} 秒的红包${failed ? `（${failed} 间查询失败）` : ''}，稍后再试。`, 'warn');
      render();
      return false;
    }
    const next = pickRoomByPreference(scored, S.settings.preferBigReward);
    S.stats.switches++;
    saveStats();
    visited.push({ rid: currentRoom, at: now });
    S.session.visited = visited.slice(-60);
    saveSession();
    const rewardLabel = next.bestReward > 0 ? `约${next.bestReward}金币` : '奖励数值未知';
    log(`智能巡房（${S.stats.switches}/${S.settings.maxRoomSwitches}）：${currentRoom} → ${next.rid}；入选红包${rewardLabel}、页面倒计时约${next.bestWaitSec}秒；已核对${probes.length}间，合格${scored.length}间。`, 'info');
    setPhase('switching', `已选中直播间 ${next.rid}：${rewardLabel}，等待约${next.bestWaitSec}秒，准备前往…`);
    await delay(randInt(1900, 3600), signal);
    location.assign(`https://www.douyu.com/${next.rid}`);
    return true;
  }

  // ───────────────────────────── 主循环 ─────────────────────────────

  async function runSession(signal, gen) {
    R.consecutiveFailures = 0;
    R.claiming = false;
    R.readySince = 0;
    R.lastSig = '';
    R.cooldownUntil = 0;
    R.countdownEndAt = 0;
    R.tourRetryAt = 0;
    const isCurrent = () => gen === generation && !signal.aborted;
    let idleSince = Date.now();
    let idleGraceMs = randInt(S.settings.tourIdleMinSec, S.settings.tourIdleMaxSec) * 1000;

    setPhase('starting', '等待页面活动组件稳定…');
    await delay(randInt(650, 1500), signal);
    log(`开始守候直播间 ${getRoomId() || '未知'}（单标签，低频观察）。`, 'info');

    while (isCurrent()) {
      const now = Date.now();
      rollStatsDay();

      if (S.settings.pauseWhenHidden && document.visibilityState !== 'visible') {
        R.readySince = 0;
        setPhase('paused_hidden', '标签页不可见，已暂停观察与点击。');
        await delay(450, signal);
        continue;
      }

      if (S.settings.quietEnabled && inQuietHours()) {
        R.readySince = 0;
        setPhase('quiet', `北京时间 ${S.settings.quietStart}–${S.settings.quietEnd} 夜间休眠，不点击、不切房。`);
        await delay(12000 + randInt(0, 4000), signal);
        continue;
      }

      if (S.risk.until > now) {
        R.readySince = 0;
        setPhase('risk', `${S.risk.reason} · 冷却剩余 ${fmtDuration(S.risk.until - now)}`);
        await delay(1200, signal);
        continue;
      }

      if (S.stats.siteLimitDay === beijingDateKey()) {
        setPhase('limit', '站点提示今日已达领取上限，已自动停手等待次日。');
        await delay(15000, signal);
        continue;
      }
      if (S.stats.claims >= S.settings.dailyClaimCap) {
        setPhase('limit', `已达本地安全额度 ${S.stats.claims}/${S.settings.dailyClaimCap}，今日自动停手。`);
        await delay(15000, signal);
        continue;
      }

      if (R.consecutiveFailures >= 3) {
        attentionStop('连续 3 次没有正常完成领取，已暂停。请检查登录状态并手动点一次红包确认页面正常。');
        return;
      }

      if (now < R.cooldownUntil) {
        setPhase('cooldown', `操作缓冲中，剩余 ${fmtDuration(R.cooldownUntil - now)}；期间不读取状态、不点击。`);
        await delay(Math.min(1500, Math.max(250, R.cooldownUntil - now)), signal);
        continue;
      }

      const widget = readWidget();
      if (!widget) {
        if (idleSince === 0) idleSince = now;
        setPhase('waiting_widget', '当前房间暂未出现红包组件，低频守候中（不刷新页面）。');
        if (S.session.tour && idleSince && now - idleSince >= idleGraceMs) {
          if (await maybeTour(signal)) return;
        }
        await delay(randInt(2200, 3900), signal);
        continue;
      }

      const signature = widget.key;
      if (signature !== R.lastSig) {
        R.lastSig = signature;
        R.readySince = 0;
      }

      if (widget.kind === 'countdown') {
        idleSince = 0;
        R.readySince = 0;
        const remaining = widget.remainingMs ?? 0;
        R.countdownEndAt = now + remaining;
        if (remaining > S.settings.maxWaitSec * 1000) {
          if (S.session.tour && R.consecutiveFailures < 2) {
            // 不陪长倒计时空等：一旦当前盘面显示还需超过上限，立即走候选筛选换房。
            const moved = await maybeTour(signal, `本房红包倒计时 ${fmtMMSS(remaining)}，超过 ${S.settings.maxWaitSec} 秒上限`);
            if (moved) return;
          } else if (!S.session.tour) {
            setPhase('countdown', `页面倒计时 ${fmtMMSS(remaining)}，已超过 ${S.settings.maxWaitSec} 秒；自动巡房已关闭，仍在守候。`);
            await delay(randInt(1500, 2800), signal);
            continue;
          }
        }
        setPhase('countdown', `页面倒计时 ${fmtMMSS(remaining)}；等待不超过 ${S.settings.maxWaitSec} 秒，只观察不抢跑。`);
        await delay(randInt(1500, 2800), signal);
        continue;
      }

      if (widget.kind === 'ready') {
        idleSince = 0;
        R.countdownEndAt = 0;
        if (!R.readySince) {
          R.readySince = now;
          log('页面显示红包可领取，开始随机反应等待。', 'info');
        }
        const grace = randInt(S.settings.readyGraceMinMs, S.settings.readyGraceMaxMs);
        if (now - R.readySince < grace) {
          setPhase('waiting_ready', `已就绪，随机缓冲 ${Math.ceil((grace - (now - R.readySince)) / 1000)} 秒后尝试。`);
          await delay(Math.min(900, grace - (now - R.readySince)), signal);
          continue;
        }
        if (document.visibilityState !== 'visible' && S.settings.pauseWhenHidden) continue;
        const result = await performClaim(widget, signal);
        if (result.kind === 'aborted') return;
        finishAttempt(result);
        idleSince = Date.now();
        idleGraceMs = randInt(S.settings.tourIdleMinSec, S.settings.tourIdleMaxSec) * 1000;
        continue;
      }

      if (widget.kind === 'exhausted') {
        if (idleSince === 0) idleSince = now;
        R.readySince = 0;
        setPhase('exhausted', `页面提示：${widget.text.slice(0, 50) || '本轮红包已结束'}`);
        if (S.session.tour && idleSince && now - idleSince >= idleGraceMs) {
          if (await maybeTour(signal)) return;
        }
        await delay(randInt(2200, 3600), signal);
        continue;
      }

      if (idleSince === 0) idleSince = now;
      R.readySince = 0;
      setPhase('observing', `页面提示「${widget.text.slice(0, 46) || '未知'}」，继续观察。`);
      if (S.session.tour && idleSince && now - idleSince >= idleGraceMs) {
        if (await maybeTour(signal)) return;
      }
      await delay(randInt(2200, 3800), signal);
    }
  }

  function startEngine() {
    if (R.running) return;
    if (!getRoomId()) { setPhase('unsupported'); return; }
    generation++;
    const gen = generation;
    controller = new AbortController();
    const signal = controller.signal;
    R.running = true;
    R.cooldownUntil = 0;
    R.readySince = 0;
    R.lastSig = '';
    S.session.wantOn = true;
    saveSession();
    setPhase('starting', '正在获取单标签运行锁…');
    log('收到开启指令。', 'info');

    const run = async () => {
      try {
        await runSession(signal, gen);
      } catch (error) {
        if (error?.name === 'AbortError') return;
        if (gen === generation) {
          console.error(APP.prefix, error);
          log(`运行异常：${error?.message || error}`, 'danger');
          setPhase('attention', `运行异常：${error?.message || error}`);
        }
      } finally {
        if (gen === generation) {
          R.running = false;
          controller = null;
          R.claiming = false;
          if (signal.aborted) setPhase('stopped', '已主动暂停，点击「开启守候」可继续。');
          render();
        }
      }
    };

    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
      // Web Locks 不允许同时传 signal 与 ifAvailable；拿到锁后由 runSession 的 AbortSignal 结束并释放。
      navigator.locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
        if (gen !== generation) return;
        if (!lock) {
          R.running = false;
          S.session.wantOn = false;
          saveSession();
          log('另一个标签页已持有运行锁，本页保持待机。', 'warn');
          setPhase('blocked', '另一个标签页正在运行。单标签串行可避免并发请求，关闭对方或在本页等待后再试。');
          render();
          return;
        }
        await run();
      }).catch((error) => {
        if (error?.name === 'AbortError') return;
        if (gen === generation) {
          R.running = false;
          log(`运行锁异常：${error?.message || error}`, 'danger');
          setPhase('attention', `运行锁异常：${error?.message || error}`);
        }
      });
    } else {
      run();
    }
  }

  function stopEngine(message = '已主动暂停，点击「开启守候」可继续。') {
    generation++;
    S.session.wantOn = false;
    saveSession();
    if (controller) controller.abort();
    controller = null;
    R.running = false;
    R.claiming = false;
    R.cooldownUntil = 0;
    R.readySince = 0;
    log('收到暂停指令，已停止后续操作。', 'info');
    setPhase('stopped', message);
  }

  // ───────────────────────────── 影子 DOM 界面 ─────────────────────────────

  const CSS = `
    :host { all: initial; position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; font-family: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif; --tone:#ffb454; color-scheme: dark; }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button, input { font: inherit; }
    .dock { display: flex; flex-direction: column; align-items: flex-end; gap: 10px; --tone:#ffb454; }
    .dock[data-phase="countdown"] { --tone:#6cb6ff; }
    .dock[data-phase="waiting_ready"] { --tone:#5ee6a8; }
    .dock[data-phase="claiming"] { --tone:#c4a7ff; }
    .dock[data-phase="cooldown"], .dock[data-phase="paused_hidden"], .dock[data-phase="quiet"], .dock[data-phase="stopped"], .dock[data-phase="idle"] { --tone:#a7b0c0; }
    .dock[data-phase="risk"], .dock[data-phase="attention"], .dock[data-phase="blocked"] { --tone:#ff7b8d; }
    .dock[data-phase="limit"], .dock[data-phase="exhausted"], .dock[data-phase="switching"] { --tone:#f7c65d; }
    .dock[data-phase="waiting_widget"], .dock[data-phase="observing"] { --tone:#55d6be; }

    .orb { appearance: none; border: 1px solid rgba(255,255,255,.14); outline: none; cursor: pointer; display: inline-flex; align-items: center; gap: 9px; padding: 8px 14px 8px 8px; border-radius: 999px; color: #f8fafc; background: linear-gradient(135deg, rgba(27,32,48,.97), rgba(16,20,32,.97)); box-shadow: 0 10px 30px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.08); backdrop-filter: blur(10px); transition: transform .18s ease, border-color .18s ease, box-shadow .18s ease; }
    .orb:hover { transform: translateY(-2px); border-color: rgba(255,180,84,.5); box-shadow: 0 14px 34px rgba(0,0,0,.45), 0 0 0 3px rgba(255,180,84,.08); }
    .orb:focus-visible { box-shadow: 0 0 0 3px rgba(108,182,255,.5); }
    .orbLogo { width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center; font-weight: 800; font-size: 16px; color: #22160a; background: radial-gradient(circle at 30% 25%, #ffe6a7, #ffb454 58%, #e5892d); box-shadow: inset 0 1px 0 rgba(255,255,255,.55), 0 2px 8px rgba(255,163,61,.32); }
    .orbText { display: flex; flex-direction: column; line-height: 1.15; text-align: left; }
    .orbText b { font-size: 13px; font-weight: 650; letter-spacing: .02em; }
    .orbText small { margin-top: 3px; font-size: 11px; color: var(--tone); min-width: 40px; max-width: 150px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .orbDot { width: 8px; height: 8px; border-radius: 50%; background: var(--tone); box-shadow: 0 0 0 3px color-mix(in srgb, var(--tone) 18%, transparent); }
    .orb[data-phase="countdown"] .orbDot, .orb[data-phase="waiting_ready"] .orbDot, .orb[data-phase="claiming"] .orbDot { animation: breathe 1.8s ease-in-out infinite; }
    @keyframes breathe { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: .45; transform: scale(.82); } }

    .panel { width: 336px; max-height: min(660px, calc(100vh - 100px)); display: flex; flex-direction: column; overflow: hidden; color: #eef2f8; background: linear-gradient(180deg, rgba(24,29,44,.985), rgba(15,19,30,.985)); border: 1px solid rgba(255,255,255,.11); border-radius: 20px; box-shadow: 0 24px 64px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.06); backdrop-filter: blur(14px); animation: rise .2s ease both; }
    @keyframes rise { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
    .head { display: flex; align-items: center; justify-content: space-between; padding: 14px 15px 10px; }
    .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .brand .mark { width: 32px; height: 32px; flex: none; border-radius: 10px; display: grid; place-items: center; font-size: 16px; font-weight: 800; color: #2a1805; background: linear-gradient(140deg,#ffe3a1,#ffb454); box-shadow: 0 4px 14px rgba(255,163,61,.25); }
    .brand strong { display: block; font-size: 14px; font-weight: 650; letter-spacing: .01em; white-space: nowrap; }
    .brand small { display: block; margin-top: 2px; font-size: 10.5px; color: #8f9bb0; letter-spacing: .03em; }
    .iconbtn { appearance: none; border: 0; background: transparent; color: #8793a8; width: 28px; height: 28px; border-radius: 8px; cursor: pointer; font-size: 20px; line-height: 1; display: grid; place-items: center; }
    .iconbtn:hover { color: #fff; background: rgba(255,255,255,.07); }

    .body { overflow-y: auto; padding: 0 13px 12px; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.17) transparent; }
    .status { position: relative; border-radius: 15px; padding: 13px 14px 13px; background: linear-gradient(140deg, rgba(255,255,255,.065), rgba(255,255,255,.025)); border: 1px solid rgba(255,255,255,.075); overflow: hidden; }
    .status::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 3px; background: var(--tone); opacity: .9; }
    .statusTop { display: flex; align-items: center; gap: 8px; color: var(--tone); font-size: 13px; font-weight: 650; }
    .pulseDot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 16%, transparent); }
    .countdown { margin-top: 7px; font-size: 29px; line-height: 1.15; font-variant-numeric: tabular-nums; font-weight: 720; letter-spacing: .025em; color: #f8fbff; }
    .detail { margin-top: 7px; font-size: 11.5px; line-height: 1.55; color: #a5b0c3; overflow-wrap: anywhere; }
    .detail:first-child { margin-top: 0; }
    .reward { margin-top: 7px; display: flex; gap: 6px; align-items: baseline; font-size: 11px; color: #93a0b5; }
    .reward b { color: #ffd27f; font-weight: 600; overflow-wrap: anywhere; }

    .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 10px; }
    .stat { padding: 9px 6px 8px; border-radius: 11px; background: rgba(255,255,255,.035); border: 1px solid rgba(255,255,255,.055); text-align: center; }
    .stat span { display: block; font-size: 10px; color: #8491a7; letter-spacing: .04em; }
    .stat b { display: block; margin-top: 4px; font-size: 16px; font-weight: 680; font-variant-numeric: tabular-nums; color: #f1f5fb; }
    .stat.gold b { color: #ffd27f; }
    .stat.star b { color: #ffa3cf; }
    .stats.secondary { grid-template-columns: repeat(2, 1fr); gap: 8px; margin-top: 6px; }
    .stats.secondary .stat { display: flex; align-items: center; justify-content: space-between; padding: 7px 11px; border-radius: 9px; }
    .stats.secondary .stat b { margin-top: 0; font-size: 12.5px; font-weight: 620; color: #cdd6e4; }

    .actions { display: flex; gap: 8px; margin-top: 10px; }
    .btn { appearance: none; border: 0; cursor: pointer; border-radius: 11px; padding: 10px 12px; font-size: 12.5px; font-weight: 650; transition: transform .15s ease, filter .15s ease, background .15s ease; }
    .btn:active { transform: translateY(1px); }
    .btn.primary { flex: 1; color: #231607; background: linear-gradient(135deg,#ffd081,#ffae45); box-shadow: 0 6px 18px rgba(255,163,61,.2), inset 0 1px 0 rgba(255,255,255,.4); }
    .btn.primary:hover { filter: brightness(1.06); }
    .btn.primary.is-running { color: #fff0f2; background: linear-gradient(135deg,#d95f73,#b8445a); box-shadow: 0 6px 18px rgba(217,95,115,.2), inset 0 1px 0 rgba(255,255,255,.18); }
    .btn.ghost { color: #ced6e3; background: rgba(255,255,255,.065); border: 1px solid rgba(255,255,255,.08); }
    .btn.ghost:hover { background: rgba(255,255,255,.11); }

    .more { margin-top: 10px; border-radius: 12px; background: rgba(255,255,255,.026); border: 1px solid rgba(255,255,255,.06); }
    .more > summary { list-style: none; cursor: pointer; padding: 9px 11px; font-size: 11.5px; color: #aab5c7; display: flex; align-items: center; justify-content: space-between; user-select: none; }
    .more > summary::-webkit-details-marker { display: none; }
    .more > summary::after { content: "＋"; color: #7e8ca2; font-size: 12px; }
    .more[open] > summary::after { content: "－"; }
    .options { padding: 2px 11px 11px; display: flex; flex-direction: column; gap: 9px; }
    .switch { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; font-size: 11.5px; line-height: 1.45; color: #cbd4e2; }
    .switch input { appearance: none; flex: none; width: 28px; height: 16px; margin: 1px 0 0; border-radius: 999px; background: rgba(255,255,255,.13); position: relative; cursor: pointer; transition: background .16s ease; outline: none; }
    .switch input::after { content: ""; position: absolute; width: 12px; height: 12px; top: 2px; left: 2px; border-radius: 50%; background: #c3cbd8; transition: transform .16s ease, background .16s ease; }
    .switch input:checked { background: rgba(255,180,84,.52); }
    .switch input:checked::after { transform: translateX(12px); background: #ffe2a8; }
    .switch input:focus-visible { box-shadow: 0 0 0 2px rgba(108,182,255,.55); }
    .switch input:disabled { opacity: .35; cursor: not-allowed; }
    .switch b { font-weight: 560; color: #e0e6ef; }
    .switch small { display: block; margin-top: 1px; color: #7f8da3; font-size: 10px; line-height: 1.45; }
    .numgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .num { display: flex; flex-direction: column; gap: 4px; font-size: 10.5px; color: #8f9db3; }
    .num input { width: 100%; appearance: textfield; border-radius: 8px; border: 1px solid rgba(255,255,255,.09); background: rgba(4,7,14,.45); color: #f1f5fb; padding: 6px 8px; font-size: 12px; outline: none; font-variant-numeric: tabular-nums; }
    .num input:focus { border-color: rgba(108,182,255,.65); box-shadow: 0 0 0 2px rgba(108,182,255,.14); }
    .tiny { appearance: none; border: 1px solid rgba(255,255,255,.09); background: rgba(255,255,255,.04); color: #aeb9cb; border-radius: 8px; padding: 6px 9px; font-size: 10.5px; cursor: pointer; align-self: flex-start; }
    .tiny:hover { color: #fff; background: rgba(255,255,255,.08); }
    .hint { font-size: 10.5px; line-height: 1.6; color: #77859b; }

    .logHead { display: flex; justify-content: space-between; align-items: center; margin: 11px 2px 5px; color: #7f8ca1; font-size: 10.5px; letter-spacing: .04em; }
    .logs { height: 92px; overflow-y: auto; border-radius: 10px; padding: 6px 8px; background: rgba(5,8,15,.4); border: 1px solid rgba(255,255,255,.05); font: 10.5px/1.62 ui-monospace, "Cascadia Mono", "Microsoft YaHei UI", monospace; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.16) transparent; }
    .logRow { display: flex; gap: 7px; color: #9aa7bc; }
    .logRow time { color: #58667c; flex: none; }
    .logRow.success span { color: #72e2ad; }
    .logRow.warn span { color: #f3cb78; }
    .logRow.danger span { color: #ff8d9d; }
    .emptyLog { color: #5c6a7e; padding: 2px 0; }
    .foot { display: flex; justify-content: space-between; align-items: center; padding: 9px 15px 11px; border-top: 1px solid rgba(255,255,255,.055); color: #66758b; font-size: 10px; letter-spacing: .02em; }
    .foot i { width: 5px; height: 5px; display: inline-block; border-radius: 50%; background: var(--tone); margin-right: 5px; }
    @media (prefers-reduced-motion: reduce) { .panel, .orb, .orbDot { animation: none !important; transition: none !important; } }
    @media (max-width: 480px) { .panel { width: min(336px, calc(100vw - 24px)); } }
  `;

  const TEMPLATE = `
    <style>${CSS}</style>
    <div class="dock" id="dock" data-phase="idle">
      <section class="panel" id="panel" aria-label="星荐助手面板" hidden>
        <header class="head">
          <div class="brand"><span class="mark">荐</span><div><strong>全民星推荐 · 稳健助手</strong><small>v${APP.version} · 单标签 · 慢节奏</small></div></div>
          <button class="iconbtn" id="collapse" type="button" title="收起面板" aria-label="收起面板">×</button>
        </header>
        <div class="body">
          <div class="status" aria-live="polite">
            <div class="statusTop"><span class="pulseDot"></span><span id="phaseTitle">待机</span></div>
            <div class="countdown" id="countdown" hidden></div>
            <div class="detail" id="detail"></div>
            <div class="reward" id="rewardRow" hidden><span>最近奖励</span><b id="rewardText"></b></div>
          </div>
          <div class="stats">
            <div class="stat"><span>今日成功</span><b id="statClaims">0</b></div>
            <div class="stat gold"><span>今日金币</span><b id="statCoins">0</b></div>
            <div class="stat star"><span>今日星光棒</span><b id="statStars">0</b></div>
          </div>
          <div class="stats secondary">
            <div class="stat"><span>今日尝试</span><b id="statAttempts">0</b></div>
            <div class="stat"><span>今日换房</span><b id="statSwitches">0</b></div>
          </div>
          <div class="actions">
            <button class="btn primary" id="toggle" type="button">开启守候</button>
            <button class="btn ghost" id="resetToday" type="button" title="只重置本地今日成功/金币/星光棒/尝试/换房计数，不清除站点上限记录与风控冷却">重置统计</button>
          </div>
          <details class="more" id="more">
            <summary>节奏与保护设置</summary>
            <div class="options">
              <label class="switch"><input type="checkbox" id="optTour"><span><b>单标签智能巡房（默认开启）</b><small>当前红包倒计时超过上限，或本房结束/长时间无红包时，筛选官方活动列表后慢速换房。只接管当前标签页，不新开标签。</small></span></label>
              <label class="switch"><input type="checkbox" id="optBigReward"><span><b>优先大额红包</b><small>候选按金币奖励排序，只在前三名中加权随机；如果大额红包的等待时间超过上限，仍会被跳过。</small></span></label>
              <label class="switch"><input type="checkbox" id="optHidden"><span><b>仅前台可见时运行</b><small>切到后台或最小化时暂停观察和点击，回前台后继续。</small></span></label>
              <label class="switch"><input type="checkbox" id="optQuiet"><span><b>夜间休眠（北京时间）</b><small>默认 ${DEFAULTS.quietStart}–${DEFAULTS.quietEnd} 不操作，避免整夜机械行为。</small></span></label>
              <div class="numgrid">
                <label class="num">可接受倒计时上限（秒）<input type="number" id="optWait" min="30" max="3600" step="30"></label>
                <label class="num">每日最多成功次数<input type="number" id="optCap" min="1" max="100" step="1"></label>
                <label class="num">每日最多换房次数<input type="number" id="optSwitches" min="1" max="100" step="1"></label>
              </div>
              <div class="hint">筛选规则：只保留仍有短时红包的直播间，按金币奖励（ptype=9）优先；默认上限180秒，超过3分钟的当前红包和大额但需久等的红包都会跳过。保护策略：不提前点开取奖励、不预热多个标签页；出现验证码/频繁/上限提示立即停手并递增冷却。</div>
            </div>
          </details>
          <div class="logHead"><span>运行记录</span><span>仅保留最近 80 条</span></div>
          <div class="logs" id="logs" aria-live="off"><div class="emptyLog">暂无记录。</div></div>
        </div>
        <footer class="foot"><span><i></i>只领当前账号的正常红包</span><span>无保证 · 请自担风险</span></footer>
      </section>
      <button class="orb" id="orb" type="button" aria-expanded="false" aria-controls="panel" title="打开/收起星荐助手">
        <span class="orbLogo">荐</span>
        <span class="orbText"><b>星荐助手</b><small id="orbStatus">待机</small></span>
        <span class="orbDot"></span>
      </button>
    </div>
  `;

  let els = {};
  let host = null;

  function renderLogs() {
    if (!els.logBox || renderedLogVersion === logVersion) return;
    renderedLogVersion = logVersion;
    if (!logs.length) {
      const empty = document.createElement('div');
      empty.className = 'emptyLog';
      empty.textContent = '暂无记录。';
      els.logBox.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (let i = logs.length - 1; i >= 0; i--) {
      const entry = logs[i];
      const row = document.createElement('div');
      row.className = `logRow ${entry.level}`;
      const time = document.createElement('time');
      time.textContent = beijingTimeKey(entry.ts);
      const span = document.createElement('span');
      span.textContent = entry.message;
      row.append(time, span);
      frag.appendChild(row);
    }
    els.logBox.replaceChildren(frag);
    els.logBox.scrollTop = els.logBox.scrollHeight;
  }

  function renderSettingsForm() {
    if (!els.optTour) return;
    els.optTour.checked = S.session.tour === true;
    els.optBigReward.checked = S.settings.preferBigReward !== false;
    els.optHidden.checked = S.settings.pauseWhenHidden;
    els.optQuiet.checked = S.settings.quietEnabled;
    els.optWait.value = String(S.settings.maxWaitSec);
    els.optCap.value = String(S.settings.dailyClaimCap);
    els.optSwitches.value = String(S.settings.maxRoomSwitches);
  }

  function render() {
    if (!els.dock) return;
    const cfg = PHASES[R.phase] || PHASES.idle;
    els.dock.dataset.phase = R.phase;
    els.orb.dataset.phase = R.phase;
    els.orb.setAttribute('aria-expanded', String(R.uiOpen));
    els.panel.hidden = !R.uiOpen;
    els.phaseTitle.textContent = cfg.title;

    const now = Date.now();
    let big = '';
    let orbShort = cfg.short;
    let detail = R.detail || cfg.hint;
    if (R.phase === 'countdown' && R.countdownEndAt) {
      const left = Math.max(0, R.countdownEndAt - now);
      big = fmtMMSS(left);
      orbShort = `倒计时 ${big}`;
    } else if (R.phase === 'waiting_ready') {
      big = '可领取';
      orbShort = '等待领取';
    } else if (R.phase === 'claiming') {
      orbShort = '领取中';
    } else if (R.phase === 'cooldown' && R.cooldownUntil > now) {
      big = fmtMMSS(R.cooldownUntil - now);
      orbShort = `缓冲 ${big}`;
    } else if (R.phase === 'risk' && S.risk.until > now) {
      big = fmtDuration(S.risk.until - now);
      orbShort = `冷却 ${big}`;
      detail = `${S.risk.reason} · 今日第 ${S.risk.strikes} 次熔断`;
    } else if (R.phase === 'quiet') {
      orbShort = '夜间休眠';
    } else if (R.phase === 'waiting_widget' && S.session.tour) {
      orbShort = '巡房守候';
    }
    if (big) { els.countdown.hidden = false; els.countdown.textContent = big; }
    else { els.countdown.hidden = true; els.countdown.textContent = ''; }
    els.detail.textContent = detail;
    els.orbStatus.textContent = orbShort;
    els.orb.title = `${APP.name}：${cfg.title}${big ? ' · ' + big : ''}（点击${R.uiOpen ? '收起' : '展开'}）`;

    els.rewardRow.hidden = !R.lastReward;
    if (R.lastReward) els.rewardText.textContent = typeof R.lastReward === 'string' ? R.lastReward : R.lastReward.text;

    els.statClaims.textContent = String(S.stats.claims);
    els.statCoins.textContent = formatAmount(S.stats.coins);
    els.statStars.textContent = formatAmount(S.stats.starSticks);
    els.statAttempts.textContent = String(S.stats.attempts);
    els.statSwitches.textContent = `${S.stats.switches}/${S.settings.maxRoomSwitches}`;

    const running = R.running === true;
    els.toggle.textContent = running ? '暂停守候' : (R.phase === 'attention' ? '重新尝试' : '开启守候');
    els.toggle.classList.toggle('is-running', running);
    els.toggle.setAttribute('aria-pressed', String(running));
    renderLogs();
  }

  function setupUi() {
    if (document.getElementById(HOST_ID)) return false;
    host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = TEMPLATE;
    document.documentElement.appendChild(host);
    els = {
      dock: shadow.getElementById('dock'), panel: shadow.getElementById('panel'), orb: shadow.getElementById('orb'),
      orbStatus: shadow.getElementById('orbStatus'), phaseTitle: shadow.getElementById('phaseTitle'), detail: shadow.getElementById('detail'),
      countdown: shadow.getElementById('countdown'), rewardRow: shadow.getElementById('rewardRow'), rewardText: shadow.getElementById('rewardText'),
      statClaims: shadow.getElementById('statClaims'), statCoins: shadow.getElementById('statCoins'), statStars: shadow.getElementById('statStars'),
      statAttempts: shadow.getElementById('statAttempts'), statSwitches: shadow.getElementById('statSwitches'),
      toggle: shadow.getElementById('toggle'), resetToday: shadow.getElementById('resetToday'),
      more: shadow.getElementById('more'), optTour: shadow.getElementById('optTour'), optBigReward: shadow.getElementById('optBigReward'),
      optHidden: shadow.getElementById('optHidden'), optQuiet: shadow.getElementById('optQuiet'), optWait: shadow.getElementById('optWait'),
      optCap: shadow.getElementById('optCap'), optSwitches: shadow.getElementById('optSwitches'),
      logs: shadow.getElementById('logs'), collapse: shadow.getElementById('collapse'),
    };
    els.logBox = els.logs;

    els.orb.addEventListener('click', () => { R.uiOpen = !R.uiOpen; render(); });
    els.collapse.addEventListener('click', () => { R.uiOpen = false; render(); });
    els.toggle.addEventListener('click', () => { if (R.running) stopEngine(); else startEngine(); });
    els.resetToday.addEventListener('click', () => {
      const siteLimitDay = S.stats.siteLimitDay;
      S.stats = freshStats();
      S.stats.siteLimitDay = siteLimitDay;
      saveStats();
      R.consecutiveFailures = 0;
      log('已重置本地今日成功/尝试/换房及金币、星光棒累计（站点上限记录与风控冷却不受影响）。', 'info');
      render();
    });
    els.optTour.addEventListener('change', () => {
      S.session.tour = els.optTour.checked;
      if (S.session.tour) {
        S.session.visited = S.session.visited.filter((v) => Date.now() - v.at < 25 * 60000);
        log(`已开启单标签智能巡房：超过${S.settings.maxWaitSec}秒的等待会直接跳过，并按金币奖励优先筛选候选房间。`, 'warn');
      } else {
        log('已关闭自动巡房，只守候当前直播间（长倒计时也会继续等待）。', 'info');
      }
      saveSession();
      renderSettingsForm();
    });
    els.optBigReward.addEventListener('change', () => {
      S.settings.preferBigReward = els.optBigReward.checked;
      saveSettings();
      log(S.settings.preferBigReward ? '已开启大额优先：巡房候选按金币奖励加权挑选。' : '已关闭大额优先：巡房时在合格房间中随机挑选。', 'info');
      render();
    });
    els.optHidden.addEventListener('change', () => { S.settings.pauseWhenHidden = els.optHidden.checked; saveSettings(); render(); });
    els.optQuiet.addEventListener('change', () => { S.settings.quietEnabled = els.optQuiet.checked; saveSettings(); render(); });
    const bindNumber = (el, key, min, max) => el.addEventListener('change', () => {
      S.settings[key] = clampNum(el.value, min, max, DEFAULTS[key]);
      el.value = String(S.settings[key]);
      saveSettings();
      render();
    });
    bindNumber(els.optWait, 'maxWaitSec', 30, 3600);
    bindNumber(els.optCap, 'dailyClaimCap', 1, 100);
    bindNumber(els.optSwitches, 'maxRoomSwitches', 1, 100);
    renderSettingsForm();
    return true;
  }

  // ───────────────────────────── 启动 ─────────────────────────────

  function boot() {
    const roomId = getRoomId();
    if (!roomId) return;
    installRewardCapture();
    if (!setupUi()) return;
    render();
    if (typeof GM_registerMenuCommand === 'function') {
      try {
        GM_registerMenuCommand('星荐助手：打开 / 收起面板', () => { R.uiOpen = !R.uiOpen; render(); });
        GM_registerMenuCommand('星荐助手：开启 / 暂停守候', () => { if (R.running) stopEngine(); else startEngine(); });
      } catch { /* ignore */ }
    }
    setInterval(render, 1000);
    window.addEventListener('pagehide', () => {
      // 页面卸载时只释放本地定时器，不改写站点状态；运行锁会随页面释放。
      if (controller) { try { controller.abort(); } catch { /* ignore */ } }
    }, { once: true });

    log('助手已就绪。默认不自动开启；先登录斗鱼并进入有全民星推荐红包的直播间。', 'info');
    if (S.session.wantOn) {
      const wait = randInt(900, 1900);
      log('检测到本标签页上次仍在守候，将恢复运行。', 'info');
      setTimeout(() => { if (S.session.wantOn && !R.running) startEngine(); }, wait);
    }
  }

  // document-start 先挂钩，尽量早于活动脚本缓存 fetch/XHR；boot 时再补挂一次防止页面重建引用。
  installRewardCapture();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
