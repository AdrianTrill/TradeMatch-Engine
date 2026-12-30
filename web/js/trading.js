// Trading against the agents: the order ticket, the visitor's open orders, fills, and positions, with live P&L.
// Orders go to the same engine the agents trade on, and stay the visitor's until they fill, expire, or are cancelled.
import { arrowKeys, byFinger, calm, element, mark, text } from './dom.js';
import { clock, grouped, money, price } from './format.js';
import { toast } from './toast.js';

const TYPES = { LIMIT: 'Limit', MARKET: 'Market', STOP: 'Stop', STOP_LIMIT: 'Stop limit' };
const TIFS = {
  GTC: 'Good till cancelled',
  DAY: 'Day: expires at the close',
  IOC: 'Immediate or cancel: what can trade now',
  FOK: 'Fill or kill: all of it now, or nothing',
};
const LIQUIDITY = { M: 'Maker', T: 'Taker', A: 'Auction' };
// Each tab's columns, as a heading and its class, and what the tab says while it has no rows. As the panel narrows, the
// spare column makes way, then the extra ones, so that the button at the end of a row always shows.
const TABLES = {
  open: {
    columns: [['Symbol', ''], ['Side', ''], ['Type', ''], ['Price', 'num'], ['Filled', 'num'], ['Status', 'extra'],
      ['', 'end']],
    empty: 'No open orders. Pick a price in the order book to start one.',
  },
  fills: {
    columns: [['Time', ''], ['Symbol', ''], ['Side', ''], ['Price', 'num'], ['Shares', 'num'], ['Liquidity', 'extra']],
    empty: 'No fills yet. Orders that trade show up here.',
  },
  positions: {
    columns: [['Symbol', ''], ['Shares', 'num'], ['Average', 'num'], ['Last', 'num spare'], ['Unrealized', 'num'],
      ['Realized', 'num extra'], ['', 'end']],
    empty: 'No positions. Fills build them, and they are marked to the last trade.',
  },
};
const HISTORY = 240;  // P&L samples kept for the account's chart, one per simulated second
const FILLS = 200;  // the newest fills listed

export const tone = (cents) => (cents > 0.5 ? 'up' : cents < -0.5 ? 'down' : '');

export const parseTicks = (value) => {
  const ticks = Math.round(Number(String(value).replace(/[$,\s]/g, '')) * 100);
  return Number.isFinite(ticks) && ticks > 0 ? ticks : null;
};

export const parseShares = (value) => {
  const number = Number(String(value).replace(/[,\s]/g, ''));
  return Number.isInteger(number) && number > 0 ? number : null;
};

export class Ticket {
  constructor(form, market, onSent) {
    this.form = form;
    this.market = market;
    this.onSent = onSent;
    this.state = { side: 'BUY', type: 'LIMIT', tif: 'GTC' };
    this.symbol = -1;
    this.view = null;
    this.attempted = false;  // whether the order was sent with something wrong, which is then shown until it's fixed
    this.shownProblems = '{}';
    this.fields = Object.fromEntries([...form.querySelectorAll('[id]')].map((node) => [node.id, node]));

    for (const group of form.querySelectorAll('[role="radiogroup"]')) {
      arrowKeys(group, '[role="radio"]');
    }
    for (const button of form.querySelectorAll('[data-side]')) {
      button.addEventListener('click', () => this.setSide(button.dataset.side));
    }
    for (const button of form.querySelectorAll('[data-type]')) {
      button.addEventListener('click', () => this.setType(button.dataset.type));
    }
    for (const button of form.querySelectorAll('[data-tif]')) {
      button.title = TIFS[button.dataset.tif];
      button.addEventListener('click', () => this.setTif(button.dataset.tif));
    }
    for (const button of form.querySelectorAll('[data-step]')) {
      button.tabIndex = -1;  // the keyboard steps with the arrow keys, in the field itself
      button.addEventListener('click', () => this.step(button.dataset.field, Number(button.dataset.step)));
    }
    for (const field of ['stop', 'price', 'quantity']) {
      this.fields[field].addEventListener('keydown', (event) => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          this.step(field, event.key === 'ArrowUp' ? 1 : -1);
        }
      });
    }
    for (const button of form.querySelectorAll('[data-fill]')) {
      button.addEventListener('click', () => this.fillPrice(button.dataset.fill));
    }
    for (const button of form.querySelectorAll('[data-shares]')) {
      button.addEventListener('click', () => {
        this.fields.quantity.value = grouped(Number(button.dataset.shares));
        this.refresh();
      });
    }
    this.fields.display.addEventListener('input', () => {
      this.fields.iceberg.checked = true;  // a size to show means an iceberg
    });
    form.addEventListener('input', () => this.refresh());
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.send();
    });
    this.setSide('BUY');
    this.setType('LIMIT');
    this.setTif('GTC');
  }

  // Chooses one of the ticket's buttons: a side, a type, or a time in force.
  choose(key, value) {
    this.state[key] = value;
    const buttons = [...this.form.querySelectorAll(`[data-${key}]`)];
    mark(buttons, buttons.find((button) => button.dataset[key] === value));
  }

  setSide(side) {
    this.choose('side', side);
    this.form.dataset.side = side;
    this.refresh();
  }

  setType(type) {
    this.choose('type', type);
    this.form.dataset.type = type;
    for (const button of this.form.querySelectorAll('[data-tif]')) {
      button.disabled = type === 'MARKET';  // it trades at once or expires, whatever its time in force
    }
    this.refresh();
  }

  setTif(tif) {
    this.choose('tif', tif);
    this.refresh();
  }

  // A price picked from the order book or the chart: a limit order at that price.
  pick(ticks) {
    if (this.state.type === 'MARKET' || this.state.type === 'STOP') {
      this.setType('LIMIT');
    }
    this.fields.price.value = price(ticks);
    this.refresh();
    if (byFinger()) {
      // On a phone the ticket is off screen, and the focus would raise the keyboard: bring the ticket into view.
      this.form.scrollIntoView({ block: 'nearest', behavior: calm() ? 'auto' : 'smooth' });
    } else {
      this.fields.price.focus({ preventScroll: true });
    }
  }

  step(field, direction) {
    const input = this.fields[field];
    if (field === 'quantity') {
      const shares = parseShares(input.value) ?? 0;
      input.value = grouped(Math.max(100, shares + direction * 100));
    } else {
      const ticks = parseTicks(input.value) ?? this.reference() ?? 10_000;
      input.value = price(Math.max(1, ticks + direction));
    }
    this.refresh();
  }

  fillPrice(which) {
    const view = this.view;
    if (!view) {
      return;
    }
    const bid = view.bids[0]?.[0];
    const ask = view.asks[0]?.[0];
    const ticks = which === 'bid' ? bid : which === 'ask' ? ask
      : bid !== undefined && ask !== undefined ? Math.round((bid + ask) / 2) : view.last;
    if (ticks !== undefined && ticks !== null) {
      this.fields.price.value = price(ticks);
      this.refresh();
    }
  }

  // The price to start from: the side's own best price, so that an order rests rather than trades by accident.
  reference() {
    const view = this.view;
    if (!view) {
      return null;
    }
    return (this.state.side === 'BUY' ? view.bids[0]?.[0] : view.asks[0]?.[0]) ?? view.last;
  }

  update(view, symbol) {
    this.view = view;
    if (symbol !== this.symbol) {
      this.symbol = symbol;
      text(this.fields['ticket-symbol'], view.symbol);
      const reference = this.reference();
      this.fields.price.value = reference ? price(reference) : '';
      const stop = reference ? reference + (this.state.side === 'BUY' ? 20 : -20) : null;
      this.fields.stop.value = stop ? price(stop) : '';
    }
    this.refresh();
  }

  // The order as the form describes it, and what is wrong with it, by field, from the top of the form down.
  order() {
    const { side, type, tif } = this.state;
    const quantity = parseShares(this.fields.quantity.value);
    const limit = type === 'LIMIT' || type === 'STOP_LIMIT' ? parseTicks(this.fields.price.value) : 0;
    const stop = type === 'STOP' || type === 'STOP_LIMIT' ? parseTicks(this.fields.stop.value) : 0;
    const iceberg = this.fields.iceberg.checked && (type === 'LIMIT' || type === 'STOP_LIMIT');
    const display = iceberg ? parseShares(this.fields.display.value) : 0;
    const problems = {};
    if (stop === null) {
      problems.stop = 'Enter a price, such as 100.25';
    }
    if (limit === null) {
      problems.price = 'Enter a price, such as 100.25';
    }
    if (!quantity) {
      problems.quantity = 'Enter a whole number of shares, such as 500';
    }
    if (iceberg && !display) {
      problems.display = 'Enter how many shares to show, such as 100';
    }
    return {
      request: { side, type, quantity: quantity ?? 0, price: limit ?? 0, stop: stop ?? 0,
        tif: type === 'MARKET' ? 'IOC' : tif, postOnly: type === 'LIMIT' && this.fields['post-only'].checked,
        display: display ?? 0 },
      problems,
    };
  }

  // Shows what is wrong next to the fields it is wrong with.
  showProblems(problems) {
    const shown = JSON.stringify(problems);
    if (shown === this.shownProblems) {
      return;
    }
    this.shownProblems = shown;
    for (const field of ['stop', 'price', 'quantity', 'display']) {
      const note = this.fields[`${field}-error`];
      note.textContent = problems[field] ?? '';
      note.hidden = !problems[field];
      this.fields[field].setAttribute('aria-invalid', String(Boolean(problems[field])));
    }
  }

  // Rewrites the submit button and the estimate of what would trade at once.
  refresh() {
    const { request, problems } = this.order();
    const ready = Object.keys(problems).length === 0;
    this.attempted &&= !ready;
    this.showProblems(this.attempted ? problems : {});
    const view = this.view;
    const symbol = view?.symbol ?? '';
    const verb = request.side === 'BUY' ? 'Buy' : 'Sell';
    const at = request.type === 'MARKET' ? 'at market' : request.type === 'STOP' ? `on a stop at ${price(request.stop)}`
      : request.type === 'STOP_LIMIT' ? `stop ${price(request.stop)}, limit ${price(request.price)}`
      : `at ${price(request.price)}`;
    text(this.fields.submit, ready ? `${verb} ${grouped(request.quantity)} ${symbol} ${at}` : `${verb} ${symbol}`);

    // What would trade right now against the levels shown, for an order that can.
    let estimate = '–';
    let value = '–';
    if (view && ready) {
      const levels = request.side === 'BUY' ? view.asks : view.bids;
      const limit = request.type === 'MARKET' ? null : request.type === 'LIMIT' ? request.price : undefined;
      if (view.phase.includes('AUCTION')) {
        estimate = view.auction ? `Joins the auction (${price(view.auction.price)})` : 'Joins the auction';
      } else if (limit !== undefined) {
        const { shares, cost } = sweep(levels, request.side, request.quantity, limit);
        const rest = request.type === 'MARKET' || request.tif === 'IOC' || request.tif === 'FOK' ? 'expires' : 'rests';
        if (request.tif === 'FOK' && shares < request.quantity) {
          estimate = 'Not all of it now: nothing trades';
        } else {
          estimate = shares === 0 ? (limit === null ? 'Nothing to trade' : `Nothing now: it ${rest}`)
            : `${grouped(shares)} at ${(cost / shares / 100).toFixed(3)}${shares < request.quantity ? `, the rest ${rest}` : ''}`;
        }
        // A market order is worth what it would trade; a limit order, its size at its limit.
        value = money(request.type === 'MARKET' ? cost : request.quantity * request.price, false);
      } else {
        estimate = 'Waits for the stop';
        value = money(request.quantity * (request.price || request.stop), false);
      }
    }
    text(this.fields['estimate-fill'], estimate);
    text(this.fields['estimate-value'], value);
  }

  send() {
    const { request, problems } = this.order();
    const [first] = Object.keys(problems);
    if (first) {
      this.attempted = true;
      this.refresh();
      this.fields[first].focus();
      this.fields[first].select();
      return;
    }
    if (!this.market.instance) {
      return;
    }
    const result = JSON.parse(this.market.instance.submit(this.market.symbol, request));
    this.onSent(request, result);
  }
}

// What an order would trade at once against the levels of the other side, at its limit or better unless that is null.
export function sweep(levels, side, quantity, limit) {
  let shares = 0;
  let cost = 0;
  for (const [levelPrice, size] of levels) {
    if (shares === quantity || (limit !== null && (side === 'BUY' ? levelPrice > limit : levelPrice < limit))) {
      break;
    }
    const take = Math.min(size, quantity - shares);
    shares += take;
    cost += take * levelPrice;
  }
  return { shares, cost };
}

const drawn = new WeakMap();  // table cells, and the HTML each was last given

// Brings a table's body up to date row by row. Rows and cells that haven't changed stay as they are, so that a button
// in one keeps its focus, and a press on it counts as a click, while the numbers around it move.
export function updateRows(body, rows) {
  const wanted = new Set(rows.map((row) => row.key));
  for (const row of [...body.children]) {
    if (!wanted.has(row.dataset.key)) {
      row.remove();
    }
  }
  rows.forEach(({ key, cells }, index) => {
    let row = body.children[index];
    if (row?.dataset.key !== key) {
      row = element('tr');
      row.dataset.key = key;
      row.append(...cells.map(() => element('td')));
      body.insertBefore(row, body.children[index] ?? null);
    }
    cells.forEach(([className, html], column) => {
      const cell = row.children[column];
      if (cell.className !== className) {
        cell.className = className;
      }
      if (drawn.get(cell) !== html) {
        drawn.set(cell, html);
        cell.innerHTML = html;
      }
    });
  });
}

// One symbol's position, valued by average cost.
export class Position {
  constructor() {
    this.shares = 0;
    this.average = 0;  // ticks
    this.realized = 0;  // cents
  }

  apply(side, fillPrice, quantity) {
    const signed = side === 'BUY' ? quantity : -quantity;
    if (this.shares === 0 || Math.sign(this.shares) === Math.sign(signed)) {
      this.average = (this.average * Math.abs(this.shares) + fillPrice * quantity) / (Math.abs(this.shares) + quantity);
      this.shares += signed;
      return;
    }
    const closing = Math.min(quantity, Math.abs(this.shares));
    this.realized += closing * (fillPrice - this.average) * Math.sign(this.shares);
    this.shares += signed;
    if (this.shares === 0) {
      this.average = 0;
    } else if (Math.sign(this.shares) === Math.sign(signed)) {
      this.average = fillPrice;  // the fill closed the position and opened one the other way
    }
  }

  unrealized(mark) {
    return this.shares === 0 || mark === null ? 0 : this.shares * (mark - this.average);
  }
}

export class Account {
  constructor(root, card, market, { onFlatten, onCancel }) {
    this.root = root;
    this.card = Object.fromEntries([...card.querySelectorAll('[id]')].map((node) => [node.id, node]));
    this.market = market;
    this.onFlatten = onFlatten;
    this.onCancel = onCancel;
    this.tab = 'open';
    this.shown = {};
    this.reset();
    for (const tab of root.querySelectorAll('[data-tab]')) {
      tab.addEventListener('click', () => this.setTab(tab.dataset.tab));
    }
    arrowKeys(root.querySelector('[role="tablist"]'), '[data-tab]');
    root.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) {
        return;
      }
      if (button.dataset.action === 'cancel') {
        this.onCancel(Number(button.dataset.order));
      } else if (button.dataset.action === 'flatten') {
        this.onFlatten(Number(button.dataset.symbol));
      } else if (button.dataset.action === 'cancel-all') {
        this.onCancel(null);
      }
    });
  }

  reset() {
    this.orders = [];
    this.fills = [];
    this.positions = [];
    this.history = [];
    this.lastSample = -1;
    this.marks = [];  // each symbol's last price, which values the positions
    this.shown = {};
  }

  setTab(tab) {
    this.tab = tab;
    const tabs = [...this.root.querySelectorAll('[data-tab]')];
    mark(tabs, tabs.find((button) => button.dataset.tab === tab), 'aria-selected');
    for (const button of tabs) {
      button.classList.toggle('active', button.dataset.tab === tab);
    }
    this.root.querySelector('.account-table').setAttribute('aria-labelledby', `tab-${tab}`);
    this.shown = {};
  }

  // The working orders and open positions, which leaving the market would lose.
  get atStake() {
    return { orders: this.orders.length, positions: this.positions.filter((position) => position?.shares).length };
  }

  position(symbol) {
    this.positions[symbol] ??= new Position();
    return this.positions[symbol];
  }

  // Takes the engine's news about the visitor's orders: working orders, new fills, and finished orders, which it
  // announces.
  update(view, symbols) {
    const news = JSON.parse(this.market.instance.account());
    this.orders = news.orders.sort((a, b) => b[0] - a[0]);
    this.announce(news, symbols, view);
    for (const fill of news.fills) {
      this.fills.unshift(fill);
      this.position(fill[2]).apply(fill[4], fill[5], fill[6]);
    }
    this.fills.length = Math.min(this.fills.length, 500);

    this.marks = view.watch.map((summary) => summary.last);
    let realized = 0;
    let unrealized = 0;
    this.positions.forEach((position, symbol) => {
      realized += position.realized;
      unrealized += position.unrealized(this.marks[symbol]);
    });
    this.total = { realized, unrealized, pnl: realized + unrealized };
    const second = Math.floor(view.time / 1e9);
    if (second !== this.lastSample && (this.fills.length > 0 || this.history.length > 0)) {
      this.lastSample = second;
      this.history.push(this.total.pnl);
      this.history.splice(0, Math.max(0, this.history.length - HISTORY));
    }
  }

  // One toast per order for this frame's fills, and one for each order that finished without filling completely.
  announce(news, symbols, view) {
    const byOrder = new Map();
    for (const [, , symbol, order, side, fillPrice, quantity] of news.fills) {
      const entry = byOrder.get(order) ?? { symbol, side, shares: 0, cost: 0, fills: 0 };
      entry.shares += quantity;
      entry.cost += fillPrice * quantity;
      entry.fills += 1;
      byOrder.set(order, entry);
    }
    for (const { symbol, side, shares, cost, fills } of byOrder.values()) {
      const verb = side === 'BUY' ? 'Bought' : 'Sold';
      toast(`${verb} ${grouped(shares)} ${symbols[symbol]} at ${(cost / shares / 100).toFixed(2)}${
        fills > 1 ? ` in ${fills} fills` : ''}`, side === 'BUY' ? 'buy' : 'sell');
    }
    for (const [, symbol, side, quantity, filled, reason] of news.done) {
      if (reason === 'filled' || reason === 'cancelled') {
        continue;  // fills and the visitor's own cancels are announced already
      }
      const what = `${side === 'BUY' ? 'buy' : 'sell'} ${grouped(quantity)} ${symbols[symbol]}`;
      if (reason === 'expired') {
        const filledPart = filled > 0 ? `, ${grouped(filled)} filled` : '';
        toast(`Your ${what} expired${filledPart}${view.phase === 'CLOSED' ? ' at the close' : ''}`, 'info');
      } else if (reason === 'self-trade prevention') {
        toast(`Your ${what} was cancelled: a newer order of yours would have traded with it`, 'info');
      }
    }
  }

  render(symbols, daySeconds) {
    const { pnl, realized, unrealized } = this.total;
    text(this.card.pnl, money(pnl));
    this.card.pnl.className = `pnl-value ${tone(pnl)}`;
    text(this.card['pnl-realized'], money(realized));
    this.card['pnl-realized'].className = tone(realized);
    text(this.card['pnl-unrealized'], money(unrealized));
    this.card['pnl-unrealized'].className = tone(unrealized);
    this.renderChart(this.card['pnl-chart']);
    text(this.root.querySelector('[data-count="open"]'), this.orders.length);
    text(this.root.querySelector('[data-count="fills"]'), this.fills.length);
    const open = this.positions.filter((position) => position && position.shares !== 0).length;
    text(this.root.querySelector('[data-count="positions"]'), open);
    this.root.querySelector('[data-action="cancel-all"]').hidden = this.tab !== 'open' || this.orders.length === 0;

    const rows = this.rows(symbols, daySeconds);
    const table = this.root.querySelector('.account-table');
    const { columns, empty } = TABLES[this.tab];
    const shape = rows.length === 0 ? 'empty' : this.tab;
    if (shape !== this.shown.table) {
      this.shown.table = shape;
      const headings = columns.map(([name, className]) =>
        `<th scope="col" class="${className}">${name || '<span class="visually-hidden">Action</span>'}</th>`);
      table.innerHTML = rows.length === 0 ? `<p class="empty">${empty}</p>`
        : `<table><thead><tr>${headings.join('')}</tr></thead><tbody></tbody></table>`;
    }
    if (rows.length > 0) {
      updateRows(table.querySelector('tbody'), rows);
    }
  }

  // The rows of the tab shown, as cells of a class and HTML.
  rows(symbols, daySeconds) {
    const sideCell = (side) => (side === 'BUY' ? ['buy', 'Buy'] : ['sell', 'Sell']);
    const moneyCell = (className, cents) => [`${className} ${tone(cents)}`, money(cents)];
    if (this.tab === 'open') {
      return this.orders.map(([id, symbol, side, type, tif, quantity, limit, stop, , filled, , status]) => ({
        key: String(id),
        cells: [
          ['', symbols[symbol]],
          sideCell(side),
          ['', `${TYPES[type]}${tif !== 'GTC' ? ` · ${tif}` : ''}`],
          ['num', type === 'MARKET' ? 'Market' : type === 'STOP' ? `Stop ${price(stop)}`
            : type === 'STOP_LIMIT' ? `${price(stop)} → ${price(limit)}` : price(limit)],
          ['num', `${grouped(filled)} / ${grouped(quantity)}`],
          ['extra', `<span class="status ${status}">${status === 'resting' ? (filled > 0 ? 'Partly filled' : 'Resting')
            : status === 'stop' ? 'Waiting for stop' : 'Queued for uncross'}</span>`],
          ['end', `<button class="row-action" type="button" data-action="cancel" data-order="${id}"
            title="Cancel order ${id}" aria-label="Cancel order ${id}">×</button>`],
        ],
      }));
    }
    if (this.tab === 'fills') {
      return this.fills.slice(0, FILLS).map(([id, time, symbol, , side, fillPrice, quantity, liquidity]) => ({
        key: String(id),
        cells: [
          ['muted', clock(time, daySeconds, 2)],
          ['', symbols[symbol]],
          sideCell(side),
          ['num', price(fillPrice)],
          ['num', grouped(quantity)],
          ['extra', `<span class="liquidity ${liquidity}">${LIQUIDITY[liquidity]}</span>`],
        ],
      }));
    }
    return this.positions.flatMap((position, symbol) => {
      if (!position || (position.shares === 0 && position.realized === 0)) {
        return [];
      }
      const { shares, average, realized } = position;
      const name = symbols[symbol];
      return [{
        key: String(symbol),
        cells: [
          ['', name],
          [`num ${shares > 0 ? 'buy' : shares < 0 ? 'sell' : ''}`, `${shares > 0 ? '+' : ''}${grouped(shares)}`],
          ['num', shares === 0 ? '–' : (average / 100).toFixed(3)],
          ['num spare', this.marks[symbol] === null ? '–' : price(this.marks[symbol])],
          moneyCell('num', position.unrealized(this.marks[symbol])),
          moneyCell('num extra', realized),
          ['end', shares === 0 ? '' : `<button class="text-button" type="button" data-action="flatten"
            data-symbol="${symbol}" aria-label="Close your ${name} position">Close</button>`],
        ],
      }];
    });
  }

  // The P&L's path as a filled line around zero.
  renderChart(svg) {
    const values = this.history;
    const key = values.length === 0 ? '' : `${values.length}:${values.at(-1)}`;
    if (key === this.shown.chart) {
      return;
    }
    this.shown.chart = key;
    const [line, area, zero, tip] = ['line', 'area', 'zero', 'end'].map((name) => svg.querySelector(`.pnl-${name}`));
    if (values.length < 2) {
      for (const path of [line, area, zero, tip]) {
        path.setAttribute('d', '');
      }
      return;
    }
    const low = Math.min(0, ...values);
    const high = Math.max(0, ...values);
    const span = Math.max(1, high - low);
    const y = (value) => 3 + (1 - (value - low) / span) * 34;
    const points = values.map((value, index) => `${((index / (values.length - 1)) * 200).toFixed(1)},${y(value).toFixed(1)}`);
    line.setAttribute('d', `M${points.join('L')}`);
    area.setAttribute('d', `M0,${y(0)}L${points.join('L')}L200,${y(0)}Z`);
    zero.setAttribute('d', `M0,${y(0).toFixed(1)}H200`);
    // A line too short to see, whose round cap is a dot however the box is stretched.
    tip.setAttribute('d', `M200,${y(values.at(-1)).toFixed(1)}h0.01`);
    svg.classList.toggle('down', values.at(-1) < 0);
  }

  // The visitor's working orders and fills on one symbol, and the position and what it is worth, for the charts and
  // the book.
  overlay(symbol) {
    const position = this.positions[symbol];
    return {
      orders: this.orders.filter((order) => order[1] === symbol),
      fills: this.fills.filter((fill) => fill[2] === symbol).slice(0, 200),
      position: position?.shares ? { shares: position.shares, average: position.average,
        unrealized: position.unrealized(this.marks[symbol]) } : null,
    };
  }
}
