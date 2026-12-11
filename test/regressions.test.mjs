import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isLoopbackWsUrl,
  isOwnedDevToolsVersion,
  parseDevToolsActivePort,
} from '../src/browser-port.mjs';
import { saveConfigAtomic } from '../src/config-store.mjs';

test('DevToolsActivePort parser requires an owned browser ws path', () => {
  assert.deepEqual(parseDevToolsActivePort('55443\n/devtools/browser/abc-123\n'), {
    port: 55443,
    wsPath: '/devtools/browser/abc-123',
  });
  assert.deepEqual(parseDevToolsActivePort('55443\r\n/devtools/browser/abc-123\r\n'), {
    port: 55443,
    wsPath: '/devtools/browser/abc-123',
  });
  assert.equal(parseDevToolsActivePort('0\n/devtools/browser/abc'), null);
  assert.equal(parseDevToolsActivePort('70000\n/devtools/browser/abc'), null);
  assert.equal(parseDevToolsActivePort('55443\nnot-devtools'), null);
  assert.equal(parseDevToolsActivePort(''), null);
});

test('CDP endpoints must be loopback ws on the claimed port/path', () => {
  const ws = 'ws://127.0.0.1:55443/devtools/browser/abc-123';
  assert.equal(isLoopbackWsUrl(ws, 55443), true);
  assert.equal(isOwnedDevToolsVersion({ webSocketDebuggerUrl: ws }, 55443, '/devtools/browser/abc-123'), true);
  assert.equal(isOwnedDevToolsVersion({ webSocketDebuggerUrl: ws }, 55443, '/devtools/browser/other'), false);
  assert.equal(isLoopbackWsUrl(ws, 55444), false);
  assert.equal(isLoopbackWsUrl('ws://evil.example:55443/devtools/browser/abc-123', 55443), false);
  assert.equal(isLoopbackWsUrl('http://127.0.0.1:55443/devtools/browser/abc-123', 55443), false);
  assert.equal(isLoopbackWsUrl('ws://127.0.0.1:55443/devtools/page/abc', 55443), true);
});

test('saveConfigAtomic replaces a config and leaves no temp file', () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.test-config-'));
  const file = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ old: true }), 'utf8');
    const result = saveConfigAtomic(file, { fresh: true, nested: { n: 1 } });
    assert.equal(result.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { fresh: true, nested: { n: 1 } });
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp-')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveConfigAtomic keeps the previous config on failure', () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.test-config-'));
  const file = path.join(dir, 'config.json');
  try {
    const previous = JSON.stringify({ old: 'kept' });
    fs.writeFileSync(file, previous, 'utf8');
    const result = saveConfigAtomic(file, { bad: 1n });
    assert.equal(result.ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), previous);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.tmp-')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('answer cache requires an unambiguous match in the current choices', async () => {
  const { AnswerCache } = await import('../src/cache.js');
  const cache = Object.create(AnswerCache.prototype);
  cache.get = () => ({ letters: 'A', texts: ['甲'] });
  assert.equal(cache.resolve('题干', [{ letter: 'B', text: '甲' }]), 'B');
  assert.equal(cache.resolve('题干', [{ letter: 'A', text: '乙' }]), '');
  assert.equal(cache.resolve('题干', [{ letter: 'A', text: '甲' }, { letter: 'B', text: '甲' }]), '');
  cache.get = () => ({ letters: 'A', texts: [] });
  assert.equal(cache.resolve('题干', [{ letter: 'A', text: '甲' }]), '');
});

test('initial CDP commands have a response handler before they are sent', async (t) => {
  const { CDP } = await import('../src/cdp.js');
  const endpoint = 'ws://127.0.0.1:55443/devtools/page/tab';
  t.mock.method(globalThis, 'fetch', async () => ({
    json: async () => [{ type: 'page', id: 'tab', webSocketDebuggerUrl: endpoint }],
  }));
  const handled = [];
  class Socket {
    constructor() { queueMicrotask(() => this.onopen()); }
    send(message) {
      const { id } = JSON.parse(message);
      handled.push(typeof this.onmessage);
      this.onmessage({ data: JSON.stringify({ id, result: {} }) });
    }
  }
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = Socket;
  const client = await CDP.connect(55443, 'tab');
  assert.deepEqual(handled, ['function', 'function']);
  assert.equal(client.pending.size, 0);
  client.ws.send = () => {};
  const response = client.send('Page.enable');
  client.ws.onclose();
  await assert.rejects(response, /断开/);
});

test('attempt budget accepts only integers in the supported range', async () => {
  const { validateConfigPatch } = await import('../src/guards.mjs');
  for (const value of [1, 4, 8, 0, 9, 1.5]) {
    const result = validateConfigPatch({ maxAttempts: value }, { maxAttempts: 8 });
    assert.equal(result.ok, [1, 4, 8].includes(value));
  }
});

test('mastery result page settles once, including late or missing grades', async () => {
  const { submitAndReadResult, masteryOutcome } = await import('../src/zhs.js');
  for (const [body, expected, status] of [
    ['100% 掌握度 已答对 3', 100, '已达标'],
    ['掌握度：0％ 已答对 0', 0, '未达标'],
    ['正在加载', null, '未读到结果'],
  ]) {
    let submits = 0;
    let confirms = 0;
    let reads = 0;
    const button = { click() { submits++; } };
    const dialog = { innerText: '确认', click() { confirms++; }, getBoundingClientRect() { return { height: 10 }; } };
    const document = {
      body: { innerText: body },
      querySelector() { return submits ? null : button; },
      querySelectorAll() { return [dialog]; },
    };
    const page = { async eval(expression) {
      if (expression.includes('document.body.innerText') && ++reads === 1) throw new Error('navigation');
      return Function('document', 'return ' + expression)(document);
    } };
    const stages = [];
    const result = await submitAndReadResult(page, stage => stages.push(stage), async () => {});
    assert.equal(result.mastery, expected);
    assert.equal(masteryOutcome(result, 90), status);
    assert.equal(submits, 1);
    assert.equal(confirms, 1);
    assert.deepEqual(stages, ['提交练习', '核对提交结果']);
    assert.equal(reads, expected === null ? 20 : 2);
  }
});

test('opening a practice page retries timeouts only up to the loading budget', async () => {
  const { openPointExam } = await import('../src/zhs.js');
  let loads = 0;
  const page = { async goto() { loads++; throw new Error('页面加载超时'); } };
  await assert.rejects(openPointExam(page, 'point', () => {}, '知识点'), /页面加载超时/);
  assert.equal(loads, 3);
});

test('targeted runs use fresh scan, skip completed points, and ignore the full-course limit', async () => {
  const { selectWork } = await import('../src/mastery-run.mjs');
  const todo = ['a', 'b', 'c'].map(id => ({ id }));
  const scan = { todo, all: [...todo, { id: 'done', mastery: 100 }] };
  assert.deepEqual(selectWork(scan, null, 1), [todo[0]]);
  assert.deepEqual(selectWork(scan, { pointIds: ['done', 'b', 'c', 'b'] }, 1), todo.slice(1));
  assert.deepEqual(selectWork(scan, { pointIds: ['done'] }, 1), []);
});

test('weighted first-round accuracy keeps zero, excludes missing and retains the first grade on retry', async () => {
  const { firstRoundStats, recordScore } = await import('../src/mastery-run.mjs');
  const rows = [0, 2, null, 8].map((correct, i) => {
    const row = { attempt: 1, status: '未达标' };
    recordScore(row, correct, i === 1 ? 3 : 2);
    return row;
  });
  recordScore(rows[0], 2, 2);
  recordScore(rows[2], 1, 2);
  assert.deepEqual(rows[0].lastScore, { correct: 2, total: 2 });
  assert.deepEqual(firstRoundStats(rows), { correct: 2, total: 5, missing: 2 });
});

test('fault summary contains point-specific context and masks all configured credentials', async () => {
  const { faultSummary } = await import('../src/mastery-run.mjs');
  const summary = faultSummary({ title: 'point', attempt: 2, status: '运行错误', stage: '读取题目',
    error: 'user42 password api-key', trace: ['point-specific log'] }, '1.0', ['user42', 'password', 'api-key']);
  assert.match(summary, /第 2 轮/);
  assert.match(summary, /point-specific log/);
  assert.doesNotMatch(summary, /user42|password|api-key/);
});

test('course assistant dispatches local API, browser, vision and panel tools in one conversation', async t => {
  const { courseAgent } = await import('../src/course-agent.mjs');
  const calls = [
    ['read_api', { resource: 'task-summary' }], ['open_course', {}], ['scroll_page', { direction: 'down' }],
    ['inspect_image', {}], ['send_message', { text: '已获取画面' }], ['read_api', { resource: 'unlisted' }],
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const message = requests.length === 1
      ? { role: 'assistant', tool_calls: calls.map(([name, args], i) => ({
        id: String(i), type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) }
      : { role: 'assistant', content: '识别完成' };
    return Response.json({ choices: [{ message }] });
  });
  const notices = [], reads = [], visits = [], commands = [];
  const page = {
    goto: async url => visits.push(url),
    eval: async expr => { commands.push(expr); return expr.includes('innerText') ? '课程内容' : true; },
    send: async method => { assert.equal(method, 'Page.captureScreenshot'); return { data: 'aQ==' }; },
  };
  const image = 'data:image/png;base64,aA==';
  const answer = await courseAgent({ courseId: 'abc', classId: '123', model: 'vision' },
    { text: '查看课程', history: [], image }, {
      page: async () => page, message: msg => notices.push(msg),
      readApi: async key => { reads.push(key); return { done: 1 }; },
    });
  assert.equal(answer, '识别完成');
  assert.equal(visits.length, 1);
  assert.ok(commands.some(e => e.includes('scrollBy')));
  assert.deepEqual(reads, ['task-summary']);
  assert.deepEqual(notices, ['已获取画面']);
  assert.equal(requests[0].messages[1].content[1].image_url.url, image);
  assert.equal(requests[1].messages.at(-1).content[1].image_url.url, 'data:image/jpeg;base64,aQ==');
  assert.ok(requests[1].messages.some(m => m.role === 'tool' && m.content.includes('未知资源')));
});
