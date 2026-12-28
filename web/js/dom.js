// Small DOM helpers.

export const $ = (selector, root = document) => root.querySelector(selector);

export function element(tag, className = '', html = '') {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (html) {
    node.innerHTML = html;
  }
  return node;
}

// Sets a node's text only when it changes, which spares the browser needless layout work every frame.
export function text(node, value) {
  const next = String(value);
  if (node.textContent !== next) {
    node.textContent = next;
  }
}

// An icon from the page's sprite. Icons only decorate: the control around one carries its name.
export const icon = (name, className = '') =>
  `<svg class="icon${className ? ` ${className}` : ''}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

const lessMotion = matchMedia('(prefers-reduced-motion: reduce)');

// Whether the visitor has asked their system for less motion.
export const calm = () => lessMotion.matches;

const coarsePointer = matchMedia('(pointer: coarse)');

// Whether the visitor points with a finger rather than a mouse.
export const byFinger = () => coarsePointer.matches;

const sizes = new WeakMap();
const observer = new ResizeObserver((entries) => {
  for (const { target, contentRect } of entries) {
    // A hidden view measures zero, but is drawn again before it is measured again, so its last size stands.
    if (contentRect.width > 0) {
      sizes.set(target, { width: Math.round(contentRect.width), height: Math.round(contentRect.height) });
    }
  }
});

// A node's size, measured once and then kept up to date by an observer. Reading it off the node every frame, between
// writes, would make the browser lay out the page several times a frame.
export function sizeOf(node) {
  if (!sizes.has(node)) {
    sizes.set(node, { width: node.clientWidth, height: node.clientHeight });
    observer.observe(node);
  }
  return sizes.get(node);
}

// The height of a row in the order book and on the tape, which is taller under a finger than under a mouse.
export const rowHeight = () =>
  Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row')) || 20;

// Marks one of a group's controls as the chosen one, and makes it the group's one stop in the tab order.
export function mark(controls, chosen, attribute = 'aria-checked') {
  for (const control of controls) {
    control.setAttribute(attribute, String(control === chosen));
    control.tabIndex = control === chosen ? 0 : -1;
  }
}

const STEPS = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

// Moves between a group's controls with the arrow keys, Home, and End, as tabs, radio buttons, and menus should. With
// `choose`, as in tabs and radio buttons, the control moved to is chosen too.
export function arrowKeys(group, selector, { choose = true } = {}) {
  group.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const controls = [...group.querySelectorAll(selector)].filter((control) => !control.disabled);
    const at = controls.indexOf(event.target);
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1
      : event.key in STEPS ? (at + STEPS[event.key] + controls.length) % controls.length : -1;
    if (at < 0 || to < 0) {
      return;
    }
    event.preventDefault();
    for (const control of controls) {
      control.tabIndex = control === controls[to] ? 0 : -1;
    }
    controls[to].focus();
    if (choose) {
      controls[to].click();
    }
  });
}
