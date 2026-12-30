// The playground: drives the engine's WebAssembly build and draws what it does, a simulated market trading through
// auctions and continuous sessions, duels against the AI, and the engine's command line.
import createTradeMatch from '../tradematch.js';
import { BookView, GROUPINGS } from './book.js';
import { PriceChart, TIMEFRAMES } from './chart.js';
import { DepthChart } from './depth.js';
import { $, arrowKeys, byFinger, element, icon, mark, text } from './dom.js';
import { Duel } from './duel.js';
import { grouped, price } from './format.js';
import { Quote, Session, Tickers } from './header.js';
import { CandleHistory } from './history.js';
import { readPalette } from './palette.js';
import { TapeView } from './tape.js';
import { startShortcuts } from './shortcuts.js';
import { startTerminal } from './terminal.js';
import { startTheme, toggleTheme } from './theme.js';
import { toast } from './toast.js';
import { Account, Ticket } from './trading.js';

const STEP_SECONDS = 0.01;  // simulated time per simulator step
const SPEEDS = [0.5, 1, 2, 5, 10, 25];  // simulated seconds per second
const MAX_STEPS = 2_500;  // per frame, so a long pause in the browser can't stall the page

readPalette();

let tradematch;
try {
  tradematch = await createTradeMatch();
} catch (error) {
  $('#loading p').textContent = `The engine couldn’t start: ${error}. Reload the page, or try a current version of`
    + ' Chrome, Edge, Firefox, or Safari.';
  $('#loading').classList.add('error');
  throw error;
}
$('#loading').remove();

const terminal = startTerminal(tradematch);

// The page's address ------------------------------------------------------------------------------------------------

const TITLES = {
  market: 'TradeMatch Engine · live in your browser',
  duel: 'Duel the AI · TradeMatch Engine',
  terminal: 'Command line · TradeMatch Engine',
};
const viewTabs = [...document.querySelectorAll('.view-tab')];

const timeframeName = (seconds) => (seconds === 60 ? '1m' : `${seconds}s`);

// Keeps what the page shows in its address, where null stands for the default, so that a reload, a bookmark, or a
// shared link comes back to it. A new view is a step the Back button undoes; other changes aren't.
function remember(changes, { step = false } = {}) {
  const url = new URL(window.location.href);
  const put = (address, values) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === null) {
        address.searchParams.delete(name);
      } else {
        address.searchParams.set(name, value);
      }
    }
    return address.href;
  };
  window.history[step ? 'pushState' : 'replaceState'](null, '', put(url, changes));
  for (const tab of viewTabs) {
    tab.href = put(new URL(url), { view: tab.dataset.view === 'market' ? null : tab.dataset.view });
  }
}

function showView(name) {
  for (const tab of viewTabs) {
    const active = tab.dataset.view === name;
    tab.classList.toggle('active', active);
    if (active) {
      tab.setAttribute('aria-current', 'page');
    } else {
      tab.removeAttribute('aria-current');
    }
  }
  for (const view of document.querySelectorAll('.view')) {
    view.hidden = view.id !== name;
  }
  document.documentElement.dataset.view = name;
  document.title = TITLES[name];
}

function openView(name) {
  if ($(`#${name}`).hidden) {
    showView(name);
    remember({ view: name === 'market' ? null : name }, { step: true });
  }
  // The command line is there to be typed into, but on a phone the focus would raise the keyboard over it.
  if (name === 'terminal' && !byFinger()) {
    terminal.focus();
  }
}

const asked = (name) => new URLSearchParams(window.location.search).get(name);
const showAskedView = () => showView(asked('view') in TITLES ? asked('view') : 'market');
const duel = new Duel(tradematch, remember);

// Shows what the address asks for: a view, a duel's level and market, and a stock and its timeframe.
function readAddress() {
  showAskedView();
  duel.readAddress(asked('level'), asked('market'));
  selectSymbol(Math.max(0, market.symbols.indexOf(asked('symbol'))));
  setTimeframe(TIMEFRAMES.find((seconds) => timeframeName(seconds) === asked('candles')) ?? TIMEFRAMES[0]);
}

for (const tab of viewTabs) {
  tab.addEventListener('click', (event) => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();  // with one of those keys, the link opens in a tab or window of its own
      openView(tab.dataset.view);
    }
  });
}
window.addEventListener('popstate', () => {
  readAddress();
  remember({ seed: market.seed });  // the market running, whichever one that step of the history was in
});
$('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  $('.view:not([hidden])').focus();
});
showAskedView();

// The live market --------------------------------------------------------------------------------------------------

const market = {
  instance: null,
  seed: 0,
  symbol: 0,
  running: true,
  speed: 2,
  carry: 0,  // simulated steps owed to the next frame
  lastFrame: performance.now(),
  symbols: [],
  lastPrice: null,
  config: null,  // the simulated day's shape: phase lengths in nanoseconds
  histories: [],  // each symbol's candles
};

const chart = new PriceChart($('#candles'), $('#legend'), $('#live'), $('#chart-tools'));
const tickers = new Tickers($('#tickers'), $('#workspace'), (index) => selectSymbol(index));
const quote = new Quote($('#quote').parentElement);
const session = new Session($('#session'));
const depth = new DepthChart($('#depth'));
const book = new BookView($('#book'), (picked) => ticket.pick(picked));
const tape = new TapeView($('#tape'), $('#trade-rate'));
const ticket = new Ticket($('#ticket'), market, announceOrder);
const account = new Account($('.orders-panel'), $('#account-card'), market, {
  onCancel: cancelOrder,
  onFlatten: closePosition,
});
chart.onOrders({ cancel: cancelOrder, move: moveOrder });

// Trading against the agents ---------------------------------------------------------------------------------------

const describe = (request, symbol) =>
  `${request.side === 'BUY' ? 'buy' : 'sell'} ${grouped(request.quantity)} ${symbol}`;

// What happened to an order just sent. Fills are announced as the engine reports them.
function announceOrder(request, result) {
  const symbol = market.symbols[market.symbol] ?? '';
  if (!result.accepted) {
    toast(`Order rejected: ${result.message}`, 'error', 4000);
  } else if (result.queued) {
    toast(`Your ${describe(request, symbol)} waits for the auction’s uncross`);
  } else if (result.pending) {
    toast(`Your ${describe(request, symbol)} waits for its stop at ${price(request.stop)}`);
  } else if (result.rested) {
    toast(`Your ${describe(request, symbol)} rests at ${price(request.price)}${
      result.filled > 0 ? ` after ${grouped(result.filled)} traded` : ''}`);
  }
}

function cancelOrder(id) {
  if (id === null) {
    const cancelled = market.instance.cancelAll();
    toast(`Cancelled ${cancelled} order${cancelled === 1 ? '' : 's'}`);
    return;
  }
  const result = JSON.parse(market.instance.cancel(id));
  toast(result.cancelled ? `Cancelled ${grouped(result.quantity)} shares` : `Couldn’t cancel: ${result.message}`,
    result.cancelled ? 'info' : 'error');
}

function moveOrder(id, target, remaining) {
  const result = JSON.parse(market.instance.amend(id, target, remaining));
  toast(result.replaced ? `Moved your order to ${price(target)}` : `Couldn’t move the order: ${result.message}`,
    result.replaced ? 'info' : 'error');
}

// Closes a position with a market order the other way.
function closePosition(symbol) {
  const shares = account.position(symbol).shares;
  if (shares === 0) {
    return;
  }
  const request = { side: shares > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: Math.abs(shares), price: 0, stop: 0,
    tif: 'IOC', postOnly: false, display: 0 };
  const result = JSON.parse(market.instance.submit(symbol, request));
  if (!result.accepted) {
    toast(`Couldn’t close the position: ${result.message}`, 'error');
  } else if (result.queued) {
    toast(`Closing ${market.symbols[symbol]} at the auction’s uncross`);
  }
}

// A market for the seed, fast-forwarded by `skip` simulated seconds. The URL keeps the seed, so a market can be shared;
// a first visit starts a minute into the first day, so the chart already has candles.
function newMarket(seed, skip = 0) {
  market.instance?.delete();
  market.instance = new tradematch.LiveMarket(seed);
  market.instance.step(Math.round(skip / STEP_SECONDS));
  market.seed = seed;
  market.symbols = JSON.parse(market.instance.snapshot(0, 1, Infinity)).symbols;
  quote.reset();
  book.reset();
  tape.reset();
  account.reset();
  ticket.symbol = -1;
  market.histories = [];
  const phases = JSON.parse(market.instance.config()).phases.map(([, length]) => length);
  market.config = {
    opening: phases[0],
    continuous: phases[1],
    closing: phases[2],
    closed: phases[3],
    dayLength: phases.reduce((sum, length) => sum + length, 0),
  };
  chart.goLive();
  text($('#seed'), seed);
  remember({ seed, skip: null });
}

// Asks before leaving a market where the visitor still has something at stake.
function confirmLeaving() {
  const { orders, positions } = account.atStake;
  if (orders + positions === 0) {
    return Promise.resolve(true);
  }
  const count = (number, name) => (number === 0 ? [] : [`${number} ${name}${number === 1 ? '' : 's'}`]);
  const stake = [...count(orders, 'open order'), ...count(positions, 'open position')].join(' and ');
  text($('#leave-text'), `You have ${stake} here, which the new market starts without.`);
  const dialog = $('#leave');
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'leave'), { once: true });
  });
}
$('#leave').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) {
    event.currentTarget.close();  // a click outside the question is a no
  }
});

// Times the engine on a market of its own, a slice of work a frame, so that the page never freezes for it. Together
// the slices are long enough for the browser's coarse clock, which a single one is not.
async function measureSpeed() {
  const button = $('#rate');
  if (button.disabled) {
    return;
  }
  button.disabled = true;
  button.textContent = 'measuring…';
  const bench = new tradematch.LiveMarket(7);
  bench.step(1_000);
  const requests = () => JSON.parse(bench.snapshot(0, 1, Infinity)).requests;
  const before = requests();
  let elapsed = 0;
  for (let slice = 0; slice < 25; slice += 1) {
    await new Promise(requestAnimationFrame);
    const started = performance.now();
    bench.step(800);
    elapsed += performance.now() - started;
  }
  const rate = (requests() - before) / (elapsed / 1000);
  bench.delete();
  if (!Number.isFinite(rate)) {
    button.textContent = '–';  // a clock that didn't move, as in a headless browser's virtual time
  } else {
    button.textContent = rate >= 1e6 ? `${(rate / 1e6).toFixed(1)}\u00a0million` : grouped(rate);
  }
  button.disabled = false;
}

function selectSymbol(index) {
  market.symbol = index;
  remember({ symbol: index === 0 ? null : market.symbols[index] });
  quote.reset();
  chart.reset();
  book.reset();
  tape.reset();
}

function history(index) {
  market.histories[index] ??= new CandleHistory();
  return market.histories[index];
}

// While a call auction collects orders, what its uncross would do right now.
function renderAuction(view) {
  const status = $('#auction-status');
  const auction = view.phase.includes('AUCTION');
  status.hidden = !auction;
  $('#chart-hint').hidden = auction;
  $('#depth-note').textContent = auction && view.auction
    ? 'The uncross is where they cross'
    : 'Cumulative size by price';
  if (!auction) {
    return;
  }
  if (!view.auction) {
    text(status, 'No orders cross yet');
    return;
  }
  const { price: uncross, matched, buy_surplus: buys, sell_surplus: sells } = view.auction;
  const imbalance = buys > sells ? `${grouped(buys - sells)} more to buy` : sells > buys
    ? `${grouped(sells - buys)} more to sell` : 'balanced';
  text(status, `Would trade ${grouped(matched)} at ${price(uncross)} · ${imbalance}`);
}

function render(view, candles) {
  const daySeconds = market.config.dayLength / 1e9;
  account.update(view, view.symbols);
  const overlay = account.overlay(market.symbol);
  // The canvases come first: setting a font on one makes the browser catch up with every change to the page so far,
  // which at the start of a frame is none.
  depth.draw(view, overlay.orders);
  chart.draw({ view, history: candles, config: market.config, overlay });
  account.render(view.symbols, daySeconds);
  ticket.update(view, market.symbol);
  tickers.update(view.watch, market.symbol);
  quote.update(view.watch[market.symbol]);
  session.update(view, market.config);
  renderAuction(view);

  text($('#requests'), grouped(view.requests));
  text($('#trades'), grouped(view.trade_count));
  text($('#auctions'), grouped(view.auctions));
  text($('#resting'), grouped(view.orders));

  book.update(view, overlay.orders);
  tape.update(view, daySeconds);
}

function frame(now) {
  duel.frame(now);
  const elapsed = Math.min(0.25, (now - market.lastFrame) / 1000);
  market.lastFrame = now;
  if (!$('#market').hidden) {
    if (market.running) {
      market.carry += (elapsed * market.speed) / STEP_SECONDS;
      const steps = Math.min(MAX_STEPS, Math.floor(market.carry));
      market.carry -= steps;
      if (steps > 0) {
        market.instance.step(steps);
      }
    }
    redraw();
  }
  requestAnimationFrame(frame);
}

// Draws the market as it stands, without stepping it.
function redraw() {
  const candles = history(market.symbol);
  const view = JSON.parse(market.instance.snapshot(market.symbol, book.depth, candles.since));
  candles.merge(view.candles);
  render(view, candles);
}

function setRunning(running) {
  market.running = running;
  document.documentElement.classList.toggle('paused', !running);  // stills the lights that say the market is live
  const play = $('#play');
  play.innerHTML = icon(running ? 'pause' : 'play');
  play.title = running ? 'Pause (space)' : 'Resume (space)';
  play.setAttribute('aria-label', running ? 'Pause' : 'Resume');
  $('#engine-dot').className = `dot ${running ? 'running' : 'paused'}`;
  text($('#engine-state'), running ? 'Engine running' : 'Engine paused');
}

const speedName = (speed) => `${speed === 0.5 ? '½' : speed}×`;

function setSpeed(speed) {
  market.speed = speed;
  text($('#speed-label'), speedName(speed));
  check($('#speed'), speed);
}

// A drop-down menu of choices under a button. It opens on the current choice, and the arrow keys move through it. A
// choice or Escape gives the focus back to the button; Tab and a click elsewhere just close it.
function dropdown(button, menu, choices, choose) {
  const toggle = (open, focus = true) => {
    if (menu.hidden !== open) {
      return;
    }
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (focus) {
      (open ? $('[aria-checked="true"]', menu) : button).focus();
    }
  };
  for (const [value, label, note] of choices) {
    const item = element('button', 'menu-item', `<span>${label}</span><span class="menu-note">${note}</span>`);
    item.type = 'button';
    item.dataset.value = value;
    item.setAttribute('role', 'menuitemradio');
    item.addEventListener('click', () => {
      choose(value);
      toggle(false);
    });
    menu.append(item);
  }
  arrowKeys(menu, '.menu-item', { choose: false });
  button.addEventListener('click', () => toggle(menu.hidden));
  button.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      toggle(true);
    }
  });
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      toggle(false, event.key === 'Escape');
    }
  });
  document.addEventListener('click', (event) => {
    if (!button.contains(event.target) && !menu.contains(event.target)) {
      toggle(false, false);
    }
  });
}

function check(menu, value) {
  mark(menu.children, [...menu.children].find((item) => Number(item.dataset.value) === value));
}

dropdown($('#speed-button'), $('#speed'),
  SPEEDS.map((speed) => [speed, speedName(speed), speed === 1 ? 'real time' : `${speed}\u00a0s a second`]), setSpeed);
dropdown($('#grouping-button'), $('#grouping'),
  GROUPINGS.map((ticks) => [ticks, price(ticks), ticks === 1 ? 'every price' : `${ticks} ticks a row`]), (ticks) => {
    book.setGrouping(ticks);
    text($('#grouping-label'), price(ticks));
    check($('#grouping'), ticks);
  });
check($('#grouping'), 1);

function setTimeframe(seconds) {
  chart.setTimeframe(seconds);
  const buttons = [...$('#timeframes').children];
  mark(buttons, buttons.find((button) => Number(button.dataset.seconds) === seconds));
  remember({ candles: seconds === TIMEFRAMES[0] ? null : timeframeName(seconds) });
}

for (const seconds of TIMEFRAMES) {
  const button = element('button');
  button.type = 'button';
  button.textContent = timeframeName(seconds);
  button.dataset.seconds = seconds;
  button.setAttribute('role', 'radio');
  button.title = `${seconds === 60 ? 'One-minute' : `${seconds}-second`} candles`;
  button.addEventListener('click', () => setTimeframe(seconds));
  $('#timeframes').append(button);
}
arrowKeys($('#timeframes'), 'button');

$('#play').addEventListener('click', () => setRunning(!market.running));
$('#reseed').addEventListener('click', async () => {
  if (await confirmLeaving()) {
    newMarket(Math.floor(Math.random() * 1_000_000));
  }
});
$('#share').addEventListener('click', async () => {
  const url = new URL(window.location.href);
  const view = JSON.parse(market.instance.snapshot(0, 1, Infinity));
  url.searchParams.set('seed', market.seed);
  url.searchParams.set('skip', Math.floor(view.time / 1e9));
  try {
    await navigator.clipboard.writeText(url.href);
    toast('Link copied: it opens this market at this moment');
  } catch {
    toast(url.href);
  }
});
$('#rate').addEventListener('click', measureSpeed);
startTheme(() => {
  if (!$('#market').hidden) {
    redraw();
  }
  duel.redraw();
});

const changeSpeed = (direction) =>
  setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(market.speed) + direction))]);
const showSymbol = (index) => () => {
  if (index < market.symbols.length) {
    selectSymbol(index);
  }
};
startShortcuts({
  views: {
    market: {
      ' ': () => setRunning(!market.running),
      1: showSymbol(0),
      2: showSymbol(1),
      3: showSymbol(2),
      '-': () => changeSpeed(-1),
      '_': () => changeSpeed(-1),
      '+': () => changeSpeed(1),
      '=': () => changeSpeed(1),
      b: () => ticket.setSide('BUY'),
      s: () => ticket.setSide('SELL'),
      l: () => chart.goLive(),
    },
    duel: {
      b: () => duel.send('BUY'),
      s: () => duel.send('SELL'),
      x: () => duel.cancel(null),
      f: () => duel.flatten(),
      l: () => duel.chart.goLive(),
    },
  },
  anywhere: {
    t: toggleTheme,
    m: () => openView('market'),
    d: () => openView('duel'),
    c: () => openView('terminal'),
  },
  shown: () => $('.view:not([hidden])').id,
});

{
  const seed = Number.parseInt(asked('seed') ?? '', 10);
  const skip = Number(asked('skip') ?? 60);
  newMarket(Number.isSafeInteger(seed) && seed >= 0 ? seed : 42, Number.isFinite(skip) ? Math.min(Math.max(skip, 0), 3600) : 0);
  readAddress();
}
setSpeed(2);
setRunning(true);
requestAnimationFrame(frame);
setTimeout(measureSpeed, 600);
