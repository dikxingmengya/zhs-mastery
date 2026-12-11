import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const exe = path.join(root, 'dist', 'ZhsMastery.exe');
const stamp = process.pid + '-' + Date.now();
const dataDir = path.join(root, '.smoke-data-' + stamp);
const dupDir = path.join(root, '.smoke-dup-' + stamp);
const staleDir = path.join(root, '.smoke-stale-' + stamp);
const otherDir = path.join(root, '.smoke-other-' + stamp);

const SYNTHETIC = {
  baseUrl: 'https://api.example.invalid/v1',
  apiKey: 'sk-smoke-abcdef123456',
  model: 'smoke-model',
  org: 'Smoke University',
  user: 'smoke-user',
  pass: 'smoke-pass-123',
  courseId: '111111',
  classId: '222222',
  courseName: 'Synthetic Course',
  rate: 1.5,
  workers: 1,
  apiMode: false,
  limit: 0,
  mode: 'mastery',
  legacyExtra: 'keep-me-on-disk',
  legacyToken: 'legacy-secret-value',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let childRef = null;
const startedProcs = [];

function check(name, condition, detail = '') {
  if (condition) {
    console.log('PASS ' + name);
  } else {
    failures++;
    console.error('FAIL ' + name + (detail ? ' — ' + detail : ''));
  }
}

function request(port, opts = {}) {
  return new Promise((resolve, reject) => {
    const body = opts.body;
    const headers = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    Object.assign(headers, opts.headers || {});
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: opts.method || 'GET',
      path: opts.path || '/',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('HTTP 请求超时')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sseFirstEvent(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: '/api/events',
      headers: { Accept: 'text/event-stream' },
    }, (res) => {
      let buffer = '';
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error('SSE 首帧超时'));
      }, 5000);
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          clearTimeout(timer);
          const raw = buffer.slice(0, end);
          req.destroy();
          resolve({ status: res.statusCode, headers: res.headers, raw });
        }
      });
      res.on('error', () => {});
    });
    req.on('error', (err) => {
      if (!req.destroyed) reject(err);
    });
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function uniqueFreePort(exclude = []) {
  for (let i = 0; i < 10; i++) {
    const port = await freePort();
    if (!exclude.includes(port)) return port;
  }
  throw new Error('无法分配不重复的空闲端口');
}

function startExe(dir, port) {
  const child = spawn(exe, ['--api-only', '--data-dir', dir, '--port', String(port)], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const output = { stdout: '', stderr: '', exit: null };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output.stdout += chunk; process.stdout.write('[exe] ' + chunk); });
  child.stderr.on('data', (chunk) => { output.stderr += chunk; process.stderr.write('[exe:err] ' + chunk); });
  child.on('exit', (code, signal) => { output.exit = { code, signal }; });
  const proc = { child, output };
  startedProcs.push(proc);
  return proc;
}

function waitForExit(proc, timeoutMs = 8000) {
  if (proc.output.exit) return Promise.resolve(proc.output.exit);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('进程退出超时')), timeoutMs);
    proc.child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function waitForPing(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await request(port, { path: '/api/ping' });
      if (res.status === 200 && res.json && res.json.ok) return res.json;
    } catch (e) { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('20 秒内没有等到 /api/ping');
}

try {
  if (!fs.existsSync(exe)) {
    console.error('缺少 ' + exe + '；请先运行 node build.mjs');
    process.exit(1);
  }
  for (const dir of [dataDir, dupDir, staleDir, otherDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(SYNTHETIC, null, 2), 'utf8');
  fs.writeFileSync(path.join(staleDir, 'config.json'), JSON.stringify(SYNTHETIC, null, 2), 'utf8');
  // Stale metadata alone must never be trusted or opened.
  fs.writeFileSync(path.join(staleDir, 'instance.json'), JSON.stringify({
    app: 'ZhsMastery',
    url: 'http://127.0.0.1:1/',
    pid: 999999,
    apiOnly: false,
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(staleDir, 'instance.lock'), JSON.stringify({
    app: 'ZhsMastery',
    pid: 999999,
    port: 1,
    url: 'http://127.0.0.1:1/',
    apiOnly: false,
    startedAt: '2000-01-01T00:00:00.000Z',
  }), 'utf8');

  const port = await uniqueFreePort();
  const sameDirAltPort = await uniqueFreePort([port]);
  const stalePort = await uniqueFreePort([port, sameDirAltPort]);
  const otherPort = await uniqueFreePort([port, sameDirAltPort, stalePort]);
  console.log('SMOKE data-dir: ' + dataDir);
  console.log('SMOKE port: ' + port);
  childRef = startExe(dataDir, port);
  const ping = await waitForPing(port);
  check('api-only 进程可启动并响应 /api/ping', true);
  check('ping 标记 apiOnly=true', ping.apiOnly === true, JSON.stringify(ping));
  check('ping URL 为回环地址', /^http:\/\/127\.0\.0\.1:\d+\/$/.test(ping.url), ping.url);

  check('API-only 未写 window.ps1', !fs.existsSync(path.join(dataDir, 'window.ps1')));
  check('API-only 未写 tray.ps1', !fs.existsSync(path.join(dataDir, 'tray.ps1')));
  check('API-only 未写 titlebar.ps1', !fs.existsSync(path.join(dataDir, 'titlebar.ps1')));
  check('API-only 未创建 ui-profile', !fs.existsSync(path.join(dataDir, 'ui-profile')));
  check('API-only 未创建 browser-profile', !fs.existsSync(path.join(dataDir, 'browser-profile')));
  check('API-only 未写 tray.log', !fs.existsSync(path.join(dataDir, 'tray.log')));
  const instance = JSON.parse(fs.readFileSync(path.join(dataDir, 'instance.json'), 'utf8'));
  check('instance.json 标记 apiOnly', instance.apiOnly === true && instance.port === port);
  const firstLock = JSON.parse(fs.readFileSync(path.join(dataDir, 'instance.lock'), 'utf8'));
  check('instance.lock 由当前进程持有', firstLock.pid === ping.pid && firstLock.apiOnly === true);

  const state = await request(port, { path: '/api/state' });
  check('/api/state 返回 200', state.status === 200, state.text.slice(0, 200));
  check('state 中 pass 为掩码', state.json.config.pass === '******', JSON.stringify(state.json.config));
  check('state 中 apiKey 为掩码', state.json.config.apiKey === '******', JSON.stringify(state.json.config));
  check('state JSON 不含原始密码', !state.text.includes(SYNTHETIC.pass));
  check('state JSON 不含原始 API Key', !state.text.includes(SYNTHETIC.apiKey));
  check('state 不暴露未知 legacy 字段', !state.text.includes('legacyExtra') && !state.text.includes('legacy-secret-value'));

  const sse = await sseFirstEvent(port);
  check('SSE 返回 200 且为事件流', sse.status === 200 && String(sse.headers['content-type']).includes('text/event-stream'));
  const event = JSON.parse(sse.raw.replace(/^data:\s*/, ''));
  check('SSE 首帧为完整 state', event.type === 'state' && event.full === true && !!event.state);
  check('SSE 中 pass 为掩码', event.state.config.pass === '******');
  check('SSE 中 apiKey 为掩码', event.state.config.apiKey === '******');
  check('SSE 原始帧不含密码', !sse.raw.includes(SYNTHETIC.pass));
  check('SSE 原始帧不含 API Key', !sse.raw.includes(SYNTHETIC.apiKey));

  const preserved = await request(port, {
    method: 'POST',
    path: '/api/config',
    body: JSON.stringify({ pass: '******', apiKey: '******', user: 'smoke-user-2', mode: 'video' }),
  });
  check('配置掩码提交返回 200', preserved.status === 200, preserved.text.slice(0, 200));
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  check('掩码提交不会覆盖已存密码', disk.pass === SYNTHETIC.pass);
  check('掩码提交不会覆盖已存 API Key', disk.apiKey === SYNTHETIC.apiKey);
  check('普通字段正常保存', disk.user === 'smoke-user-2' && disk.mode === 'video');
  check('未知 legacy 字段保留在磁盘', disk.legacyExtra === SYNTHETIC.legacyExtra && disk.legacyToken === SYNTHETIC.legacyToken);
  check('config 响应不暴露未知 legacy 字段', !preserved.text.includes('legacyExtra') && !preserved.text.includes('legacy-secret-value'));

  const malformed = await request(port, { method: 'POST', path: '/api/config', body: '{bad json' });
  check('畸形 JSON 返回 400', malformed.status === 400, String(malformed.status));

  const wrongType = await request(port, {
    method: 'POST',
    path: '/api/config',
    body: '{}',
    headers: { 'Content-Type': 'text/plain' },
  });
  check('非 JSON Content-Type 返回 415', wrongType.status === 415, String(wrongType.status));

  const huge = JSON.stringify({ padding: 'a'.repeat(70000) });
  const oversized = await request(port, { method: 'POST', path: '/api/config', body: huge });
  check('超过 64 KiB 的请求体返回 413', oversized.status === 413, String(oversized.status));

  const wrongMethod = await request(port, { method: 'GET', path: '/api/config' });
  check('错误方法返回 405', wrongMethod.status === 405, String(wrongMethod.status));
  check('405 带 Allow: POST', String(wrongMethod.headers.allow || '').includes('POST'));

  const badMode = await request(port, { method: 'POST', path: '/api/run', body: JSON.stringify({ mode: 'spoof' }) });
  check('非法运行模式返回 400', badMode.status === 400, String(badMode.status));
  const idle = await request(port, { path: '/api/state' });
  check('非法模式未启动任务', idle.json.running === false && idle.json.busy === false);

  const csrfPost = await request(port, {
    method: 'POST',
    path: '/api/config',
    body: JSON.stringify({ user: 'csrf-should-not-save' }),
    headers: { Origin: 'https://evil.example' },
  });
  check('跨站 Origin 的 POST 返回 403', csrfPost.status === 403, String(csrfPost.status));
  const afterCsrf = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  check('跨站 POST 未修改配置', afterCsrf.user === 'smoke-user-2');

  const csrfGet = await request(port, { path: '/api/quit', headers: { Origin: 'https://evil.example' } });
  check('跨站 Origin 的 /api/quit 返回 403', csrfGet.status === 403, String(csrfGet.status));
  const stillAlive = await request(port, { path: '/api/ping' });
  check('跨站 quit 未结束进程', stillAlive.status === 200);

  const fetchSite = await request(port, {
    method: 'POST',
    path: '/api/stop',
    body: '{}',
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  check('Sec-Fetch-Site: cross-site 返回 403', fetchSite.status === 403, String(fetchSite.status));

  const rebinding = await request(port, { path: '/api/state', headers: { Host: 'evil.example:' + port } });
  check('DNS 重绑定 Host 返回 403', rebinding.status === 403, String(rebinding.status));

  const missing = await request(port, { path: '/api/not-a-route' });
  check('未知路由返回 404', missing.status === 404, String(missing.status));

  const theme = await request(port, { method: 'POST', path: '/api/theme', body: JSON.stringify({ dark: true }) });
  check('API-only /api/theme 返回 applied=false', theme.status === 200 && theme.json.applied === false, theme.text.slice(0, 120));
  check('API-only /api/theme 不写 titlebar.ps1', !fs.existsSync(path.join(dataDir, 'titlebar.ps1')));

  const html = await request(port, { path: '/' });
  check('UI 可访问且带 CSP', html.status === 200 && !!html.headers['content-security-policy']);
  check('UI 说明 --api-only 与接口模式的区别', html.text.includes('--api-only') && html.text.includes('接口模式'));
  check('UI 不使用 innerHTML 渲染远端文本', !html.text.includes('innerHTML'));
  check('UI 无装饰英文 eyebrow', !html.text.includes('class="eyebrow"'));

  // 原子保存失败：旧配置仍在内存与磁盘，响应不是 200。
  const configPath = path.join(dataDir, 'config.json');
  const savedConfigPath = configPath + '.saved';
  fs.renameSync(configPath, savedConfigPath);
  fs.mkdirSync(configPath);
  const atomicFail = await request(port, {
    method: 'POST',
    path: '/api/config',
    body: JSON.stringify({ user: 'atomic-should-not-apply' }),
  });
  check('配置磁盘保存失败返回 500', atomicFail.status === 500, String(atomicFail.status));
  const afterAtomic = await request(port, { path: '/api/state' });
  check('配置保存失败不改变内存', afterAtomic.json.config.user === 'smoke-user-2', afterAtomic.json.config.user);
  fs.rmdirSync(configPath);
  fs.renameSync(savedConfigPath, configPath);
  check('原子保存失败没有遗留临时文件', fs.readdirSync(dataDir).filter((name) => name.includes('.config.json.tmp-')).length === 0);

  // 同一数据目录、不同端口：第二个服务必须被目录锁拒绝。
  const sameDirProc = startExe(dataDir, sameDirAltPort);
  const sameDirExit = await waitForExit(sameDirProc, 12000);
  check('同数据目录不同端口退出码为 1', sameDirExit.code === 1, JSON.stringify(sameDirExit));
  check('同数据目录冲突有明确提示', /数据目录.*已被另一个|正在被另一个/.test(sameDirProc.output.stderr + sameDirProc.output.stdout));
  check('同数据目录冲突不打开面板', !/打开面板/.test(sameDirProc.output.stdout));
  const firstPingAfter = await request(port, { path: '/api/ping' });
  check('目录冲突未影响原实例', firstPingAfter.status === 200 && firstPingAfter.json.pid === ping.pid);
  const lockAfterConflict = JSON.parse(fs.readFileSync(path.join(dataDir, 'instance.lock'), 'utf8'));
  check('目录冲突未删除原锁', lockAfterConflict.pid === ping.pid);
  check('目录冲突未改写配置', JSON.parse(fs.readFileSync(configPath, 'utf8')).user === 'smoke-user-2');

  // 陈旧 instance.json + 陈旧锁：不得打开死 URL，必须接管并正常启动。
  const staleProc = startExe(staleDir, stalePort);
  const stalePing = await waitForPing(stalePort);
  check('陈旧元数据可被安全接管', stalePing.pid === staleProc.child.pid && stalePing.apiOnly === true);
  check('陈旧元数据不会打开死 URL', !/打开面板/.test(staleProc.output.stdout));
  check('陈旧元数据未创建桌面壳', !fs.existsSync(path.join(staleDir, 'window.ps1')));
  const staleLock = JSON.parse(fs.readFileSync(path.join(staleDir, 'instance.lock'), 'utf8'));
  check('陈旧锁已被新进程替换', staleLock.pid === staleProc.child.pid);
  const staleQuit = await request(stalePort, { path: '/api/quit' });
  const staleExit = await waitForExit(staleProc, 8000);
  check('陈旧目录实例正常退出', staleQuit.status === 200 && staleExit.code === 0, JSON.stringify(staleExit));
  check('陈旧目录锁已清理', !fs.existsSync(path.join(staleDir, 'instance.lock')));

  // 不同数据目录 + 不同端口可以并存。
  const otherProc = startExe(otherDir, otherPort);
  const otherPing = await waitForPing(otherPort);
  check('不同数据目录可并存', otherPing.apiOnly === true && otherPing.pid === otherProc.child.pid);
  const otherQuit = await request(otherPort, { path: '/api/quit' });
  const otherExit = await waitForExit(otherProc, 8000);
  check('并存实例可独立退出', otherQuit.status === 200 && otherExit.code === 0, JSON.stringify(otherExit));
  check('并存实例锁已清理', !fs.existsSync(path.join(otherDir, 'instance.lock')));

  // 端口碰撞：同一端口的第二个 API-only 进程应明确失败，而不是创建窗口。
  const dup = startExe(dupDir, port);
  const dupExit = await waitForExit(dup, 12000);
  check('同端口第二个实例退出码为 1', dupExit.code === 1, JSON.stringify(dupExit));
  check('同端口冲突有明确提示', /已有 ZhsMastery 实例|端口已被占用|数据目录/.test(dup.output.stderr + dup.output.stdout));
  check('冲突实例没有桌面壳产物', !fs.existsSync(path.join(dupDir, 'window.ps1')) && !fs.existsSync(path.join(dupDir, 'tray.ps1')));
  check('冲突实例已释放自己的目录锁', !fs.existsSync(path.join(dupDir, 'instance.lock')));

  // tray.ps1 的既有契约：无 Origin 的 GET /api/quit。
  const quit = await request(port, { path: '/api/quit' });
  check('本地 GET /api/quit 返回 200', quit.status === 200, String(quit.status));
  const exit = await waitForExit(childRef, 8000);
  check('quit 后进程以 0 退出', exit.code === 0, JSON.stringify(exit));
  check('quit 后 instance.json 已清理', !fs.existsSync(path.join(dataDir, 'instance.json')));
  check('quit 后 instance.lock 已清理', !fs.existsSync(path.join(dataDir, 'instance.lock')));

  if (failures) {
    console.error('SMOKE FAILED: ' + failures + ' check(s) failed');
    process.exitCode = 1;
  } else {
    console.log('SMOKE OK: all checks passed');
  }
} catch (error) {
  failures++;
  console.error('SMOKE ERROR: ' + (error && error.message ? error.message : error));
  process.exitCode = 1;
} finally {
  for (const proc of startedProcs) {
    if (!proc.output.exit) {
      try { proc.child.kill(); } catch (e) { /* ignore */ }
    }
  }
  await sleep(250);
  for (const dir of [dataDir, dupDir, staleDir, otherDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}
