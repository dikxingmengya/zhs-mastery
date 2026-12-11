import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PORT,
  SECRET_MASK,
  allowedHosts,
  checkRequestTrust,
  createOpGuard,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackHttpUrl,
  normalizeRunMode,
  parseCliArgs,
  parsePort,
  redactConfig,
  redactText,
  shouldReactivateDesktop,
  validateConfigPatch,
} from '../src/guards.mjs';

const defaults = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-flash',
  org: '测试机构',
  user: '',
  pass: '',
  courseId: '1',
  classId: '2',
  courseName: '测试课程',
  rate: 1.5,
  workers: 1,
  apiMode: false,
  limit: 0,
  mode: 'mastery',
};

test('redactConfig exposes only recognized keys and masks both secrets', () => {
  const raw = {
    ...defaults,
    pass: 'smoke-pass-123',
    apiKey: 'sk-smoke-abcdef123456',
    legacyExtra: 'keep-me-on-disk',
    legacyToken: 'legacy-secret-value',
  };
  const safe = redactConfig(raw, Object.keys(defaults));
  assert.equal(safe.pass, SECRET_MASK);
  assert.equal(safe.apiKey, SECRET_MASK);
  assert.equal(safe.user, defaults.user);
  assert.equal('legacyExtra' in safe, false);
  assert.equal('legacyToken' in safe, false);
  assert.ok(!JSON.stringify(safe).includes('smoke-pass-123'));
  assert.ok(!JSON.stringify(safe).includes('abcdef123456'));
  assert.ok(!JSON.stringify(safe).includes('legacy-secret-value'));
  assert.equal(redactConfig({ ...defaults }, Object.keys(defaults)).pass, '');
});

test('redactText masks known secrets and bearer-like keys', () => {
  const text = redactText('password=smoke-pass-123 key=sk-smoke-abcdef123456', ['smoke-pass-123']);
  assert.ok(!text.includes('smoke-pass-123'));
  assert.ok(!text.includes('abcdef123456'));
  assert.ok(text.includes('***'));
});

test('parsePort accepts only real TCP ports', () => {
  assert.equal(parsePort('39217'), 39217);
  assert.equal(parsePort(1), 1);
  assert.equal(parsePort('0'), null);
  assert.equal(parsePort('65536'), null);
  assert.equal(parsePort('abc'), null);
  assert.equal(parsePort(''), null);
});

test('parseCliArgs supports documented flags and reports bad input', () => {
  const parsed = parseCliArgs(['node', 'app', '--api-only', '--data-dir', 'C:\\tmp\\zhs-smoke', '--port', '40100']);
  assert.equal(parsed.apiOnly, true);
  assert.equal(parsed.dataDir, 'C:\\tmp\\zhs-smoke');
  assert.equal(parsed.port, 40100);
  assert.equal(parsed.help, false);

  const eq = parseCliArgs(['node', 'app', '--data-dir=./data', '--port=40101']);
  assert.equal(eq.dataDir, './data');
  assert.equal(eq.port, 40101);

  assert.equal(parseCliArgs(['node', 'app', '--port', '0']).error.includes('1-65535'), true);
  assert.equal(parseCliArgs(['node', 'app', '--data-dir']).error.includes('--data-dir'), true);
  assert.equal(parseCliArgs(['node', 'app', '--nope']).error.includes('未知参数'), true);
  assert.equal(parseCliArgs(['node', 'app', '--help']).help, true);
});

test('loopback host allowlist is exact', () => {
  assert.deepEqual([...allowedHosts(39217)], ['127.0.0.1:39217', 'localhost:39217']);
  assert.equal(isAllowedHost('127.0.0.1:39217', 39217), true);
  assert.equal(isAllowedHost('LOCALHOST:39217', 39217), true);
  assert.equal(isAllowedHost('127.0.0.1:39218', 39217), false);
  assert.equal(isAllowedHost('evil.example:39217', 39217), false);
  assert.equal(isAllowedHost('127.0.0.1', 39217), false);
});

test('port 80 accepts Host/Origin with the default port omitted', () => {
  assert.deepEqual([...allowedHosts(80)], ['127.0.0.1:80', 'localhost:80', '127.0.0.1', 'localhost']);
  assert.equal(isAllowedHost('127.0.0.1', 80), true);
  assert.equal(isAllowedHost('localhost', 80), true);
  assert.equal(isAllowedHost('127.0.0.1:80', 80), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1', 80), true);
  assert.equal(isAllowedOrigin('http://localhost:80', 80), true);
  assert.equal(checkRequestTrust({ host: '127.0.0.1', origin: 'http://127.0.0.1' }, 80).ok, true);
  assert.equal(isAllowedHost('127.0.0.1', 39217), false);
});

test('origin checks reject cross-site and null origins', () => {
  assert.equal(isAllowedOrigin('http://127.0.0.1:39217', 39217), true);
  assert.equal(isAllowedOrigin('http://localhost:39217', 39217), true);
  assert.equal(isAllowedOrigin('https://127.0.0.1:39217', 39217), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:39218', 39217), false);
  assert.equal(isAllowedOrigin('null', 39217), false);
});

test('request trust keeps local CLI/tray style requests and blocks browser cross-site', () => {
  assert.deepEqual(checkRequestTrust({ host: '127.0.0.1:39217' }, 39217), { ok: true });
  assert.equal(checkRequestTrust({ host: 'evil.example:39217' }, 39217).status, 403);
  assert.equal(checkRequestTrust({ host: '127.0.0.1:39217', 'sec-fetch-site': 'cross-site' }, 39217).status, 403);
  assert.equal(checkRequestTrust({ host: '127.0.0.1:39217', 'sec-fetch-site': 'same-site' }, 39217).status, 403);
  assert.equal(checkRequestTrust({ host: '127.0.0.1:39217', 'sec-fetch-site': 'same-origin' }, 39217).ok, true);
  assert.equal(checkRequestTrust({ host: '127.0.0.1:39217', origin: 'https://evil.example' }, 39217).status, 403);
  assert.equal(checkRequestTrust({ host: '127.0.0.1:39217', origin: 'http://127.0.0.1:39217' }, 39217).ok, true);
});

test('desktop reactivation requires a live matching desktop owner', () => {
  const meta = { pid: 1234, apiOnly: false };
  const ping = { pid: 1234, apiOnly: false, url: 'http://127.0.0.1:39217/' };
  assert.equal(isLoopbackHttpUrl('http://127.0.0.1:39217/'), true);
  assert.equal(isLoopbackHttpUrl('http://evil.example/'), false);
  assert.equal(shouldReactivateDesktop(meta, ping, false), true);
  assert.equal(shouldReactivateDesktop(meta, ping, true), false);
  assert.equal(shouldReactivateDesktop({ ...meta, apiOnly: true }, ping, false), false);
  assert.equal(shouldReactivateDesktop(meta, { ...ping, apiOnly: true }, false), false);
  assert.equal(shouldReactivateDesktop(meta, { ...ping, pid: 9999 }, false), false);
  assert.equal(shouldReactivateDesktop(meta, { ...ping, url: 'http://evil.example/' }, false), false);
  assert.equal(shouldReactivateDesktop(meta, null, false), false);
});

test('operation guard serialises shared-browser operations', () => {
  const guard = createOpGuard();
  assert.equal(guard.isBusy(), false);
  const first = guard.begin('run');
  assert.equal(guard.isBusy(), true);
  assert.throws(() => guard.begin('scan-points'), (err) => err.status === 409 && /run/.test(err.message));
  guard.end(first);
  assert.equal(guard.isBusy(), false);
  const second = guard.begin('scan-courses');
  guard.end(second);
  assert.equal(guard.isBusy(), false);
});

test('run mode validation is explicit', () => {
  assert.equal(normalizeRunMode('mastery'), 'mastery');
  assert.equal(normalizeRunMode('video'), 'video');
  assert.equal(normalizeRunMode('both'), 'both');
  assert.equal(normalizeRunMode('MASTERY'), null);
  assert.equal(normalizeRunMode('spoof'), null);
  assert.equal(normalizeRunMode(undefined), null);
});

test('config patch validates types, masks and ranges', () => {
  const masked = validateConfigPatch({
    pass: SECRET_MASK,
    apiKey: SECRET_MASK,
    user: 'smoke-user',
    workers: '2',
    limit: 0,
    mode: 'video',
    unknown: 'ignored',
  }, defaults);
  assert.equal(masked.ok, true);
  assert.equal('pass' in masked.patch, false);
  assert.equal('apiKey' in masked.patch, false);
  assert.equal(masked.patch.user, 'smoke-user');
  assert.equal(masked.patch.workers, 2);
  assert.equal(masked.patch.mode, 'video');
  assert.equal('unknown' in masked.patch, false);

  assert.equal(validateConfigPatch({ workers: 9 }, defaults).ok, false);
  assert.equal(validateConfigPatch({ rate: 'fast' }, defaults).ok, false);
  assert.equal(validateConfigPatch({ mode: 'spoof' }, defaults).ok, false);
  assert.equal(validateConfigPatch({ apiMode: 'yes' }, defaults).ok, false);
  assert.equal(validateConfigPatch({ pass: 123 }, defaults).ok, false);
  assert.equal(validateConfigPatch([], defaults).ok, false);
});

test('default port is documented and stable', () => {
  assert.equal(DEFAULT_PORT, 39217);
});
