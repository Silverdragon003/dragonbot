import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { secureMedia } from '../../apps/desktop/media.mjs';
import { callMediaConsent } from '../../apps/desktop/call-consent.mjs';
import { createCaptions } from '../../apps/desktop/captions.mjs';

const origin = 'http://127.0.0.1:54681';
const flush = () => new Promise(resolve => setImmediate(resolve));

// No Electron dependency, desktop capture, or system device access.
function fixture(t, flags = {}) {
  const windows = [], prompts = [], saves = [], status = {}, permitted = new Set(['camera', 'microphone', 'screen']);
  const displays = [
    { id: 1, workArea: { x: 0, y: 0, width: 1024, height: 720 } },
    { id: 2, workArea: { x: -640, y: 20, width: 640, height: 480 } }
  ];
  const screen = Object.assign(new EventEmitter(), {
    cursor: { x: 501, y: 600 },
    getAllDisplays: () => displays, getDisplayMatching: rect => displays[Number(rect.x < 0)],
    getDisplayNearestPoint: point => displays[Number(point.x < 0)], getCursorScreenPoint: () => screen.cursor
  });
  class Window extends EventEmitter {
    constructor(options = {}) {
      super();
      this.id = windows.push(this);
      this.options = options;
      this.bounds = { x: 20, y: 20, width: 130, height: 160 };
      this.messages = [];
      this.webContents = Object.assign(new EventEmitter(), {
        ipc: new EventEmitter(), mainFrame: { url: origin + '/#invite' }, isDestroyed: () => !!this.destroyed,
        getURL: () => this.webContents.mainFrame.url, send: (key, data) => this.messages.push({ key, data }),
        setWindowOpenHandler: fn => { this.open = fn; },
        session: {
          setPermissionCheckHandler(fn) { this.check = fn; },
          setPermissionRequestHandler(fn) { this.request = fn; },
          setDisplayMediaRequestHandler(fn) { this.display = fn; }
        }
      });
    }
    packet(name, data, from = {}) {
      this.webContents.ipc.emit('dragon:' + name,
        { sender: this.webContents, senderFrame: this.webContents.mainFrame, ...from }, data);
    }
    getMediaSourceId() { return 'window:' + this.id + ':0'; }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setIgnoreMouseEvents(locked) { this.locked = locked; }
    removeMenu() {}
    async loadFile(path) { this.webContents.mainFrame.url = pathToFileURL(path).href; }
    show() { this.active = true; this.visible = true; }
    showInactive() { this.visible = true; }
    isVisible() { return !!this.visible; }
    hide() { this.visible = false; }
    isDestroyed() { return !!this.destroyed; }
    destroy() {
      assert.equal(this.isDestroyed(), false);
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const sources = [
    { id: 'window:1:0', name: 'call window' }, { id: 'window:2:0', name: 'picker' },
    { id: 'window:11:0', name: '<test>', thumbnail: { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,QQ==' } },
    { id: 'screen:0:0', name: '屏幕' }, { id: 'web-contents:1', name: 'unknown' }
  ];
  const electron = {
    BrowserWindow: Window, screen,
    systemPreferences: { getMediaAccessStatus: kind => status[kind] ?? 'granted' },
    dialog: { async showMessageBox(_win, options) { prompts.push(options); return { response: 1 }; } },
    desktopCapturer: { async getSources() { return sources; } },
    Menu: { buildFromTemplate(items) {
      return electron.popup = { items, popup(args) { this.closePopup = args.callback; } };
    } }
  };
  const owner = new Window(), wc = owner.webContents, session = wc.session;
  const media = { electron, window: owner, origin, allow: name => permitted.has(name), ...flags };
  const dispose = secureMedia(media);
  t.after(dispose);
  const details = { isMainFrame: true, securityOrigin: origin + '/', requestingUrl: wc.getURL() };
  const request = (type = 'audio', permission = 'media', extra = {}, sender = wc) =>
    new Promise(resolve => session.request(sender, permission, resolve, { ...details, mediaTypes: [type], ...extra }));
  const check = (type, extra = {}) => session.check(wc, 'media', origin, { ...details, mediaType: type, ...extra });
  const display = (extra = {}) => new Promise(resolve => session.display({
    frame: wc.mainFrame, securityOrigin: origin, audioRequested: false, videoRequested: true, userGesture: true, ...extra
  }, resolve));
  const captions = (options, hidden) => {
    const result = createCaptions({ electron, owner, options, hidden, save: async patch => saves.push(patch) });
    t.after(result.close);
    return result;
  };
  return { windows, prompts, saves, status, permitted, displays, electron, owner, wc, session, screen, media,
    dispose, details, request, check, display, captions, click: () => owner.packet('share-click') };
}

function assertIsolated(win) {
  const prefs = win.options.webPreferences;
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.webviewTag, false);
  assert.doesNotMatch(prefs.partition, /^persist:/);
  assert.equal(win.open().action, 'deny');
  assert.equal(win.webContents.session.check(), false);
  const html = readFileSync(new URL(win.webContents.getURL()), 'utf8');
  assert.match(html, /Content-Security-Policy.*default-src 'none'/);
  assert.doesNotMatch(html, /<script|https?:\/\//i);
  assert.doesNotMatch(readFileSync(prefs.preload, 'utf8'), /exposeInMainWorld|innerHTML/);
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    let blocked = false;
    win.webContents.emit(name, { preventDefault: () => { blocked = true; } });
    assert.equal(blocked, true);
  }
}

test('call permissions are private, per device, and denied to siblings, subframes and non-call documents', async t => {
  const { wc, media, session, request, check, prompts, status, permitted, dispose } = fixture(t);
  assert.throws(() => secureMedia({ ...media, electron: { session: { defaultSession: session } } }), /private/);
  session.isPersistent = () => true;
  assert.throws(() => secureMedia(media), /private/);
  delete session.isPersistent;
  assert.equal(check('audio'), false);
  for (const bad of [{ isMainFrame: false }, { requestingUrl: origin + '/manage' },
    { securityOrigin: 'https://example.invalid' }, { embeddingOrigin: 'https://example.invalid' },
    { mediaTypes: [] }, { mediaTypes: ['audio', 'video'] }, { mediaTypes: ['unknown'] }]) {
    assert.equal(await request('audio', 'media', bad), false);
  }
  assert.equal(await request('audio', 'media', {}, {}), false);
  assert.equal(await request('audio', 'notifications'), false);
  wc.mainFrame.url = 'http://127.0.0.1:5173/';
  assert.equal(await request(), false);
  wc.mainFrame.url = origin + '/';
  assert.equal(prompts.length, 0);
  assert.equal(await request(), true);
  assert.equal(check('audio'), true);
  assert.equal(check('audio', { isMainFrame: false }), false);
  assert.equal(check('video'), false);
  assert.equal(await request(), true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].defaultId, prompts[0].cancelId);
  assert.equal(await request('video'), true);
  assert.equal(prompts.length, 2);
  status.camera = 'restricted';
  permitted.delete('microphone');
  assert.equal(check('video'), false);
  assert.equal(await request('video'), false);
  assert.equal(await request(), false);
  dispose();
  assert.equal(await request(), false);
  assert.equal(wc.ipc.listenerCount('dragon:share-click'), 0);
});

test('explicit voice wake only waives the local microphone dialog, never OS consent or camera consent', async t => {
  const { status, request, electron, prompts, permitted } = fixture(t, { wake: true });
  status.microphone = 'denied';
  assert.equal(await request(), false);
  status.microphone = 'not-determined';
  electron.systemPreferences.askForMediaAccess = async () => false;
  assert.equal(await request(), false);
  electron.systemPreferences.askForMediaAccess = async () => true;
  assert.equal(await request(), true);
  assert.equal(prompts.length, 0);
  assert.equal(await request('video'), true);
  assert.equal(prompts.length, 1);
  permitted.delete('microphone');
  assert.equal(await request(), false);
  for (const flags of [{ hidden: true }, { origin: 'https://example.invalid' }]) {
    const quiet = fixture(t, { ...flags, wake: true });
    assert.equal(await quiet.request(), false);
    quiet.click();
    assert.equal(await quiet.display(), null);
    assert.equal(quiet.windows.length, 1);
  }
});

test('only the two call preloads report trusted capture clicks, and pets always answer audio-only', () => {
  const script = readFileSync(new URL('../../apps/desktop/stage.js', import.meta.url), 'utf8');
  for (const role of ['call', 'pet', 'studio', 'idle']) {
    const events = new EventEmitter(), sent = [];
    let icon = '#phone';
    const document = { body: { dataset: { mode: 'ready', device: 'desktop' } }, visibilityState: 'visible',
      getElementById: id => id === 'startIcon' ? { getAttribute: () => icon } : null,
      addEventListener: events.on.bind(events) };
    let changed;
    runInNewContext(script, {
      process: { isMainFrame: true, argv: ['--db-role=' + role] }, document,
      addEventListener: events.on.bind(events),
      require: () => ({ contextBridge: { exposeInMainWorld() {} },
        ipcRenderer: { on() {}, send: (...args) => sent.push(args) } }),
      MutationObserver: class { constructor(fn) { changed = fn; } observe() {} }
    });
    events.emit('DOMContentLoaded');
    function click(id, { isTrusted = true, disabled = false, open = true, hidden = false, pressed = false } = {}) {
      const button = { id, disabled, getAttribute: () => String(pressed), closest: query => query === '[hidden]' ? hidden : { open } };
      events.emit('click', { isTrusted, target: { closest: query => query === 'button' ? button : null } });
    }
    for (const id of ['callMic', 'callCamera', 'mute', 'camera', 'hangup']) click(id);
    click('start', { isTrusted: false }); click('start', { disabled: true });
    click('listMics', { open: false }); click('listMics', { hidden: true });
    document.visibilityState = 'hidden'; click('start');
    document.visibilityState = 'visible';
    document.body.dataset.mode = 'active'; click('listMics');
    click('camera',{isTrusted:false}); click('camera',{pressed:true});
    click('camera',{hidden:true}); click('camera',{disabled:true});
    document.body.dataset.device = 'mobile'; click('camera'); document.body.dataset.device = 'desktop';
    assert.deepEqual(sent, []);
    document.body.dataset.mode = 'ready';
    click('start'); click('listMics');
    icon = '#cam'; click('start');
    document.body.dataset.mode = 'active'; click('camera');
    document.visibilityState = 'hidden'; events.emit('visibilitychange');
    document.body.dataset.mode = 'ended'; changed?.();
    assert.deepEqual(sent, ['call','pet'].includes(role) ?
      ['answer', 'list', role === 'call' ? 'answer-video' : 'answer', 'camera', 'hidden', 'ended']
        .map(action => ['dragon:capture', action]) : []);
  }
});

test('remembered audio works across ordinary and pet calls only after a fresh, same-frame click', async t => {
  let remembered = false, writes = 0, now = 100;
  t.mock.method(performance, 'now', () => now);
  const flags = { consent: { remembered: kind => kind === 'microphone' && remembered, remember() { remembered = true; writes++; } } };
  const first = fixture(t, flags);
  first.electron.dialog.showMessageBox = async (_win, options) => { first.prompts.push(options); return { response: 2 }; };
  assert.equal(await first.request(), false);
  first.owner.packet('capture', 'list');
  assert.equal(await first.request(), true);
  assert.deepEqual(first.prompts[0].buttons, ['取消', '仅允许本次', '允许并记住']);
  assert.match(first.prompts[0].message, /列出设备/);
  assert.match(first.prompts[0].detail, /所有伙伴.*普通通话.*桌宠通话.*麦克风.*取消授权/);
  assert.equal(first.prompts[0].defaultId, 0);
  assert.equal(writes, 1);
  assert.equal(await first.request(), false);
  first.owner.packet('capture', 'answer');
  assert.equal(await first.request(), true);
  first.dispose();
  assert.equal(first.wc.ipc.listenerCount('dragon:capture'), 0);
  first.owner.destroy();

  const next = fixture(t, { ...flags, pet: true });
  const signal = (name = 'answer', from) => next.owner.packet('capture', name, from);
  assert.equal(next.check('audio'), false);
  for (const click of [
    () => signal('other'), () => signal('answer', { sender: {} }),
    () => signal('list', { senderFrame: { ...next.wc.mainFrame } }),
    () => { signal(); now += 2500; }, () => { signal(); signal('hidden'); },
    () => { signal(); next.wc.emit('did-start-navigation', { isMainFrame: true }); }
  ]) {
    click(); assert.equal(await next.request(), false);
  }
  signal(); next.status.microphone = 'denied';
  assert.equal(await next.request(), false);
  next.status.microphone = 'granted';
  assert.equal(await next.request(), false);
  for (const action of ['list', 'answer', 'answer']) {
    signal(action);
    assert.equal(await next.request(), true);
    assert.equal(await next.request(), false);
  }
  assert.equal(next.prompts.length, 0);
  assert.equal(await next.request('video'), false);
  signal('camera');
  assert.equal(await next.request('video'), true);
  assert.deepEqual(next.prompts[0].buttons, ['取消', '仅允许本次', '允许并记住']);
  assert.equal(await next.display(), null);
  assert.equal(writes, 1);
});

test('existing microphone and new camera choices survive restart, remain per-profile and revoke independently', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dragonbot-permission-'));
  const other = mkdtempSync(join(tmpdir(), 'dragonbot-permission-'));
  t.after(() => { for (const path of [dir,other]) rmSync(path, { recursive: true, force: true }); });
  const read = () => callMediaConsent(dir, {warn: () => assert.fail('permission write')});
  writeFileSync(join(dir, 'call-microphone-v1'), 'allow-ordinary-call-microphone\n');
  const pet = fixture(t, { pet: true, consent: read() });
  pet.owner.packet('capture', 'answer');
  assert.equal(await pet.request(), true);
  assert.equal(pet.prompts.length, 0);
  assert.equal(await pet.request('video'), false);
  pet.electron.dialog.showMessageBox = async (_window,opts) => {
    assert.match(opts.detail,/普通通话.*桌宠通话.*摄像头/);
    return {response:2};
  };
  pet.owner.packet('capture','camera');
  assert.equal(await pet.request('video'),true);
  pet.dispose();
  assert.equal(read().remembered('camera'),true);
  assert.equal(read().remembered('microphone'),true);
  for (const device of ['camera','microphone']) assert.equal(callMediaConsent(other).remembered(device),false);
  const call = fixture(t, {consent:read()});
  call.owner.packet('capture','answer-video');
  assert.equal(await call.request(),true);
  assert.equal(await call.request('video'),true);
  assert.equal(await call.request('video'),false);
  assert.equal(call.prompts.length,0);
  read().forget('camera');
  assert.equal(call.check('video'),true,'does not interrupt a current grant');
  assert.equal(read().remembered('camera'),false);
  assert.equal(read().remembered('microphone'),true);
  const next = fixture(t, { pet:true, consent: read() });
  next.owner.packet('capture','answer');
  assert.equal(await next.request(),true);
  next.owner.packet('capture','camera');
  assert.equal(await next.request('video'),true);
  assert.equal(next.prompts.length,1);
  assert.equal(read().remembered('camera'),false,'only this call');
  read().remember('camera');
  read().forget('microphone');
  assert.equal(read().remembered('camera'),true);
  assert.equal(read().remembered('microphone'),false);
  assert.throws(()=>read().forget('screen'));
  assert.throws(()=>read().remember('../microphone'));
  writeFileSync(join(dir,'call-camera-v1'),'invalid');
  assert.equal(read().remembered('camera'),false);
  let warnings=0;
  callMediaConsent(dir,{warn:()=>warnings++}).remember('camera');
  assert.equal(warnings,1);
  assert.equal(readFileSync(join(dir,'call-camera-v1'),'utf8'),'invalid');
});

test('video answer intent expires, is consumed once and never carries over to voice pickup or wake', async t => {
  let now=10;
  t.mock.method(performance, 'now', () => now);
  const consent = {remembered:()=>true, remember:()=>assert.fail('unexpected write')};
  for (const reason of ['voice','hidden','ended','ready','navigated','replaced','share','timeout','success']) {
    const f=fixture(t,{consent});
    f.owner.packet('capture',reason==='voice'?'answer':'answer-video');
    assert.equal(await f.request(),true);
    now+=reason==='timeout'?61000:12000;
    if(['hidden','ended','ready'].includes(reason))f.owner.packet('capture',reason);
    if(reason==='navigated')f.wc.emit('did-start-navigation',{isMainFrame:true});
    if(reason==='replaced')f.wc.mainFrame={...f.wc.mainFrame};
    if(reason==='share')f.click();
    assert.equal(await f.request('video'), reason==='success',reason);
    assert.equal(await f.request('video'),false);
    assert.equal(f.prompts.length,0);
  }
  for(const wake of [true,false]){
    const f=fixture(t,{consent,pet:true,wake});
    f.owner.packet('capture','answer-video');
    assert.equal(await f.request(),wake);
    assert.equal(await f.request('video'),false);
    f.owner.packet('capture','camera',{senderFrame:{...f.wc.mainFrame}});
    assert.equal(await f.request('video'),false);
    f.owner.packet('capture','camera'); now+=3000;
    assert.equal(await f.request('video'),false);
    f.owner.packet('capture','camera');
    assert.equal(await f.request('video'),true);
    assert.equal(await f.request('video'),false);
    assert.equal(await f.display(),null);
  }
});

test('saving camera access requires both a live window and a device grant, including on a wake call',async t=>{
  for(const reason of ['cancel','temporary','closed','hidden','ended','blocked','denied','saved']){
    const writes=[];
    const f=fixture(t,{pet:true,wake:true,consent:{remembered:()=>false,remember:k=>writes.push(k)}});
    const wait=Promise.withResolvers();
    f.electron.dialog.showMessageBox=()=>wait.promise;
    f.owner.packet('capture','camera');
    const video=f.request('video');
    if(reason==='closed')f.owner.destroy();
    if(['hidden','ended'].includes(reason))f.owner.packet('capture',reason);
    if(reason==='blocked')f.status.camera='denied';
    if(reason==='denied'){
      f.status.camera='not-determined';
      f.electron.systemPreferences.askForMediaAccess=async()=>false;
    }
    wait.resolve({response:reason==='cancel'?0:reason==='temporary'?1:2});
    assert.equal(await video,['temporary','saved'].includes(reason),reason);
    assert.deepEqual(writes,reason==='saved'?['camera']:[],reason);
  }
});

test('only a confirmed OS grant on the original live call can save the microphone choice', async t => {
  for (const reason of ['closed', 'ended', 'hidden', 'replaced', 'navigated', 'revoked', 'paused', 'refused', 'allowed']) {
    let writes = 0;
    const f = fixture(t, { consent: { remembered: () => false, remember() { writes++; } } });
    const os = Promise.withResolvers();
    f.status.microphone = 'not-determined';
    f.electron.systemPreferences.askForMediaAccess = () => os.promise;
    f.electron.dialog.showMessageBox = async () => ({ response: 2 });
    f.owner.packet('capture', 'answer');
    const permission = f.request();
    await flush();
    assert.equal(writes, 0);
    if (reason === 'closed') f.owner.destroy();
    if (reason === 'ended' || reason === 'hidden') f.owner.packet('capture', reason);
    if (reason === 'replaced') f.wc.mainFrame = { ...f.wc.mainFrame };
    if (reason === 'navigated') f.wc.emit('did-start-navigation', { isMainFrame: true });
    if (reason === 'revoked') f.status.microphone = 'restricted';
    if (reason === 'paused') f.permitted.clear();
    os.resolve(reason !== 'refused');
    assert.equal(await permission, reason === 'allowed');
    assert.equal(writes, Number(reason === 'allowed'));
  }
});

test('a saved choice never overrides an OS prompt or silently grants unknown OS access', async t => {
  let asks = 0, writes = 0;
  const f = fixture(t, { consent: { remembered: () => true, remember() { writes++; } } });
  f.status.microphone = 'not-determined';
  f.electron.systemPreferences.askForMediaAccess = async () => { asks++; return false; };
  f.owner.packet('capture', 'answer');
  assert.equal(await f.request(), false);
  assert.equal(asks, 1);
  assert.equal(f.prompts.length, 0);
  delete f.electron.systemPreferences;
  f.owner.packet('capture', 'answer');
  assert.equal(await f.request(), true);
  assert.deepEqual(f.prompts[0].buttons, ['取消', '仅允许本次']);
  assert.equal(writes, 0);
});

test('a declined or temporary microphone choice never persists, including storage failure and voice wake', async t => {
  let writes = 0;
  const consent = { remembered() { throw Error('unreadable'); },
    remember() { writes++; throw Error('unwritable'); } };
  for (const response of [0, 1, 2]) {
    const f = fixture(t, { consent });
    let prompts = 0;
    f.electron.dialog.showMessageBox = async () => { prompts++; return { response }; };
    for (const action of ['list', 'answer']) {
      f.owner.packet('capture', action);
      assert.equal(await f.request(), response !== 0);
    }
    assert.equal(prompts, response === 0 ? 2 : 1);
    assert.equal(writes, Number(response === 2));
  }
  const wake = fixture(t, { wake: true, consent });
  assert.equal(await wake.request(), true);
  assert.equal(wake.prompts.length, 0);
  assert.equal(writes, 1);
});

test('a delayed dialog cannot grant a closed, changed or navigated call', async t => {
  for (const reason of ['navigation', 'close', 'replacement', 'disallowed', 'declined', 'rejected']) {
    const { owner, wc, request, electron, permitted, check } = fixture(t);
    const signal = Promise.withResolvers();
    electron.dialog.showMessageBox = () => signal.promise;
    const permission = request();
    assert.equal(await request('video'), false);
    if (reason === 'navigation') wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    if (reason === 'close') owner.destroy();
    if (reason === 'replacement') wc.mainFrame = { ...wc.mainFrame };
    if (reason === 'disallowed') permitted.clear();
    if (reason === 'rejected') signal.reject(Error('unavailable'));
    else signal.resolve({ response: reason === 'declined' ? 0 : 1 });
    assert.equal(await permission, false);
    assert.equal(check('audio'), false);
  }
});

test('only a trusted share click and explicit picker selection grant one exact video source', async t => {
  const { windows, owner, request, click, display, wc } = fixture(t);
  assert.equal(await request('video', 'display-capture'), false);
  assert.equal(await display(), null);
  owner.packet('share-click', undefined, { senderFrame: { ...wc.mainFrame } });
  assert.equal(await display(), null);
  click();
  assert.equal(await request('audio', 'display-capture'), false);
  const choice = request('video', 'display-capture');
  await flush();
  const picker = windows.at(-1);
  assertIsolated(picker);
  assert.equal(picker.visible, true);
  assert.ok(picker.options.width > owner.bounds.width && picker.options.height > owner.bounds.height);
  const list = picker.messages.at(-1).data;
  assert.deepEqual(list.map(row => row.title), ['<test>', '屏幕']);
  assert.ok(list.every(row => !row.id));
  assert.equal(await request('video', 'display-capture'), false);
  picker.packet('picker', 1, { sender: wc });
  picker.packet('picker', 1, { senderFrame: wc.mainFrame });
  picker.packet('picker', -1);
  picker.packet('picker', '0');
  assert.equal(picker.isDestroyed(), false);
  picker.packet('picker', 0);
  assert.equal(await choice, true);
  assert.equal(picker.isDestroyed(), true);
  assert.deepEqual(await display(), { video: { id: 'window:11:0', name: '<test>' } });
  assert.equal(await display(), null);
  assert.equal(windows.length, 2);
});

test('no system audio, invalid gesture or stale frame can trigger capture', async t => {
  const { owner, click, windows, display, status, permitted } = fixture(t);
  for (const wrong of [{ securityOrigin: 'https://example.invalid' }, { audioRequested: true },
    { userGesture: false }, { videoRequested: false }, { frame: null }, { frame: {} }]) {
    click();
    assert.equal(await display(wrong), null);
  }
  status.screen = 'restricted';
  click();
  assert.equal(await display(), null);
  assert.deepEqual(windows, [owner]);
  status.screen = 'granted';
  click();
  const pending = display();
  await flush();
  permitted.delete('screen');
  windows.at(-1).packet('picker', 1);
  assert.equal(await pending, null);
});

test('picker cancel, close, renderer loss and pending enumeration are race-safe', async t => {
  for (const reason of ['cancel', 'closed', 'crash', 'navigate', 'owner', 'dispose', 'sourceError']) {
    const { windows, click, display, owner, electron, dispose } = fixture(t);
    const signal = Promise.withResolvers();
    electron.desktopCapturer.getSources = () => signal.promise;
    click();
    const result = display();
    await flush();
    const picker = windows.at(-1);
    if (reason === 'cancel') picker.packet('picker', null);
    if (reason === 'closed') picker.destroy();
    if (reason === 'crash') picker.webContents.emit('render-process-gone');
    if (reason === 'navigate') owner.webContents.emit('did-start-navigation', { isMainFrame: true });
    if (reason === 'owner') owner.destroy();
    if (reason === 'dispose') dispose();
    if (reason === 'sourceError') signal.reject(Error('no screen'));
    assert.equal(await result, null);
    assert.equal(picker.isDestroyed(), true);
    signal.resolve([{ id: 'screen:1:0', name: 'late' }]);
    await flush();
    assert.equal(picker.messages.length, 0);
  }
});

function measure(window, width = 300, height = 48, generation = window.messages.at(-1).data.generation) {
  window.packet('caption', { type: 'measured', generation, width, height });
}

test('caption window lazily shows the newest lines without stealing focus, ignores stale measurements and stops with its owner', async t => {
  const { captions, windows, owner, screen, saves } = fixture(t);
  const c = captions({ captionLines: 20, captionShade: 3, captionWidth: 7, captionSize: '42' });
  c.update({ visible: false, text: 'ignored' });
  c.update({ visible: true });
  assert.equal(windows.length, 1);
  c.update({ text: '旧的\n你好呀\n现在看见了吗？' });
  await flush();
  const w = windows.at(-1);
  assertIsolated(w);
  assert.equal(w.options.focusable, false);
  assert.equal(w.options.skipTaskbar, true);
  assert.equal(w.options.transparent, true);
  const first = w.messages.at(-1).data;
  assert.equal(first.text, '你好呀\n现在看见了吗？');
  assert.equal(first.size, 22);
  assert.equal(first.shade, 70);
  assert.equal(first.fixed, false);
  c.update({ text: '嗯！' });
  measure(w, 99, 48, first.generation);
  assert.equal(w.isVisible(), false);
  measure(w, 110);
  assert.deepEqual(w.bounds, { x: 457, y: 591, width: 110, height: 48 });
  assert.equal(w.visible, true);
  assert.equal(w.active, undefined);
  c.update({ locked: true });
  assert.equal(w.locked, true);
  w.packet('caption', { type: 'wheel', step: 1 });
  c.update({ locked: false });
  assert.equal(w.locked, false);
  w.packet('caption', { type: 'wheel', step: 1 }, { sender: owner.webContents });
  assert.equal(saves.length, 0);
  const last = w.messages.at(-1).data;
  c.update({ visible: false });
  measure(w, 520, 36, last.generation);
  assert.equal(w.visible, false);
  assert.equal(w.messages.at(-1).data.type, 'clear');
  owner.destroy();
  assert.equal(w.isDestroyed(), true);
  assert.equal(screen.listenerCount('display-removed'), 0);
  c.update({ text: 'late' });
  assert.equal(windows.length, 2);
});

test('WPF caption anchors stay on the same edge and keep the Windows device name on a local drag', async t => {
  const { captions, windows, screen, displays, saves } = fixture(t);
  displays.pop();
  const captionScreen = '\\\\.\\DISPLAY1';
  const c = captions({ captionScreen, captionX: 1, captionY: 0, captionWidth: 320 });
  c.update({ text: '旧版位置' });
  await flush();
  const w = windows.at(-1);
  measure(w);
  assert.deepEqual(w.bounds, { x: 704, y: 0, width: 320, height: 48 });
  assert.equal(saves.length, 0);
  screen.cursor = { x: 720, y: 18 };
  w.packet('caption', { type: 'start', side: 'move' });
  screen.cursor = { x: 1, y: 719 };
  w.packet('caption', { type: 'end' });
  assert.deepEqual(saves, [{ captionScreen, captionX: 0, captionY: 1 }]);
  measure(w);
  assert.deepEqual(w.bounds, { x: 0, y: 672, width: 320, height: 48 });
});

test('WPF display names use an exact label or the pet monitor, then an explicit cross-screen move wins', async t => {
  const { captions, windows, owner, screen, displays, saves } = fixture(t);
  displays[0].label = '\\\\.\\DISPLAY8';
  owner.bounds.x = -500;
  const c = captions({ captionScreen: '\\\\.\\display8', captionX: 0, captionY: 1 });
  c.update({ text: '按旧屏幕名称定位' });
  await flush();
  const w = windows.at(-1);
  measure(w);
  assert.deepEqual(w.bounds, { x: 0, y: 672, width: 300, height: 48 });
  c.update({ options: { captionScreen: '\\\\.\\DISPLAY1', captionX: 1, captionY: 0.5 } });
  measure(w);
  assert.deepEqual(w.bounds, { x: -300, y: 236, width: 300, height: 48 });
  owner.bounds.x = 100;
  c.update({ text: '拖动桌宠后字幕仍留在原屏' });
  measure(w);
  assert.deepEqual(w.bounds, { x: -300, y: 236, width: 300, height: 48 });
  assert.equal(saves.length, 0);
  screen.cursor = { x: -291, y: 247 };
  w.packet('caption', { type: 'start', side: 'move' });
  screen.cursor = { x: 5, y: 6 };
  w.packet('caption', { type: 'end' });
  assert.deepEqual(saves, [{ captionScreen: displays[0].label, captionX: 0, captionY: 0 }]);
  measure(w);
  assert.deepEqual(w.bounds, { x: 0, y: 0, width: 300, height: 48 });
});

test('dragging across monitors keeps edge anchors and fixed width, even when new speech arrives during a drag', async t => {
  const { captions, windows, screen, displays, saves } = fixture(t);
  const c = captions();
  c.update({ text: '来试一下。' });
  await flush();
  const w = windows.at(-1);
  measure(w);
  const drag = (side, x, y, text) => {
    const previous = w.bounds;
    screen.cursor = { x: previous.x + 10, y: previous.y + 10 };
    w.packet('caption', { type: 'start', side });
    screen.cursor = { x, y };
    w.packet('caption', { type: 'move' });
    if (text) c.update({ text });
    w.packet('caption', { type: 'end' });
  };
  drag('move', -636, 497, '新的字幕');
  assert.deepEqual(saves[0], { captionScreen: '2', captionX: 0, captionY: 1 });
  assert.equal(w.messages.at(-1).data.text, '新的字幕');
  measure(w, 310, 80);
  assert.deepEqual(w.bounds, { x: -640, y: 420, width: 310, height: 80 });
  drag('right', -500, 440);
  measure(w);
  assert.equal(w.bounds.width, 440);
  assert.equal(w.bounds.x, -640);
  const right = w.bounds.x + w.bounds.width;
  drag('left', -578, 400);
  measure(w);
  assert.equal(w.bounds.width, 388);
  assert.equal(w.bounds.x + w.bounds.width, right);
  c.update({ text: '短' });
  measure(w, 84);
  assert.equal(w.bounds.width, 388);
  assert.equal(w.bounds.x + w.bounds.width, right);
  assert.ok(saves.every(patch => Object.keys(patch).every(k => /^caption(Width|Screen|X|Y)$/.test(k))));
  displays.pop();
  screen.emit('display-removed');
  measure(w);
  assert.equal(w.bounds.x, (1024 - 388) / 2);
  c.menu().find(item => item.label === '恢复自动宽度').click();
  measure(w, 96);
  assert.equal(w.bounds.width, 96);
  assert.deepEqual(saves.at(-1), { captionWidth: null });
});

test('caption menus and Shift-wheel are per companion, bounded and never save subtitle contents', async t => {
  const one = fixture(t), two = fixture(t);
  const c = one.captions({ captionSize: 41, captionShade: 25, captionWidth: 500 });
  const other = two.captions({}, true);
  c.update({ text: '临时字幕内容' });
  other.update({ text: '另一个窗口' });
  await flush();
  const w = one.windows.at(-1);
  measure(w);
  measure(two.windows.at(-1));
  assert.equal(two.windows.at(-1).isVisible(), false);
  w.packet('caption', { type: 'wheel', step: 1 });
  w.packet('caption', { type: 'wheel', step: -1, shade: true });
  assert.deepEqual(one.saves, [{ captionSize: 42 }, { captionShade: 20 }]);
  w.packet('caption', { type: 'menu' });
  const { popup } = one.electron;
  assert.equal(popup.items[0].submenu.length, 8);
  popup.items[0].submenu.at(-1).click();
  popup.closePopup();
  assert.equal(w.messages.at(-1).data.lines, 8);
  assert.equal(other.menu()[0].submenu[1].checked, true);
  assert.deepEqual(two.saves, []);
  c.menu().find(item => item.label === '恢复字幕默认设置').click();
  assert.deepEqual(one.saves.at(-1), { captionScreen: null, captionX: null, captionY: null,
    captionWidth: null, captionLines: 2, captionSize: 22, captionShade: 70, captionAutoHide: true });
  assert.ok(!JSON.stringify(one.saves).includes('临时字幕内容'));
});

test('auto-hide resets after a new line, can be disabled mid-fade and leaves no hidden caption to revive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { captions, windows } = fixture(t);
  const c = captions();
  c.update({ text: '一' });
  await flush();
  const w = windows.at(-1);
  measure(w);
  t.mock.timers.tick(5000);
  assert.equal(w.visible, true);
  c.update({ visible: true, options: { captionSize: 22, opacity: 80 } });
  t.mock.timers.tick(100);
  assert.equal(w.messages.at(-1).data.type, 'fade');
  c.menu().find(item => item.label === '字幕自动隐藏').click({ checked: false });
  t.mock.timers.tick(20000);
  assert.equal(w.visible, true);
  c.update({ text: '二', options: { captionAutoHide: true } });
  t.mock.timers.tick(5000);
  c.update({ text: '三'.repeat(120) });
  t.mock.timers.tick(12000);
  assert.equal(w.messages.at(-1).data.type, 'fade');
  t.mock.timers.tick(380);
  assert.equal(w.visible, false);
  c.update({ options: { captionAutoHide: false } });
  assert.equal(w.visible, false);
});
