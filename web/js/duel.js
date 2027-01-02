// Duels: a screen to choose an opponent on, three minutes against the AI, and the result. The engine plays the game,
// the AI's moves included, and works out the score; this shows what the player may know of it, and sends what they do.
//
// The market doesn't wait: the game's clock is the visitor's own, whether or not they are looking.
import { BookView } from './book.js';
import { PriceChart } from './chart.js';
import { $, arrowKeys, byFinger, mark, text } from './dom.js';
import { grouped, money, price } from './format.js';
import { CandleHistory } from './history.js';
import { Leaderboard, dateOf } from './leaderboard.js';
import { celebrate, land } from './motion.js';
import { RaceChart } from './race.js';
import { DAILY_LEVEL, FREE_MARKETS, marketOf } from './shared.js';
import { TapeView } from './tape.js';
import { toast } from './toast.js';
import { parseShares, parseTicks, Position, sweep, tone, updateRows } from './trading.js';

const SECOND = 1e9;  // of the exchange's clock, in nanoseconds
const STEP = 10;  // milliseconds in one of the game's steps
const LENGTH = 180;  // seconds from the start to the bell
const COUNTDOWN = 3_000;  // milliseconds to look around before the start
const AUCTION_SPEED = 2;  // the closing auction's four seconds, in two
const CASH = 10_000_000;  // cents each side starts with
const LIMIT = 1_000;  // shares either side may be long or short
const STRETCH = 10;  // seconds that a square of a shared result stands for
const HINT = { span: 5, least: 2 };  // seconds the hint looks back over, and the ticks that are worth mentioning

// What each level makes in an average game, in dollars: the final test in rl/README.md, to the nearest ten.
const LEVELS = {
  easy: { name: 'Easy', average: -260 },
  medium: { name: 'Medium', average: 480 },
  hard: { name: 'Hard', average: 1_500 },
};

const OPENING = 4 * SECOND;
const START = OPENING + 10 * SECOND;
const BELL = START + LENGTH * SECOND;

// The time left on the duel's clock, as m:ss, or m:ss.hh with `decimals`.
function timeLeft(time, decimals = 0) {
  const seconds = Math.max(0, (BELL - time) / SECOND);
  const rest = decimals === 0 ? Math.floor(seconds) % 60 : seconds % 60;
  return `${Math.floor(seconds / 60)}:${rest.toFixed(decimals).padStart(decimals === 0 ? 2 : 3 + decimals, '0')}`;
}

// The shape of a duel's day, for the chart.
const CONFIG = {
  opening: OPENING,
  continuous: BELL - OPENING,
  closing: 4 * SECOND,
  closed: 0,
  dayLength: 3_600 * SECOND,
  bands: [
    [0, OPENING, true, 'Opening auction', 'Open'],
    [OPENING, START, false, 'Before the start', ''],
    [BELL, BELL + 4 * SECOND, true, 'Closing auction', 'Close'],
  ],
  label: (time) => timeLeft(time),
  origin: BELL,
  least: 60,
};

// What a side held through a game, as [time, shares] after each of its fills, oldest first.
function holdings(fills) {
  let shares = 0;
  return fills.map(([, time, , , side, , quantity]) => [time, shares += side === 'BUY' ? quantity : -quantity]);
}

export class Duel {
  // `build` names the engine's build, for the leaderboard, and `remember` keeps the level and the market in the page's
  // address.
  constructor(tradematch, build, remember) {
    this.tradematch = tradematch;
    this.leaderboard = new Leaderboard(tradematch, build);
    this.remember = remember;
    this.stage = 'choosing';  // then 'countdown', 'playing', 'closing', and 'finished'
    this.level = 'easy';
    this.market = null;  // its seed
    this.shared = false;  // whether the market came with a link
    this.day = null;  // the day whose market it is, or null in free play
    this.kind = 'market';
    this.view = null;

    this.chart = new PriceChart($('#duel-candles'), $('#duel-legend'), $('#duel-live'), $('#duel-chart-tools'));
    this.chart.onOrders({ cancel: (id) => this.cancel(id), move: (id, target) => this.move(id, target) });
    this.book = new BookView($('#duel-book'), (picked) => this.pick(picked));
    this.tape = new TapeView($('#duel-tape'), $('#duel-trade-rate'), (time) => timeLeft(time, 2));
    this.race = new RaceChart($('#duel-race'));
    this.listen();
    this.setKind('market');
  }

  get shown() {
    return !$('#duel').hidden;
  }

  // Whether leaving the page would lose a game.
  get underway() {
    return this.stage === 'countdown' || this.stage === 'playing' || this.stage === 'closing';
  }

  listen() {
    $('#duel-setup').addEventListener('submit', (event) => {
      event.preventDefault();
      this.start();
    });
    $('#duel-setup').addEventListener('change', () => {
      this.level = this.chosen;
      this.address();
    });
    $('#daily-play').addEventListener('click', () => {
      this.day = this.leaderboard.begin();
      this.level = DAILY_LEVEL;
      this.market = marketOf(this.day);
      this.start();
    });
    $('#duel-draw').addEventListener('click', () => {
      this.draw();
      this.address();
    });
    for (const button of $('#duel-kinds').children) {
      button.addEventListener('click', () => this.setKind(button.dataset.kind));
    }
    arrowKeys($('#duel-kinds'), 'button');

    const form = $('#duel-ticket');
    form.addEventListener('submit', (event) => event.preventDefault());  // Enter alone doesn't say buy or sell
    form.addEventListener('input', () => this.showProblems({}));
    form.addEventListener('click', (event) => {
      const { side, shares, step, field } = event.target.closest('button')?.dataset ?? {};
      if (side) {
        this.send(side);
      } else if (shares) {
        this.setShares(Number(shares));
      } else if (step) {
        this.step(field, Number(step));
      }
    });
    for (const field of ['quantity', 'price']) {
      $(`#duel-${field}`).addEventListener('keydown', (event) => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          this.step(field, event.key === 'ArrowUp' ? 1 : -1);
        }
      });
    }
    $('#duel-close').addEventListener('click', () => this.flatten());
    $('#duel-cancel-all').addEventListener('click', () => this.cancel(null));
    $('#duel-orders').addEventListener('click', (event) => {
      const order = event.target.closest('[data-order]');
      if (order) {
        this.cancel(Number(order.dataset.order));
      }
    });
    $('#duel-share').addEventListener('click', () => this.share());
    $('#duel-rematch').addEventListener('click', () => this.start());
    $('#duel-fresh').addEventListener('click', () => {
      const daily = this.day !== null;
      this.choose();
      $(daily ? '#daily' : '#duel-play').focus();
    });
    window.addEventListener('beforeunload', (event) => {
      if (this.underway) {
        event.preventDefault();
      }
    });
  }

  // Choosing ---------------------------------------------------------------------------------------------------------

  get chosen() {
    return $('input[name="level"]:checked').value;
  }

  // Takes the level and the market from the page's address, unless a game is on.
  readAddress(level, market) {
    if (this.stage !== 'choosing') {
      return;
    }
    this.level = level in LEVELS ? level : 'easy';
    $(`input[name="level"][value="${this.level}"]`).checked = true;
    this.shared = /^[1-9][0-9]*$/.test(market ?? '') && Number(market) <= FREE_MARKETS;
    if (this.shared) {
      this.market = Number(market);
    } else {
      this.draw();
    }
    this.describeMarket();
  }

  // Draws a market at random, which is one that the AI hasn't practised on.
  draw() {
    this.market = 1 + Math.floor(Math.random() * FREE_MARKETS);
    this.shared = false;
    this.describeMarket();
  }

  describeMarket() {
    text($('#duel-market'), this.shared
      ? `Market ${this.market} came with a link: everyone who plays it meets the same prices.`
      : 'The market is drawn at random.');
    $('#duel-draw').hidden = !this.shared;
  }

  // The address leads back to a market of free play, but not to the day's, which is played once.
  address() {
    const free = this.day === null;
    this.remember({
      level: free ? this.level : null,
      market: free && (this.shared || this.stage !== 'choosing') ? this.market : null,
    });
  }

  // Back to the choice of an opponent, for another market.
  choose() {
    this.setStage('choosing');
    this.day = null;
    this.level = this.chosen;
    this.draw();
    this.address();
    this.leaderboard.refresh();
    this.leaderboard.enterAll();
  }

  // The game ----------------------------------------------------------------------------------------------------------

  start() {
    this.game?.delete();
    this.game = new this.tradematch.LiveDuel(this.market, this.level);
    this.history = new CandleHistory();
    this.fills = [];
    this.position = new Position();
    this.scores = JSON.parse(this.game.scores());
    this.result = null;
    this.hinted = null;  // the second of the last hint
    this.announced = LENGTH;  // the seconds left at the last announcement
    this.look();
    this.chart.setTimeframe(1);
    this.book.reset();
    this.tape.reset();
    this.setStage('countdown');
    text($('#duel-count'), '');
    this.address();
    text($('#ai-name'), `${LEVELS[this.level].name} AI`);
    this.setShares(500);
    this.setKind('market');
    this.began = performance.now();
    this.taken = 0;  // steps
    $('#duel').scrollIntoView();
    $('#duel-board').focus({ preventScroll: true });
    this.announce(`Your duel with the ${LEVELS[this.level].name} AI starts in three seconds`);
    this.render();
  }

  setStage(stage) {
    this.stage = stage;
    $('#duel-start').hidden = stage !== 'choosing';
    $('#duel-board').hidden = stage === 'choosing';
    $('#duel-board').dataset.stage = stage;
    $('#duel-countdown').hidden = stage !== 'countdown';
    $('#duel-side').hidden = stage === 'finished';
    $('#duel-result').hidden = stage !== 'finished';
    $('#duel-holdings-key').hidden = stage !== 'finished';
    for (const button of $('#duel-ticket').querySelectorAll('.trade-button')) {
      button.disabled = stage !== 'playing';
    }
  }

  // Runs the game up to `now`, and draws it if it is in view.
  frame(now) {
    if ((this.stage === 'choosing' || this.stage === 'finished') && this.shown) {
      this.leaderboard.tick();
    }
    if (this.stage === 'countdown') {
      const waited = now - this.began;
      const left = String(Math.max(1, Math.ceil((COUNTDOWN - waited) / 1000)));
      if ($('#duel-count').textContent !== left) {
        text($('#duel-count'), left);
        land($('#duel-count'));
      }
      if (waited >= COUNTDOWN) {
        this.setStage('playing');
        this.began += COUNTDOWN;
        this.announce('Go');
      }
    }
    if (this.stage === 'playing') {
      this.advance(Math.min(LENGTH * 1000, now - this.began));
      if (this.taken === (LENGTH * 1000) / STEP) {
        this.setStage('closing');
        this.began = now;
        this.taken = 0;
        this.announce('Time is up. The closing auction sets the price.');
      }
    } else if (this.stage === 'closing') {
      this.advance((now - this.began) * AUCTION_SPEED);
      if (this.view.finished) {
        this.finish();
      }
    }
    this.redraw();
  }

  advance(milliseconds) {
    const due = Math.floor(milliseconds / STEP) - this.taken;
    if (due > 0) {
      this.game.step(due);
      this.taken += due;
    }
    this.look();
  }

  // Takes the news from the engine, whether or not anyone is looking: what traded, and what is left.
  look() {
    const view = JSON.parse(this.game.snapshot(this.book.depth, this.history.since));
    this.view = view;
    this.history.merge(view.candles);
    for (const fill of view.fills) {
      this.fills.unshift(fill);
      this.position.apply(fill[4], fill[5], fill[6]);
    }
    this.announceFills(view.fills);
    const seconds = Math.ceil(view.left / SECOND);
    if (this.scores.length <= LENGTH - seconds || view.finished) {  // another second is over, and scored
      this.scores = JSON.parse(this.game.scores());
    }
    for (const [left, words] of [[60, 'One minute left'], [10, 'Ten seconds left']]) {
      if (this.stage === 'playing' && seconds <= left && this.announced > left) {
        this.announced = left;
        this.announce(words);
      }
    }
  }

  finish() {
    this.result = JSON.parse(this.game.result());
    this.setStage('finished');
    this.chart.setTimeframe(5);  // wide enough candles to show the whole game
    const { you, ai, close } = this.result;
    const { name } = LEVELS[this.level];
    this.holdings = [['You', [...this.fills].reverse()], ['AI', this.result.ai_fills]].map(([side, fills]) =>
      ({ name: side, changes: holdings(fills), until: BELL + CONFIG.closing, most: LIMIT }));
    const lead = you.value - ai.value;
    const verdict = lead > 0 ? `You beat the AI by ${money(lead, false)}` : lead < 0
      ? `The AI wins by ${money(-lead, false)}` : 'A draw, to the cent';
    const free = this.day === null;
    text($('#result-kicker'), `Final score · ${name} · ${free ? `market ${this.market}` : `the market of ${dateOf(this.day)}`}`);
    $('#result-entry').hidden = free;
    $('#duel-rematch').hidden = free === false;
    text($('#duel-fresh'), free ? 'New duel' : 'See the leaderboard');
    text($('#duel-verdict'), verdict);
    $('#duel-result').dataset.won = lead > 0;
    text($('#result-ai-name'), `${name} AI made`);
    for (const [node, cents] of [[$('#result-you'), you.value - CASH], [$('#result-ai'), ai.value - CASH]]) {
      text(node, money(cents));
      node.className = tone(cents);
    }
    text($('#result-close'), price(close));
    const stretches = this.stretches();
    const ahead = stretches.filter((leader) => leader === 'you').length;
    $('#result-squares').innerHTML = stretches.map((leader, index) => `<i class="${leader}" style="--index: ${index}"></i>`)
      .join('');
    $('#result-squares').setAttribute('aria-label',
      `You were ahead in ${ahead} of ${stretches.length} stretches of ${STRETCH} seconds`);
    text($('#result-remark'), this.remark(you.value - CASH));
    this.leaderboard.finish({
      day: this.day, market: this.market, level: this.level, record: JSON.parse(this.game.record()),
      made: you.value - CASH, ai: ai.value - CASH,
    });
    this.announce(verdict);
    if (this.shown) {
      $('#duel-result').scrollIntoView();
      $('#duel-result').focus({ preventScroll: true });
      if (lead > 0) {
        celebrate();
      }
    } else {
      toast(`Your duel is over: ${verdict.charAt(0).toLowerCase()}${verdict.slice(1)}`, 'info', 6000);
    }
  }

  // Puts what the visitor made next to what the better levels make on average.
  remark(made) {
    if (this.fills.length === 0) {
      return this.level === 'easy' ? 'You didn’t trade. Easy loses money in most of its games, so that can be enough.'
        : 'You didn’t trade. The AI only has to make a dollar to beat that, and it usually does.';
    }
    const { medium, hard } = LEVELS;
    const beaten = [hard, medium].find(({ average }) => made > average * 100);
    return beaten ? `You made more than ${beaten.name} does in an average game, which is $${grouped(beaten.average)}.`
      : `For comparison, Medium makes $${grouped(medium.average)} in an average game.`;
  }

  // Who was ahead at the end of every ten seconds, which a result shows as a row of squares.
  stretches() {
    return Array.from({ length: LENGTH / STRETCH }, (_, index) => {
      const [you, ai] = this.scores[Math.min(this.scores.length - 1, (index + 1) * STRETCH)];
      return you > ai ? 'you' : you < ai ? 'ai' : 'even';
    });
  }

  async share() {
    const free = this.day === null;
    const url = new URL(window.location.href);
    url.search = new URLSearchParams({ view: 'duel', ...(free && { level: this.level, market: this.market }) }).toString();
    const { you, ai } = this.result;
    const squares = this.stretches().map((leader) => ({ you: '🟩', ai: '🟥', even: '⬜' })[leader]).join('');
    const words = `TradeMatch ${free ? 'duel' : `on ${dateOf(this.day)}`} · ${LEVELS[this.level].name} AI`
      + `${free ? ` · market ${this.market}` : ''}\n${squares}\n`
      + `Me ${money(you.value - CASH)} · AI ${money(ai.value - CASH)}\n${url.href}`;
    if (navigator.share && byFinger()) {
      try {
        await navigator.share({ text: words });
        return;
      } catch (error) {
        if (error.name === 'AbortError') {
          return;  // they closed the sheet
        }
      }
    }
    try {
      await navigator.clipboard.writeText(words);
      toast(free ? 'Result copied, with a link to the same market' : 'Result copied');
    } catch {
      toast(words, 'info', 8000);
    }
  }

  // Trading -----------------------------------------------------------------------------------------------------------

  setKind(kind) {
    this.kind = kind;
    mark($('#duel-kinds').children, $(`#duel-kinds [data-kind="${kind}"]`));
    $('#duel-price-field').hidden = kind !== 'limit';
    if (kind === 'limit' && this.view && parseTicks($('#duel-price').value) === null) {
      this.setPrice(this.view.bids[0]?.[0] ?? this.view.last);
    }
    this.showProblems({});
  }

  setShares(shares) {
    $('#duel-quantity').value = grouped(shares);
    this.showProblems({});
  }

  setPrice(ticks) {
    $('#duel-price').value = price(ticks);
    this.showProblems({});
  }

  // A price picked from the order book.
  pick(ticks) {
    this.setKind('limit');
    this.setPrice(ticks);
  }

  step(field, direction) {
    if (field === 'quantity') {
      this.setShares(Math.max(100, (parseShares($('#duel-quantity').value) ?? 0) + direction * 100));
    } else {
      this.setPrice(Math.max(1, (parseTicks($('#duel-price').value) ?? this.view?.last ?? 10_000) + direction));
    }
  }

  showProblems(problems) {
    for (const field of ['quantity', 'price']) {
      const note = $(`#duel-${field}-error`);
      text(note, problems[field] ?? '');
      note.hidden = !problems[field];
      $(`#duel-${field}`).setAttribute('aria-invalid', String(Boolean(problems[field])));
    }
  }

  // Sends the order on the ticket, to buy or to sell.
  send(side) {
    if (this.stage !== 'playing') {
      return;
    }
    const shares = parseShares($('#duel-quantity').value);
    const limit = this.kind === 'limit' ? parseTicks($('#duel-price').value) : 0;
    const problems = {
      ...(shares ? {} : { quantity: 'Enter a whole number of shares, such as 500' }),
      ...(limit === null ? { price: 'Enter a price, such as 100.25' } : {}),
    };
    this.showProblems(problems);
    const [first] = Object.keys(problems);
    if (first) {
      $(`#duel-${first}`).focus();
      return;
    }
    const answer = JSON.parse(this.game.send(side, shares, limit));
    if (!answer.accepted) {
      toast(answer.message, 'error', 4000);
    } else if (answer.rested) {
      toast(`Your ${side === 'BUY' ? 'bid' : 'offer'} for ${grouped(shares - answer.filled)} waits at ${price(limit)}`);
    } else if (answer.filled === 0) {
      toast('Nobody was there to trade with', 'error');
    }
    this.look();
  }

  // Cancels one open order, or all of them.
  cancel(id) {
    if (this.stage !== 'playing') {
      return;
    }
    if (id === null) {
      const cancelled = this.game.cancelAll();
      if (cancelled > 0) {
        toast(`Cancelled ${cancelled} order${cancelled === 1 ? '' : 's'}`);
      }
    } else {
      const answer = JSON.parse(this.game.cancel(id));
      if (!answer.done) {
        toast(answer.message, 'error');
      }
    }
    this.look();
  }

  move(id, target) {
    const answer = JSON.parse(this.game.move(id, target));
    toast(answer.done ? `Moved your order to ${price(target)}` : answer.message, answer.done ? 'info' : 'error');
    this.look();
  }

  // Trades out of the whole position at once.
  flatten() {
    const { position } = this.view?.you ?? { position: 0 };
    if (this.stage !== 'playing' || position === 0) {
      return;
    }
    const answer = JSON.parse(this.game.send(position > 0 ? 'SELL' : 'BUY', Math.abs(position), 0));
    if (!answer.accepted) {
      toast(answer.message, 'error', 4000);
    }
    this.look();
  }

  // One notification an order for what has just filled.
  announceFills(fills) {
    const orders = new Map();
    for (const [, , , order, side, at, shares] of fills) {
      const entry = orders.get(order) ?? { side, shares: 0, cost: 0 };
      entry.shares += shares;
      entry.cost += shares * at;
      orders.set(order, entry);
    }
    for (const { side, shares, cost } of orders.values()) {
      toast(`${side === 'BUY' ? 'Bought' : 'Sold'} ${grouped(shares)} at ${(cost / shares / 100).toFixed(2)}`,
        side === 'BUY' ? 'buy' : 'sell', 1800);
    }
  }

  announce(words) {
    text($('#duel-announcer'), words);
  }

  // Drawing -----------------------------------------------------------------------------------------------------------

  // Draws the game as it stands, in a theme that has just changed.
  redraw() {
    if (this.shown && this.stage !== 'choosing') {
      this.render();
    }
  }

  render() {
    const { view } = this;
    const { shares, average } = this.position;
    const bid = view.bids[0]?.[0];
    const ask = view.asks[0]?.[0];
    const middle = bid !== undefined && ask !== undefined ? (bid + ask) / 2 : view.last;
    const unrealized = shares * (middle - average);
    // The canvases first, for the reason given in app.js.
    this.chart.draw({
      view,
      history: this.history,
      config: CONFIG,
      overlay: {
        orders: view.orders,
        fills: this.fills,
        position: shares === 0 || this.result ? null : { shares, average, unrealized },
        holdings: this.result && this.holdings,
      },
    });
    this.race.draw(this.scores, LENGTH, CASH);

    this.renderScore(view);
    this.renderTicket(view, shares, average, unrealized);
    this.renderOrders(view);
    this.book.update(view, view.orders);
    this.tape.update(view, LENGTH);
    const auction = $('#duel-auction');
    auction.hidden = this.stage !== 'closing';
    text(auction, view.auction ? `The closing auction would trade at ${price(view.auction.price)}` : 'The closing auction is on');
  }

  renderScore({ left, you, ai }) {
    const seconds = left / SECOND;
    text($('#duel-clock'), this.stage === 'finished' ? 'Final' : this.stage === 'closing' ? 'Closing' :
      `${Math.floor(Math.ceil(seconds) / 60)}:${String(Math.ceil(seconds) % 60).padStart(2, '0')}`);
    $('#duel-clock').classList.toggle('late', this.stage === 'playing' && seconds <= 10);
    $('#duel-progress').style.transform = `scaleX(${(seconds / LENGTH).toFixed(4)})`;
    for (const [name, { value }] of [['you', you], ['ai', ai]]) {
      const gain = $(`#${name}-gain`);
      text(gain, money(value - CASH));
      gain.className = `score-gain ${tone(value - CASH)}`;
      text($(`#${name}-value`), money(value, false));
    }
    const lead = you.value - ai.value;
    const [mine, theirs] = this.stage === 'finished' ? ['You won', 'The AI won'] : ['You lead', 'The AI leads'];
    text($('#duel-lead'), Math.abs(lead) < 1 ? 'Even' : `${lead > 0 ? mine : theirs} by ${money(Math.abs(lead), false)}`);
    $('#duel-lead').className = `duel-lead ${lead > 0 ? 'you' : lead < 0 ? 'ai' : ''}`;
  }

  renderTicket({ bids, asks, you }, shares, average, unrealized) {
    if (this.stage === 'finished') {
      return;
    }
    // What each button would do: trade now, at the average price of the shares there are, or leave an order waiting.
    const wanted = parseShares($('#duel-quantity').value);
    const limit = this.kind === 'limit' ? parseTicks($('#duel-price').value) : null;
    const ready = wanted !== null && (limit !== null || this.kind === 'market');
    for (const [side, levels, room] of [['BUY', asks, you.buy_room], ['SELL', bids, you.sell_room]]) {
      const now = ready ? sweep(levels, side, wanted, limit) : { shares: 0 };
      text($(`#duel-${side.toLowerCase()}-note`), this.stage === 'closing' ? 'Time is up' : room === 0 ? 'At your limit'
        : wanted > room ? `Room for ${grouped(room)}` : now.shares > 0 ? `now at ${(now.cost / now.shares / 100).toFixed(2)}`
        : ready && limit !== null ? `waits at ${price(limit)}` : '–');
    }
    this.renderHint();
    text($('#duel-position'), shares === 0 ? 'No shares'
      : `${shares > 0 ? '' : '−'}${grouped(Math.abs(shares))} at ${(average / 100).toFixed(2)}${shares < 0 ? ', sold short' : ''}`);
    const worth = $('#duel-worth');
    text(worth, shares === 0 ? '' : money(unrealized));
    worth.className = `holding-worth ${tone(unrealized)}`;
    // From the middle, to the left when short and to the right when long.
    const gauge = $('#duel-gauge');
    gauge.style.transform = `scaleX(${(shares / LIMIT).toFixed(3)})`;
    gauge.className = shares < 0 ? 'short' : 'long';
    const close = $('#duel-close');
    if (close.disabled !== (shares === 0 || this.stage !== 'playing')) {
      close.disabled = !close.disabled;
    }
  }

  // On Easy, once a second, what somebody who reacts as slowly as a person does best to go by: a price that has been
  // moving tends to keep moving.
  renderHint() {
    const hint = $('#duel-hint');
    hint.hidden = this.level !== 'easy';
    const second = Math.floor(this.view.time / SECOND);
    if (hint.hidden || second === this.hinted) {
      return;
    }
    this.hinted = second;
    const change = this.history.change(HINT.span, this.view.time);
    const way = change >= HINT.least ? 'up' : change <= -HINT.least ? 'down' : '';
    hint.innerHTML = way === '' ? `The price has hardly moved for ${HINT.span} seconds.`
      : `<b class="${way}">${way === 'up' ? '↑ Up' : '↓ Down'} ${price(Math.abs(change))}</b> in ${HINT.span} seconds. `
        + 'It keeps going about 6 times in 10.';  // rl/people.py
  }

  renderOrders({ orders }) {
    $('#duel-cancel-all').hidden = orders.length < 2;
    const root = $('#duel-orders');
    const shape = orders.length === 0 ? 'empty' : 'table';
    if (root.dataset.shape !== shape) {
      root.dataset.shape = shape;
      root.innerHTML = orders.length === 0
        ? '<p class="empty">None. Pick a price in the order book, and your order waits there.</p>'
        : `<table><thead><tr><th scope="col">Side</th><th scope="col" class="num">Price</th><th scope="col" class="num">Left</th>
            <th scope="col" class="end"><span class="visually-hidden">Action</span></th></tr></thead><tbody></tbody></table>`;
    }
    if (orders.length > 0) {
      updateRows(root.querySelector('tbody'), [...orders].reverse().map(([id, , side, , , quantity, limit, , , , remaining]) => ({
        key: String(id),
        cells: [
          side === 'BUY' ? ['buy', 'Buy'] : ['sell', 'Sell'],
          ['num', price(limit)],
          ['num', remaining === quantity ? grouped(quantity) : `${grouped(remaining)} of ${grouped(quantity)}`],
          ['end', `<button class="row-action" type="button" data-order="${id}" title="Cancel this order"
            aria-label="Cancel the order at ${price(limit)}">×</button>`],
        ],
      })));
    }
  }
}
