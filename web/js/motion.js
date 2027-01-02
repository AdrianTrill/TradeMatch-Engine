// Motion that CSS can't do alone: a sum that counts up, a number that lands, and paper in the air for a winner. None of
// it is for visitors who have asked their system for less motion.
import { calm } from './dom.js';
import { palette } from './palette.js';

// Counts a sum up to what it is. `write` turns one into words.
export function countUp(node, sum, write, { delay = 0, duration = 900 } = {}) {
  if (calm()) {
    return;
  }
  const start = performance.now() + delay;
  const step = (now) => {
    const part = Math.min(1, Math.max(0, (now - start) / duration));
    node.textContent = write(sum * (1 - (1 - part) ** 3));
    if (part < 1 && node.isConnected) {
      requestAnimationFrame(step);
    }
  };
  step(performance.now());
}

// Has something land in its place, as each number of a countdown does.
export function land(node) {
  if (!calm()) {
    node.animate([{ opacity: 0, transform: 'scale(1.6)' }, { opacity: 1, transform: 'none' }],
      { duration: 280, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' });
  }
}

const PIECES = 120;
const SECONDS = 2.8;
const GRAVITY = 950;  // pixels per second, per second

// Throws paper from both sides of the window.
export function celebrate() {
  if (calm()) {
    return;
  }
  const [width, height] = [window.innerWidth, window.innerHeight];
  const scale = Math.min(window.devicePixelRatio, 2);
  const canvas = document.createElement('canvas');
  canvas.className = 'paper';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.width = width * scale;
  canvas.height = height * scale;
  document.body.append(canvas);
  const context = canvas.getContext('2d');
  const colors = [palette.buy, palette.accent, palette.gold, palette.text];
  const reach = Math.min(1, 0.45 + width / 2_400);  // less far on a phone
  const pieces = Array.from({ length: PIECES }, (_, index) => {
    const way = index % 2 === 0 ? 1 : -1;
    return {
      x: way > 0 ? -12 : width + 12,
      y: height * 0.8,
      right: way * reach * (180 + 900 * Math.random()),
      down: -(0.55 + 0.6 * Math.random()) * Math.sqrt(1.3 * GRAVITY * height),
      turn: Math.random() * Math.PI,
      spin: 4 + 9 * Math.random(),
      size: 6 + 5 * Math.random(),
      color: colors[index % colors.length],
    };
  });
  const end = performance.now() + SECONDS * 1_000;
  let last = performance.now();
  const draw = (now) => {
    const passed = Math.min(0.05, Math.max(0, (now - last) / 1_000));
    last = now;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.globalAlpha = Math.min(1, Math.max(0, (end - now) / 700));
    for (const piece of pieces) {
      piece.down += GRAVITY * passed;
      piece.right *= 1 - 0.9 * passed;
      piece.x += piece.right * passed;
      piece.y += piece.down * passed;
      piece.turn += piece.spin * passed;
      context.setTransform(scale, 0, 0, scale, piece.x * scale, piece.y * scale);
      context.rotate(piece.turn / 2);
      context.scale(1, Math.cos(piece.turn));  // as it tumbles
      context.fillStyle = piece.color;
      context.fillRect(-piece.size / 2, -piece.size * 0.3, piece.size, piece.size * 0.6);
    }
    if (now < end) {
      requestAnimationFrame(draw);
    } else {
      canvas.remove();
    }
  };
  requestAnimationFrame(draw);
}
