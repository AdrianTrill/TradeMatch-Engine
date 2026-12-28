// Canvas helpers shared by the charts.
import { sizeOf } from './dom.js';
import { palette } from './palette.js';

// A canvas sized for the display's pixel density and cleared, with its size in CSS pixels.
export function surface(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const { width, height } = sizeOf(canvas);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  context.font = font(12);
  context.lineWidth = 1;
  context.textBaseline = 'alphabetic';
  return { context, width, height };
}

export const font = (size, weight = 500) => `${weight} ${size}px ${palette.fontUi || 'system-ui, sans-serif'}`;

// A theme color, given as #rrggbb or #rgb, at an opacity.
export function faded(color, opacity) {
  const digits = color.length === 4 ? [...color.slice(1)].map((digit) => digit + digit).join('') : color.slice(1);
  return `#${digits}${Math.round(opacity * 255).toString(16).padStart(2, '0')}`;
}

// A pixel-aligned coordinate for crisp one-pixel lines.
export const crisp = (value) => Math.round(value) + 0.5;

// Round "nice" steps for an axis covering `range` with about `count` labels: 1, 2, 2.5, or 5 times a power of ten.
export function niceStep(range, count) {
  const rough = Math.max(range, 1e-9) / Math.max(count, 1);
  const power = 10 ** Math.floor(Math.log10(rough));
  return power * ([1, 2, 2.5, 5].find((factor) => factor * power >= rough) ?? 10);
}

// The same for prices, which only come in whole ticks.
export function priceStep(range, count) {
  const step = niceStep(range, count);
  return step === 2.5 ? 5 : Math.max(1, step);
}

// A rounded label box, such as the price tags on an axis.
export function tag(context, text, x, y, background, color) {
  context.font = font(12, 650);
  const width = Math.ceil(context.measureText(text).width) + 12;
  context.fillStyle = background;
  context.beginPath();
  context.roundRect(x, Math.round(y - 10), width, 20, 5);
  context.fill();
  context.fillStyle = color;
  context.fillText(text, x + 6, Math.round(y + 4));
}

// Words over a drawing, which fades out behind them so that they can be read whatever it shows there.
export function caption(context, words, x, y, color, align = 'left') {
  const width = context.measureText(words).width;
  const left = align === 'right' ? x - width : align === 'center' ? x - width / 2 : x;
  context.globalCompositeOperation = 'destination-out';
  context.globalAlpha = 0.85;
  context.beginPath();
  context.roundRect(left - 4, y - 12, width + 8, 16, 4);
  context.fill();
  context.globalCompositeOperation = 'source-over';
  context.globalAlpha = 1;
  context.fillStyle = color;
  context.fillText(words, left, y);
}

// A card of figures beside a chart's pointer, on whichever side has room: a title, then lines of a name, its value, and
// the value's color if it has one of its own. `y` is the card's middle, kept within `bounds`.
export function card(context, x, y, bounds, title, lines) {
  context.font = font(12, 650);
  const measure = (words) => context.measureText(words).width;
  const names = Math.max(...lines.map(([name]) => measure(name)));
  const values = Math.max(...lines.map(([, value]) => measure(value)));
  const width = Math.ceil(Math.max(measure(title), names + values + 18)) + 24;
  const height = 32 + lines.length * 18;
  const beside = x + 14 + width <= bounds.right ? x + 14 : x - 14 - width;
  const left = Math.round(Math.max(bounds.left, beside));
  const top = Math.round(Math.max(bounds.top, Math.min(bounds.bottom - height, y - height / 2)));
  context.save();
  context.shadowColor = 'rgba(0, 0, 0, 0.28)';
  context.shadowBlur = 16;
  context.shadowOffsetY = 6;
  context.fillStyle = palette.surfaceRaised;
  context.beginPath();
  context.roundRect(left + 0.5, top + 0.5, width, height, 9);
  context.fill();
  context.restore();
  context.strokeStyle = palette.borderStrong;
  context.stroke();
  context.fillStyle = palette.text;
  context.fillText(title, left + 12, top + 20);
  lines.forEach(([name, value, color = palette.text], index) => {
    const line = top + 39 + index * 18;
    context.font = font(12, 500);
    context.fillStyle = palette.muted;
    context.fillText(name, left + 12, line);
    context.font = font(12, 650);
    context.fillStyle = color;
    context.fillText(value, left + width - 12 - context.measureText(value).width, line);
  });
}

// A ringed dot, such as a point read off a curve.
export function dot(context, x, y, radius, color) {
  context.fillStyle = color;
  context.strokeStyle = palette.surface;
  context.lineWidth = 2;
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.stroke();
  context.fill();
  context.lineWidth = 1;
}
