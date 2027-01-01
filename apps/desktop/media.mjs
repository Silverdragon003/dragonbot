import { fileURLToPath } from 'node:url';

const deny = (_sender, _permission, done) => done(false);
const denyDisplay = (_request, done) => done(null);
const prevent = event => event.preventDefault();

// These documents have no page scripts. Their isolated preloads only handle
// DOM and communicate with their own WebContents, never a global IPC channel.
export function localPanel(electron, name, options) {
  if (name !== 'picker' && name !== 'caption') throw Error('Unknown panel');
  const page = new URL('./' + name + '.html', import.meta.url);
  const win = new electron.BrowserWindow({
    ...options, show: false, autoHideMenuBar: true, fullscreenable: false,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      devTools: false, partition: 'dragonbot-local-panels',
      preload: fileURLToPath(new URL('./' + name + '.js', import.meta.url))
    }
  });
  const wc = win.webContents;
  wc.session.setPermissionCheckHandler(() => false);
  wc.session.setPermissionRequestHandler(deny);
  wc.session.setDisplayMediaRequestHandler(denyDisplay);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    wc.on(event, prevent);
  }
  win.removeMenu();
  const current = () => !win.isDestroyed() && !wc.isDestroyed() && wc.getURL() === page.href;
  return {
    win,
    onMessage(handle) {
      wc.ipc.on('dragon:' + name, (event, payload) => {
        if (current() && event.sender === wc && event.senderFrame === wc.mainFrame &&
            event.senderFrame?.url === page.href) handle(payload);
      });
    },
    send(payload) {
      if (current()) wc.send('dragon:' + name, payload);
    },
    async load() {
      await win.loadFile(fileURLToPath(page));
      if (!current()) throw Error('Panel unavailable');
    }
  };
}

function picker(electron, owner, signal, selected) {
  const area = electron.screen.getDisplayMatching(owner.getBounds()).workArea;
  const width = Math.min(820, area.width), height = Math.min(620, area.height);
  const panel = localPanel(electron, 'picker', {
    title: '选择要共享的画面 · DragonBot', backgroundColor: '#f8f8fd',
    alwaysOnTop: true, minimizable: false, width, height,
    minWidth: Math.min(width, 360), minHeight: Math.min(height, 310),
    x: area.x + Math.floor((area.width - width) / 2),
    y: area.y + Math.floor((area.height - height) / 2)
  });
  const { win } = panel;
  let choices = [], settled = false;
  function cancel() { finish(null); }
  function finish(choice) {
    if (settled) return;
    settled = true;
    signal.removeEventListener('abort', cancel);
    choices = [];
    if (!win.isDestroyed()) win.destroy();
    selected(choice);
  }
  signal.addEventListener('abort', cancel, { once: true });
  win.once('closed', cancel);
  win.webContents.once('render-process-gone', cancel);
  panel.onMessage(index => {
    if (index === null) cancel();
    else if (Number.isInteger(index) && index >= 0 && index < choices.length) finish(choices[index]);
  });
  panel.load().then(async () => {
    if (settled) return;
    win.show();
    const omitted = new Set([owner.getMediaSourceId(), win.getMediaSourceId()]);
    const list = await electron.desktopCapturer.getSources({
      types: ['window', 'screen'], thumbnailSize: { width: 320, height: 180 }
    });
    if (settled) return;
    const rows = [];
    for (const { id, name, thumbnail } of list) {
      if (typeof id !== 'string' || !/^(screen|window):/.test(id) || omitted.has(id)) continue;
      const screen = id.startsWith('screen:');
      const title = String(name || (screen ? '屏幕' : '窗口')).slice(0, 240);
      choices.push({ id, name: title });
      rows.push({ title, screen, image: thumbnail?.isEmpty() === false ? thumbnail.toDataURL() : '' });
    }
    panel.send(rows);
  }).catch(cancel);
}

function status(electron, kind) {
  if (typeof electron.systemPreferences?.getMediaAccessStatus !== 'function') return 'unknown';
  return electron.systemPreferences.getMediaAccessStatus(kind);
}

function matches(value, origin, page = false) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.origin === origin && !url.username && !url.password &&
      !url.search && url.pathname === '/' && (page || !url.hash);
  } catch { return false; }
}

// One fresh, non-persistent session per call. Deliberately leave deny handlers
// behind on disposal: Electron's default is not a safe revocation mechanism.
export function secureMedia({ electron, window, origin, allow, wake = false, hidden = false }) {
  const wc = window.webContents, session = wc.session;
  if (session === electron.session?.defaultSession || session.isPersistent?.()) {
    throw Error('Calls require a private session');
  }
  const local = /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && matches(origin, origin);
  const granted = new Set();
  let closed = false, pending, clickUntil = 0, selection;

  function current(frame) {
    return !closed && !hidden && local && !!frame && !window.isDestroyed() && !wc.isDestroyed() &&
      wc.mainFrame === frame && !frame.detached && matches(frame.url, origin, true) &&
      matches(wc.getURL(), origin, true);
  }
  function trusted(sender, details) {
    return sender === wc && details?.isMainFrame === true && current(wc.mainFrame) &&
      matches(details.requestingUrl, origin, true) &&
      (details.securityOrigin == null || matches(details.securityOrigin, origin)) &&
      !details.embeddingOrigin;
  }
  function enabled(kind) {
    try {
      return allow(kind) === true && !['denied', 'restricted'].includes(status(electron, kind));
    } catch { return false; }
  }
  function reset() {
    clickUntil = 0;
    selection = null;
    granted.clear();
    pending?.abort();
  }
  function activeRequest(frame, kind, callback, refused) {
    const controller = new AbortController();
    pending = controller;
    const valid = () => pending === controller && !controller.signal.aborted && current(frame) && enabled(kind);
    const done = value => {
      if (pending !== controller) return;
      pending = null;
      callback(value);
    };
    controller.signal.addEventListener('abort', () => done(refused), { once: true });
    return { valid, done, signal: controller.signal };
  }
  async function authorize(kind, request) {
    if (!granted.has(kind) && !(wake === true && kind === 'microphone')) {
      const label = kind === 'camera' ? '摄像头' : '麦克风';
      const choice = await electron.dialog.showMessageBox(window, {
        type: 'question', title: 'DragonBot · 通话权限',
        message: '允许本次通话使用' + label + '吗？',
        detail: kind === 'camera' ? '对方将能看到镜头画面。你随时可以关闭摄像头。' :
          '接听后，对方将能听到你的声音。你随时可以静音或挂断。',
        buttons: ['取消', '允许'], defaultId: 0, cancelId: 0, noLink: true
      });
      if (choice.response !== 1 || !request.valid()) return false;
    }
    if (status(electron, kind) === 'not-determined' && electron.systemPreferences?.askForMediaAccess) {
      if (!await electron.systemPreferences.askForMediaAccess(kind)) return false;
    }
    if (!request.valid()) return false;
    granted.add(kind);
    return true;
  }
  function clicked(event) {
    if (!pending && event.sender === wc && current(event.senderFrame)) {
      selection = null;
      clickUntil = performance.now() + 2000;
    }
  }
  function choose(frame, callback, preflight) {
    const refused = preflight ? false : null;
    if (pending || performance.now() >= clickUntil || !current(frame) || !enabled('screen')) {
      return callback(refused);
    }
    clickUntil = 0;
    const request = activeRequest(frame, 'screen', callback, refused);
    try {
      picker(electron, window, request.signal, video => {
        if (!video || !request.valid()) return request.done(refused);
        if (!preflight) return request.done({ video });
        // Electron 45 asks for display-capture permission first. Approve only
        // after selection, then consume that exact choice once, in this frame.
        selection = { frame, video, until: performance.now() + 2000 };
        request.done(true);
      });
    } catch { request.done(refused); }
  }
  session.setPermissionCheckHandler((sender, permission, from, details) => {
    if (permission !== 'media' || !matches(from, origin) || !trusted(sender, details)) return false;
    const kind = details.mediaType === 'audio' ? 'microphone' : details.mediaType === 'video' ? 'camera' : '';
    return granted.has(kind) && enabled(kind);
  });
  session.setPermissionRequestHandler((sender, permission, callback, details) => {
    if (pending || !trusted(sender, details) || !Array.isArray(details.mediaTypes) ||
        details.mediaTypes.length !== 1) return callback(false);
    const type = details.mediaTypes[0], frame = wc.mainFrame;
    if (permission === 'display-capture' && type === 'video') return choose(frame, callback, true);
    const kind = type === 'audio' ? 'microphone' : type === 'video' ? 'camera' : '';
    if (permission !== 'media' || !kind || !enabled(kind)) return callback(false);
    const request = activeRequest(frame, kind, callback, false);
    authorize(kind, request).then(ok => request.done(ok && request.valid()), () => request.done(false));
  });
  session.setDisplayMediaRequestHandler((request, callback) => {
    const chosen = selection;
    selection = null;
    if (!current(request.frame) || !matches(request.securityOrigin, origin) || !enabled('screen') ||
        request.audioRequested !== false || request.videoRequested !== true || request.userGesture !== true) {
      return callback(null);
    }
    if (!chosen) return choose(request.frame, callback, false);
    callback(chosen.frame === request.frame && performance.now() < chosen.until ? { video: chosen.video } : null);
  }, { useSystemPicker: false });

  function navigation(details) {
    if (details?.isMainFrame !== false && !details?.isSameDocument) reset();
  }
  function dispose() {
    if (closed) return;
    closed = true;
    reset();
    window.off('closed', dispose);
    wc.off('destroyed', dispose);
    wc.off('render-process-gone', dispose);
    wc.off('did-start-navigation', navigation);
    if (!wc.isDestroyed()) wc.ipc.off('dragon:share-click', clicked);
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler(deny);
    session.setDisplayMediaRequestHandler(denyDisplay);
  }
  wc.ipc.on('dragon:share-click', clicked);
  wc.on('did-start-navigation', navigation);
  wc.once('destroyed', dispose);
  wc.once('render-process-gone', dispose);
  window.once('closed', dispose);
  return dispose;
}
