// The order book ladder: asks above, bids below, meeting at the spread, with as many levels as the panel has room for.
// Levels can be grouped into coarser price steps. Each row shades its share of the depth shown, flashes when its size
// changes, and under the pointer or the keyboard's focus reads out what sweeping the book down to it would cost.
import { arrowKeys, calm, element, icon, rowHeight, text } from './dom.js';
import { compact, grouped, price } from './format.js';

const FLASH_GAP = 140;  // milliseconds a row waits between flashes

export const GROUPINGS = [1, 5, 10, 25, 50];  // ticks per row

export class BookView {
  constructor(root, onPick) {
    this.onPick = onPick;
    this.tooltipId = `${root.id}-tooltip`;
    root.replaceChildren(element('div', 'columns', '<span>Price</span><span>Size</span><span>Orders</span>'));
    this.asks = element('div', 'book-side asks');
    this.mid = element('div', 'book-mid', `
      <span class="mid-price">${icon('arrow', 'tick')}<span class="mid-value">–</span></span>
      <span class="mid-note"></span>`);
    this.bids = element('div', 'book-side bids');
    this.gauge = element('div', 'imbalance', `
      <span class="imbalance-label buy">B <b>–</b></span>
      <span class="imbalance-bar"><i></i></span>
      <span class="imbalance-label sell"><b>–</b> S</span>`);
    root.append(this.asks, this.mid, this.bids, this.gauge);
    for (const [side, name] of [[this.asks, 'Asks'], [this.bids, 'Bids']]) {
      side.setAttribute('role', 'group');
      side.setAttribute('aria-label', `${name}: price, size, and orders`);
    }
    // The ladder is one stop in the tab order: the arrow keys climb it, and Enter picks a price as a click does.
    arrowKeys(root, '.level', { choose: false });
    this.midPrice = this.mid.querySelector('.mid-price');
    this.midValue = this.mid.querySelector('.mid-value');
    this.midNote = this.mid.querySelector('.mid-note');
    this.gaugeFill = this.gauge.querySelector('i');
    [this.gaugeBuy, this.gaugeSell] = this.gauge.querySelectorAll('b');
    this.tooltip = element('div', 'book-tooltip');
    this.tooltip.id = this.tooltipId;
    this.tooltip.setAttribute('role', 'tooltip');
    this.tooltip.hidden = true;
    document.body.append(this.tooltip);
    this.rows = 0;
    this.grouping = 1;
    this.lastPrice = null;
    this.sizes = new Map();  // the size last shown at each side and price, to flash changes
    this.hovered = null;
    new ResizeObserver(() => this.layout()).observe(this.asks);
    this.layout();
  }

  // The number of levels shown on each side.
  get levels() {
    return this.rows;
  }

  // Levels the engine should send, enough to fill every row once grouped.
  get depth() {
    return Math.max(24, this.rows * this.grouping);
  }

  setGrouping(ticks) {
    this.grouping = ticks;
    this.reset();
  }

  // A new symbol or grouping: start the flashes afresh.
  reset() {
    this.sizes.clear();
    this.lastPrice = null;
  }

  layout() {
    this.narrow = this.asks.clientWidth < 270;
    const rows = Math.max(3, Math.floor(this.asks.clientHeight / rowHeight()));
    if (rows !== this.rows) {
      this.rows = rows;
      this.askCells = this.build(this.asks, 'ask', rows);
      this.bidCells = this.build(this.bids, 'bid', rows);
      for (const { row } of this.askCells) {
        row.tabIndex = -1;
      }
      for (const { row, index } of this.bidCells) {
        row.tabIndex = index === 0 ? 0 : -1;  // Tab lands on the best bid
      }
    }
  }

  build(container, side, count) {
    const cells = [];
    for (let index = 0; index < count; index += 1) {
      const row = element('button', `level ${side}`, `
        <span class="depth-bar"></span><span class="bar"></span><span class="flash"></span>
        <span class="px"></span> <span class="size"></span> <span class="orders"></span>`);
      row.type = 'button';
      row.setAttribute('aria-describedby', this.tooltipId);
      const cell = {
        row,
        side,
        index,
        depthBar: row.children[0],
        bar: row.children[1],
        flash: row.children[2],
        price: row.children[3],
        size: row.children[4],
        orders: row.children[5],
        level: null,
        flashed: 0,
      };
      for (const event of ['mouseenter', 'focus']) {
        row.addEventListener(event, () => this.hover(cell));
      }
      for (const event of ['mouseleave', 'blur']) {
        row.addEventListener(event, () => this.hover(null));
      }
      row.addEventListener('click', () => cell.level && this.onPick?.(cell.level[0], side));
      cells.push(cell);
    }
    container.replaceChildren(...cells.map((cell) => cell.row));
    return cells;
  }

  // `orders` are the visitor's working orders on this symbol, marked on the levels they rest at.
  update(view, orders = []) {
    const count = this.rows;
    const asks = group(view.asks, this.grouping, Math.ceil).slice(0, count);
    const bids = group(view.bids, this.grouping, Math.floor).slice(0, count);
    this.mine = new Map();
    for (const [, , side, type, , , limit, , , , remaining, status] of orders) {
      if (type === 'LIMIT' && status === 'resting') {
        const key = side === 'BUY' ? `bid${Math.floor(limit / this.grouping) * this.grouping}`
          : `ask${Math.ceil(limit / this.grouping) * this.grouping}`;
        this.mine.set(key, (this.mine.get(key) ?? 0) + remaining);
      }
    }
    this.sides = { ask: asks, bid: bids };
    const largest = Math.max(1, ...asks.map((level) => level[1]), ...bids.map((level) => level[1]));
    const deepest = Math.max(1, total(asks), total(bids));
    const now = performance.now();
    this.shown = new Map();  // this frame's sizes, which the next frame compares against
    // Asks run from the highest shown down to the best, so the two best prices meet at the spread.
    let cumulative = 0;
    for (let index = 0; index < count; index += 1) {
      const level = asks[index];
      cumulative += level ? level[1] : 0;
      this.fill(this.askCells[count - 1 - index], level, largest, cumulative / deepest, now);
    }
    cumulative = 0;
    for (let index = 0; index < count; index += 1) {
      const level = bids[index];
      cumulative += level ? level[1] : 0;
      this.fill(this.bidCells[index], level, largest, cumulative / deepest, now);
    }
    this.sizes = this.shown;
    this.updateMid(view, bids, asks);
    this.updateGauge(bids, asks);
    this.readOut();
  }

  fill(cell, level, largest, depthShare, now) {
    cell.level = level ?? null;
    text(cell.price, level ? price(level[0]) : '');
    text(cell.size, level ? grouped(level[1]) : '');
    text(cell.orders, level ? level[2] : '');
    slide(cell.bar, level ? level[1] / largest : 0);
    slide(cell.depthBar, level ? depthShare : 0);
    const key = level ? `${cell.side}${level[0]}` : '';
    const mine = level ? this.mine.get(key) : undefined;
    cell.row.classList.toggle('mine', mine !== undefined);
    cell.row.title = mine === undefined ? '' : `Your order${mine > 0 ? `: ${grouped(mine)} shares` : ''}`;
    if (!level) {
      return;
    }
    // Flash a level whose size changed: in its side's color when it grew, neutral when it shrank.
    const before = this.sizes.get(key);
    this.shown.set(key, level[1]);
    if (before !== undefined && before !== level[1] && now - cell.flashed > FLASH_GAP && !calm()) {
      cell.flashed = now;
      cell.flash.className = `flash ${level[1] > before ? 'grew' : 'shrank'}`;
      // Faint enough that the text over it stays readable.
      cell.flash.animate([{ opacity: 0.3 }, { opacity: 0 }], { duration: 650, easing: 'ease-out' });
    }
  }

  updateMid(view, bids, asks) {
    // During a call auction the middle of the book shows the price the uncross would trade at.
    if (view.auction) {
      this.midPrice.className = 'mid-price auction';
      this.lastPrice = null;
      text(this.midValue, price(view.auction.price));
      text(this.midNote, `${grouped(view.auction.matched)} would trade now`);
      return;
    }
    if (view.last !== null && view.last !== this.lastPrice) {
      this.midPrice.className = `mid-price${this.lastPrice === null ? '' : view.last > this.lastPrice ? ' up' : ' down'}`;
      this.lastPrice = view.last;
    }
    text(this.midValue, view.last === null ? '–' : price(view.last));
    const bid = view.bids[0]?.[0];
    const ask = view.asks[0]?.[0];
    if (view.phase.includes('AUCTION')) {
      text(this.midNote, 'Call auction: nothing would trade yet');
    } else if (bid === undefined || ask === undefined) {
      text(this.midNote, 'One side of the book is empty');
    } else if (bid >= ask) {
      text(this.midNote, 'Crossed until the auction uncrosses');
    } else {
      const spread = ask - bid;
      const ticks = `${spread} tick${spread === 1 ? '' : 's'}`;
      text(this.midNote, this.narrow ? `Spread ${price(spread)}`
        : `Spread ${price(spread)} · ${ticks} · ${((spread / ((ask + bid) / 2)) * 1e4).toFixed(1)} bps`);
    }
  }

  // Buyers' share of the size on the levels shown.
  updateGauge(bids, asks) {
    const buy = total(bids);
    const sell = total(asks);
    const share = buy + sell === 0 ? 0.5 : buy / (buy + sell);
    slide(this.gaugeFill, share, -1);
    text(this.gaugeBuy, `${Math.round(share * 100)}%`);
    text(this.gaugeSell, `${100 - Math.round(share * 100)}%`);
  }

  // Points the readout at the level under the pointer or the focus, or puts it away. It is placed once, here, and then
  // kept up to date by every frame, so that following a level costs no layout.
  hover(cell) {
    this.hovered = cell;
    this.readOut();
    if (this.tooltip.hidden) {
      return;
    }
    const box = cell.row.getBoundingClientRect();
    const tip = this.tooltip.getBoundingClientRect();
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    const beside = Math.max(8, box.top + (box.height - tip.height) / 2);
    this.tooltip.style.right = `${Math.min(width - tip.width - 8, width - box.left + 10)}px`;
    this.tooltip.style.top = `${Math.min(height - tip.height - 8, beside)}px`;
  }

  // Highlights the levels from the spread to the one pointed at, and reads out what sweeping them would take.
  readOut() {
    const cell = this.hovered;
    if (!cell && this.tooltip.hidden) {
      return;
    }
    const levels = cell?.level ? this.sides[cell.side] : [];
    const depth = levels.findIndex((level) => level[0] === cell.level[0]);
    this.tooltip.hidden = depth < 0;
    for (const { row, side, index } of [...this.askCells, ...this.bidCells]) {
      const rank = side === 'ask' ? this.rows - 1 - index : index;  // 0 at the spread
      row.classList.toggle('swept', depth >= rank && side === cell.side);
    }
    if (depth < 0) {
      return;
    }
    const swept = levels.slice(0, depth + 1);
    const shares = total(swept);
    const cost = swept.reduce((sum, level) => sum + level[0] * level[1], 0);
    // A buyer sweeps up through the asks, and a seller down through the bids.
    const words = cell.side === 'ask' ? 'Buying up to' : 'Selling down to';
    const html = `
      <div class="tooltip-title">${words} ${price(cell.level[0])}</div>
      <dl><dt>Shares</dt><dd>${grouped(shares)}</dd>
      <dt>Average price</dt><dd>${(cost / shares / 100).toFixed(3)}</dd>
      <dt>Value</dt><dd>$${compact(cost / 100)}</dd>
      <dt>Levels</dt><dd>${swept.length}</dd></dl>`;
    if (html !== this.tooltipShown) {
      this.tooltipShown = html;
      this.tooltip.innerHTML = html;
    }
  }
}

// Levels merged into steps of `ticks`, rounding bids down and asks up, as exchanges group their books.
function group(levels, ticks, round) {
  if (ticks === 1) {
    return levels;
  }
  const merged = [];
  for (const [levelPrice, size, orders] of levels) {
    const step = round(levelPrice / ticks) * ticks;
    const last = merged.at(-1);
    if (last && last[0] === step) {
      last[1] += size;
      last[2] += orders;
    } else {
      merged.push([step, size, orders]);
    }
  }
  return merged;
}

function total(levels) {
  return levels.reduce((sum, level) => sum + level[1], 0);
}

// Shows a share of a full-width bar by sliding the rest of it out of its row, to the right or, with a direction of -1,
// to the left. Moving a bar, unlike resizing it, costs the browser no layout.
function slide(node, share, direction = 1) {
  const transform = `translateX(${(direction * (1 - Math.min(1, share)) * 100).toFixed(1)}%)`;
  if (node.style.transform !== transform) {
    node.style.transform = transform;
  }
}
