// Optional offline smoke test. Run with Node after installing desktop/electron.
// No call service, user directory, real devices, screen list or shell windows.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCaptions } from '../desktop/electron/captions.mjs';
import { secureMedia } from '../desktop/electron/media.mjs';

const requireDesktop = createRequire(new URL('../desktop/electron/package.json', import.meta.url));
const prefix = 'dragonbot-fake-media-';
const deviceSwitch = 'use-fake-device-for-media-stream';

async function launch() {
  const executable = requireDesktop('electron');
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), prefix)), nonce = randomUUID();
  try {
    writeFileSync(join(dir, 'nonce'), nonce, { mode: 0o600 });
    const env = { ...process.env, DRAGONBOT_FAKE_MEDIA: nonce };
    for (const key of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_SANDBOX']) delete env[key];
    const child = spawn(executable, [
      '--user-data-dir=' + dir, '--' + deviceSwitch, '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-sync',
      '--disable-default-apps', '--disable-breakpad', '--no-first-run', fileURLToPath(import.meta.url)
    ], { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw Error('Electron media check failed (' + code + ')');
    const report = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    assert.equal(report.ok, true);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

function verifyIsolation(app) {
  const dir = process.cwd();
  assert.ok(basename(dir).startsWith(prefix) && dirname(dir) === realpathSync.native(tmpdir()));
  assert.ok(app.commandLine.getSwitchValue('user-data-dir'));
  assert.equal(resolve(app.commandLine.getSwitchValue('user-data-dir')), dir);
  assert.equal(readFileSync(join(dir, 'nonce'), 'utf8'), process.env.DRAGONBOT_FAKE_MEDIA);
  assert.ok(app.commandLine.hasSwitch(deviceSwitch), 'Refusing to run without virtual devices');
  assert.equal(app.commandLine.getSwitchValue(deviceSwitch), '');
  for (const flag of ['use-fake-ui-for-media-stream', 'use-file-for-fake-audio-capture',
    'use-file-for-fake-video-capture', 'no-sandbox']) assert.ok(!app.commandLine.hasSwitch(flag));
  return dir;
}

async function waitUntil(check, message) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await check()) return;
    await delay(35);
  }
  throw Error(message);
}

async function run({ app, BrowserWindow, session }) {
  const dir = verifyIsolation(app);
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self)',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
    });
    res.end('<!doctype html><button id="shareScreen">Select</button>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const partition = session.fromPartition('media-check-' + randomUUID());
  partition.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith(origin + '/') }));
  const window = new BrowserWindow({
    show: false, skipTaskbar: true, focusable: false,
    webPreferences: {
      session: partition, sandbox: true, nodeIntegration: false, contextIsolation: true, devTools: false,
      backgroundThrottling: false, additionalArguments: ['--db-role=call'],
      preload: fileURLToPath(new URL('../desktop/electron/stage.js', import.meta.url))
    }
  });
  const wc = window.webContents, execute = code => wc.executeJavaScript(code, true);
  const source = { id: 'window:999999910:0', name: 'Synthetic window' };
  const panels = [], tracks = [];
  let confirmations = 0, enumerations = 0, preflight = false, selected = false;
  const permission = partition.setPermissionRequestHandler.bind(partition);
  const display = partition.setDisplayMediaRequestHandler.bind(partition);
  Object.defineProperty(partition, 'setPermissionRequestHandler', {
    value: handle => permission((sender, kind, reply, details) => {
      if (kind === 'display-capture') {
        preflight = sender === wc && details.isMainFrame === true && details.mediaTypes?.join() === 'video';
      }
      handle(sender, kind, reply, details);
    })
  });
  Object.defineProperty(partition, 'setDisplayMediaRequestHandler', {
    value: handle => display((request, reply) => {
      handle(request, choice => {
        selected = request.frame === wc.mainFrame && request.userGesture === true &&
          request.videoRequested && !request.audioRequested && !choice?.audio &&
          choice?.video?.id === source.id && choice.video.name === source.name;
        // Observe the result but never grant Chromium any capture source.
        reply(null);
      });
    }, { useSystemPicker: false })
  });
  window.getMediaSourceId = () => 'window:999999913:0';
  const electron = {
    session, systemPreferences: { getMediaAccessStatus: () => 'granted' },
    dialog: { async showMessageBox() { confirmations++; return { response: 1 }; } },
    screen: Object.assign(new EventEmitter(), {
      getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1024, height: 680 } }),
      getAllDisplays: () => []
    }),
    desktopCapturer: { async getSources() { enumerations++; return [source]; } },
    BrowserWindow: class {
      constructor(options) {
        const panel = new BrowserWindow({ ...options, show: false, skipTaskbar: true, focusable: false,
          alwaysOnTop: false });
        panel.show = panel.showInactive = () => assert.equal(panel.isVisible(), false);
        panel.getMediaSourceId = () => 'window:999999912:0';
        panels.push(panel);
        return panel;
      }
    }
  };
  const dispose = secureMedia({ electron, window, origin, allow: () => true });
  await window.loadURL(origin + '/#synthetic');
  assert.equal(window.isVisible(), false);
  verifyIsolation(app);
  for (const type of ['audio', 'video', 'audio']) {
    const result = await execute(`(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ ${type}: true });
      const track = stream.getTracks()[0], before = track.readyState;
      stream.getTracks().forEach(t => t.stop());
      return { kind: track.kind, fake: /fake|virtual|synthetic/i.test(track.label), before, after: track.readyState };
    })()`);
    assert.deepEqual(result, { kind: type, fake: true, before: 'live', after: 'ended' });
    tracks.push(type);
  }
  assert.equal(confirmations, 2);
  // Exercise the actual stage preload with an input event scoped to the
  // synthetic WebContents. No system mouse event, foreground or focus needed.
  await execute(`window.outcome = new Promise(resolve => {
    document.getElementById('shareScreen').onclick = async () => {
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false, systemAudio: 'exclude' });
        stream.getTracks().forEach(t => t.stop());
        resolve('unexpected');
      } catch (e) { resolve(e.name); }
    };
  }); true`);
  wc.debugger.attach('1.3');
  try {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 15, y: 15, button: 'left', clickCount: 1 });
    }
  } finally { wc.debugger.detach(); }
  await waitUntil(() => panels[0]?.webContents.executeJavaScript('!!document.querySelector("#choices button")'),
    'No synthetic window in the source picker');
  const picker = panels[0];
  assert.equal(picker.isVisible(), false);
  await picker.webContents.executeJavaScript(`
    document.querySelector('#choices button').click();
    document.querySelector('#share').click(); true
  `).catch(() => {}); // The renderer can exit on the selection IPC.
  assert.equal(await execute('window.outcome'), 'AbortError');
  assert.ok(preflight && selected && picker.isDestroyed());
  assert.equal(enumerations, 1);
  dispose();
  assert.equal(await execute(`navigator.mediaDevices.getUserMedia({video:true}).then(stream => {
    stream.getTracks().forEach(t => t.stop()); return 'unexpected';
  }, e => e.name)`), 'NotAllowedError');

  const captions = createCaptions({ electron, owner: window, hidden: true, save() {},
    options: { captionWidth: 430, captionAutoHide: false } });
  captions.update({ text: '更早的一行\n今天天气很好。\n一起出去走走吧。' });
  const overlay = panels[1];
  // Mixed DPI desktops round DIP bounds to device pixels and back.
  await waitUntil(() => Math.abs(overlay.getBounds().width - 430) <= 2, 'Caption failed to resize');
  assert.equal(await overlay.webContents.executeJavaScript("document.getElementById('words').textContent"),
    '今天天气很好。\n一起出去走走吧。');
  let size;
  await waitUntil(async () => {
    // Only the synthetic page itself, never a desktop or window source.
    const image = await overlay.webContents.capturePage(undefined, { stayHidden: true });
    const bitmap = image.toBitmap();
    size = image.getSize();
    let light = 0, dark = 0;
    for (let i = 0; i < bitmap.length; i += 4) {
      if (bitmap[i + 3] < 120) continue;
      if (bitmap[i] > 150 && bitmap[i + 1] > 150 && bitmap[i + 2] > 150) light++;
      if (bitmap[i] < 60 && bitmap[i + 1] < 60 && bitmap[i + 2] < 60) dark++;
    }
    return light > 20 && dark > 300;
  }, 'Hidden caption had no visible glyphs or background');
  assert.equal(overlay.isVisible(), false);
  captions.update({ text: '嗯', options: { captionWidth: null } });
  await waitUntil(() => Math.abs(overlay.getBounds().width - 84) <= 2, 'Caption did not shrink');
  captions.update({ visible: false });
  await waitUntil(() => overlay.webContents.executeJavaScript("!document.getElementById('words').textContent"),
    'Caption still retained hidden text');
  window.destroy();
  assert.ok(overlay.isDestroyed());
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, electron: process.versions.electron,
    virtualTracks: tracks, confirmations, preflight, syntheticSelection: selected, screenCaptured: false,
    hiddenCaptionPixels: size }));
}

if (process.versions.electron) {
  const electron = requireDesktop('electron');
  const fail = error => { console.error(error); electron.app.exit(1); };
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  setTimeout(() => fail(Error('Electron media check timed out')), 30000);
  electron.app.on('window-all-closed', () => {});
  run(electron).then(() => electron.app.exit(0), fail);
} else {
  await launch();
}
