import { localPanel } from './media.mjs';

const defaults = {
  captionScreen: null, captionX: null, captionY: null, captionWidth: null,
  captionLines: 2, captionSize: 22, captionShade: 70, captionAutoHide: true
};
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const fraction = n => Number.isFinite(n) && n >= 0 && n <= 1;
const windowsDevice = name => typeof name === 'string' && /^\\\\\.\\DISPLAY\d+$/i.test(name);
function normalize(input) {
  const result = { ...defaults };
  for (const [name, min, max] of [
    ['captionLines', 1, 8], ['captionSize', 14, 42], ['captionShade', 20, 100], ['captionWidth', 84, 32768]
  ]) {
    const n = input[name];
    if (Number.isInteger(n) && n >= min && n <= max) result[name] = n;
  }
  if (input.captionAutoHide === false) result.captionAutoHide = false;
  const { captionScreen, captionX, captionY } = input;
  if (typeof captionScreen === 'string' && captionScreen.length <= 100 && fraction(captionX) && fraction(captionY)) {
    Object.assign(result, { captionScreen, captionX, captionY });
  }
  return result;
}

// Preserve an edge when short captions replace long ones. A full-width
// caption gives no new evidence about its horizontal anchor.
function anchor(delta, travel, previous) {
  if (travel <= 1) return previous ?? 0.5;
  const snap = Math.min(6, travel / 4);
  return delta <= snap ? 0 : delta >= travel - snap ? 1 : delta / travel;
}

export function createCaptions({ electron, owner, options = {}, save, hidden = false }) {
  const { screen, Menu } = electron;
  let config = normalize(options), visible = true, locked = false, closed = false;
  let panel, ready = false, latest = '', generation = 0, layout, timer, drag, popup, legacyDisplay;
  const win = () => panel?.win;
  const areaEvents = ['display-added', 'display-removed', 'display-metrics-changed'];

  function saveOptions(patch) {
    if (closed) return;
    config = normalize({ ...config, ...patch });
    render();
    try { Promise.resolve(save(patch)).catch(() => {}); } catch { /* transient host shutdown */ }
  }
  function resetPosition() {
    saveOptions({ captionScreen: null, captionX: null, captionY: null });
  }
  function menu() {
    function choices(name, label, min, max, step, unit) {
      const values = new Set([config[name]]);
      for (let i = min; i <= max; i += step) values.add(i);
      return { label, submenu: [...values].sort((a, b) => a - b).map(value => ({
        label: value + unit, type: 'radio', checked: value === config[name],
        click: () => saveOptions({ [name]: value })
      })) };
    }
    return [
      choices('captionLines', '最多显示', 1, 8, 1, ' 行'),
      choices('captionSize', '字幕字号', 14, 42, 2, ' px'),
      choices('captionShade', '背景不透明度', 20, 100, 10, '%'),
      { label: '字幕自动隐藏', type: 'checkbox', checked: config.captionAutoHide,
        click: item => saveOptions({ captionAutoHide: item?.checked ?? !config.captionAutoHide }) },
      { type: 'separator' },
      { label: '恢复自动宽度', enabled: !!config.captionWidth, click: () => saveOptions({ captionWidth: null }) },
      { label: '恢复字幕位置', click: resetPosition },
      { label: '恢复字幕默认设置', click: () => saveOptions({ ...defaults }) }
    ];
  }
  function showMenu() {
    if (popup || drag) return;
    clearTimeout(timer);
    popup = Menu.buildFromTemplate(menu());
    popup.popup({ window: win(), callback: () => { popup = null; schedule(); } });
  }
  function clear() {
    latest = '';
    generation++;
    layout = drag = null;
    clearTimeout(timer);
    popup?.closePopup();
    if (win() && !win().isDestroyed()) {
      win().hide();
      if (ready) panel.send({ type: 'clear' });
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (closed || !latest || !config.captionAutoHide || popup || drag) return;
    timer = setTimeout(() => {
      panel?.send({ type: 'fade' });
      timer = setTimeout(clear, 380);
      timer.unref?.();
    }, Math.min(12000, 5000 + latest.length * 100));
    timer.unref?.();
  }
  function render() {
    if (closed || !latest || drag || !visible || owner.isDestroyed()) return;
    if (!panel) open();
    if (!ready) return;
    const all = screen.getAllDisplays(), name = config.captionScreen;
    // WPF stored a GDI DeviceName. Electron often exposes only a friendly
    // label, so never assume DISPLAY1 means display.id 1 or the first screen.
    // Use the pet's screen once when unresolved, retaining the relative anchor.
    const legacy = windowsDevice(name);
    const saved = legacy
      ? all.find(d => d.label?.toUpperCase() === name.toUpperCase()) ??
        all.find(d => legacyDisplay?.name === name && d.id === legacyDisplay.id)
      : all.find(d => String(d.id) === name);
    const display = saved ?? screen.getDisplayMatching(owner.getBounds());
    legacyDisplay = legacy ? { name, id: display.id } : undefined;
    const { workArea: area } = display;
    const size = config.captionSize, line = Math.ceil(1.45 * size);
    const lines = Math.min(config.captionLines, Math.max(1, Math.floor((area.height - 16) / line)));
    const maxWidth = Math.min(area.width, config.captionWidth ?? 32 * size + 40);
    layout = { area, maxWidth, maxHeight: Math.min(area.height, lines * line + 16),
      x: saved || legacy ? config.captionX : 0.5, y: saved || legacy ? config.captionY : 0.88 };
    panel.send({ type: 'measure', generation: ++generation,
      text: latest.split(/\r?\n/).slice(-lines).join('\n'), size, line, maxWidth, lines,
      fixed: config.captionWidth !== null, shade: config.captionShade });
    schedule();
  }
  function measured(data) {
    if (!layout || drag || data.generation !== generation ||
        !Number.isFinite(data.width) || !Number.isFinite(data.height)) return;
    const { area, x, y, maxWidth, maxHeight } = layout;
    const width = config.captionWidth ? maxWidth : Math.min(maxWidth, Math.max(84, Math.ceil(data.width)));
    const height = Math.min(maxHeight, Math.max(1, Math.ceil(data.height)));
    win().setBounds({ width, height,
      x: Math.round(area.x + x * (area.width - width)),
      y: Math.round(area.y + y * (area.height - height)) });
    if (!hidden && !win().isVisible()) win().showInactive();
  }
  function start(side) {
    if (drag || popup || !['left', 'right', 'move'].includes(side)) return;
    clearTimeout(timer);
    panel.send({ type: 'hold' });
    const bounds = win().getBounds();
    drag = { side, bounds, point: screen.getCursorScreenPoint(), display: screen.getDisplayMatching(bounds) };
  }
  function move(end) {
    if (!drag) return;
    const { side, bounds, point } = drag;
    const cursor = screen.getCursorScreenPoint(), dx = cursor.x - point.x, dy = cursor.y - point.y;
    const resize = side !== 'move', next = { ...bounds };
    const display = resize ? drag.display : screen.getDisplayNearestPoint(cursor);
    const area = display.workArea;
    if (resize) {
      const left = side === 'left', fixed = bounds.x + (left ? bounds.width : 0);
      const limit = Math.min(32768, left ? fixed - area.x : area.x + area.width - fixed);
      if (limit >= 84) {
        next.width = clamp(bounds.width + (left ? -dx : dx), 84, limit);
        next.x = left ? fixed - next.width : fixed;
      }
    } else {
      next.width = Math.min(bounds.width, area.width);
      next.height = Math.min(bounds.height, area.height);
      next.x = clamp(bounds.x + dx, area.x, area.x + area.width - next.width);
      next.y = clamp(bounds.y + dy, area.y, area.y + area.height - next.height);
    }
    win().setBounds(next);
    if (!end) return;
    drag = null;
    if (resize ? !dx : !dx && !dy) return render();
    const travel = area.width - next.width;
    const captionX = resize && travel > 0 ? clamp((next.x - area.x) / travel, 0, 1) :
      anchor(next.x - area.x, travel, config.captionX);
    const captionScreen = legacyDisplay?.id === display.id ? legacyDisplay.name :
      windowsDevice(display.label) ? display.label : String(display.id);
    saveOptions({ captionScreen, captionX,
      captionY: anchor(next.y - area.y, area.height - next.height, config.captionY),
      ...(resize && next.width >= 84 ? { captionWidth: next.width } : {}) });
  }
  function receive(data) {
    if (!ready || closed || !latest || !visible || !data) return;
    if (data.type === 'measured') return measured(data);
    if (locked) return;
    switch (data.type) {
      case 'menu': showMenu(); break;
      case 'start': start(data.side); break;
      case 'move': move(false); break;
      case 'end': move(true); break;
      case 'wheel': {
        if (drag || ![-1, 1].includes(data.step)) return;
        if (data.shade === true) saveOptions({ captionShade: clamp(config.captionShade + 10 * data.step, 20, 100) });
        else saveOptions({ captionSize: clamp(config.captionSize + 2 * data.step, 14, 42) });
        break;
      }
    }
  }
  function open() {
    const created = panel = localPanel(electron, 'caption', {
      title: 'DragonBot · 通话字幕', frame: false, transparent: true,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, resizable: false,
      movable: false, hasShadow: false, width: 320, height: 70
    });
    const { win: w } = created;
    w.setIgnoreMouseEvents(locked);
    created.onMessage(receive);
    w.once('closed', () => {
      if (created === panel) {
        ready = false;
        panel = null;
        clear();
      }
    });
    w.webContents.once('render-process-gone', () => { if (!w.isDestroyed()) w.destroy(); });
    created.load().then(() => {
      if (!closed && created === panel) { ready = true; render(); }
    }).catch(() => { if (!w.isDestroyed()) w.destroy(); });
  }
  function update(change = {}) {
    if (closed) return;
    let changed = false;
    if (change.options) {
      const next = normalize({ ...config, ...change.options });
      changed = Object.keys(next).some(key => next[key] !== config[key]);
      config = next;
    }
    if (typeof change.locked === 'boolean' && change.locked !== locked) {
      locked = change.locked;
      if (locked) { changed ||= !!drag; drag = null; popup?.closePopup(); }
      win()?.setIgnoreMouseEvents(locked);
    }
    if (typeof change.visible === 'boolean') visible = change.visible;
    const text = typeof change.text === 'string' ? change.text.trim().slice(-4096) : latest;
    if (!visible || !text) {
      if (latest) clear();
      return;
    }
    // A settings refresh or an unrelated call-state update is not a new
    // line of speech. It must not keep extending the auto-hide deadline.
    if (changed || text !== latest) { latest = text; render(); }
  }
  function close() {
    if (closed) return;
    closed = true;
    owner.off('closed', close);
    for (const event of areaEvents) screen.off(event, render);
    clear();
    if (win() && !win().isDestroyed()) win().destroy();
  }
  owner.once('closed', close);
  for (const event of areaEvents) screen.on(event, render);
  return { update, menu, close };
}
