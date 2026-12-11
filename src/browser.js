import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { waitFor } from './cdp.js';
import {
  devToolsActivePortPath,
  isOwnedDevToolsVersion,
  parseDevToolsActivePort,
} from './browser-port.mjs';

const EDGE_PATHS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
];

export function findBrowser() {
  return EDGE_PATHS.find(p => fs.existsSync(p)) || null;
}

export class Browser {
  constructor(profileDir, log, options = {}) {
    this.profileDir = profileDir;
    this.log = log;
    this.headless = !!options.headless;
    this.proc = null;
    this.port = 0;
    this.wsPath = '';
    this.cancelled = false;
  }

  async start(url) {
    if (this.cancelled) throw new Error('浏览器启动已取消');
    if (this.port && await this.alive()) return;
    if (this.cancelled) throw new Error('浏览器启动已取消');
    const exe = findBrowser();
    if (!exe) throw new Error('未找到 Edge/Chrome');
    fs.mkdirSync(this.profileDir, { recursive: true });

    // Never trust a port file left by a previous browser process.
    const portFile = devToolsActivePortPath(this.profileDir);
    try { fs.unlinkSync(portFile); }
    catch (e) { if (e.code !== 'ENOENT') throw new Error('清理旧 CDP 端口文件失败: ' + e.message); }

    this.port = 0;
    this.wsPath = '';
    if (this.cancelled) throw new Error('浏览器启动已取消');

    // 清掉上一次残留的、使用同一配置目录的浏览器进程, 否则端口文件会冲突
    try {
      const ps = "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' or Name='chrome.exe'\" | Where-Object { $_.CommandLine -like '*" + this.profileDir.replace(/'/g, "''") + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
      spawnSync('powershell', ['-NoProfile', '-Command', ps], { timeout: 6000, windowsHide: true });
    } catch (e) { /* best effort */ }
    await new Promise((r) => setTimeout(r, 400));
    const args = [
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--user-data-dir=' + this.profileDir,
      '--no-first-run', '--no-default-browser-check',
      '--disable-sync', '--disable-background-networking', '--disable-component-update',
      '--disable-features=msEdgeSyncPromo,EdgeSigninPromo,msImplicitSignin,msEdgeIdentityFRE',
      '--disable-features=Translate,msEdgeSidebarV2',
      (this.headless ? '--headless=new' : '--app=' + (url || 'about:blank')),
    ];
    if (this.headless) {
      args.push('--mute-audio', '--window-size=1280,900', '--hide-scrollbars');
      if (url && url !== 'about:blank') args.push(url);
    }
    this.proc = spawn(exe, args, { detached: true, stdio: 'ignore' });
    this.proc.unref();

    const found = await waitFor(async () => {
      if (this.cancelled) return null;
      try {
        const parsed = parseDevToolsActivePort(fs.readFileSync(portFile, 'utf8'));
        if (!parsed) return null;
        const response = await fetch('http://127.0.0.1:' + parsed.port + '/json/version', { signal: AbortSignal.timeout(1200) });
        if (!response.ok) return null;
        const version = await response.json();
        if (!isOwnedDevToolsVersion(version, parsed.port, parsed.wsPath)) return null;
        return parsed;
      } catch (e) {
        return null;
      }
    }, 20000, 250);

    if (this.cancelled || !found) {
      this.stopProcess();
      throw new Error(this.cancelled ? '浏览器启动已取消' : '浏览器调试端口未就绪');
    }
    this.port = found.port;
    this.wsPath = found.wsPath;
  }

  async alive() {
    if (!this.port) return false;
    try {
      const r = await fetch('http://127.0.0.1:' + this.port + '/json/version');
      if (!r.ok) return false;
      const version = await r.json();
      return isOwnedDevToolsVersion(version, this.port, this.wsPath);
    } catch (e) { return false; }
  }

  async list() {
    if (!this.port) throw new Error('浏览器 CDP 端口未就绪');
    const r = await fetch('http://127.0.0.1:' + this.port + '/json/list');
    return r.json();
  }

  async newTab(url) {
    if (!this.port) throw new Error('浏览器 CDP 端口未就绪');
    const r = await fetch('http://127.0.0.1:' + this.port + '/json/new?' + encodeURIComponent(url), { method: 'PUT' });
    const target = await r.json();
    if (!target || !target.id) throw new Error('浏览器未返回新标签页 ID');
    return target;
  }

  async closeTab(id) {
    if (!this.port) return;
    try { await fetch('http://127.0.0.1:' + this.port + '/json/close/' + id); } catch (e) {}
  }

  stopProcess() {
    try { if (this.proc) process.kill(this.proc.pid); } catch (e) {}
    this.proc = null;
    this.port = 0;
    this.wsPath = '';
  }

  async stop() {
    this.cancelled = true;
    const proc = this.proc;
    // Only terminate the process this instance spawned; never touch a foreign listener.
    this.stopProcess();
    if (proc && proc.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]);
    }
  }
}
