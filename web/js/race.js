// The score of a duel over time: what each side has made, second by second, with the gap between them shaded in the
// color of whoever is ahead.
import { crisp, dot, faded, font, niceStep, surface } from './canvas.js';
import { palette } from './palette.js';

const AXIS = 58;  // width of the axis of dollars
const TIME_AXIS = 22;
const LEAST = 10_000;  // cents either side of nothing that always show, so that small change doesn't look like a rout

// Dollars on the axis: +$500, or −$1.25K.
function dollars(cents) {
  const amount = Math.abs(cents / 100);
  const short = amount >= 1000 ? `${+(amount / 1000).toFixed(2)}K` : String(Math.round(amount));
  return `${cents > 0 ? '+' : cents < 0 ? '−' : ''}$${short}`;
}

export class RaceChart {
  constructor(canvas) {
    this.canvas = canvas;
  }

  // `scores` are [yours, the AI's] in cents at the start and after every second since, of a game of `seconds`, which
  // both began with `start`.
  draw(scores, seconds, start) {
    const { context, width, height } = surface(this.canvas);
    const plot = width - AXIS;
    const top = 12;
    const bottom = height - TIME_AXIS;
    const made = scores.map(([you, ai]) => [you - start, ai - start]);
    const low = Math.min(-LEAST, ...made.flat());
    const high = Math.max(LEAST, ...made.flat());
    const x = (second) => 4 + (Math.min(second, seconds) / seconds) * (plot - 8);
    const y = (cents) => top + ((high - cents) / (high - low)) * (bottom - top);

    const step = niceStep(high - low, Math.max(2, Math.floor((bottom - top) / 24)));
    context.font = font(11.5);
    for (let value = Math.ceil(low / step) * step; value <= high; value += step) {
      context.strokeStyle = Math.abs(value) < step / 2 ? palette.borderStrong : palette.grid;
      context.beginPath();
      context.moveTo(0, crisp(y(value)));
      context.lineTo(plot, crisp(y(value)));
      context.stroke();
      context.fillStyle = palette.text2;
      context.fillText(dollars(Math.abs(value) < step / 2 ? 0 : value), plot + 8, crisp(y(value)) + 4);
    }
    context.fillStyle = palette.text2;
    context.textAlign = 'center';
    for (let left = seconds - 60; left > 0; left -= 60) {
      context.fillText(`${left / 60}:00 left`, x(seconds - left), bottom + 16);
    }
    context.textAlign = 'left';

    // The gap, a second at a time, since the lead can change hands in any of them.
    for (let second = 1; second < made.length; second += 1) {
      const [before, after] = [made[second - 1], made[second]];
      const lead = before[0] + after[0] - before[1] - after[1];
      if (lead === 0) {
        continue;
      }
      context.fillStyle = faded(lead > 0 ? palette.accent : palette.ai, 0.16);
      context.beginPath();
      context.moveTo(x(second - 1), y(before[0]));
      context.lineTo(x(second), y(after[0]));
      context.lineTo(x(second), y(after[1]));
      context.lineTo(x(second - 1), y(before[1]));
      context.fill();
    }
    for (const [side, color] of [[1, palette.ai], [0, palette.accent]]) {
      context.strokeStyle = color;
      context.lineWidth = 2;
      context.lineJoin = 'round';
      context.beginPath();
      made.forEach((both, second) => context.lineTo(x(second), y(both[side])));
      context.stroke();
      dot(context, x(made.length - 1), y(made.at(-1)[side]), 3.5, color);
    }
    context.lineWidth = 1;
  }
}
