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
export function secureMedia({ electron, window, origin, allow, pet = false, wake = false, hidden = false, consent }) {
  const wc = window.webContents, session = wc.session;
  if (session === electron.session?.defaultSession || session.isPersistent?.()) {
    throw Error('Calls require a private session');
  }
  const local = /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && matches(origin, origin);
  const granted = new Set();
  let closed = false, pending, pendingKind, clickUntil = 0, selection, captureClick;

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
    captureClick = null;
    selection = null;
    granted.clear();
    pending?.abort();
  }
  function activeRequest(frame, kind, callback, refused) {
    const controller = new AbortController();
    pending = controller;
    pendingKind = kind;
    const valid = () => pending === controller && !controller.signal.aborted && current(frame) && enabled(kind);
    const done = value => {
      if (pending !== controller) return;
      pending = null;
      pendingKind = null;
      callback(value);
    };
    controller.signal.addEventListener('abort', () => done(refused), { once: true });
    return { valid, done, signal: controller.signal };
  }
  function capture(event, action) {
    if (event.sender !== wc || !current(event.senderFrame)) return;
    if (action === 'ended') return reset();
    if (action === 'hidden' || action === 'ready') {
      captureClick = null;
      if (pendingKind === 'microphone' || pendingKind === 'camera') pending.abort();
      return;
    }
    if (pending || !['answer', 'answer-video', 'list', 'camera'].includes(action)) return;
    if (action === 'answer-video' && (pet || wake)) return;
    const kind = action === 'camera' ? 'camera' : 'microphone';
    if (enabled(kind)) captureClick = { kind, frame: event.senderFrame, action, until: performance.now() + 2000 };
  }
  async function authorize(kind, request, action) {
    const mic = kind === 'microphone';
    const before = consent && status(electron, kind);
    const offer = before === 'granted' ||
      (before === 'not-determined' && typeof electron.systemPreferences?.askForMediaAccess === 'function');
    let remember = false, skip = granted.has(kind) || (wake === true && mic);
    if (!skip && offer) {
      try { skip = consent.remembered(kind) === true; } catch { /* Ask instead. */ }
    }
    if (!skip) {
      const label = kind === 'camera' ? '摄像头' : '麦克风';
      const list = action === 'list';
      const choice = await electron.dialog.showMessageBox(window, {
        type: 'question', title: 'DragonBot · 通话权限',
        message: list ? '允许短暂开启麦克风以列出设备吗？' : '允许本次通话使用' + label + '吗？',
        detail: (kind === 'camera' ? '对方将能看到镜头画面。你随时可以关闭摄像头。' :
          list ? '只在本机读取设备名称，随后立即停麦。若你在此窗口接听，本次通话也会使用麦克风。' :
            '接听后，对方将能听到你的声音。你随时可以静音或挂断。') +
          (offer ? '\n\n记住后，本档案所有伙伴的普通通话和桌宠通话使用' + label +
            '时都不再询问。可在「偏好设置」中取消授权。' : ''),
        buttons: offer ? ['取消', '仅允许本次', '允许并记住'] : ['取消', consent ? '仅允许本次' : '允许'],
        defaultId: 0, cancelId: 0, noLink: true
      });
      remember = offer && choice.response === 2;
      if ((choice.response !== 1 && !remember) || !request.valid()) return false;
    }
    const access = status(electron, kind);
    let approved = access === 'granted';
    if (access === 'not-determined' && electron.systemPreferences?.askForMediaAccess) {
      approved = await electron.systemPreferences.askForMediaAccess(kind);
      if (!approved) return false;
    }
    if (!request.valid()) return false;
    return remember && approved ? 'remember' : true;
  }
  function clicked(event) {
    if (!pending && event.sender === wc && current(event.senderFrame)) {
      captureClick = null;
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
    if (permission !== 'media' || !kind) return callback(false);
    // Remembering a device suppresses only the app's dialog. A voice wake
    // authorizes the call's microphone, never its camera.
    let action;
    if (consent && !(wake && kind === 'microphone')) {
      const click = captureClick;
      captureClick = null;
      if (click?.kind !== kind || click.frame !== frame || performance.now() >= click.until) return callback(false);
      action = click.action;
    }
    if (!enabled(kind)) return callback(false);
    const request = activeRequest(frame, kind, callback, false);
    authorize(kind, request, action).then(decision => {
      if (!decision || !request.valid()) return request.done(false);
      if (decision === 'remember') {
        try { consent.remember(kind); } catch { /* The one-call grant remains valid. */ }
      }
      granted.add(kind);
      // An explicit video answer opens the microphone first. Allow exactly
      // one camera request after the call connects (dial timeout is 42 s).
      if (action === 'answer-video') {
        captureClick = { kind: 'camera', frame, action: 'camera', until: performance.now() + 60000 };
      }
      request.done(true);
    }, () => request.done(false));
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
    if (!wc.isDestroyed()) {
      wc.ipc.off('dragon:share-click', clicked);
      if (consent) wc.ipc.off('dragon:capture', capture);
    }
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler(deny);
    session.setDisplayMediaRequestHandler(denyDisplay);
  }
  wc.ipc.on('dragon:share-click', clicked);
  if (consent) wc.ipc.on('dragon:capture', capture);
  wc.on('did-start-navigation', navigation);
  wc.once('destroyed', dispose);
  wc.once('render-process-gone', dispose);
  window.once('closed', dispose);
  return dispose;
}
