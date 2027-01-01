'use strict';
const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const element = id => document.getElementById(id);
  let selected = null, screen = false, sources, sent = false;
  function finish(index) {
    if (sent) return;
    sent = true;
    ipcRenderer.send('dragon:picker', index);
  }
  function select(index) {
    selected = index;
    for (const button of element('choices').children) {
      button.setAttribute('aria-pressed', String(Number(button.value) === selected));
    }
    element('share').disabled = selected === null;
    element('summary').textContent = selected === null ? '尚未选择' : sources[selected].title;
  }
  function render() {
    element('window').setAttribute('aria-pressed', String(!screen));
    element('screen').setAttribute('aria-pressed', String(screen));
    if (!sources) return;
    const grid = element('choices');
    grid.replaceChildren();
    sources.forEach((source, index) => {
      if (source.screen !== screen) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.title = source.title;
      button.value = String(index);
      const image = document.createElement(source.image ? 'img' : 'div');
      image.className = 'preview';
      if (source.image) {
        image.alt = '';
        image.src = source.image;
      } else image.textContent = '暂无预览';
      const name = document.createElement('span');
      name.textContent = source.title;
      button.append(image, name);
      button.addEventListener('click', () => select(index));
      grid.append(button);
    });
    select(null);
    grid.parentElement.scrollTop = 0;
    element('note').hidden = grid.children.length > 0;
    element('note').textContent = screen ? '暂时没有可共享的屏幕。' : '没有可共享的窗口，试试「整个屏幕」。';
  }
  ipcRenderer.once('dragon:picker', (_event, list) => {
    sources = list;
    screen = list.length > 0 && list.every(item => item.screen);
    render();
  });
  element('window').onclick = () => { screen = false; render(); };
  element('screen').onclick = () => { screen = true; render(); };
  element('share').onclick = () => { if (selected !== null) finish(selected); };
  element('cancel').onclick = () => finish(null);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') finish(null);
  });
});
