
import { CDP, sleep, waitFor } from './cdp.js';

export class StopError extends Error {
  constructor() { super('已手动停止'); this.name = 'StopError'; }
}
let stopProbe = null;
export function setStopProbe(fn) { stopProbe = fn; }
export function checkStop() { if (stopProbe && stopProbe()) throw new StopError(); }
export async function pause(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    checkStop();
    await sleep(Math.min(150, ms - (Date.now() - t0)));
  }
}

const LOGIN_URL = 'https://login.zhihuishu.com/?origin=zhs&service=https://onlineservice-api.zhihuishu.com/gateway/f/v1/login/gologin';
const AI_CENTER = 'https://hike-teaching-center.polymas.com/custom-stu-hike/agent-course-hike/ai-course-center';

const S = {
  courseId: '2095206238547185664',
  classId: '295007',
};

export function setCourse(courseId, classId) { S.courseId = courseId; S.classId = classId; }
export function getCourse() { return { ...S }; }

// ---------- 登录 ----------
export async function isLoggedIn(cdp, timeoutMs = 12000) {
  try {
    await cdp.goto(AI_CENTER, 2500);
    const cards = await waitDom(cdp, 'document.querySelectorAll(".course-card").length', timeoutMs);
    return !!cards;
  } catch (e) { return false; }
}

export async function login(port, cdp, { org, user, pass }, log) {
  // 已登录(浏览器配置目录保留会话)时直接跳过
  try {
    await cdp.goto(AI_CENTER, 2000);
    const cards = await waitDom(cdp, 'document.querySelectorAll(".course-card").length', 40000);
    if (cards) { log('已处于登录状态, 跳过登录'); return cdp; }
  } catch (e) { /* 继续走登录流程 */ }

  const tabs = async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).filter(t => t.type === 'page');

  // 清理历史遗留的登录/CAS 标签
  for (const t of await tabs()) {
    if (/cas\.upc\.edu\.cn|login\.zhihuishu\.com/.test(t.url) && t.id !== cdp.targetId) {
      try { await fetch('http://127.0.0.1:' + port + '/json/close/' + t.id); } catch (e) {}
    }
  }
  log('打开登录页…');
  await cdp.goto(LOGIN_URL, 7000);

  log('选择「通过机构登录」');
  let opened = await cdp.clickText('通过机构登录', false);
  if (!opened) { await sleep(2500); opened = await cdp.clickText('机构登录', false); }
  if (!opened) {
    // 可能已经登录(登录页被重定向), 再确认一次
    try {
      await cdp.goto(AI_CENTER, 7000);
      const cards = await waitFor(() => cdp.eval('document.querySelectorAll(".course-card").length'), 9000, 700);
      if (cards) { log('已处于登录状态, 跳过登录'); return cdp; }
    } catch (e) {}
    throw new Error('找不到「通过机构登录」按钮');
  }

  const inputReady = await waitFor(() => cdp.eval('(() => { const i = [...document.querySelectorAll("input")].find(x => (x.placeholder || "").includes("机构")); if (!i) return false; i.focus(); return true; })()'), 12000, 600);
  if (!inputReady) throw new Error('机构搜索框未出现');
  await cdp.send('Input.insertText', { text: org });
  await sleep(2500);

  // 用真实鼠标：先 hover 出「去登录」，再点击
  const nameExpr = JSON.stringify(org.slice(0, 6));
  const row = await cdp.eval('(() => { const key = ' + nameExpr + '; const els = [...document.querySelectorAll("*")].filter(e => e.children.length === 0 && (e.textContent || "").indexOf(key) >= 0 && e.getBoundingClientRect().width > 20); if (!els.length) return null; const r = els[0].getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()');
  if (!row) throw new Error('机构列表里没找到「' + org + '」');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: row.x, y: row.y });
  await sleep(800);
  const goBtn = await cdp.eval('(() => { const els = [...document.querySelectorAll("*")].filter(e => e.children.length === 0 && (e.textContent || "").trim() === "去登录" && e.getBoundingClientRect().width > 0); if (!els.length) return null; const r = els[0].getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()');
  const target = goBtn || row;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
  await sleep(250);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  log('进入 CAS 统一身份认证…');

  // CAS 可能同标签跳转, 也可能新开标签
  const casTab = await waitFor(async () => {
    const t = (await tabs()).find(x => /cas\.upc\.edu\.cn/.test(x.url));
    if (t) return t;
    const cur = await cdp.eval('location.href').catch(() => '');
    return /cas\.upc\.edu\.cn/.test(cur) ? { same: true } : null;
  }, 40000, 900);
  if (!casTab) throw new Error('没有跳到 CAS 登录页(机构名可能不匹配)');
  if (!casTab.same) {
    cdp.close();
    cdp = await CDP.connect(port, casTab.id);
  }
  await sleep(1500);

  const field = hint => '(() => { const find = d => [...d.querySelectorAll("input")].find(i => ((i.placeholder || "") + (i.id || "") + (i.name || "") + (i.type || "")).indexOf(' + JSON.stringify(hint) + ') >= 0); let el = find(document); if (!el) { const f = document.querySelector("iframe"); if (f && f.contentDocument) el = find(f.contentDocument); } if (!el) return false; el.focus(); return true; })()';
  const ready = await waitFor(() => cdp.eval(field('用户名')), 20000, 700);
  if (!ready) throw new Error('CAS 用户名输入框未出现');
  await cdp.send('Input.insertText', { text: user });
  await sleep(300);
  if (!(await cdp.eval(field('密码')))) throw new Error('CAS 密码框未出现');
  await cdp.send('Input.insertText', { text: pass });
  await sleep(400);

  const vals = await cdp.eval('(() => { const f = document.querySelector("iframe"); const d = (f && f.contentDocument) || document; return [...d.querySelectorAll("input")].map(i => i.value).filter(Boolean); })()');
  // Never print field values: this list can contain the password.
  log('已填入 ' + (Array.isArray(vals) ? vals.length : 0) + ' 个字段');

  log('提交登录…');
  const clicked = await cdp.eval('(() => { const f = document.querySelector("iframe"); const docs = []; if (f && f.contentDocument) docs.push(f.contentDocument); docs.push(document); for (const d of docs) { const u = [...d.querySelectorAll("input")].find(i => ((i.placeholder || "") + (i.id || "") + (i.name || "")).indexOf("用户名") >= 0); if (!u || !u.value) continue; const b = [...d.querySelectorAll("button,input[type=submit],a")].find(x => /^(登录|登 录|Login|立即登录)$/.test((x.innerText || x.value || "").trim())); if (b) { b.click(); return d === document ? "main" : "frame"; } } return "none"; })()');
  log('点击登录按钮: ' + clicked);

  const isGood = (u) => !!u && /^https?:/i.test(u) && !/chrome-error/i.test(u) && !/cas\.upc\.edu\.cn|login\.zhihuishu\.com/.test(u);
  let ok = await waitFor(async () => {
    const cur = await cdp.eval('location.href').catch(() => '');
    return isGood(cur) ? cur : null;
  }, 60000, 1500);

  if (!ok) {
    // 导航失败(chrome-error)或仍停在登录页: 重新发起一次
    log('首次提交未成功, 重试一次…');
    const cur = await cdp.eval('location.href').catch(() => '');
    if (/chrome-error/i.test(cur || '')) {
      await cdp.send('Page.reload', {}).catch(() => {});
      await pause(4000);
    }
    await cdp.eval('(() => { const f = document.querySelector("iframe"); const docs = []; if (f && f.contentDocument) docs.push(f.contentDocument); docs.push(document); for (const d of docs) { const u = [...d.querySelectorAll("input")].find(i => ((i.placeholder || "") + (i.id || "") + (i.name || "")).indexOf("用户名") >= 0); if (!u) continue; const p = [...d.querySelectorAll("input")].find(i => ((i.placeholder || "") + (i.id || "") + (i.name || "")).indexOf("密码") >= 0); if (p && !p.value) continue; const b = [...d.querySelectorAll("button,input[type=submit],a")].find(x => /^(登录|登 录|Login|立即登录)$/.test((x.innerText || x.value || "").trim())); if (b) { b.click(); return true; } } return false; })()').catch(() => {});
    ok = await waitFor(async () => {
      const u = await cdp.eval('location.href').catch(() => '');
      return isGood(u) ? u : null;
    }, 45000, 1500);
  }

  if (!ok) throw new Error('登录超时(账号密码错误/需要验证码/页面加载失败)');
  log('登录成功: ' + ok);
  return cdp;
}

// ---------- 课程 ----------
export async function scanCourses(cdp, port, log) {
  const tabs = async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).filter(t => t.type === 'page');
  log('打开 AI 智慧课程中心…');
  await cdp.goto(AI_CENTER, 9000);
  const has = await waitDom(cdp, 'document.querySelectorAll(".course-card").length', 45000);
  if (!has) throw new Error('课程列表没加载出来(可能未登录)');
  // 课程卡是懒加载的: 滚到底并等数量稳定, 避免只扫到第一屏
  let lastCount = -1;
  let stable = 0;
  for (let i = 0; i < 30; i++) {
    await cdp.eval('window.scrollTo(0, document.body.scrollHeight)').catch(() => {});
    await pause(700);
    const n = await cdp.eval('document.querySelectorAll(".course-card").length').catch(() => 0);
    if (n === lastCount) { stable++; if (stable >= 3) break; }
    else { lastCount = n; stable = 0; }
  }
  await cdp.eval('window.scrollTo(0, 0)').catch(() => {});
  const titles = await cdp.eval('[...document.querySelectorAll(".course-card")].map(c => (c.innerText||"").split("\\n").map(s=>s.trim()).filter(Boolean)[1] || "")');
  log('发现 ' + titles.length + ' 门课程, 正在解析课程 ID…');
  const out = [];
  const before = new Set((await tabs()).map(t => t.id));
  for (let i = 0; i < titles.length; i++) {
    const title = titles[i];
    if (!title) continue;
    let found = null;
    for (let attempt = 1; attempt <= 2 && !found; attempt++) {
      const cur = await cdp.eval('location.href').catch(() => '');
      if (!/ai-course-center/.test(cur)) { await cdp.goto(AI_CENTER, 7000); await sleep(1500); }
      const ok = await cdp.eval('(() => { const t = ' + JSON.stringify(title) + '; const els = [...document.querySelectorAll(".course-card")]; const c = els.find(x => (x.innerText || "").indexOf(t) >= 0); if (!c) return false; try { c.scrollIntoView({ block: "center" }); } catch (e) {} c.click(); return true; })()').catch(() => false);
      if (!ok) { await sleep(800); continue; }
      found = await waitFor(async () => {
        const list = await tabs();
        const nt = list.find(x => /singleCourse\//.test(x.url) && !before.has(x.id));
        if (nt) return nt;
        const cur2 = await cdp.eval('location.href').catch(() => '');
        return /singleCourse\//.test(cur2) ? { id: cdp.targetId, url: cur2 } : null;
      }, 12000, 500);
      if (!found) await sleep(600);
    }
    if (found) {
      const m = found.url.match(/singleCourse\/[a-zA-Z]+\/(\d+)\/(\d+)/);
      if (m) { out.push({ title, courseId: m[1], classId: m[2] }); log('  ' + title + ' → ' + m[1] + '/' + m[2]); }
      if (!before.has(found.id)) { try { await fetch('http://127.0.0.1:' + port + '/json/close/' + found.id); } catch (e) {} }
      else { await cdp.goto(AI_CENTER, 6000); await sleep(1200); }
    } else {
      log('  ' + title + ' (未解析到课程 ID, 跳过)');
    }
    await sleep(300);
  }
  return out;
}

export async function openCourseTab(cdp, courseId, classId) {
  const url = 'https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/knowledgeStudy/' + (courseId || S.courseId) + '/' + (classId || S.classId);
  await cdp.goto(url, 2500);
  // 只等, 不刷新: 白屏大多是还没加载完
  let n = await waitDom(cdp, '(() => { const n = document.querySelectorAll(".item-content").length; if (!n) return 0; return document.body.innerText.indexOf("掌握度") >= 0 ? n : 0; })()', 75000);
  if (n) return n;
  // 真的很久没出来再刷新一次
  await cdp.send('Page.reload', {}).catch(() => {});
  n = await waitDom(cdp, '(() => { const n = document.querySelectorAll(".item-content").length; if (!n) return 0; return document.body.innerText.indexOf("掌握度") >= 0 ? n : 0; })()', 45000);
  return n || 0;
}

// ---------- 掌握度 ----------
const JS_READ_Q = '(() => { const n = document.querySelector(".questionName"); const t = document.querySelector(".questionTitle"); const opts = [...document.querySelectorAll("li.clearfix")].map(li => ({ letter: ((li.querySelector(".letterSort")||{}).innerText || "").trim().replace(".",""), text: ((li.querySelector(".stem")||{}).innerText || "").trim() })).filter(o => o.letter); return { stem: ((n && n.innerText) || "").replace(/\\s+/g, " ").trim(), typeText: ((t && t.innerText) || "").replace(/\\s+/g, " ").trim().replace(/^\d+\.\\s*/, ""), options: opts }; })()';
const JS_NEXT = '(() => { const b = [...document.querySelectorAll("*")].find(e => e.children.length === 0 && (e.textContent||"").trim() === "下一题"); if(!b) return false; b.click(); return true; })()';
const JS_SUBMIT = '(() => { const b = document.querySelector(".reviewDone") || [...document.querySelectorAll("*")].find(e => e.children.length === 0 && (e.textContent||"").trim() === "提交作业"); if(!b) return false; b.click(); return true; })()';

export async function scanPoints(cdp, log, threshold = 100) {
  const pts = await cdp.eval('(() => { const out = []; document.querySelectorAll(".item-content").forEach(ic => { const id = ic.getAttribute("knowledgeid"); const title = ((ic.querySelector(".item-title")||{}).innerText || "").trim(); const m = (ic.innerText || "").match(/(\\d+)%\\s*掌握度/); out.push({ id, title, mastery: m ? Number(m[1]) : -1 }); }); return out; })()');
  const below = (pts || []).filter(p => p.mastery >= 0 && p.mastery < threshold);
  log('知识点 ' + (pts || []).length + ' 个, 低于 ' + threshold + '% 的 ' + below.length + ' 个');
  return { all: pts || [], todo: below };
}

const JS_CLICK_TISHENG = '(() => { const el = document.querySelector(".simplified-mastery__action") || [...document.querySelectorAll("*")].filter(x => x.children.length === 0 && (x.textContent||"").trim().startsWith("去提升")).pop(); if (!el) return false; el.click(); return true; })()';

const JS_TISHENG_RECT = '(() => { const el = document.querySelector(".simplified-mastery__action") || [...document.querySelectorAll("*")].filter(x => x.children.length === 0 && (x.textContent || "").trim().startsWith("去提升")).pop(); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 4 || r.height < 4) return null; return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()';

async function realClick(cdp, rectExpr) {
  const r = await cdp.eval(rectExpr);
  if (!r) return false;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
  await sleep(120);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  await sleep(60);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  return true;
}

function masteryUrl(kid, title) {
  let u = 'https://ai-smart-course-student-pro.zhihuishu.com/masteryHistory/' + S.courseId + '/' + S.classId + '/' + kid + '?isFreeExam=0';
  if (title) {
    try {
      // 站点格式: nodeName = base64(encodeURIComponent('"名称"')), 外层再做一次 query 编码
      const inner = encodeURIComponent('"' + title + '"');
      u += '&nodeName=' + encodeURIComponent(Buffer.from(inner, 'utf8').toString('base64'));
    } catch (e) {}
  }
  return u;
}

export async function openPointExam(cdp, kid, log, title) {
  const url = masteryUrl(kid, title);
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    checkStop();
    try {
      await cdp.goto(url, 2500);
    } catch (e) {
      if (!/超时|timeout|页面加载失败/i.test(e.message) || attempt === 3) throw e;
      log('  加载超时，第 ' + attempt + ' 次打开练习失败，重试');
      continue;
    }
    const ready = await waitDom(cdp, '(() => { const els = [...document.querySelectorAll("*")].filter(x => x.children.length === 0 && (x.textContent || "").trim().startsWith("去提升")); for (const el of els) { const r = el.getBoundingClientRect(); if (r.width > 4 && r.height > 4) return 1; } return 0; })()', 45000);
    if (!ready) { lastErr = '掌握度页未渲染'; log('  第 ' + attempt + ' 次: 掌握度页 ' + 45 + 's 内没渲染出来, 重试'); continue; }
    const clicked = await realClick(cdp, JS_TISHENG_RECT);
    if (!clicked) { lastErr = '没有「去提升」按钮'; log('  第 ' + attempt + ' 次: 没找到「去提升」, 重试'); continue; }
    const ok = await waitFor(async () => {
      const u = await cdp.eval('location.href').catch(() => '');
      return /studentReviewTestOrExam/.test(u) ? u : null;
    }, 18000, 700);
    if (ok) return ok;
    lastErr = '点击后未跳转';
    log('  第 ' + attempt + ' 次: 点击「去提升」后仍未进入练习页, 重试');
  }
  throw new Error('未进入练习页(重试3次失败): ' + lastErr);
}

async function goFirst(cdp) {
  // 优先点答题卡第 1 题
  const ok = await cdp.eval('(() => { const items = [...document.querySelectorAll(".answer-card li, .card-item, [class*=answer] li, [class*=sheet] li")]; const first = items.find(x => (x.innerText || "").trim() === "1"); if (first) { first.click(); return true; } return false; })()').catch(() => false);
  if (ok) { await pause(900); return; }
  for (let i = 0; i < 20; i++) {
    const prev = await cdp.eval('(() => { const b = [...document.querySelectorAll("*")].find(e => e.children.length === 0 && (e.textContent || "").trim() === "上一题"); if (!b) return false; b.click(); return true; })()').catch(() => false);
    if (!prev) break;
    await pause(600);
  }
}

async function nextQuestion(cdp) {
  const before = (await cdp.eval(JS_READ_Q)).stem;
  for (let k = 0; k < 4; k++) {
    checkStop();
    const clicked = await cdp.eval(JS_NEXT).catch(() => false);
    if (!clicked) { await pause(600); continue; }
    for (let w = 0; w < 15; w++) {
      await pause(400);
      const q = await cdp.eval(JS_READ_Q).catch(() => ({ stem: '' }));
      if (q && q.stem && q.stem !== before) return q;
    }
  }
  return null;
}

async function waitQuestions(cdp, timeoutMs) {
  return waitFor(async () => {
    checkStop();
    const q = await cdp.eval(JS_READ_Q).catch(() => ({ stem: '' }));
    return q && q.stem ? q.stem : null;
  }, timeoutMs, 800);
}


const JS_UNANSWERED = '(() => { const out = []; [...document.querySelectorAll(".custom-tree-answer-normal")].forEach(function (e) { const t = (e.innerText || "").trim(); if (!/^\\d{1,2}$/.test(t)) return; if (String(e.className).indexOf("no-answer") >= 0) out.push(Number(t)); }); return out; })()';
const JS_CARD_COUNT = '(() => { let n = 0; [...document.querySelectorAll(".custom-tree-answer-normal")].forEach(function (e) { const t = (e.innerText || "").trim(); if (/^\\d{1,2}$/.test(t)) n = Math.max(n, Number(t)); }); return n; })()';
const JS_PROGRESS = '(() => { const m = document.body.innerText.match(/答题进度\\s*([0-9.]+)%/); return m ? Number(m[1]) : -1; })()';
function jsCard(i) {
  return '(() => { const idx = ' + (i + 1) + '; const els = [...document.querySelectorAll(".custom-tree-answer-normal.answer")]; if (els[idx - 1]) { els[idx - 1].click(); return true; } const nums = [...document.querySelectorAll("*")].filter(e => e.children.length === 0 && (e.textContent || "").trim() === String(idx)); for (const e of nums) { if (e.closest("[class*=tree-answer],[class*=answer-card],[class*=sheet],[class*=card-answer]")) { e.click(); return true; } } return false; })()';
}

const JS_QNUM = '(() => { const t = document.querySelector(".questionTitle"); if (!t) return 0; const m = (t.innerText || "").match(/^\\s*(\\d+)/); return m ? Number(m[1]) : 0; })()';

async function refreshCard(cdp) {
  // 答题卡有时滞后: 先点一下「上一题」再回来, 强制刷新状态
  const click = (label) => '(() => { const b = [...document.querySelectorAll("*")].find(e => e.children.length === 0 && (e.textContent || "").trim() === "' + label + '"); if (!b) return false; b.click(); return true; })()';
  const back = await cdp.eval(click('上一题')).catch(() => false);
  if (back) { await pause(600); await cdp.eval(click('下一题')).catch(() => {}); await pause(600); }
  return back;
}

async function ensureQ(cdp, n) {
  for (let k = 0; k < 16; k++) {
    checkStop();
    const cur = await cdp.eval(JS_QNUM).catch(() => 0);
    if (cur === n) return true;
    if (!cur) { await pause(400); continue; }
    const dir = cur < n ? '下一题' : '上一题';
    await cdp.eval('(() => { const b = [...document.querySelectorAll("*")].find(e => e.children.length === 0 && (e.textContent || "").trim() === "' + dir + '"); if (b) { b.click(); return true; } return false; })()').catch(() => false);
    await pause(450);
  }
  return (await cdp.eval(JS_QNUM).catch(() => 0)) === n;
}

async function gotoCard(cdp, i) {
  const want = String(i + 1);
  const numExpr = '(() => { const t = document.querySelector(".questionTitle"); if (!t) return ""; const m = (t.innerText || "").match(/^\\s*(\\d+)/); return m ? m[1] : ""; })()';
  for (let k = 0; k < 4; k++) {
    await cdp.eval(jsCard(i)).catch(() => {});
    for (let w = 0; w < 10; w++) {
      await pause(220);
      const cur = await cdp.eval(numExpr).catch(() => '');
      if (cur && String(cur) === want) return true;
    }
  }
  return false;
}


async function waitDom(cdp, expr, timeoutMs, shouldStopFn) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    checkStop();
    try { const v = await cdp.eval(expr); if (v) return v; } catch (e) {}
    await sleep(600);
  }
  return null;
}

export async function collectExam(cdp, log) {
  checkStop();
  // 不主动刷新: 刷新会丢掉 SPA 里刚建立的考试上下文, 页面会停在骨架屏
  let ready = await waitQuestions(cdp, 60000);
  if (!ready) {
    log('  页面未渲染出题目, 尝试刷新一次…');
    await cdp.send('Page.reload', {}).catch(() => {});
    ready = await waitQuestions(cdp, 45000);
  }
  if (!ready) throw new Error('练习页题目未加载');
  await pause(600);
  await goFirst(cdp);
  const qs = [];
  const n = Number(await cdp.eval(JS_CARD_COUNT).catch(() => 0)) || 0;
  if (n > 0) {
    for (let i = 1; i <= n; i++) {
      checkStop();
      const ok = await ensureQ(cdp, i);
      if (!ok) { log('  第 ' + i + ' 题无法定位, 跳过'); continue; }
      const q = await cdp.eval(JS_READ_Q).catch(() => ({ stem: '' }));
      if (!q || !q.stem) continue;
      q.index = i;
      qs.push(q);
    }
    return { questions: qs, total: n };
  }
  return { questions: qs, total: n };
}

export async function answerExam(cdp, qs, answers, log, shouldStop, askFor) {
  checkStop();
  const n = Number(await cdp.eval(JS_CARD_COUNT).catch(() => 0)) || 0;

  const pickLetters = async (letters) => {
    for (const letter of String(letters).split('')) {
      const findLi = 'const li = [...document.querySelectorAll("li.clearfix")].find(x => (((x.querySelector(".letterSort")||{}).innerText || "").trim()) === "' + letter + '."); if (!li) return false; const icon = li.querySelector("i"); ';
      const clickIcon = '(() => { ' + findLi + 'icon.click(); return true; })()';
      const clickRow = '(() => { ' + findLi + 'li.click(); return true; })()';
      let ok = 0;
      for (let k = 0; k < 3; k++) {
        await cdp.eval(clickIcon).catch(() => {});
        await pause(260);
        ok = await cdp.eval('document.querySelectorAll("li.clearfix i.checkedIcon").length').catch(() => 0);
        if (!ok) {
          await cdp.eval(clickRow).catch(() => {});
          await pause(260);
          ok = await cdp.eval('document.querySelectorAll("li.clearfix i.checkedIcon").length').catch(() => 0);
        }
        if (ok) break;
      }
    }
    await pause(300);
  };

  if (n > 0) {
    for (let i = 1; i <= n; i++) {
      checkStop();
      const ans = answers[i];
      if (!ans) { log('  第 ' + i + ' 题没有答案'); continue; }
      if (!(await ensureQ(cdp, i))) { log('  第 ' + i + ' 题定位失败, 跳过'); continue; }
      const q = await cdp.eval(JS_READ_Q).catch(() => ({ stem: '' }));
      await pickLetters(ans);
      log('  [' + i + '] ' + ans + ' · ' + (q.stem || '').slice(0, 34));
    }
  } else {
    await goFirst(cdp);
    await pause(400);
    for (let i = 0; i < qs.length; i++) {
      checkStop();
      const q = await cdp.eval(JS_READ_Q);
      const ans = answers[i + 1];
      if (ans) { await pickLetters(ans); log('  [' + (i + 1) + '] ' + ans + ' · ' + q.stem.slice(0, 34)); }
      if (!(await nextQuestion(cdp))) break;
    }
  }

  // 进度 100% 说明都答过了, 直接交卷(答题卡状态可能是冻结的)
  let progress = await cdp.eval(JS_PROGRESS).catch(() => -1);
  if (progress >= 99.9) {
    log('  答题进度 100%, 直接交卷');
  } else
  for (let pass = 0; pass < 3; pass++) {
    if (pass === 0) await refreshCard(cdp);
    const pending = await cdp.eval(JS_UNANSWERED).catch(() => []);
    if (!Array.isArray(pending) || !pending.length) break;
    log('  答题卡显示还有 ' + pending.length + ' 题未作答, 补答中…');
    for (const idx of pending) {
      checkStop();
      if (!(await ensureQ(cdp, idx))) { log('  第 ' + idx + ' 题定位失败, 跳过'); continue; }
      let ans = answers[idx];
      if (!ans && askFor) {
        const q = await cdp.eval(JS_READ_Q).catch(() => ({ stem: '' }));
        if (q && q.stem) { try { ans = await askFor({ ...q, index: idx }); } catch (err) { log('  补答失败: ' + err.message); } }
      }
      if (ans) { await pickLetters(ans); log('  补答第 ' + idx + ' 题: ' + ans); }
      else { log('  第 ' + idx + ' 题没有答案可用'); }
    }
    await pause(600);
  }

  progress = await cdp.eval(JS_PROGRESS).catch(() => -1);
  const totalCards = Number(await cdp.eval(JS_CARD_COUNT).catch(() => 0)) || 0;
  const left = await cdp.eval(JS_UNANSWERED).catch(() => []);
  const pendingList = Array.isArray(left) ? left : [];
  const answeredCards = Math.max(0, totalCards - pendingList.length);
  const ratio = totalCards ? (answeredCards / totalCards) * 100 : 100;
  // 只有 1~2 题的小卷: 进度条常常不准, 不拿它做拦截依据
  const tiny = (totalCards > 0 && totalCards <= 2) || qs.length <= 2;
  if (!tiny && progress >= 0 && progress < 60 && ratio < 60) {
    throw new Error('答题进度只有 ' + progress + '%(已答 ' + answeredCards + '/' + totalCards + '), 大部分题没答上, 中止提交');
  }
  if (tiny) log('  小卷(' + Math.max(totalCards, qs.length) + ' 题), 跳过进度拦截');
  if (pendingList.length) {
    // 答题卡可能带着上一轮的冻结状态, 只要进度正常就照常交卷
    log('  提示: 答题卡仍有 ' + pendingList.length + ' 格显示未作答(题号 ' + pendingList.join(',') + '), 当前进度 ' + progress + '%, 继续交卷');
  }

}

export function masteryOutcome(result, threshold) {
  if (result?.mastery == null) return '未读到结果';
  return result.mastery >= threshold ? '已达标' : '未达标';
}

// Once submission starts, a lost browser reply is ambiguous. Only read the page afterwards.
export async function submitAndReadResult(cdp, setStage, wait = pause) {
  checkStop();
  setStage('提交练习');
  let clicked;
  try {
    clicked = await cdp.eval(JS_SUBMIT);
    if (clicked) {
      await wait(1500);
      await cdp.eval('(() => { const b = [...document.querySelectorAll(".el-dialog button")].filter(x => x.getBoundingClientRect().height > 0).find(x => /确定|确认|交卷/.test(x.innerText)); if (b) b.click(); })()');
    }
  } catch (e) {
    if (e instanceof StopError) throw e;
    // Navigation can close the execution context after the click has already landed.
  }
  if (clicked === false) throw new Error('找不到提交按钮');
  setStage('核对提交结果');
  let correct = null;
  const deadline = Date.now() + 20000;
  for (let read = 0; read < 20 && Date.now() < deadline; read++) {
    await wait(1000);
    const remaining = Math.max(1, deadline - Date.now());
    const body = await cdp.eval('document.querySelector(".reviewDone")?.getBoundingClientRect().height > 0 ? "" : document.body.innerText', Math.min(2000, remaining)).catch(() => '');
    const text = String(body || '');
    const mastery = text.match(/(\d+(?:\.\d+)?)\s*[%％]\s*掌握度/) ||
      text.match(/掌握度\s*[：:]?\s*(\d+(?:\.\d+)?)\s*[%％]/);
    const count = text.match(/已答对\s*[：:]?\s*(\d+)/);
    if (count) correct = Number(count[1]);
    if (mastery && Number(mastery[1]) <= 100) {
      return { mastery: Number(mastery[1]), correct, warn: /还有题目没有完成/.test(text) };
    }
  }
  return { mastery: null, correct, warn: false };
}

// ---------- 视频 ----------
const VIDEO_DRIVER = `(() => {
  const v = document.querySelector('video');
  if (!v) return { ok: false, reason: 'no-video' };
  const RATE = window.__ZHS_RATE__ || 1.5;
  if (v.muted !== true) { try { v.muted = true; } catch (e) {} }
  if (Math.abs((v.playbackRate || 1) - RATE) > 0.01) { try { v.playbackRate = RATE; } catch (e) {} }
  if (v.paused) { try { v.play(); } catch (e) {} }
  // 关闭常见弹窗/弹题
  const txt = document.body.innerText || '';
  const btns = [...document.querySelectorAll('button,a,span,div')].filter(e => e.children.length === 0);
  const cont = btns.find(e => /^(继续学习|继续观看|继续|知道了|确定|关闭)$/.test((e.textContent || '').trim()) && e.getBoundingClientRect().height > 0);
  if (cont && /弹|题|继续/.test(txt)) { try { cont.click(); } catch (e) {} }
  const r = v.getBoundingClientRect();
  return { ok: true, cur: Math.round(v.currentTime), dur: Math.round(v.duration || 0), paused: v.paused, rate: v.playbackRate, muted: v.muted, w: r.width, title: document.title };
})()`;

const JS_NEXT_VIDEO = '(() => { const t = ["下一节","下一个","下一讲","下一章","下一集","下一课"]; const el = [...document.querySelectorAll("button,a,span,div,li")].find(e => e.children.length === 0 && t.includes((e.textContent||"").trim()) && e.getBoundingClientRect().height > 0); if (el) { el.click(); return (el.textContent||"").trim(); } return null; })()';

export async function videoWatch(cdp, log, shouldStop, rate = 1.5) {
  const url = 'https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/courseVideoShare/' + S.courseId + '/' + S.classId;
  log('打开课程视频页…');
  await cdp.goto(url, 9000);
  await cdp.eval('window.__ZHS_RATE__ = ' + Number(rate));
  let last = -1;
  let stuck = 0;
  for (let tick = 0; tick < 4000; tick++) {
    checkStop();
    let st;
    try { st = await cdp.eval(VIDEO_DRIVER); } catch (e) { st = { ok: false, reason: 'eval-error' }; }
    if (!st || !st.ok) {
      // 没有视频: 尝试点开一个「视频」章节
      const opened = await cdp.eval('(() => { const el = [...document.querySelectorAll("*")].find(e => e.children.length === 0 && (e.textContent||"").trim() === "视频" && e.getBoundingClientRect().height > 0); if (!el) return false; el.click(); return true; })()');
      log(opened ? '点开视频章节…' : '等待视频…');
      await sleep(4000);
      continue;
    }
    if (tick % 5 === 0) log('播放中 ' + st.cur + 's / ' + st.dur + 's · ' + st.rate + 'x · 静音 ' + st.muted);
    if (st.cur === last) { stuck++; } else { stuck = 0; last = st.cur; }
    if (st.dur && st.cur >= st.dur - 2) {
      const nx = await cdp.eval(JS_NEXT_VIDEO);
      log(nx ? '本段结束, 切到「' + nx + '」' : '本段结束, 找不到下一节按钮');
      await sleep(3000);
    }
    if (stuck > 20) { log('进度长时间不动, 尝试刷新/继续'); await cdp.eval(VIDEO_DRIVER); stuck = 0; }
    await sleep(1000);
  }
}

// ---------- 接口模式(实验): 用页面 fetch 直接调 saveAnswer ----------
const API_HOOK = '(() => { if (window.__YZ_HOOK) return true; window.__YZ_HOOK = true; window.__YZ_LOG = []; const orig = window.yxyz; if (typeof orig !== "function") return false; window.yxyz = function (data, key) { try { window.__YZ_LOG.push({ data: data, key: key }); } catch (e) {} return orig.apply(this, arguments); }; return true; })()';

export async function answerExamApi(cdp, qs, answers, log) {
  const hooked = await cdp.eval(API_HOOK);
  if (!hooked) throw new Error('页面没有 yxyz, 无法走接口');
  await cdp.send('Page.reload', {});
  await waitFor(async () => (await cdp.eval(JS_READ_Q)).stem, 20000, 1000);
  await sleep(600);

  // 第 1 题: 真实点击一次, 学习 saveAnswer 的明文载荷结构
  const a1 = answers[1];
  if (!a1) throw new Error('第 1 题没有答案');
  await cdp.eval('window.__YZ_LOG = []');
  await cdp.eval(API_HOOK);
  for (const letter of String(a1).split('')) {
    await cdp.eval('(() => { const li = [...document.querySelectorAll("li.clearfix")].find(x => (((x.querySelector(".letterSort")||{}).innerText || "").trim()) === "' + letter + '."); if (!li) return false; const i = li.querySelector("i"); li.click(); i.click(); return true; })()');
    await sleep(250);
  }
  await sleep(900);
  const cap = await cdp.eval('window.__YZ_LOG[window.__YZ_LOG.length - 1] || null');
  if (!cap || typeof cap.data !== 'object') throw new Error('没抓到 saveAnswer 载荷');
  const tpl = cap.data;
  const qKey = Object.keys(tpl).find(k => /question/i.test(k) && /id/i.test(k));
  const aKey = Object.keys(tpl).find(k => /answer|option|select/i.test(k));
  log('  接口模板: questionKey=' + qKey + ' answerKey=' + aKey + ' key=' + String(cap.key).slice(0, 12) + '…');
  if (!qKey || !aKey) throw new Error('载荷结构不认识, 回退点击');

  const post = async (path, payload, key) => {
    const r = await cdp.eval('(async () => { const body = new URLSearchParams(); body.set("secretStr", window.yxyz(' + JSON.stringify(payload) + ', ' + JSON.stringify(key) + ')); body.set("date", String(Date.now())); const res = await fetch("' + path + '", { method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }); return await res.text(); })()');
    return r;
  };

  // 其余题目: 改 questionId/answer 后直接调用接口
  const qidOf = async () => {
    const cur = await cdp.eval('(() => { try { return JSON.parse(localStorage.getItem("currentQues") || "{}"); } catch (e) { return {}; } })()');
    return cur && cur.questionId ? cur.questionId : null;
  };

  for (let i = 2; i <= qs.length; i++) {
    const qid = await qidOf();
    if (!qid || !answers[i]) throw new Error('第 ' + i + ' 题缺少 questionId/答案');
    const payload = { ...tpl, [qKey]: qid, [aKey]: String(answers[i]).split('') };
    const resp = await post('//studentexamtest.zhihuishu.com/gateway/t/v1/answer/saveAnswer', payload, cap.key);
    let ok = false;
    try { ok = JSON.parse(resp).code === 0; } catch (e) {}
    if (!ok) throw new Error('接口保存失败: ' + String(resp).slice(0, 120));
    log('  [接口] 第 ' + i + ' 题 ' + answers[i] + ' 已保存');
    // 需要页面把题切到下一题, 才能拿到下一个 questionId
    await cdp.eval(JS_NEXT);
    await sleep(900);
  }


}

// ---------- 从结果页解析参考答案 ----------
export async function collectResultAnswers(cdp, log) {
  const out = [];
  try {
    await pause(1000);
    await cdp.eval('(() => { const el = [...document.querySelectorAll("*")].find(e => e.children.length === 0 && (e.textContent || "").includes("查看作答记录")); if (el) { el.click(); return true; } return false; })()').catch(() => {});
    await pause(1600);
    const text = await cdp.eval('document.body.innerText').catch(() => '');
    if (!text) return out;

    let blocks = String(text).split(/(?:^|\n)\s*(\d{1,2})[、.．]\s*(?=\n|$)/);
    if (blocks.length < 3) blocks = String(text).split(/(?:^|\n)\s*(\d{1,2})[.、]\s*(?=单选题|多选题|判断题|填空题)/);
    for (let i = 1; i + 1 < blocks.length; i += 2) {
      const idx = Number(blocks[i]);
      const body = blocks[i + 1] || '';
      const m = body.match(/参考答案[：:]\s*([A-D]{1,4})/);
      if (!m) continue;
      const stemLine = body.split('\n').map(s => s.trim()).find(s => s.length >= 6 && !/^[A-D][.、]/.test(s) && !/^(单选题|多选题|判断题|填空题)$/.test(s)) || '';
      out.push({ index: idx, stem: stemLine, answer: m[1] });
    }

    if (!out.length) {
      const parts = String(text).split(/参考答案[：:]/);
      for (let i = 1; i < parts.length; i++) {
        const ansMatch = parts[i].match(/^\s*([A-D]{1,4})/);
        if (!ansMatch) continue;
        const before = parts[i - 1].split('\n').map(s => s.trim()).filter(Boolean);
        let stem = '';
        for (let k = before.length - 1; k >= 0; k--) {
          const line = before[k];
          if (line.length >= 6 && !/^[A-D][.、]/.test(line) && !/^\d+[.、]/.test(line) && !/^(单选题|多选题|判断题)$/.test(line)) { stem = line; break; }
        }
        if (stem) out.push({ stem, answer: ansMatch[1] });
      }
    }
    if (out.length) log('  从结果页解析到 ' + out.length + ' 条参考答案');
  } catch (e) { /* ignore */ }
  return out;
}
