'use strict';
const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const card = document.querySelector('main'), words = document.getElementById('words');
  const send = payload => ipcRenderer.send('dragon:caption', payload);
  const bottom = () => { words.scrollTop = words.scrollHeight; };
  window.addEventListener('resize', bottom);
  ipcRenderer.on('dragon:caption', (_event, data) => {
    card.classList.toggle('fade', data.type === 'fade');
    if (data.type === 'clear') words.textContent = '';
    if (data.type !== 'measure') return;
    words.textContent = data.text;
    words.style.fontSize = data.size + 'px';
    words.style.lineHeight = data.line + 'px';
    words.style.maxHeight = data.lines * data.line + 'px';
    card.style.setProperty('--shade', String(data.shade / 100));
    card.style.width = data.fixed ? data.maxWidth + 'px' : 'max-content';
    card.style.maxWidth = data.maxWidth + 'px';
    const { width, height } = card.getBoundingClientRect();
    card.style.width = card.style.maxWidth = '';
    bottom();
    send({ type: 'measured', generation: data.generation, width, height });
  });

  let pointer = null, wheel = 0;
  card.addEventListener('pointerdown', event => {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0 || pointer !== null) return;
    event.preventDefault();
    pointer = event.pointerId;
    card.setPointerCapture(pointer);
    send({ type: 'start', side: event.target.dataset.side ?? 'move' });
  });
  card.addEventListener('pointermove', event => {
    if (event.pointerId === pointer) send({ type: 'move' });
  });
  function stop(event) {
    if (event.pointerId !== pointer) return;
    pointer = null;
    send({ type: 'end' });
  }
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) card.addEventListener(event, stop);
  card.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (event.isTrusted) send({ type: 'menu' });
  });
  card.addEventListener('wheel', event => {
    event.preventDefault();
    if (pointer !== null || event.ctrlKey || !event.isTrusted) return;
    wheel -= (event.deltaY || event.deltaX) / (event.deltaMode === 1 ? 3 : event.deltaMode === 2 ? 1 : 100);
    if (Math.abs(wheel) >= 0.8) {
      send({ type: 'wheel', step: Math.sign(wheel), shade: event.shiftKey });
      wheel = 0;
    }
  }, { passive: false });
});
