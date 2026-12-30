// The price chart: candles at a chosen timeframe on a time axis, with volume, the hidden fair value, the day's VWAP,
// each day's auctions and close shaded, the auction crosses marked, and a crosshair. The wheel zooms, dragging
// scrolls back in time, and a double click returns to the live edge; the arrow keys and the buttons above the chart do
// the same, and the pointer reads out the candle under it. The visitor's working orders are lines whose labels drag to
// move them and cancel with their ×, fills are B and S marks at their candles, and a position is a line at its average
// price that says what it is worth. After a duel, strips in the volume's place show when each side was long or short.
//
// A market's `config` gives the length of its day and of its phases in nanoseconds. It may also bring `bands` to shade
// instead of each day's, a `label` for its times with the `origin` they count from, and the `least` seconds to show.
import { caption, card, crisp, dot, faded, font, priceStep, surface, tag } from './canvas.js';
import { byFinger, sizeOf, text } from './dom.js';
import { clock, compact, grouped, money, price } from './format.js';
import { lowerBound } from './history.js';
import { palette } from './palette.js';

const AXIS = 72;  // width of the price axis
const TIME_AXIS = 26;  // height of the time axis
const ABOVE = 29;  // room above the candles besides the legend: its margin, and the names of the auctions under it
const MARK = 16;  // size of a fill's mark
const LABEL = 22;  // height of an order's or a position's label
const RIGHT_PAD = 3;  // empty slots to the right of the live candle
const ZOOM = { min: 20, max: 480, initial: 96 };  // slots shown
const ROOMY = 6.5;  // the narrowest slot, in pixels, that the chart starts with
const ZOOM_STEP = 1.35;  // for a key or a button; the wheel zooms by how far it turns
const PAN_STEP = 0.25;  // of the slots shown
const OLDEST = 10;  // slots of the market's start that stay in view, so that looking back never ends on an empty chart
const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1_800, 3_600, 7_200, 14_400];
const ORDER_TYPES = { LIMIT: 'limit', STOP: 'stop', STOP_LIMIT: 'stop limit' };

export const TIMEFRAMES = [1, 5, 15, 60];

export class PriceChart {
  constructor(canvas, legend, liveButton, tools) {
    this.canvas = canvas;
    this.legend = legend;
    this.liveButton = liveButton;
    this.timeframe = 1;
    this.visible = ZOOM.initial;
    this.anchor = null;  // the newest slot shown when scrolled back, or null to follow the live edge
    this.range = null;  // the price range drawn, eased toward the visible data's range
    this.hover = null;
    this.drag = null;
    // A series that has no button in the legend isn't drawn.
    this.show = Object.fromEntries(['fair', 'vwap'].map((name) =>
      [name, legend.querySelector(`[data-series="${name}"]`) !== null]));
    this.layout = null;
    this.fit = true;  // fit the zoom to the data on the next draw
    this.orderBoxes = [];  // the order labels drawn last, for the pointer
    this.orderDrag = null;  // an order being dragged to a new price
    this.pressed = null;  // the order whose × is pressed
    this.handlers = { cancel: () => {}, move: () => {} };
    this.listen();
    liveButton.addEventListener('click', () => this.goLive());
    this.tools = Object.fromEntries([...tools.children].map((button) => [button.dataset.move, button]));
    tools.addEventListener('click', (event) => this.move(event.target.closest('[data-move]')?.dataset.move));
    for (const button of legend.querySelectorAll('[data-series]')) {
      button.addEventListener('click', () => {
        this.show[button.dataset.series] = !this.show[button.dataset.series];
        button.setAttribute('aria-pressed', String(this.show[button.dataset.series]));
      });
    }
  }

  // What to do when the visitor cancels an order on the chart, or drags it to a new price.
  onOrders(handlers) {
    this.handlers = handlers;
  }

  setTimeframe(seconds) {
    this.timeframe = seconds;
    this.goLive();
  }

  goLive() {
    this.anchor = null;
    this.visible = ZOOM.initial;
    this.range = null;
    this.fit = true;
  }

  // A new symbol or market: snap the price range instead of easing toward it.
  reset() {
    this.range = null;
  }

  // One step of a button or a key, while there is one to take.
  move(name) {
    if (!this.layout || this.tools[name]?.getAttribute('aria-disabled') !== 'false') {
      return;
    }
    const slots = Math.max(1, Math.round(this.visible * PAN_STEP));
    if (name === 'in' || name === 'out') {
      this.zoom(name === 'in' ? 1 / ZOOM_STEP : ZOOM_STEP);
    } else if (name === 'back' || name === 'forward') {
      this.scrollTo((this.anchor ?? this.layout.liveSlot) + (name === 'back' ? -slots : slots));
    }
  }

  // Shows `slot` as the newest; the live slot, or anything beyond it, follows the market.
  scrollTo(slot) {
    const newest = Math.max(OLDEST, Math.round(slot));
    this.anchor = newest >= this.layout.liveSlot ? null : newest;
  }

  // Shows `factor` times as many slots, up to the whole market so far, keeping the one under `pointer` in place, or the
  // newest one by default.
  zoom(factor, pointer = this.layout.plot) {
    const { firstSlot, slotWidth, plot, most } = this.layout;
    const slot = firstSlot + pointer / slotWidth;
    this.visible = Math.round(Math.min(most, Math.max(ZOOM.min, this.visible * factor)));
    this.scrollTo(slot - (pointer / plot) * (this.visible + RIGHT_PAD) + this.visible - 1);
  }

  listen() {
    const canvas = this.canvas;
    const position = (event) => {
      const box = canvas.getBoundingClientRect();
      return { x: event.clientX - box.left, y: event.clientY - box.top };
    };
    const orderAt = (point) => this.orderBoxes.find((box) =>
      point.x >= box.left && point.x <= box.right && point.y >= box.top && point.y <= box.bottom);
    canvas.addEventListener('pointermove', (event) => {
      this.hover = position(event);
      if (this.orderDrag && this.layout) {
        this.orderDrag.target = Math.max(1, Math.round(this.layout.priceAt(this.hover.y)));
        return;
      }
      if (!this.drag) {
        const box = orderAt(this.hover);
        canvas.style.cursor = !box ? '' : box.kind === 'cancel' ? 'pointer' : box.draggable ? 'ns-resize' : 'default';
      }
      if (this.drag && this.layout) {
        this.scrollTo(this.drag.anchor + (this.drag.x - this.hover.x) / this.layout.slotWidth);
      }
    });
    canvas.addEventListener('pointerleave', () => {
      this.hover = null;
    });
    canvas.addEventListener('pointerdown', (event) => {
      if (!this.layout) {
        return;
      }
      canvas.setPointerCapture(event.pointerId);
      const box = orderAt(position(event));
      if (box?.kind === 'cancel') {
        this.pressed = box.id;
        return;
      }
      if (box?.draggable) {
        this.orderDrag = { id: box.id, price: box.price, target: box.price, remaining: box.remaining };
        return;
      }
      this.drag = { x: position(event).x, anchor: this.anchor ?? this.layout.liveSlot };
      canvas.classList.add('dragging');
    });
    const release = (event) => {
      if (this.pressed !== null && event.type === 'pointerup') {
        const box = orderAt(position(event));
        if (box?.kind === 'cancel' && box.id === this.pressed) {
          this.handlers.cancel(box.id);
        }
      }
      if (this.orderDrag && event.type === 'pointerup' && this.orderDrag.target !== this.orderDrag.price) {
        this.handlers.move(this.orderDrag.id, this.orderDrag.target, this.orderDrag.remaining);
      }
      this.pressed = null;
      this.orderDrag = null;
      this.drag = null;
      canvas.classList.remove('dragging');
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('dblclick', () => this.goLive());
    canvas.addEventListener('wheel', (event) => {
      if (this.layout) {
        event.preventDefault();
        this.zoom(Math.exp(event.deltaY * 0.0015), position(event).x);
      }
    }, { passive: false });
    // A finger moving up or down the chart scrolls the page, except on an order's label, which it drags.
    canvas.addEventListener('touchstart', (event) => {
      if (event.touches.length === 1 && orderAt(position(event.touches[0]))) {
        event.preventDefault();
      }
    }, { passive: false });
    const keys = { ArrowLeft: 'back', ArrowRight: 'forward', ArrowUp: 'in', ArrowDown: 'out' };
    canvas.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || !(event.key in keys || event.key === 'End')) {
        return;
      }
      event.preventDefault();
      if (event.key === 'End') {
        this.goLive();
      } else {
        this.move(keys[event.key]);
      }
    });
  }

  draw({ view, history, config, overlay }) {
    const { context, width, height } = surface(this.canvas);
    this.orderBoxes = [];
    const timeframe = this.timeframe;
    const length = timeframe * 1e9;
    const bars = history.bars(timeframe);
    const plot = width - AXIS;
    const top = sizeOf(this.legend).height + ABOVE;
    const bottom = height - TIME_AXIS;
    const volumeTop = bottom - Math.max(36, Math.round((bottom - top) * 0.18));
    const priceBottom = volumeTop - 12;

    const liveSlot = Math.floor(view.time / length);
    if (this.fit) {
      // A short history, or a narrow screen, gets fewer and wider candles.
      this.visible = Math.max(ZOOM.min, Math.min(ZOOM.initial, Math.floor(plot / ROOMY),
        Math.max(liveSlot + 1, (config.least ?? 0) / timeframe)));
      this.fit = false;
    }
    const lastSlot = this.anchor ?? liveSlot;
    const firstSlot = lastSlot - this.visible + 1;
    const slotWidth = plot / (this.visible + RIGHT_PAD);
    const xOfSlot = (slot) => (slot - firstSlot + 0.5) * slotWidth;
    const xOfTime = (time) => (time / length - firstSlot) * slotWidth;
    const most = Math.min(ZOOM.max, Math.max(ZOOM.initial, liveSlot + 1));
    this.layout = { plot, top, bottom, firstSlot, lastSlot, slotWidth, liveSlot, most, length, xOfSlot, xOfTime,
      priceAt: () => 0 };
    this.liveButton.hidden = this.anchor === null;
    this.enable('in', this.visible > ZOOM.min);
    this.enable('out', this.visible < most);
    this.enable('back', firstSlot > 0);
    this.enable('forward', this.anchor !== null);

    const first = lowerBound(bars, firstSlot * length);
    const end = lowerBound(bars, (lastSlot + 1) * length);
    const shown = bars.slice(first, end);

    this.drawSessions(context, config);
    if (bars.length === 0) {
      this.legendFor(view, null, null);
      context.font = font(13);
      context.fillStyle = palette.muted;
      context.textAlign = 'center';
      context.fillText('Waiting for the opening auction to trade…', plot / 2, (top + priceBottom) / 2);
      context.textAlign = 'left';
      this.drawTimeAxis(context, config);
      return;
    }

    // The price range of what is shown, eased so that new highs and lows don't jolt the chart.
    let low = Infinity;
    let high = -Infinity;
    for (const bar of shown) {
      low = Math.min(low, bar[3], this.show.fair ? bar[6] : Infinity, this.show.vwap && bar[7] ? bar[7] : Infinity);
      high = Math.max(high, bar[2], this.show.fair ? bar[6] : -Infinity, this.show.vwap && bar[7] ? bar[7] : -Infinity);
    }
    if (!Number.isFinite(low)) {
      low = bars.at(-1)[3];
      high = bars.at(-1)[2];
    }
    const padding = Math.max(3, (high - low) * 0.08);
    const target = { low: low - padding, high: high + padding };
    if (!this.range || this.drag) {
      this.range = target;
    } else {
      this.range.low += (target.low - this.range.low) * 0.25;
      this.range.high += (target.high - this.range.high) * 0.25;
    }
    const range = this.range;
    const y = (value) => top + ((range.high - value) / (range.high - range.low)) * (priceBottom - top);
    const priceAt = (pixel) => range.high - ((pixel - top) / (priceBottom - top)) * (range.high - range.low);
    this.layout.priceAt = priceAt;

    // Grid lines at round prices, and the column of the candle under the pointer.
    const step = priceStep(range.high - range.low, Math.max(2, Math.floor((priceBottom - top) / 30)));
    const gridPrices = [];
    context.strokeStyle = palette.grid;
    context.beginPath();
    for (let value = Math.ceil(range.low / step) * step; value <= range.high; value += step) {
      gridPrices.push(value);
      context.moveTo(0, crisp(y(value)));
      context.lineTo(plot, crisp(y(value)));
    }
    context.stroke();
    const hoverSlot = this.hover ? Math.floor(firstSlot + this.hover.x / slotWidth) : -1;
    const pointing = hoverSlot >= 0 && !this.drag && !this.orderDrag && this.hover.x < plot && this.hover.y < bottom;
    const hover = pointing ? this.hover : null;
    this.drawTimeAxis(context, config, hover ? xOfSlot(hoverSlot) : null);
    if (hover) {
      context.fillStyle = palette.hover;
      context.fillRect(xOfSlot(hoverSlot) - slotWidth / 2, top, slotWidth, bottom - top);
    }

    this.drawCandles(context, shown, y, overlay?.holdings ? null : volumeTop);
    if (overlay?.holdings) {
      this.drawHoldings(context, overlay.holdings, volumeTop);
    }

    // The VWAP, which starts over each day, and the fair value through every bar.
    const dayLength = config.dayLength;
    if (this.show.vwap) {
      this.line(context, shown, 7, y, palette.vwap, [], (bar, previous) =>
        Math.floor(bar[0] / dayLength) !== Math.floor(previous[0] / dayLength));
    }
    if (this.show.fair) {
      this.line(context, shown, 6, y, palette.fair, [6, 4], () => false);
    }

    this.drawCrosses(context, view.crosses, config, y);

    // During a call auction, the price its uncross would trade at now.
    if (view.auction && this.anchor === null) {
      this.level(context, y(view.auction.price), palette.auction, [6, 4]);
      context.font = font(11.5, 650);
      caption(context, 'Uncross now', 10, y(view.auction.price) - 7, palette.auction);
    }

    // The last price, and the price under the pointer, tagged on the axis.
    const last = view.last ?? bars.at(-1)[4];
    const lastBar = bars.at(-1);
    const rising = lastBar[4] >= lastBar[1];
    const tags = [];
    if (this.anchor === null) {
      this.level(context, y(last), rising ? palette.buy : palette.sell, [3, 3]);
      tags.push({ y: y(last), text: price(last), background: rising ? palette.buyFill : palette.sellFill,
        color: rising ? palette.onBuy : palette.onSell });
    }
    if (this.show.fair) {
      tags.push({ y: y(view.fair), text: price(view.fair), background: palette.fair, color: palette.surface });
    }
    if (view.auction && this.anchor === null) {
      tags.push({ y: y(view.auction.price), text: price(view.auction.price), background: palette.auction,
        color: palette.surface });
    }
    if (overlay) {
      this.drawFills(context, overlay.fills, shown, y);
      this.drawOverlay(context, overlay, y, priceBottom, tags);
    }
    if (hover) {
      tags.push({ y: hover.y, text: price(Math.round(priceAt(hover.y))), background: palette.text2,
        color: palette.surface });
    }
    // Spread the tags apart when they would overlap, keeping their order, then label the grid lines they leave free.
    tags.sort((a, b) => a.y - b.y);
    for (let index = 1; index < tags.length; index += 1) {
      tags[index].y = Math.max(tags[index].y, tags[index - 1].y + 21);
    }
    context.font = font(12);
    context.fillStyle = palette.text2;
    for (const value of gridPrices) {
      if (tags.every((other) => Math.abs(other.y - y(value)) > 17)) {
        context.fillText(price(value), plot + 12, crisp(y(value)) + 4);
      }
    }
    for (const label of tags) {
      tag(context, label.text, plot + 6, Math.min(bottom - 10, Math.max(10, label.y)), label.background, label.color);
    }

    const candle = hover ? bars[lowerBound(bars, hoverSlot * length)] : undefined;
    const hovered = candle && candle[0] === hoverSlot * length ? candle : null;
    if (hover) {
      this.drawCrosshair(context, hover, hoverSlot, config);
    }
    if (hovered) {
      // At the end of the chart away from the candle, so that the candles around it stay in sight.
      const under = y((hovered[2] + hovered[3]) / 2) < (top + priceBottom) / 2;
      this.drawCard(context, hovered, overlay?.fills ?? [], under ? bottom : top, config);
    }
    // The legend follows the pointer, or else shows the newest bar in view, each against the bar before.
    const focus = hovered ?? (this.anchor === null ? bars.at(-1) : shown.at(-1));
    this.legendFor(view, focus ?? null, focus ? bars[lowerBound(bars, focus[0]) - 1] ?? null : null);
  }

  // The figures of the candle under the pointer, and what the visitor traded in it.
  drawCard(context, [start, open, high, low, close, volume, fair], fills, at, config) {
    const { plot, top, bottom, length, xOfSlot } = this.layout;
    const lines = [['Open', price(open)], ['High', price(high)], ['Low', price(low)],
      ['Close', price(close), close >= open ? palette.buy : palette.sell], ['Volume', grouped(volume)]];
    if (this.show.fair) {
      lines.push(['Fair value', price(fair), palette.fair]);
    }
    for (const { slot, side, shares, cost } of fillsBySlot(fills, length)) {
      if (slot === start / length) {
        lines.push([side === 'BUY' ? 'You bought' : 'You sold',
          `${grouped(shares)} at ${(cost / shares / 100).toFixed(2)}`, side === 'BUY' ? palette.buy : palette.sell]);
      }
    }
    const time = timeLabel(start, config, this.timeframe);
    const span = this.timeframe === 1 ? '' : `, ${this.timeframe === 60 ? '1 minute' : `${this.timeframe} seconds`}`;
    const bounds = { left: 4, right: plot - 4, top: top + 4, bottom: bottom - 4 };
    card(context, xOfSlot(start / length), at, bounds, `${time}${span}`, lines);
  }

  // A dashed line across the chart at one price.
  level(context, at, color, dash, opacity = 0.85) {
    context.setLineDash(dash);
    context.strokeStyle = color;
    context.globalAlpha = opacity;
    context.beginPath();
    context.moveTo(0, crisp(at));
    context.lineTo(this.layout.plot, crisp(at));
    context.stroke();
    context.setLineDash([]);
    context.globalAlpha = 1;
  }

  // The candles, over their volume along the bottom, scaled to its peak in view, unless something else is there.
  drawCandles(context, shown, y, volumeTop) {
    const { bottom, slotWidth, xOfSlot, length } = this.layout;
    let body = Math.max(1, Math.round(Math.min(slotWidth * 0.72, 28)));
    const wick = body >= 12 ? 2 : 1;
    body -= body > 1 && (body - wick) % 2 !== 0 ? 1 : 0;  // so that the wick sits exactly in the middle
    const radius = body >= 8 ? 2 : 0;
    const loudest = Math.max(1, ...shown.map((bar) => bar[5]));
    const box = (left, top, height, corners) => {
      context.beginPath();
      context.roundRect(left, top, body, height, corners);
      context.fill();
    };
    for (const bar of shown) {
      const left = Math.round(xOfSlot(bar[0] / length) - body / 2);
      context.fillStyle = bar[4] >= bar[1] ? palette.buy : palette.sell;
      if (volumeTop !== null) {
        const size = Math.max(1, Math.round((bar[5] / loudest) * (bottom - volumeTop - 2)));
        context.globalAlpha = 0.42;
        box(left, bottom - size, size, [radius, radius, 0, 0]);
        context.globalAlpha = 1;
      }
      const high = Math.round(y(bar[2]));
      context.fillRect(left + (body - wick) / 2, high, wick, Math.max(1, Math.round(y(bar[3])) - high));
      const top = Math.round(y(Math.max(bar[1], bar[4])));
      box(left, top, Math.max(1, Math.round(y(Math.min(bar[1], bar[4]))) - top), radius);
    }
    if (volumeTop !== null) {
      context.font = font(11.5);
      caption(context, `Volume · peak ${compact(loudest)}`, 10, volumeTop + 7, palette.muted);
    }
  }

  // The crosshair, snapped to the slot under the pointer, with its time on the axis.
  drawCrosshair(context, hover, slot, config) {
    const { plot, top, bottom, xOfSlot, length } = this.layout;
    const x = xOfSlot(slot);
    context.strokeStyle = palette.crosshair;
    context.setLineDash([4, 4]);
    context.beginPath();
    context.moveTo(crisp(x), top - 8);
    context.lineTo(crisp(x), bottom);
    context.moveTo(0, crisp(hover.y));
    context.lineTo(plot, crisp(hover.y));
    context.stroke();
    context.setLineDash([]);
    const label = timeLabel(slot * length, config, this.timeframe);
    context.font = font(12, 650);
    const width = Math.ceil(context.measureText(label).width) + 14;
    const left = Math.round(Math.min(plot - width, Math.max(0, x - width / 2)));
    context.fillStyle = palette.text2;
    context.beginPath();
    context.roundRect(left, bottom + 3, width, 20, 5);
    context.fill();
    context.fillStyle = palette.surface;
    context.fillText(label, left + 7, bottom + 17);
  }

  // Greys out a button that has nothing left to do. It stays focusable, since that can change at any moment.
  enable(name, able) {
    const value = String(!able);
    if (this.tools[name].getAttribute('aria-disabled') !== value) {
      this.tools[name].setAttribute('aria-disabled', value);
    }
  }

  // Who held what, a strip for each side: long in the color of buying and short in that of selling, and fuller the more
  // they held. Each is given as [time, shares] for every change, up to a last time.
  drawHoldings(context, holdings, top) {
    const { plot, bottom, xOfTime } = this.layout;
    const height = (bottom - top - 2) / holdings.length;
    holdings.forEach(({ name, changes, until, most }, row) => {
      const strip = top + row * height;
      context.fillStyle = palette.hover;
      context.fillRect(0, strip + 1, plot, height - 3);
      changes.forEach(([time, shares], index) => {
        const left = Math.max(0, xOfTime(time));
        const right = Math.min(plot, xOfTime(changes[index + 1]?.[0] ?? until));
        if (shares !== 0 && right > left) {
          context.fillStyle = faded(shares > 0 ? palette.buy : palette.sell, 0.2 + 0.7 * Math.min(1, Math.abs(shares) / most));
          context.fillRect(left, strip + 1, right - left, height - 3);
        }
      });
      context.font = font(11.5, 650);
      caption(context, name, 10, strip + height / 2 + 3, palette.text);
    });
  }

  // The visitor's fills: a dot at the price, and a B under the candle or an S over it, one for all of a side's fills in
  // the candle. Where the marks of neighbouring candles would overlap, the newest one shows.
  drawFills(context, fills, shown, y) {
    const { firstSlot, lastSlot, xOfSlot, length } = this.layout;
    const nearest = { BUY: Infinity, SELL: Infinity };
    for (const { slot, side, shares, cost } of fillsBySlot(fills, length)) {
      const bar = shown[lowerBound(shown, slot * length)];
      if (slot < firstSlot || slot > lastSlot || !bar) {
        continue;
      }
      const buy = side === 'BUY';
      const x = xOfSlot(slot);
      dot(context, x, y(cost / shares), 3, buy ? palette.buy : palette.sell);
      if (nearest[side] - x < MARK + 2) {
        continue;
      }
      nearest[side] = x;
      const left = Math.round(x - MARK / 2);
      const top = Math.round(buy ? y(bar[3]) + 9 : y(bar[2]) - 9 - MARK);
      context.beginPath();
      context.roundRect(left, top, MARK, MARK, 5);
      context.strokeStyle = palette.surface;
      context.lineWidth = 3;
      context.stroke();
      context.lineWidth = 1;
      context.fillStyle = buy ? palette.buyFill : palette.sellFill;
      context.fill();
      context.fillStyle = buy ? palette.onBuy : palette.onSell;
      context.font = font(11, 750);
      context.textAlign = 'center';
      context.fillText(buy ? 'B' : 'S', x, top + 12);
      context.textAlign = 'left';
    }
  }

  // The position's average price and the working orders, as lines across the chart with a label at the left: what the
  // position is worth now, and for each order its size, its type, and a × that cancels it.
  drawOverlay(context, overlay, y, priceBottom, tags) {
    const inView = (at) => at >= this.layout.top - 10 && at <= priceBottom + 4;
    const labels = [];
    if (overlay.position && inView(y(overlay.position.average))) {
      const { shares, average, unrealized } = overlay.position;
      this.level(context, y(average), palette.accent, [2, 3], 1);
      labels.push({ y: y(average), color: palette.accent, words: [
        [`${shares > 0 ? 'Long' : 'Short'} ${compact(Math.abs(shares))}`, palette.text],
        [money(unrealized), unrealized > 0.5 ? palette.buy : unrealized < -0.5 ? palette.sell : palette.text2],
      ] });
      tags.push({ y: y(average), text: (average / 100).toFixed(2), background: palette.accent,
        color: palette.onAccent });
    }

    for (const [id, , side, type, , , limit, stop, , , remaining] of overlay.orders) {
      if (type === 'MARKET') {
        continue;  // queued for the uncross: no price of its own
      }
      // The price that matters: the limit, or for stops the trigger.
      const orderPrice = type === 'LIMIT' ? limit : stop;
      const dragging = this.orderDrag?.id === id;
      const shown = dragging ? this.orderDrag.target : orderPrice;
      if (!inView(y(shown))) {
        continue;
      }
      const buy = side === 'BUY';
      const color = buy ? palette.buy : palette.sell;
      this.level(context, y(shown), color, type === 'LIMIT' ? [6, 4] : [2, 3], 1);
      const target = dragging ? ` → ${price(shown)}` : '';
      labels.push({ id, y: y(shown), color, draggable: type === 'LIMIT', price: orderPrice, remaining,
        words: [[`${buy ? 'Buy' : 'Sell'} ${compact(remaining)} ${ORDER_TYPES[type]}${target}`, color]] });
      tags.push({ y: y(shown), text: price(shown), background: buy ? palette.buyFill : palette.sellFill,
        color: buy ? palette.onBuy : palette.onSell });
    }

    labels.sort((a, b) => a.y - b.y);
    const reach = byFinger() ? 11 : 1;  // how far around a label it still counts as pressed
    let previous = -Infinity;
    for (const { id, y: at, color, words, ...order } of labels) {
      const top = Math.round(Math.max(at - LABEL / 2, previous + 3));
      const bottom = top + LABEL;
      previous = bottom;
      context.font = font(11.5, 650);
      const width = Math.ceil(words.reduce((sum, [part]) => sum + context.measureText(part).width + 8, 10));
      const cancel = id === undefined ? 0 : LABEL;
      // An opaque label tinted with the line's color, over whatever the chart has there.
      context.beginPath();
      context.roundRect(8.5, top + 0.5, width + cancel, LABEL - 1, 6);
      context.fillStyle = palette.surface;
      context.fill();
      context.fillStyle = faded(color, 0.16);
      context.fill();
      context.strokeStyle = color;
      context.stroke();
      let left = 17;
      for (const [part, tint] of words) {
        context.fillStyle = tint;
        context.fillText(part, left, top + 15);
        left += context.measureText(part).width + 8;
      }
      if (id === undefined) {
        continue;
      }
      // The ×, behind a divider, cancels the order.
      const divider = 8 + width;
      context.strokeStyle = faded(color, 0.5);
      context.beginPath();
      context.moveTo(crisp(divider), top + 4);
      context.lineTo(crisp(divider), bottom - 4);
      context.stroke();
      context.font = font(14, 600);
      context.fillStyle = color;
      context.fillText('×', divider + 7, top + 16);
      this.orderBoxes.push(
        { id, ...order, kind: 'drag', left: 8, right: divider, top: top - reach, bottom: bottom + reach },
        { id, kind: 'cancel', left: divider, right: divider + cancel + reach, top: top - reach,
          bottom: bottom + reach });
    }
  }

  // A series through the bars' centres, broken where `breaks` says so or where a value is missing. An outline in the
  // panel's own color lifts it off the candles it crosses, unless they are too thin to cross.
  line(context, bars, field, y, color, dash, breaks) {
    const { slotWidth, xOfSlot, length } = this.layout;
    const path = new Path2D();
    let previous = null;
    for (const bar of bars) {
      const value = bar[field];
      if (value === null || value === undefined) {
        previous = null;
        continue;
      }
      const x = xOfSlot(bar[0] / length);
      if (previous && !breaks(bar, previous)) {
        path.lineTo(x, y(value));
      } else {
        path.moveTo(x, y(value));
      }
      previous = bar;
    }
    const thin = slotWidth < 4;
    context.save();
    context.lineJoin = 'round';
    if (!thin) {
      context.strokeStyle = faded(palette.surface, 0.6);
      context.lineWidth = 5;
      context.stroke(path);
    }
    context.strokeStyle = color;
    context.lineWidth = thin ? 1.25 : 2;
    context.setLineDash(thin ? [] : dash);
    context.stroke(path);
    context.restore();
  }

  // Each day's opening and closing auctions shaded amber, and the close grey, labelled when there is room.
  drawSessions(context, config) {
    const { plot, top, bottom, firstSlot, lastSlot, xOfTime, length } = this.layout;
    const { dayLength, opening, continuous, closing } = config;
    const from = Math.max(0, firstSlot * length);
    const to = (lastSlot + 1 + RIGHT_PAD) * length;
    let labelEnd = -Infinity;  // where the last label drawn ends, so labels never overprint
    for (let day = Math.floor(from / dayLength) * dayLength; day < to; day += dayLength) {
      const bands = config.bands ?? [
        [day, day + opening, true, 'OPENING AUCTION', 'OPEN'],
        [day + opening + continuous, day + opening + continuous + closing, true, 'CLOSING AUCTION', 'CLOSE'],
        [day + opening + continuous + closing, day + dayLength, false, 'CLOSED', ''],
      ];
      for (const [start, end, auction, long, short] of bands) {
        const left = Math.max(0, xOfTime(start));
        const right = Math.min(plot, xOfTime(end));
        if (right <= left) {
          continue;
        }
        // Narrow bands fade, so that a zoomed-out chart isn't striped with them.
        context.fillStyle = auction ? palette.auctionSoft : palette.hover;
        context.globalAlpha = (auction ? 0.55 : 1) * Math.min(1, (right - left) / 10);
        context.fillRect(left, top - 16, right - left, bottom - top + 16);
        context.globalAlpha = 1;
        // The short label may spill past a narrow band, if it overprints no other label.
        context.font = font(10, 700);
        const label = context.measureText(long).width + 10 <= right - left ? long : right - left >= 6 ? short : '';
        const half = context.measureText(label).width / 2;
        const center = Math.min(plot - half - 2, Math.max(half + 2, (left + right) / 2));
        if (label && center - half > labelEnd + 6) {
          context.fillStyle = auction ? palette.auction : palette.muted;
          context.textAlign = 'center';
          context.fillText(label, center, top - 5);
          context.textAlign = 'left';
          labelEnd = center + half;
        }
      }
    }
  }

  // Leaves out the labels around `taken`, where the time under the pointer goes.
  drawTimeAxis(context, config, taken = null) {
    const { plot, top, bottom, firstSlot, lastSlot, slotWidth, xOfTime, length } = this.layout;
    const span = (lastSlot - firstSlot + 1) * this.timeframe;
    const step = TIME_STEPS.find((seconds) => (seconds / span) * plot >= 76) ?? TIME_STEPS.at(-1);
    const stepLength = step * 1e9;
    const from = Math.max(0, firstSlot * length);
    const to = (lastSlot + 1) * length;
    const baseline = bottom + 17;
    const free = (x) => taken === null || Math.abs(x - taken) > 48;
    // Day boundaries first, while they are far enough apart to label.
    const days = [];
    context.textAlign = 'center';
    if (!config.label && (config.dayLength / length) * slotWidth >= 70) {
      for (let day = Math.ceil(from / config.dayLength) * config.dayLength; day <= to; day += config.dayLength) {
        const x = xOfTime(day);
        if (x >= 24 && x <= plot - 24) {
          days.push(x);
          context.strokeStyle = palette.borderStrong;
          context.beginPath();
          context.moveTo(crisp(x), top - 16);
          context.lineTo(crisp(x), bottom);
          context.stroke();
          context.font = font(11.5, 700);
          context.fillStyle = palette.text;
          if (free(x)) {
            context.fillText(`Day ${Math.floor(day / config.dayLength) + 1}`, x, baseline);
          }
        }
      }
    }
    context.font = font(11.5);
    context.strokeStyle = palette.grid;
    context.fillStyle = palette.text2;
    const origin = config.origin ?? 0;  // where round times are counted from
    for (let time = Math.ceil((from - origin) / stepLength) * stepLength + origin; time <= to; time += stepLength) {
      const x = xOfTime(time);
      if (x < 24 || x > plot - 24 || days.some((day) => Math.abs(day - x) < 48)) {
        continue;
      }
      context.beginPath();
      context.moveTo(crisp(x), top);
      context.lineTo(crisp(x), bottom);
      context.stroke();
      if (free(x)) {
        context.fillText(timeLabel(time, config, step), x, baseline);
      }
    }
    context.textAlign = 'left';
    context.strokeStyle = palette.borderStrong;
    context.beginPath();
    context.moveTo(0, crisp(bottom));
    context.lineTo(plot, crisp(bottom));
    context.stroke();
  }

  // Amber diamonds at each auction's single price, labelled with its volume when an evening's close and the next
  // morning's open are far enough apart to read, and the label overprints no other.
  drawCrosses(context, crosses, config, y) {
    const { plot, top, firstSlot, lastSlot, slotWidth, xOfSlot, length } = this.layout;
    const placed = [];
    for (const [time, crossPrice, volume] of crosses) {
      const slot = Math.floor(time / length);
      if (slot < firstSlot || slot > lastSlot) {
        continue;
      }
      const x = xOfSlot(slot);
      const at = y(crossPrice);
      context.fillStyle = palette.auctionFill;
      context.strokeStyle = palette.surface;
      context.lineWidth = 2;
      context.beginPath();
      context.moveTo(x, at - 6);
      context.lineTo(x + 6, at);
      context.lineTo(x, at + 6);
      context.lineTo(x - 6, at);
      context.closePath();
      context.stroke();
      context.fill();
      context.lineWidth = 1;
      if (((config.closed + config.opening) / length) * slotWidth >= 40) {
        const opening = time % config.dayLength === config.opening;
        const label = `${opening ? 'Open' : 'Close'} ${compact(volume)}`;
        context.font = font(11, 650);
        const width = context.measureText(label).width + 12;
        const left = Math.min(plot - width - 2, Math.max(2, x - width / 2));
        // Above the marker, unless that would run into the session labels at the top.
        const labelTop = at - 28 < top ? at + 11 : at - 28;
        const box = { left, right: left + width, top: labelTop, bottom: labelTop + 17 };
        if (placed.every((other) => box.right + 4 < other.left || box.left - 4 > other.right ||
          box.bottom + 2 < other.top || box.top - 2 > other.bottom)) {
          placed.push(box);
          context.beginPath();
          context.roundRect(left, box.top, width, 17, 5);
          context.fillStyle = palette.surface;
          context.fill();
          context.fillStyle = palette.auctionSoft;
          context.fill();
          context.fillStyle = palette.auction;
          context.fillText(label, left + 6, box.top + 12.5);
        }
      }
    }
  }

  legendFor(view, bar, previous) {
    const fields = this.legendFields ??= Object.fromEntries(
      [...this.legend.querySelectorAll('[data-field]')].map((node) => [node.dataset.field, node]));
    text(fields.symbol, view.symbol);
    text(fields.timeframe, this.timeframe === 60 ? '1m' : `${this.timeframe}s`);
    text(fields.open, bar ? price(bar[1]) : '–');
    text(fields.high, bar ? price(bar[2]) : '–');
    text(fields.low, bar ? price(bar[3]) : '–');
    text(fields.close, bar ? price(bar[4]) : '–');
    text(fields.volume, bar ? grouped(bar[5]) : '–');
    const reference = previous ? previous[4] : bar?.[1];
    const change = bar ? bar[4] - reference : 0;
    text(fields.change, bar ? `${change >= 0 ? '+' : '−'}${price(Math.abs(change))} (${change >= 0 ? '+' : '−'}${Math.abs((100 * change) / reference).toFixed(2)}%)` : '');
    fields.change.className = `legend-change ${change > 0 ? 'up' : change < 0 ? 'down' : ''}`;
    if (fields.fair) {
      text(fields.fair, price(bar?.[6] ?? view.fair));
    }
    if (fields.vwap) {
      const vwap = bar ? bar[7] : view.vwap;
      text(fields.vwap, vwap === null || vwap === undefined ? '–' : (vwap / 100).toFixed(2));
    }
  }
}

// The visitor's fills summed by candle and side, newest candle first.
function fillsBySlot(fills, length) {
  const groups = new Map();
  for (const [, time, , , side, fillPrice, quantity] of fills) {
    const slot = Math.floor(time / length);
    const key = `${slot}${side}`;
    const group = groups.get(key) ?? { slot, side, shares: 0, cost: 0 };
    group.shares += quantity;
    group.cost += quantity * fillPrice;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.slot - a.slot);
}

// A time on the axis, as the market labels its own, or else the day where a day starts and otherwise the time of day, to
// the precision the step needs.
function timeLabel(time, { label, dayLength }, step) {
  if (label) {
    return label(time);
  }
  const day = Math.floor(time / dayLength) + 1;
  if (time % dayLength === 0) {
    return `Day ${day}`;
  }
  return step >= dayLength / 1e9 ? `Day ${day} ${clock(time, dayLength / 1e9, 0)}` : clock(time, dayLength / 1e9, 0);
}
