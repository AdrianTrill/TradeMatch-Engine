// Brief notifications in the corner of the page. Their container is in the page from the start, since a screen reader
// only announces what is added to a live region it already knows.
import { $, byFinger, element } from './dom.js';

export function toast(message, kind = 'info', duration = 2800) {
  const item = element('div', `toast ${kind}`);
  item.textContent = message;
  const list = $('#toasts');
  list.append(item);
  // When much happens at once, the newest matter, and a phone or a duel has little room for the rest.
  const room = byFinger() || document.documentElement.dataset.view === 'duel' ? 2 : 4;
  while (list.children.length > room) {
    list.firstElementChild.remove();
  }
  requestAnimationFrame(() => item.classList.add('shown'));
  setTimeout(() => {
    item.classList.remove('shown');
    setTimeout(() => item.remove(), 300);
  }, duration);
}
