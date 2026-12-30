// Keyboard shortcuts, and the list of them that ? opens. Typing in a field, or holding Ctrl, Cmd, or Alt, leaves the
// keys alone.
import { $, element } from './dom.js';

const LIST = [
  ['Space', 'Pause or resume the market'],
  ['1 2 3', 'Show a stock'],
  ['− +', 'Slow down or speed up'],
  ['B S', 'Buy or sell on the ticket, and at once in a duel'],
  ['X F', 'In a duel, cancel your orders or close your position'],
  ['L', 'Back to the live chart'],
  ['← → ↑ ↓', 'Move and zoom the chart, once it has the focus'],
  ['T', 'Light or dark theme'],
  ['M D C', 'The market, the duel, or the command line'],
  ['?', 'This list'],
  ['Esc', 'Close a menu or this list'],
];

const typing = (target) => target instanceof HTMLElement
  && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

// views: the keys of each view, which work while it's shown; anywhere: keys that work in all of them.
export function startShortcuts({ views, anywhere, shown }) {
  const dialog = $('#shortcuts');
  for (const [keys, description] of LIST) {
    const term = element('dt');
    for (const key of keys.split(' ')) {
      term.append(element('kbd', '', key));
    }
    const definition = element('dd');
    definition.textContent = description;
    $('#shortcut-list').append(term, definition);
  }
  const toggle = () => {
    if (dialog.open) {
      dialog.close();
    } else {
      dialog.showModal();
    }
  };
  $('#open-shortcuts').addEventListener('click', toggle);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog || event.target.closest('[data-close]')) {
      dialog.close();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || typing(event.target)) {
      return;
    }
    const open = $('dialog[open]');
    if (event.key === '?' && (!open || open === dialog)) {
      event.preventDefault();
      toggle();
      return;
    }
    // Space presses a focused control and scrolls a focused list; elsewhere it pauses the market.
    if (open || (event.key === ' ' && event.target instanceof Element
      && event.target.closest('button, a, .account-table, #output'))) {
      return;
    }
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const action = anywhere[key] ?? views[shown()]?.[key];
    if (action) {
      event.preventDefault();
      action();
    }
  });
}
