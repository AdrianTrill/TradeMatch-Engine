// Brief notifications in the corner of the page. Their container is in the page from the start, since a screen reader
// only announces what is added to a live region it already knows.
import { $, element } from './dom.js';

export function toast(message, kind = 'info', duration = 2800) {
  const item = element('div', `toast ${kind}`);
  item.textContent = message;
  $('#toasts').append(item);
  requestAnimationFrame(() => item.classList.add('shown'));
  setTimeout(() => {
    item.classList.remove('shown');
    setTimeout(() => item.remove(), 300);
  }, duration);
}
