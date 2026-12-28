// The depth chart: each side's cumulative size outward from the best price, as filled steps around the mid price, with
// each side's total above it and the visitor's own orders marked on the curves. The pointer reads out the size and
// value up to its price: one side's in continuous trading, and during a call auction both curves, whose crossing is the
// uncross.
import { caption, card, crisp, dot, faded, font, niceStep, priceStep, surface } from './canvas.js';
import { compact, grouped, price } from './format.js';
import { palette } from './palette.js';

const AXIS = 24;  // height of the price axis along the bottom
const TOP = 30;  // room above the curves for the sides' totals

const sizeOfAll = (levels) => levels.reduce((sum, level) => sum + level[1], 0);
const valueOfAll = (levels) => levels.reduce((sum, level) => sum + level[0] * level[1], 0);

export class DepthChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.hover = null;
    canvas.addEventListener('pointermove', (event) => {
      const box = canvas.getBoundingClientRect();
      this.hover = { x: event.clientX - box.left, y: event.clientY - box.top };
    });
    canvas.addEventListener('pointerleave', () => {
      this.hover = null;
    });
  }

  // `orders` are the visitor's working orders on this symbol.
  draw(view, orders = []) {
    const { context, width, height } = surface(this.canvas);
    const { bids, asks } = view;
    if (bids.length === 0 && asks.length === 0) {
      return;
    }
    // During a call auction the book may cross: the chart then centres on the uncross price, where the buyers' curve
    // meets the sellers'.
    const bestBid = bids[0]?.[0] ?? asks[0][0];
    const bestAsk = asks[0]?.[0] ?? bids[0][0];
    const mid = view.auction ? view.auction.price : (bestBid + bestAsk) / 2;
    const reach = Math.max(1, mid - (bids.at(-1)?.[0] ?? mid), (asks.at(-1)?.[0] ?? mid) - mid);
    const buyers = sizeOfAll(bids);
    const sellers = sizeOfAll(asks);
    const most = Math.max(1, buyers, sellers) * 1.04;
    const bottom = height - AXIS;
    const x = (value) => ((value - (mid - reach)) / (2 * reach)) * width;
    const y = (size) => bottom - (size / most) * (bottom - TOP);

    // Grid lines at round sizes and prices.
    const step = niceStep(most, Math.max(2, Math.floor((bottom - TOP) / 48)));
    const priceGap = priceStep(2 * reach, Math.max(2, Math.floor(width / 70)));
    const prices = [];
    for (let value = Math.ceil((mid - reach) / priceGap) * priceGap; value <= mid + reach; value += priceGap) {
      if (x(value) >= 26 && x(value) <= width - 26) {
        prices.push(value);
      }
    }
    context.strokeStyle = palette.grid;
    context.beginPath();
    for (let size = step; size < most; size += step) {
      context.moveTo(0, crisp(y(size)));
      context.lineTo(width, crisp(y(size)));
    }
    for (const value of prices) {
      context.moveTo(crisp(x(value)), TOP);
      context.lineTo(crisp(x(value)), bottom);
    }
    context.stroke();

    this.side(context, bids, x, y, bottom, palette.buy, mid - reach);
    this.side(context, asks, x, y, bottom, palette.sell, mid + reach);

    // The mid price, the axes' labels, and each side's total.
    context.setLineDash([3, 4]);
    context.strokeStyle = view.auction ? palette.auction : palette.muted;
    context.beginPath();
    context.moveTo(crisp(x(mid)), TOP - 6);
    context.lineTo(crisp(x(mid)), bottom);
    context.stroke();
    context.setLineDash([]);
    context.font = font(11.5);
    for (let size = step; size < most; size += step) {
      caption(context, compact(size), width - 8, y(size) + 4, palette.muted, 'right');
    }
    context.fillStyle = palette.text2;
    context.textAlign = 'center';
    for (const value of prices) {
      context.fillText(price(value), x(value), height - 8);
    }
    context.textAlign = 'left';
    const named = width >= 290;  // a narrower chart has room for the figures alone, in their sides' colors
    context.font = font(12, 650);
    caption(context, `${named ? 'Buyers ' : ''}${compact(buyers)}`, 12, 18, palette.buy);
    caption(context, `${named ? 'Sellers ' : ''}${compact(sellers)}`, width - 12, 18, palette.sell, 'right');
    caption(context, view.auction ? `Uncross ${price(mid)}` : `Mid ${(mid / 100).toFixed(3)}`, x(mid), 18,
      view.auction ? palette.auction : palette.text2, 'center');

    // The visitor's resting orders, where they stand on their side's curve.
    for (const [, , side, , , , limit, , , , , status] of orders) {
      if (status === 'resting' && Math.abs(limit - mid) <= reach) {
        const ahead = side === 'BUY' ? bids.filter((level) => level[0] >= limit)
          : asks.filter((level) => level[0] <= limit);
        dot(context, x(limit), y(sizeOfAll(ahead)), 4.5, palette.accent);
      }
    }

    if (this.hover && this.hover.y < bottom) {
      this.readOut(context, view, mid, reach, width, bottom, y);
    }
  }

  readOut(context, view, mid, reach, width, bottom, y) {
    const at = Math.round(mid - reach + (this.hover.x / width) * 2 * reach);
    const buyers = view.bids.filter((level) => level[0] >= at);
    const sellers = view.asks.filter((level) => level[0] <= at);
    const lines = [];
    const dots = [];
    let title = price(at);
    if (view.auction) {
      lines.push(['Buyers at or above', grouped(sizeOfAll(buyers)), palette.buy],
        ['Sellers at or below', grouped(sizeOfAll(sellers)), palette.sell],
        ['Would trade here', grouped(Math.min(sizeOfAll(buyers), sizeOfAll(sellers)))]);
      dots.push([sizeOfAll(buyers), palette.buy], [sizeOfAll(sellers), palette.sell]);
    } else {
      // In the words of the order book's own readout: what taking everything up to this price would mean.
      const bidSide = at <= mid;
      const side = bidSide ? buyers : sellers;
      if (side.length === 0) {
        return;
      }
      title = `${bidSide ? 'Selling down to' : 'Buying up to'} ${price(at)}`;
      const shares = sizeOfAll(side);
      lines.push(['Shares', grouped(shares)], ['Average price', (valueOfAll(side) / shares / 100).toFixed(3)],
        ['Value', `$${compact(valueOfAll(side) / 100)}`]);
      dots.push([shares, bidSide ? palette.buy : palette.sell]);
    }

    context.strokeStyle = palette.crosshair;
    context.setLineDash([4, 4]);
    context.beginPath();
    context.moveTo(crisp(this.hover.x), TOP - 6);
    context.lineTo(crisp(this.hover.x), bottom);
    context.stroke();
    context.setLineDash([]);
    for (const [size, color] of dots) {
      dot(context, this.hover.x, y(size), 4.5, color);
    }
    card(context, this.hover.x, this.hover.y, { left: 4, right: width - 4, top: 4, bottom: bottom - 4 }, title, lines);
  }

  // One side as a filled staircase from the best price out to the edge of the chart. The fill is as strong at the foot
  // of a small side as of a large one, so that the thinner side of the book still shows.
  side(context, levels, x, y, bottom, color, edge) {
    if (levels.length === 0) {
      return;
    }
    let size = 0;
    context.beginPath();
    context.moveTo(x(levels[0][0]), bottom);
    for (const [levelPrice, quantity] of levels) {
      context.lineTo(x(levelPrice), y(size));
      size += quantity;
      context.lineTo(x(levelPrice), y(size));
    }
    context.lineTo(x(edge), y(size));
    context.save();
    context.lineWidth = 2;
    context.lineJoin = 'round';
    context.strokeStyle = color;
    context.stroke();
    context.lineTo(x(edge), bottom);
    context.closePath();
    const fill = context.createLinearGradient(0, y(size), 0, bottom);
    fill.addColorStop(0, faded(color, 0.34));
    fill.addColorStop(1, faded(color, 0.08));
    context.fillStyle = fill;
    context.fill();
    context.restore();
  }
}
