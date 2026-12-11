import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import ui from './ui.html';
import previewHtml from './preview.html';
import TITLEBAR_PS from './titlebar.ps1';
import TRAY_PS from './tray.ps1';
import WINDOW_PS from './window.ps1';
import { Browser, findBrowser } from './browser.js';
import { CDP } from './cdp.js';
import * as zhs from './zhs.js';
import { courseAgent } from './course-agent.mjs';
import { askAI } from './ai.js';
import { saveConfigAtomic } from './config-store.mjs';
import { selectWork, recordScore, firstRoundStats, faultSummary } from './mastery-run.mjs';
import { AnswerCache } from './cache.js';
import {
  DEFAULT_PORT,
  checkRequestTrust,
  createOpGuard,
  isLoopbackHttpUrl,
  normalizeRunMode,
  parseCliArgs,
  redactConfig,
  redactText,
  shouldReactivateDesktop,
  validateConfigPatch,
} from './guards.mjs';

const APP = 'ZhsMastery';
const VERSION = '1.0.0';
const MAX_BODY = 64 * 1024;

function printUsage(out = console.log) {
  out([
    APP + ' v' + VERSION,
    '',
    '用法:',
    '  ZhsMastery.exe [--api-only] [--data-dir <目录>] [--port <1-65535>]',
    '  ZhsMastery.exe --help',
    '',
    '选项:',
    '  --api-only         仅启动本地 HTTP API（绑定 127.0.0.1），不打开桌面窗口、托盘或标题栏',
    '  --data-dir <目录>  使用隔离的数据目录（config.json / 浏览器配置 / instance.json）',
    '  --port <端口>      本地 API 端口，默认 ' + DEFAULT_PORT + '，始终只绑定 127.0.0.1',
    '  -h, --help         显示本帮助',
    '  -v, --version      显示版本',
    '',
    '说明:',
    '  · 不指定 --api-only 时保持原有桌面窗口 + 托盘启动方式。',
    '  · 端口被占用时进程以退出码 1 退出，并提示使用 --port 更换端口。',
    '  · 任务执行仍依赖本机 Edge/Chrome 和已登录的智慧树页面，不直连上游接口。',
    '',
  ].join('\n'));
}

const CLI = parseCliArgs(process.argv);
if (CLI.error) {
  console.error('参数错误：' + CLI.error);
  console.error('使用 --help 查看用法。');
  process.exit(2);
}
if (CLI.help) { printUsage(); process.exit(0); }
if (CLI.version) { console.log(APP + ' v' + VERSION); process.exit(0); }

const OPTIONS = {
  apiOnly: !!CLI.apiOnly,
  dataDir: CLI.dataDir || null,
  port: CLI.port || DEFAULT_PORT,
};

function baseDir() {
  const exeDir = path.dirname(process.execPath || process.argv[1] || '.');
  try { fs.accessSync(exeDir, fs.constants.W_OK); return exeDir; } catch (e) { /* fall through */ }
  const d = path.join(os.homedir(), 'AppData', 'Local', APP);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function cliDataDir(raw) {
  const abs = path.resolve(process.cwd(), raw);
  try {
    fs.mkdirSync(abs, { recursive: true });
    if (!fs.statSync(abs).isDirectory()) throw new Error('不是目录');
    fs.accessSync(abs, fs.constants.W_OK);
  } catch (e) {
    console.error('无法使用 --data-dir: ' + abs + '：' + e.message);
    process.exit(2);
  }
  return abs;
}

const DIR = OPTIONS.dataDir ? cliDataDir(OPTIONS.dataDir) : baseDir();
const CONFIG_PATH = path.join(DIR, 'config.json');
const PROFILE_AUTO = path.join(DIR, 'browser-profile');
const PROFILE_UI = path.join(DIR, 'ui-profile');
const answerCache = new AnswerCache(path.join(DIR, 'answers-cache.json'));
const COURSES_FILE = path.join(DIR, 'courses.json');
let courses = [];
try { courses = JSON.parse(fs.readFileSync(COURSES_FILE, 'utf8')) || []; } catch (e) { courses = []; }
if (!Array.isArray(courses)) courses = [];
function saveCourses(list) {
  courses = Array.isArray(list) ? list : [];
  try { fs.writeFileSync(COURSES_FILE, JSON.stringify(courses, null, 2), 'utf8'); } catch (e) { log('保存课程列表失败: ' + e.message); }
}
const INSTANCE_FILE = () => path.join(DIR, 'instance.json');
const LOCK_FILE = () => path.join(DIR, 'instance.lock');

const defaults = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-flash',
  agentModel: '',
  org: '中国石油大学（华东）',
  user: '',
  pass: '',
  courseId: '2095206238547185664',
  classId: '295007',
  courseName: '《大学体育与体质健康》体育（4-1）',
  rate: 1.5,
  workers: 1,
  apiMode: false,
  limit: 0,
  mode: 'mastery',
  headless: true,
  reasoning: 'high',
  webSearch: true,
  completeThreshold: 100,
  maxAttempts: 8,
};

let config = { ...defaults };
const CONFIG_KEYS = Object.keys(defaults);

function loadConfig() {
  let loaded = { ...defaults };
  try { loaded = { ...defaults, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) }; }
  catch (e) { /* legacy/default config */ }
  config = loaded;
}

function publicConfig() {
  return redactConfig(config, CONFIG_KEYS);
}

const state = {
  running: false,
  busy: false,
  op: '',
  phase: '',
  browserReady: false,
  loggedIn: false,
  progress: { done: 0, total: 0, ok: 0, incomplete: 0, missing: 0, fail: 0 },
  results: [],
  logLines: [],
};

const opGuard = createOpGuard();
const clients = new Set();
let boundPort = OPTIONS.port;
let publicUrl = 'http://127.0.0.1:' + OPTIONS.port + '/';

function secretList() { return [config.pass, config.apiKey]; }

function redact(value) { return redactText(value, secretList()); }

const agentMessages = [];
let agentBusy = false;
function addAgentMessage(role, text) {
  agentMessages.push({ role, text: redactText(text, [config.user, ...secretList()]).slice(0, 8000) });
  if (agentMessages.length > 24) agentMessages.shift();
  pushState();
}

function publicState(withLogs = false) {
  const out = {
    running: state.running,
    busy: state.busy,
    op: state.op,
    phase: redact(state.phase),
    browserReady: state.browserReady,
    loggedIn: state.loggedIn,
    progress: { ...state.progress },
    agentMessages, agentBusy,
    resultCourse: state.resultCourse,
    firstRound: firstRoundStats(state.results),
    results: state.results.map((r) => (r && r.error
      ? { ...r, error: redact(r.error) }
      : { ...r })),
    apiOnly: OPTIONS.apiOnly,
    cacheCount: answerCache.size(),
    courses,
    version: VERSION,
    port: boundPort,
    dir: DIR,
    browser: findBrowser() ? path.basename(findBrowser()) : '',
    config: publicConfig(),
  };
  if (withLogs) out.logLines = state.logLines.map((line) => ({ t: line.t, m: redact(line.m) }));
  return out;
}

function broadcast(obj) {
  const payload = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const client of [...clients]) {
    try { client.write(payload); } catch (e) { clients.delete(client); }
  }
}
function pushState() { broadcast({ type: 'state', state: publicState(false) }); }

function log(msg) {
  const line = {
    t: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    m: redact(msg),
  };
  state.logLines.push(line);
  if (state.logLines.length > 500) state.logLines.shift();
  console.log('[' + line.t + '] ' + line.m);
  broadcast({ type: 'log', line });
}

let applyTheme = false;
let browser = null;
let cdp = null;
let browserStarting = null;
let stopFlag = false;
let previewCdp = null;
const StopError = zhs.StopError;
zhs.setStopProbe(() => stopFlag);

async function ensureBrowser() {
  if (shuttingDown) throw new Error('正在退出');
  if (browserStarting) return browserStarting;
  browserStarting = (async () => {
    if (shuttingDown) throw new Error('正在退出');
    if (!browser) browser = new Browser(PROFILE_AUTO, log, { headless: config.headless !== false });
    if (!(await browser.alive())) {
      if (shuttingDown) throw new Error('正在退出');
      log('启动浏览器…');
      await browser.start('about:blank');
    }
    if (shuttingDown) throw new Error('正在退出');
    if (!browser.port) throw new Error('浏览器 CDP 端口未就绪');
    state.browserReady = true;
    if (!cdp) {
      const target = await browser.newTab('about:blank');
      if (shuttingDown) throw new Error('正在退出');
      cdp = await CDP.connect(browser.port, target.id);
      if (config.headless !== false) {
        // 固定渲染尺寸, 保证截图完整且比例稳定
        try { await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, 8000); } catch (e) {}
      }
      if (!previewCdp) previewCdp = cdp;
      cdp.targetId = target.id;
    }
    return cdp;
  })();
  try { return await browserStarting; }
  finally { browserStarting = null; }
}

async function getCdp() {
  if (cdp) return cdp;
  return ensureBrowser();
}

async function doLogin() {
  const c = await ensureBrowser();
  cdp = await zhs.login(browser.port, c, { org: config.org, user: config.user, pass: config.pass }, log);
  state.loggedIn = true;
  pushState();
}

// 需要登录的操作前调用: 已登录直接返回, 未登录自动用保存的账号密码登录
async function ensureLoggedIn(c, reason) {
  if (state.loggedIn) return;
  try {
    const ok = await zhs.isLoggedIn(c);
    if (ok) { state.loggedIn = true; pushState(); return; }
  } catch (e) { /* 继续尝试登录 */ }

  if (!config.user || !config.pass) {
    throw new Error('未登录, 且没有保存账号密码 —— 请先到「账号」页填写并登录(' + reason + ')');
  }
  log('检测到未登录, 自动登录中(' + reason + ')…');
  state.phase = '自动登录';
  pushState();
  try {
    cdp = await zhs.login(browser.port, c, { org: config.org, user: config.user, pass: config.pass }, log);
    state.loggedIn = true;
    log('自动登录成功');
  } finally {
    state.phase = '';
    pushState();
  }
}

async function scanCourses() {
  const c = await ensureBrowser();
  await ensureLoggedIn(c, '扫描课程');
  const list = await zhs.scanCourses(c, browser.port, log);
  if (Array.isArray(list) && list.length) {
    saveCourses(list);
    log('课程列表已保存, 共 ' + list.length + ' 门');
  }
  pushState();
  return list;
}

async function scanPoints() {
  const c = await ensureBrowser();
  await ensureLoggedIn(c, '扫描知识点');
  zhs.setCourse(config.courseId, config.classId);
  await zhs.openCourseTab(c, config.courseId, config.classId);
  const threshold = Math.min(100, Math.max(1, Number(config.completeThreshold) || 100));
  return zhs.scanPoints(c, log, threshold);
}

function mapRefToQuestion(ref, qs) {
  const norm = (s) => String(s || '').replace(/[\s\u3000]+/g, '').replace(/[（）()【】\[\]"'"'']/g, '');
  let best = null;
  let bestScore = 0;
  for (const q of qs) {
    const a = norm(q.stem);
    const b = norm(ref.stem);
    let score = 0;
    if (a === b) score = 1;
    else if (a && b && (a.indexOf(b) >= 0 || b.indexOf(a) >= 0)) score = 0.9;
    else {
      let i = 0;
      while (i < Math.min(a.length, b.length) && a[i] === b[i]) i++;
      if (i >= 8) score = 0.7;
    }
    if (score > bestScore) { bestScore = score; best = q; }
  }
  return bestScore >= 0.7 ? best : null;
}

async function runMastery(options) {
  const c = await ensureBrowser();
  await ensureLoggedIn(c, '开始任务');
  zhs.setCourse(config.courseId, config.classId);
  await zhs.openCourseTab(c, config.courseId, config.classId);
  const threshold = Math.min(100, Math.max(1, Number(config.completeThreshold) || 100));
  const scan = await zhs.scanPoints(c, log, threshold);
  const limited = selectWork(scan, options, Number(config.limit));
  const course = { courseId: config.courseId, classId: config.classId };
  const retainRows = options && state.resultCourse?.courseId === course.courseId && state.resultCourse.classId === course.classId;
  if (!retainRows) state.results = [];
  state.resultCourse = course;
  if (options) {
    for (const id of options.pointIds) {
      if (limited.some(p => p.id === id)) continue;
      const point = scan.all.find(p => p.id === id);
      if (point && point.mastery >= threshold) {
        const row = state.results.find(r => r.id === id);
        if (row) Object.assign(row, { mastery: point.mastery, status: '已达标', error: null, summary: null });
        log('复查已达标，跳过：' + point.title);
      } else log('复查未找到知识点或无法读取掌握度，跳过：' + id);
    }
  }
  if (!options && limited.length !== scan.todo.length) log('本次只做 ' + limited.length + ' 个（上限设置）');

  const workers = Math.max(1, Math.min(6, Number(config.workers) || 1));
  state.progress = { done: 0, total: limited.length, ok: 0, incomplete: 0, missing: 0, fail: 0 };
  pushState();
  const queue = [...limited];
  let finished = 0;

  const worker = async (idx) => {
    let wc = c;
    if (idx > 0) {
      try {
        const t = await browser.newTab('https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/knowledgeStudy/' + config.courseId + '/' + config.classId);
        wc = await CDP.connect(browser.port, t.id);
        wc.targetId = t.id;
        log('工作进程 #' + (idx + 1) + ' 已就绪');
      } catch (e) {
        log('工作进程 #' + (idx + 1) + ' 启动失败，由其他标签继续处理队列: ' + e.message);
        return;
      }
    }
    while (queue.length) {
      if (stopFlag) break;
      const p = queue.shift();
      const n = ++finished;
      state.phase = '知识点 ' + n + '/' + limited.length + ' · ' + p.title;
      pushState();
      log('=== [' + n + '/' + limited.length + '] ' + p.title + '  (进程#' + (idx + 1) + ')');
      const row = { id: p.id, trace: [], title: p.title, stage: '打开练习', attempt: 0, mastery: null, correct: null, status: '进行中' };
      const previous = state.results.findIndex(r => r.id === p.id);
      if (previous < 0) state.results.push(row);
      else {
        if (options && !options.trial) row.firstScore = state.results[previous].firstScore ?? null;
        state.results[previous] = row;
      }
      const setStage = stage => {
        row.stage = stage;
        row.trace.push(new Date().toISOString() + ' · 第 ' + row.attempt + ' 轮 · ' + stage);
        if (row.trace.length > 12) row.trace.shift();
        pushState();
      };
      try {
        previewCdp = wc;
        const singleAsk = async (q) => {
          const one = await askAI({ ...config, logFn: log }, [{ typeText: q.typeText || '单选题', stem: q.stem, options: q.options }]);
          return one[1] || '';
        };
        const configuredAttempts = Number(config.maxAttempts);
        const validBudget = Number.isInteger(configuredAttempts) && configuredAttempts >= 1 && configuredAttempts <= 8;
        const maxAttempts = options?.trial ? 1 : (validBudget ? configuredAttempts : 8);
        let res = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (stopFlag) break;
          row.attempt = attempt;
          row.lastScore = null;
          setStage('打开练习');
          await zhs.openPointExam(wc, p.id, log, p.title);
          setStage('读取题目');
          const { questions: qs, total } = await zhs.collectExam(wc, log);
          if (!qs.length) throw new Error('没抓到题目');

          // 先查缓存, 只把没见过的题交给 AI
          const answers = {};
          const unknown = [];
          const usedCache = new Set();
          for (const q of qs) {
            const hit = answerCache.resolve(q.stem, q.options);
            if (hit) { answers[q.index] = hit; usedCache.add(q.index); } else unknown.push(q);
          }
          if (Object.keys(answers).length) log('  缓存命中 ' + Object.keys(answers).length + '/' + qs.length + ' 题');
          if (unknown.length) {
            log('  题目 ' + qs.length + ' 道, 问 AI ' + unknown.length + ' 道…' + (attempt > 1 ? ' (第 ' + attempt + ' 轮)' : ''));
            setStage('请求 AI 答案');
            const got = await askAI({ ...config, logFn: log }, unknown);
            for (const [index, q] of unknown.entries()) {
              // askAI 以子集下标返回, 这里按顺序映射回真实题号
              const a = got[index + 1];
              if (a) answers[q.index] = a;
            }
          } else {
            log('  全部命中缓存, 直接作答 (第 ' + attempt + ' 轮)');
          }

          setStage('作答');
          if (config.apiMode) {
            try { await zhs.answerExamApi(wc, qs, answers, log); }
            catch (e) { log('  接口模式失败(' + e.message + '), 回退点击'); await zhs.answerExam(wc, qs, answers, log, () => stopFlag, singleAsk); }
          } else {
            await zhs.answerExam(wc, qs, answers, log, () => stopFlag, singleAsk);
          }
          const r = await zhs.submitAndReadResult(wc, setStage);
          res = r;
          row.correct = r.correct;
          recordScore(row, r.correct, total);
          if (r.mastery === null) break;
          row.mastery = r.mastery;
          pushState();
          log('  第 ' + attempt + ' 轮: 掌握度 ' + r.mastery + '%, 答对 ' + (r.correct ?? '未知') + '/' + total);

          // 把结果页的参考答案收进缓存, 下一轮直接用
          try {
            const refs = await zhs.collectResultAnswers(wc, log);
            let added = 0;
            const byStem = new Map();
            for (const it of refs) {
              if (it.index && qs[it.index - 1]) { byStem.set(it.index, it.answer); continue; }
              const mapped = mapRefToQuestion(it, qs);
              if (mapped) byStem.set(mapped.index, it.answer);
            }
            for (const q of qs) {
              const ref = byStem.get(q.index);
              if (ref) {
                if (answerCache.set(q.stem, ref, q.options)) added++;
              } else if (r.correct !== null && r.correct < qs.length && usedCache.has(q.index)) {
                answerCache.del(q.stem);
              }
            }
            if (added) log('  已更新 ' + added + ' 条参考答案');
          } catch (e) { log('  读取参考答案失败: ' + e.message); }

          if (r.mastery >= threshold) break;
          if (attempt < maxAttempts) log('  未达标，继续做同一知识点');
        }
        if (stopFlag) { row.status = '已停止'; pushState(); break; }
        row.status = zhs.masteryOutcome(res, threshold);
        state.progress.done++;
        if (row.status === '未读到结果') {
          state.progress.missing++;
        } else if (row.status === '已达标') {
          state.progress.ok++;
        } else {
          state.progress.incomplete++;
        }
        log('  ' + p.title + ' · 第 ' + row.attempt + ' 轮 · ' + row.status);
      } catch (e) {
        if (stopFlag) { row.status = '已停止'; pushState(); break; }
        state.progress.done++; state.progress.fail++;
        const reason = row.stage + '：' + (e.message || String(e));
        row.status = '运行错误';
        row.error = reason;
        log('  ✘ ' + p.title + ' · ' + reason);
      }
      if (row.error || row.status === '未读到结果') row.summary = faultSummary(row, VERSION, [config.user, config.pass, config.apiKey]);
      pushState();
    }
  };

  const n = Math.min(workers, Math.max(1, limited.length));
  if (n > 1) log('多进程模式: ' + n + ' 个标签并行（实验性）');
  await Promise.all(Array.from({ length: n }, (_, i) => worker(i)));
}

async function runVideo() {
  const c = await ensureBrowser();
  zhs.setCourse(config.courseId, config.classId);
  state.phase = '视频自动观看';
  pushState();
  await zhs.videoWatch(c, log, () => stopFlag, Number(config.rate) || 1.5);
}

async function runTask(mode, options) {
  stopFlag = false;
  try {
    if ((mode === 'mastery' || mode === 'both') && !config.apiKey) throw new Error('请先填写 API Key');
    if (mode === 'mastery' || mode === 'both') await runMastery(options);
    if ((mode === 'video' || mode === 'both') && !stopFlag) await runVideo();
    log('任务结束');
  } catch (e) {
    if (e && e.name === 'StopError') log('已停止');
    else log('任务中断: ' + e.message);
  } finally {
    state.running = false;
    state.phase = '';
  }
}

function beginExclusive(name, running = false) {
  const token = opGuard.begin(name);
  state.busy = true;
  state.op = name;
  state.running = running;
  pushState();
  return token;
}

function endExclusive(token) {
  opGuard.end(token);
  state.busy = false;
  state.op = '';
  state.running = false;
  pushState();
}

async function exclusive(name, fn) {
  const token = beginExclusive(name);
  try { return await fn(); }
  finally { endExclusive(token); }
}

// ---------------- HTTP ----------------
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, code, obj, type) {
  if (res.writableEnded || res.destroyed) return;
  const isString = typeof obj === 'string';
  const body = isString ? obj : JSON.stringify(obj);
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': type || 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  };
  if (type && type.startsWith('text/html')) headers['Content-Security-Policy'] = CSP;
  res.writeHead(code, headers);
  res.end(body);
}

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        finish(reject, new HttpError(413, '请求体超过 ' + limit + ' 字节上限'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return finish(resolve, {});
      const contentType = String(req.headers['content-type'] || '');
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
        return finish(reject, new HttpError(415, '请使用 Content-Type: application/json'));
      }
      let parsed;
      try { parsed = JSON.parse(text); }
      catch (e) { return finish(reject, new HttpError(400, '请求体不是合法 JSON')); }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return finish(reject, new HttpError(400, '请求体必须是 JSON 对象'));
      }
      finish(resolve, parsed);
    });
    req.on('error', () => finish(reject, new HttpError(400, '读取请求体失败')));
    req.on('aborted', () => finish(reject, new HttpError(400, '请求已中断')));
  });
}

function handleEvents(req, res) {
  if (clients.size >= 32) return send(res, 503, { error: '实时事件连接过多' });
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
  res.writeHead(200, headers);
  res.write('data: ' + JSON.stringify({ type: 'state', full: true, state: publicState(true) }) + '\n\n');
  clients.add(res);
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (e) { /* close handler cleans up */ }
  }, 25000);
  heartbeat.unref?.();
  const cleanup = () => { clearInterval(heartbeat); clients.delete(res); };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
}

const routes = new Map([
  ['/', { methods: ['GET'], handler: (req, res) => send(res, 200, ui, 'text/html; charset=utf-8') }],
  ['/index.html', { methods: ['GET'], handler: (req, res) => send(res, 200, ui, 'text/html; charset=utf-8') }],
  ['/preview', { methods: ['GET'], handler: (req, res) => send(res, 200, previewHtml, 'text/html; charset=utf-8') }],
  ['/favicon.ico', { methods: ['GET'], handler: (req, res) => { res.writeHead(204, SECURITY_HEADERS); res.end(); } }],
  ['/api/events', { methods: ['GET'], handler: handleEvents }],
  ['/api/state', { methods: ['GET'], handler: (req, res) => send(res, 200, publicState(true)) }],
  ['/api/ping', {
    methods: ['GET'],
    handler: (req, res) => send(res, 200, {
      ok: true,
      app: APP,
      version: VERSION,
      url: publicUrl,
      pid: process.pid,
      port: boundPort,
      apiOnly: OPTIONS.apiOnly,
    }),
  }],
  // tray.ps1 has always quit via GET /api/quit; keep GET (and allow POST for clients).
  ['/api/quit', {
    methods: ['GET', 'POST'],
    handler: async (req, res) => {
      if (req.method === 'POST') await readJson(req);
      send(res, 200, { ok: true });
      shutdown();
    },
  }],
  ['/api/config', {
    methods: ['POST'],
    handler: async (req, res) => {
      if (opGuard.isBusy()) {
        req.resume();
        throw new HttpError(409, '任务进行中，暂不能修改配置');
      }
      const body = await readJson(req);
      const checked = validateConfigPatch(body, defaults);
      if (!checked.ok) throw new HttpError(400, checked.error);
      // Re-check: an exclusive operation may have started while the body was read.
      if (opGuard.isBusy()) throw new HttpError(409, '任务进行中，暂不能修改配置');

      const previousSecrets = secretList();
      const nextConfig = { ...config };
      for (const [key, value] of Object.entries(checked.patch)) nextConfig[key] = value;
      const saved = saveConfigAtomic(CONFIG_PATH, nextConfig);
      if (!saved.ok) throw new HttpError(500, '保存配置失败: ' + redact(saved.error));

      config = nextConfig;
      if (Object.prototype.hasOwnProperty.call(checked.patch, 'pass') || Object.prototype.hasOwnProperty.call(checked.patch, 'apiKey')) {
        const allSecrets = [...previousSecrets, ...secretList()];
        state.logLines = state.logLines.map((line) => ({ t: line.t, m: redactText(line.m, allSecrets) }));
        state.results = state.results.map((r) => (r && r.error
          ? { ...r, error: redactText(r.error, allSecrets) }
          : r));
      }
      log('配置已保存');
      pushState();
      send(res, 200, { ok: true, config: publicConfig() });
    },
  }],
  ['/api/login', {
    methods: ['POST'],
    handler: async (req, res) => {
      await readJson(req);
      if (!String(config.user || '').trim() || !config.pass) throw new HttpError(400, '请先填写学号和密码');
      const token = beginExclusive('login');
      doLogin()
        .catch((e) => log('登录失败: ' + e.message))
        .finally(() => endExclusive(token));
      send(res, 202, { started: true });
    },
  }],
  ['/api/scan-courses', {
    methods: ['POST'],
    handler: async (req, res) => {
      await readJson(req);
      const list = await exclusive('scan-courses', () => scanCourses());
      send(res, 200, { ok: true, list });
    },
  }],
  ['/api/scan-points', {
    methods: ['POST'],
    handler: async (req, res) => {
      await readJson(req);
      if (!String(config.courseId || '').trim() || !String(config.classId || '').trim()) {
        throw new HttpError(400, '请先填写 courseId 和 classId');
      }
      const points = await exclusive('scan-points', () => scanPoints());
      send(res, 200, { ok: true, todo: points.todo.length, all: points.all.length, points: points.todo, courseId: config.courseId, classId: config.classId });
    },
  }],
  ['/api/run', {
    methods: ['POST'],
    handler: async (req, res) => {
      const body = await readJson(req);
      const mode = body.mode === undefined ? 'mastery' : normalizeRunMode(body.mode);
      if (!mode) throw new HttpError(400, 'mode 必须是 mastery / video / both');
      if ((mode === 'mastery' || mode === 'both') && !config.apiKey) {
        throw new HttpError(400, '请先填写 API Key');
      }
      let options;
      if ('pointIds' in body || 'trial' in body) {
        if (mode !== 'mastery' || !Array.isArray(body.pointIds) || !body.pointIds.length ||
            !body.pointIds.every(id => typeof id === 'string' && id.trim()) ||
            ('trial' in body && typeof body.trial !== 'boolean') || (body.trial && body.pointIds.length !== 1)) {
          throw new HttpError(400, '请选择有效的知识点；单点试跑只接受一个知识点');
        }
        if (body.courseId !== config.courseId || body.classId !== config.classId) throw new HttpError(409, '课程已切换，请重新扫描');
        options = { pointIds: [...new Set(body.pointIds)], trial: body.trial === true };
      }
      const token = beginExclusive('run', true);
      runTask(mode, options)
        .catch((e) => log('任务中断: ' + e.message))
        .finally(() => endExclusive(token));
      send(res, 202, { started: true, mode });
    },
  }],
  ['/api/reset-browser', {
    methods: ['POST'],
    handler: async (req, res) => {
      if (opGuard.isBusy()) { req.resume(); throw new HttpError(409, '任务进行中，暂不能重置浏览器'); }
      await readJson(req);
      try { if (browser) await withTimeout(browser.stop(), 8000); } catch (e) {}
      browser = null; cdp = null; previewCdp = null;
      state.browserReady = false; state.loggedIn = false;
      try { fs.rmSync(PROFILE_AUTO, { recursive: true, force: true }); } catch (e) {}
      log('已重置浏览器配置, 下次运行需要重新登录');
      pushState();
      send(res, 200, { ok: true });
    },
  }],
  ['/api/courses', {
    methods: ['GET'],
    handler: (req, res) => send(res, 200, { list: courses }),
  }],
  ['/api/task-summary', {
    methods: ['GET'],
    handler: (req, res) => send(res, 200, {
      course: state.resultCourse, progress: state.progress, firstRound: firstRoundStats(state.results),
      results: state.results.map(({ title, status, mastery, attempt }) => ({ title, status, mastery, attempt })),
    }),
  }],
  ['/api/agent', {
    methods: ['POST'],
    handler: async (req, res) => {
      const body = await readJson(req, 2 * 1024 * 1024);
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) throw new HttpError(400, '请输入 1–4000 字的消息');
      if (body.image !== undefined && (typeof body.image !== 'string' ||
          !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(body.image))) throw new HttpError(400, '图片格式无效');
      if (!config.apiKey) throw new HttpError(400, '请先填写模型 API Key');
      if (agentBusy) throw new HttpError(409, '课程助手正在回复');
      agentBusy = true;
      const agentConfig = { ...config, model: String(config.agentModel || '').trim() || config.model };
      let token;
      const history = agentMessages.slice(-10).map(m => ({ role: m.role, content: m.text }));
      addAgentMessage('user', body.text);
      let tab, client;
      const execute = async () => {
        try {
          const answer = await courseAgent(agentConfig, { text: body.text, image: body.image, history }, {
            page: async () => {
              if (!token) token = beginExclusive('agent');
              await ensureBrowser();
              tab = await browser.newTab('about:blank');
              client = await CDP.connect(browser.port, tab.id);
              return client;
            },
            readApi: async resource => {
              const reply = await fetch(publicUrl + 'api/' + resource, { redirect: 'error', signal: AbortSignal.timeout(5000) });
              if (!reply.ok) throw new Error('本地接口返回 ' + reply.status);
              return reply.json();
            },
            message: text => addAgentMessage('assistant', text),
          });
          addAgentMessage('assistant', answer);
        } catch (e) {
          addAgentMessage('assistant', '助手出错：' + e.message);
        } finally {
          client?.close();
          try { if (tab) await browser.closeTab(tab.id); }
          finally {
            agentBusy = false;
            if (token) endExclusive(token);
            else pushState();
          }
        }
      };
      void execute().catch(e => log('助手清理失败：' + e.message));
      send(res, 202, { started: true });
    },
  }],
  ['/api/cache', {
    methods: ['GET'],
    handler: (req, res) => send(res, 200, { count: answerCache.size() }),
  }],
  ['/api/cache/clear', {
    methods: ['POST'],
    handler: async (req, res) => { await readJson(req); answerCache.clear(); log('已清空答案缓存'); send(res, 200, { ok: true }); },
  }],
  ['/api/screen', {
    methods: ['GET'],
    handler: async (req, res) => {
      const target = previewCdp || cdp;
      if (!target) return send(res, 200, { ok: false, reason: '浏览器未启动' });
      try {
        const shot = await target.send('Page.captureScreenshot', { format: 'jpeg', quality: 55, captureBeyondViewport: false });
        let url = '';
        try { url = await target.eval('location.href'); } catch (e) {}
        return send(res, 200, {
          ok: true,
          img: 'data:image/jpeg;base64,' + shot.data,
          url: String(url || '').slice(0, 220),
          headless: config.headless !== false,
        });
      } catch (e) {
        return send(res, 200, { ok: false, reason: String(e.message || e).slice(0, 140) });
      }
    },
  }],
  ['/api/theme', {
    methods: ['POST'],
    handler: async (req, res) => {
      const body = await readJson(req);
      if (typeof body.dark !== 'boolean') throw new HttpError(400, 'dark 必须是布尔值');
      applyTheme = body.dark;
      // API-only must never create/alter a desktop titlebar.
      if (!OPTIONS.apiOnly) applyTitlebar(applyTheme);
      send(res, 200, { ok: true, dark: applyTheme, applied: !OPTIONS.apiOnly });
    },
  }],
  ['/api/stop', {
    methods: ['POST'],
    handler: async (req, res) => {
      await readJson(req);
      const wasRunning = state.running;
      stopFlag = true;
      log(wasRunning ? '收到停止指令, 正在中止当前步骤…' : '当前没有运行中的任务');
      if (wasRunning) {
        state.phase = '正在停止…';
        pushState();
        // 兜底: 10 秒内仍未退出则强制解除占用状态
        setTimeout(() => {
          if (state.running) {
            log('停止超时, 已强制复位运行状态');
            state.running = false;
            state.busy = false;
            state.op = '';
            state.phase = '';
            pushState();
          }
        }, 10000);
      }
      send(res, 200, { ok: true, stopping: wasRunning });
    },
  }],
  ['/api/test-ai', {
    methods: ['POST'],
    handler: async (req, res) => {
      await readJson(req);
      try {
        const ans = await askAI(config, [{ typeText: '单选题', stem: '1+1=?', options: [{ letter: 'A', text: '1' }, { letter: 'B', text: '2' }] }]);
        send(res, 200, { ok: true, ans });
      } catch (e) {
        throw new HttpError(502, 'AI 测试失败: ' + redact(e.message));
      }
    },
  }],
]);

async function handleRequest(req, res) {
  try {
    const trust = checkRequestTrust(req.headers, boundPort);
    if (!trust.ok) return send(res, trust.status, { error: trust.reason });
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); }
    catch (e) { throw new HttpError(400, '非法请求路径'); }
    const route = routes.get(url.pathname);
    if (!route) return send(res, 404, { error: 'not found' });
    if (!route.methods.includes(req.method)) {
      res.setHeader('Allow', route.methods.join(', '));
      return send(res, 405, { error: 'method not allowed', allow: route.methods.join(', ') });
    }
    await route.handler(req, res, url);
  } catch (e) {
    const status = e && Number.isInteger(e.status) ? e.status : 500;
    const message = status === 500 ? '内部错误: ' + redact(e && e.message ? e.message : e) : e.message;
    if (status === 500) log('请求失败: ' + message);
    if (!res.headersSent) send(res, status, { error: message });
    else { try { res.end(); } catch (err) { /* ignore */ } }
  }
}

const server = http.createServer(handleRequest);

// ---------------- desktop shell (never used with --api-only) ----------------
const WINDOW_TITLE = '智慧树 · 掌握度助手';

function writePsFile(name, src) {
  const p = path.join(DIR, name);
  try { fs.writeFileSync(p, '\uFEFF' + String(src).replace(/^\uFEFF/, ''), 'utf8'); } catch (e) { /* ignore */ }
  return p;
}

function writeWindowScript(allowWrite = true) {
  const existing = path.join(DIR, 'window.ps1');
  if (!allowWrite) return fs.existsSync(existing) ? existing : null;
  return writePsFile('window.ps1', WINDOW_PS);
}

function activateExistingWindow(allowWrite = true) {
  const ps1 = writeWindowScript(allowWrite);
  if (!ps1) return false;
  try {
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Title', WINDOW_TITLE, '-Action', 'activate'], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
    return (r.stdout || '').indexOf('ok') >= 0;
  } catch (e) { return false; }
}

function openUIWindow(url, options = {}) {
  if (activateExistingWindow(options.writeScript !== false)) return;
  const profileDir = options.profileDir === null ? null : (options.profileDir || PROFILE_UI);
  const exe = findBrowser();
  if (!exe) { spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref(); return; }
  const args = ['--app=' + url, '--no-first-run', '--window-size=1180,860'];
  if (profileDir) args.push('--user-data-dir=' + profileDir);
  spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();
}

function startTray(url) {
  const ps1 = writePsFile('tray.ps1', TRAY_PS);
  const exe = findBrowser() || 'msedge';
  try {
    let fd = 'ignore';
    try { fd = fs.openSync(path.join(DIR, 'tray.log'), 'a'); } catch (e) { /* ignore */ }
    const child = spawn('powershell', ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1,
      '-Url', url, '-Port', String(boundPort), '-Profile', PROFILE_UI, '-Browser', exe],
      { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
    child.on('error', (e) => log('托盘启动失败: ' + e.message));
    child.unref();
    log('托盘已启动');
  } catch (e) { log('托盘启动失败: ' + e.message); }
}

let lockFd = null;
const LOCK_START_GRACE_MS = 10000;

function readLockFile() {
  try {
    const stat = fs.statSync(LOCK_FILE());
    const raw = fs.readFileSync(LOCK_FILE(), 'utf8');
    let meta = null;
    try { meta = JSON.parse(raw); } catch (e) { /* partial/corrupt */ }
    return { raw, meta, mtimeMs: stat.mtimeMs };
  } catch (e) { return null; }
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; }
}

async function probePing(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  try {
    const r = await fetch('http://127.0.0.1:' + p + '/api/ping', { signal: AbortSignal.timeout(1200) });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    if (!j || j.app !== APP || !Number.isInteger(j.pid) || !isLoopbackHttpUrl(j.url)) return null;
    return j;
  } catch (e) { return null; }
}

async function inspectLockOwner(current) {
  if (!current) return { state: 'none' };
  const meta = current.meta;
  const age = Number.isFinite(current.mtimeMs) ? Math.max(0, Date.now() - current.mtimeMs) : Infinity;
  if (!meta || typeof meta !== 'object' || meta.app !== APP) {
    return age < LOCK_START_GRACE_MS
      ? { state: 'starting', meta, raw: current.raw }
      : { state: 'stale', meta, raw: current.raw };
  }
  if (!Number.isInteger(meta.pid) || meta.pid <= 0) {
    return age < LOCK_START_GRACE_MS
      ? { state: 'starting', meta, raw: current.raw }
      : { state: 'stale', meta, raw: current.raw };
  }
  if (!pidIsAlive(meta.pid)) return { state: 'stale', meta, raw: current.raw };
  const ping = await probePing(meta.port);
  if (ping && ping.pid === meta.pid) return { state: 'live', meta, ping, raw: current.raw };
  // The owner process is still alive but its HTTP service is not confirmed.
  // Do not steal the directory; only a dead PID is treated as stale.
  return { state: 'busy', meta, raw: current.raw };
}

async function acquireDirLock(payload) {
  for (let attempt = 0; attempt < 8; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(LOCK_FILE(), 'wx', 0o600);
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: false, error: e.message };
      const current = readLockFile();
      if (!current) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      const inspection = await inspectLockOwner(current);
      if (inspection.state !== 'stale') {
        return {
          ok: false,
          owner: inspection.meta,
          ping: inspection.ping,
          state: inspection.state,
        };
      }
      try {
        const again = readLockFile();
        if (!again || again.raw !== current.raw || again.mtimeMs !== current.mtimeMs) continue;
        fs.unlinkSync(LOCK_FILE());
      } catch (err) {
        if (err.code !== 'ENOENT') return { ok: false, error: '清理陈旧锁失败: ' + err.message };
      }
      continue;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      try { fs.fsyncSync(fd); } catch (e) { /* best effort */ }
      lockFd = fd;
      return { ok: true };
    } catch (e) {
      try { fs.closeSync(fd); } catch (err) { /* ignore */ }
      try { fs.unlinkSync(LOCK_FILE()); } catch (err) { /* ignore */ }
      return { ok: false, error: '写入锁文件失败: ' + e.message };
    }
  }
  return { ok: false, error: '无法获取数据目录锁' };
}

function releaseDirLock() {
  if (lockFd !== null) {
    try { fs.closeSync(lockFd); } catch (e) { /* ignore */ }
    lockFd = null;
  }
  try {
    const current = readLockFile();
    if (current && current.meta && current.meta.pid === process.pid) fs.unlinkSync(LOCK_FILE());
  } catch (e) { /* leave foreign/corrupt locks alone */ }
}

function applyTitlebar(dark) {
  const ps1 = writePsFile('titlebar.ps1', TITLEBAR_PS);
  const base = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Title', '智慧树 · 掌握度助手'];
  const args = dark
    ? [...base, '-Dark', '1', '-Caption', '0D1319', '-Text', 'E6EDF4', '-Border', '24313D']
    : [...base, '-Dark', '0', '-Caption', 'FAFBFD', '-Text', '16212C', '-Border', 'E3E8EE'];
  try { spawn('powershell', args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) { /* ignore */ }
}

let shuttingDown = false;
let shutdownPromise = null;

function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, ms)),
  ]);
}

function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  stopFlag = true;
  shutdownPromise = (async () => {
    if (browser) {
      try { await withTimeout(browser.stop(), 6000); } catch (e) { /* ignore */ }
    } else if (browserStarting) {
      // Let initialization reach the point where it owns a browser, then stop it.
      try { await withTimeout(browserStarting.catch(() => {}), 1500); } catch (e) { /* ignore */ }
      if (browser) {
        try { await withTimeout(browser.stop(), 6000); } catch (e) { /* ignore */ }
      }
    }
    // Give the /api/quit response a chance to flush before the process exits.
    await new Promise((resolve) => setTimeout(resolve, 150));
    for (const client of [...clients]) { try { client.end(); } catch (e) { /* ignore */ } }
    clients.clear();
    try { server.close(); } catch (e) { /* ignore */ }
    process.exit(0);
  })();
  return shutdownPromise;
}

function writeInstance() {
  try {
    fs.writeFileSync(INSTANCE_FILE(), JSON.stringify({
      app: APP,
      version: VERSION,
      url: publicUrl,
      pid: process.pid,
      apiOnly: OPTIONS.apiOnly,
      port: boundPort,
    }, null, 2), 'utf8');
  } catch (e) { log('写入 instance.json 失败: ' + e.message); }
}

function removeOwnInstance() {
  try {
    const j = JSON.parse(fs.readFileSync(INSTANCE_FILE(), 'utf8'));
    if (j && j.pid === process.pid) fs.unlinkSync(INSTANCE_FILE());
  } catch (e) { /* leave foreign/corrupt files alone */ }
}

function listen() {
  return new Promise((resolve, reject) => {
    const onError = (err) => { cleanup(); reject(err); };
    const onListening = () => { cleanup(); boundPort = server.address().port; resolve(); };
    const cleanup = () => {
      server.off('error', onError);
      server.off('listening', onListening);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(OPTIONS.port, '127.0.0.1');
  });
}

async function boot() {
  const lockPayload = {
    app: APP,
    version: VERSION,
    pid: process.pid,
    port: OPTIONS.port,
    url: 'http://127.0.0.1:' + OPTIONS.port + '/',
    apiOnly: OPTIONS.apiOnly,
    startedAt: new Date().toISOString(),
  };
  const lock = await acquireDirLock(lockPayload);
  if (!lock.ok) {
    if (shouldReactivateDesktop(lock.owner, lock.ping, OPTIONS.apiOnly)) {
      console.log('已有桌面实例在运行, 打开面板: ' + lock.ping.url);
      openUIWindow(lock.ping.url, { writeScript: false, profileDir: null });
      setTimeout(() => process.exit(0), 300);
      return;
    }
    if (lock.owner && Number.isInteger(lock.owner.pid)) {
      const mode = lock.owner.apiOnly ? 'API-only' : '桌面';
      console.error('无法启动：数据目录 ' + DIR + ' 已被另一个 ZhsMastery 实例占用（pid ' + lock.owner.pid + '，' + mode + ' 模式，状态 ' + lock.state + '）。');
      console.error('请先退出已有实例，或使用 --data-dir <不同目录>。');
    } else if (lock.state === 'starting' || lock.state === 'busy') {
      console.error('无法启动：数据目录正在被另一个 ZhsMastery 实例初始化：' + DIR);
      console.error('请稍后重试，或使用 --data-dir <不同目录>。');
    } else {
      console.error('无法启动：' + (lock.error || '数据目录锁不可用'));
    }
    process.exit(1);
  }

  // Read only after this process owns the data directory, before serving requests.
  loadConfig();

  try { await listen(); }
  catch (e) {
    releaseDirLock();
    if (e && e.code === 'EADDRINUSE') {
      console.error('无法启动：127.0.0.1:' + OPTIONS.port + ' 端口已被占用。');
      console.error(OPTIONS.apiOnly
        ? '请使用 --port <其他端口> 重试。'
        : '如果已有 ZhsMastery 实例，请从托盘打开；否则请使用 --port <其他端口>。');
    } else {
      console.error('无法启动本地服务：' + (e && e.message ? e.message : e));
    }
    process.exit(1);
  }

  publicUrl = 'http://127.0.0.1:' + boundPort + '/';
  console.log(APP + ' v' + VERSION);
  console.log('启动模式: ' + (OPTIONS.apiOnly ? 'API-only（无桌面窗口 / 无托盘 / 无标题栏）' : '桌面窗口 + 托盘'));
  console.log('数据目录: ' + DIR);
  console.log('监听地址: ' + publicUrl);
  writeInstance();

  if (!OPTIONS.apiOnly) {
    openUIWindow(publicUrl);
    startTray(publicUrl);
    setTimeout(() => applyTitlebar(applyTheme), 1500);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => { removeOwnInstance(); releaseDirLock(); });
process.on('unhandledRejection', (e) => {
  log('内部错误: ' + (e && e.message ? e.message : e));
});

boot().catch((e) => {
  releaseDirLock();
  console.error('无法启动：' + (e && e.message ? e.message : e));
  process.exit(1);
});
