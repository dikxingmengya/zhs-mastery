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
