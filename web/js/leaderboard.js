// The day's market and the leaderboard: what the server (leaderboard/) keeps of them, what this browser remembers, and
// how they are shown. Without a server the day's market can still be played, and only its board is missing.
import { BOT_COUNT, playBots } from './bots.js';
import { $, element, icon, text } from './dom.js';
import { grouped, money } from './format.js';
import { countUp } from './motion.js';
import { dayOf, marketOf, untilTomorrow } from './shared.js';

const SERVER = $('meta[name="leaderboard"]').content;  // its address, or nothing while there is none
const PATIENCE = 10_000;  // milliseconds to wait for an answer
const STALE = 120_000;  // milliseconds after which the board is asked for again
const PLACES = 10;  // on the board: the computer's players have those that no person has taken
const PODIUM = 3;  // of them on the podium
const ENTRANCE = 2_200;  // milliseconds until everyone has come in
const BOTS_TIME = 12;  // milliseconds of a frame in which they may play, so that nothing on the page stutters
const AWAY = 'The leaderboard can’t be reached right now.';
const RULES = 'Everyone plays the same three minutes against Medium, and only once. Play a few free games first.';
const UPDATED = 'The game has just been updated. Reload this page in a few minutes to play the new one.';

const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const ordinals = new Intl.PluralRules('en', { type: 'ordinal' });
const ENDINGS = { one: 'st', two: 'nd', few: 'rd', other: 'th' };

export const dateOf = (day) => date.format(new Date(day));
const place = (number) => `${grouped(number)}${ENDINGS[ordinals.select(number)]}`;
const people = (count) => `${grouped(count)} ${count === 1 ? 'person' : 'people'}`;
const dollars = (cents) => money(Math.round(cents / 100) * 100).slice(0, -3);  // whole ones, which leave room for names

// Writes somebody's name, with a mark if the computer plays them. It is never read as HTML, whatever they called
// themselves.
function sign(node, { name, computer, mine }) {
  node.textContent = name;
  node.title = name;
  if (computer) {
    node.after(element('span', 'by-computer', `${icon('computer')}<span class="visually-hidden">, played by the computer</span>`));
  } else if (mine) {
    node.after(element('span', 'visually-hidden', ', you'));
  }
}

// Something this browser remembers from one visit to the next, or for this visit only where storage is turned off.
class Remembered {
  constructor(key, otherwise) {
    this.key = key;
    this.last = otherwise;
  }

  get value() {
    try {
      return JSON.parse(localStorage.getItem(this.key)) ?? this.last;
    } catch {
      return this.last;
    }
  }

  set value(next) {
    this.last = next;
    try {
      localStorage.setItem(this.key, JSON.stringify(next));
    } catch {
      // It lasts until the page is closed.
    }
  }
}

class Refused extends Error {}

export class Leaderboard {
  // `build` names the engine's build that the page runs, or is null where the browser can't tell.
  constructor(tradematch, build) {
    this.tradematch = tradematch;
    this.build = build;
    this.bots = { day: null, games: null, scores: [] };  // on that day's market, with the games while they go on
    this.drawn = null;  // who is on the board on the page
    this.seen = new IntersectionObserver((entries) => {
      if (entries.some(({ isIntersecting }) => isIntersecting)) {
        this.enterAll();
      }
    });
    this.state = null;  // what the server said last
    this.failed = false;
    this.asked = -Infinity;  // when it was last asked
    this.ahead = 0;  // milliseconds the server's clock is ahead of this one
    this.daily = new Remembered('tradematch-daily', null);  // this browser's last game on a day's market
    this.done = new Remembered('tradematch-levels', {});  // 'played' or 'beaten', by level
    this.nickname = new Remembered('tradematch-nickname', '');
    this.form = $('#board-entry');
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.enter($('#nickname').value);
    });
    $('#nickname').addEventListener('input', () => this.complain(''));
    $('#daily-retry').addEventListener('click', () => this.refresh());
  }

  get on() {
    return SERVER !== '' && this.build !== null;
  }

  // The server's clock decides which day it is, if it can be reached.
  get now() {
    return Date.now() + this.ahead;
  }

  get day() {
    return dayOf(this.now);
  }

  // This browser's game on today's market: null until it starts, and without a record until it ends.
  get mine() {
    const game = this.daily.value;
    return game?.day === this.day ? game : null;
  }

  // Talking to the server -----------------------------------------------------------------------------------------------

  async ask(path, body) {
    const response = await fetch(`${SERVER}${path}`, {
      signal: AbortSignal.timeout(PATIENCE),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const reply = await response.json();
    if (!response.ok) {
      throw new Refused(reply.error ?? 'The leaderboard is busy. Try again in a moment.');
    }
    return reply;
  }

  async refresh() {
    this.asked = performance.now();
    if (this.on) {
      try {
        const { mine } = this;
        this.state = await this.ask(mine?.name ? `/today?made=${mine.made}` : '/today');
        this.ahead = this.state.time - Date.now();
        this.failed = false;
      } catch {
        this.failed = true;
      }
    }
    this.show();
  }

  // Called on every frame while the start screen or a result shows.
  tick() {
    if (this.on) {
      this.stepBots();
    }
    if (performance.now() - this.asked > STALE) {
      this.refresh();
    }
    const minutes = Math.ceil(untilTomorrow(this.now) / 60_000);
    const hours = Math.floor(minutes / 60);
    text($('#daily-next'), `Next market in ${hours > 0 ? `${hours} h ` : ''}${minutes % 60} min`);
  }

  // Has the computer's players play the day's market, a little in every frame.
  stepBots() {
    if (this.bots.day !== this.day) {
      this.bots.games?.return();
      this.bots = { day: this.day, games: playBots(this.tradematch, marketOf(this.day)), scores: [] };
      this.asked = -Infinity;  // the board is another day's too
      this.show();
    }
    for (const end = performance.now() + BOTS_TIME; this.bots.games !== null && performance.now() < end;) {
      const { done, value } = this.bots.games.next();
      if (done) {
        this.bots = { ...this.bots, games: null, scores: value };
        this.show();
      }
    }
  }

  // Playing -------------------------------------------------------------------------------------------------------------

  // Starts this browser's one game on today's market, which counts as played from here on.
  begin() {
    const { day, build } = this;
    this.daily.value = { day, build };
    return day;
  }

  // Takes a finished game: `day` is the day whose market it was, or null in free play.
  finish({ day, market, level, record, made, ai }) {
    if (day !== null) {
      this.daily.value = { ...this.daily.value, day, record, made, ai };
      this.complain('');
      text($('#result-place'), '');
      $('#nickname').value = this.nickname.value;
      $('#result-entry').append(this.form);
      this.form.hidden = !this.on || record.length === 0;
    }
    return this.count({ market, level, record });
  }

  // Has a game counted, without a name, so that the page can say how often people beat each level.
  async count({ market, level, record }) {
    if (!this.on || record.length === 0) {
      return;
    }
    const before = this.done.value[level] ?? 'new';
    try {
      const { made, ai, levels } = await this.ask('/games', { build: this.build, market, level, record, before });
      this.done.value = { ...this.done.value, [level]: made > ai || before === 'beaten' ? 'beaten' : 'played' };
      if (this.state) {
        this.state.levels = levels;
      }
      this.show();
    } catch {
      // It is the page's count that misses a game, which is nothing to bother the player with.
    }
  }

  // Puts the day's game on the board.
  async enter(nickname) {
    const { day, build, record } = this.daily.value;
    const button = this.form.querySelector('button');
    button.disabled = true;
    this.complain('');
    try {
      const { name } = await this.ask('/today', { build, day, record, name: nickname });
      this.nickname.value = name;
      this.daily.value = { ...this.daily.value, name };
      this.form.hidden = true;
      await this.refresh();
    } catch (error) {
      this.complain(error instanceof Refused ? error.message
        : `${AWAY} Your game is kept in this browser, so you can try again until the day is over.`);
    }
    button.disabled = false;
  }

  complain(problem) {
    const note = $('#nickname-error');
    text(note, problem);
    note.hidden = problem === '';
    $('#nickname').setAttribute('aria-invalid', String(problem !== ''));
    if (problem !== '') {
      $('#nickname').focus();
    }
  }

  // Showing -------------------------------------------------------------------------------------------------------------

  // Whether the board can be shown: the server has answered, and the computer's players are done.
  get ready() {
    return this.state !== null && this.bots.day === this.day && this.bots.games === null;
  }

  // Who is on the board, the best first: the ten best people and, on the places they leave, the computer's players. Who
  // plays here has a row of their own even further down.
  get rows() {
    const { mine, state: { board, place: own } } = this;
    const taken = new Set(board.top.map(({ name }) => name.toLowerCase()));
    const computers = this.bots.scores.filter(({ name }) => !taken.has(name.toLowerCase()))
      .slice(0, Math.max(PLACES - board.top.length, 0));
    const all = [...board.top, ...computers].sort((one, other) => other.made - one.made);
    const rows = all.map((entry) => ({
      ...entry,
      rank: 1 + all.filter(({ made }) => made > entry.made).length,
      mine: !entry.computer && entry.name === mine?.name,
    }));
    return mine?.name && own && board.players > PLACES && !rows.some((row) => row.mine)
      ? [...rows, { ...mine, rank: own, mine: true }] : rows;
  }

  // Brings the start screen up to date, and the place on a result.
  show() {
    const { mine, on, state, failed, ready } = this;
    const players = state?.board.players ?? 0;
    const rows = ready ? this.rows : [];
    const own = rows.find((row) => row.mine);
    const standing = own && `${place(own.rank)}${players > PLACES ? ` of ${people(players)}` : ' on the board'}`;
    const outdated = on && state !== null && state.build !== this.build;

    text($('#daily-title'), on ? 'Today’s leaderboard' : 'Today’s market');
    text($('#daily-status'), `${dateOf(this.day)}${!on || state === null ? ''
      : players > 0 ? ` · ${people(players)} so far` : ' · be the first to play'}`);
    $('#daily-play').hidden = mine !== null;
    $('#daily-play').disabled = outdated;
    $('#daily-note').classList.toggle('done', mine !== null);
    text($('#daily-note'), mine === null ? (outdated ? UPDATED : RULES) : !mine.record
      ? 'You left today’s market before the end, and everyone gets one game on it.'
      : `You made ${money(mine.made)} today${standing ? `, ${standing}` : ''}.`);
    text($('#result-place'), !mine?.name ? '' : standing ? `You are ${standing}.` : 'Your score is on the board.');
    if (!$('#duel-start').hidden) {
      $('#daily-entry').append(this.form);
      this.form.hidden = !on || !mine?.record?.length || mine.name !== undefined;
    }

    $('#board').hidden = $('#podium').hidden = !on || (failed && state === null);
    $('#board').setAttribute('aria-busy', String(!ready));
    this.draw(ready ? rows : Array.from({ length: BOT_COUNT }, (_, index) => ({ rank: index + 1 })));
    $('#daily-computers').hidden = !rows.some(({ computer }) => computer);
    $('#daily-away').hidden = !on || !failed;
    $('#duel-counted').hidden = !on;

    for (const node of document.querySelectorAll('[data-people]')) {
      const { players: played, winners } = state?.levels[node.dataset.people] ?? { players: 0 };
      text(node, played > 0 ? `Beaten by ${grouped(winners)} of ${people(played)}` : '');
    }
  }

  // Draws the board if anything on it has changed: the first three on the podium, and the others below it. While it loads,
  // the rows are empty.
  draw(rows) {
    const drawn = JSON.stringify(rows);
    if (drawn === this.drawn) {
      return;
    }
    const first = rows[0].name !== undefined && !this.drawn?.includes('"name"');
    this.drawn = drawn;
    const furthest = Math.max(...rows.map(({ made, ai }) => Math.abs(made - ai)));
    $('#podium').replaceChildren(...rows.slice(0, PODIUM).map((row, index) => this.winner(row, index)));
    $('#board tbody').replaceChildren(...rows.slice(PODIUM).map((row, index) => this.row(row, index, furthest)));
    if (first) {
      const { top, bottom } = $('#podium').getBoundingClientRect();
      if (top < window.innerHeight && bottom > 0) {
        this.enterAll();
      } else {
        this.seen.observe($('#podium'));
      }
    }
  }

  // Has everyone come in: the podium rises while its sums count up, and the rows and their bars follow. That happens when
  // the board first comes into view, and after every game.
  enterAll() {
    const panel = $('#daily');
    this.seen.disconnect();
    panel.classList.remove('entering');
    panel.getBoundingClientRect();  // so that the animations start over
    panel.classList.add('entering');
    clearTimeout(this.entrance);
    this.entrance = setTimeout(() => panel.classList.remove('entering'), ENTRANCE);
    for (const node of panel.querySelectorAll('.podium [data-made]')) {
      countUp(node, Number(node.dataset.made), dollars, { delay: 150 });
    }
  }

  // One of the first three.
  winner({ rank, made, ai, ...who }, index) {
    const place = element('li', `place-${index + 1}${who.mine ? ' mine' : ''}`, `${index === 0 ? icon('crown', 'crown') : ''}`
      + `<b class="medal">${grouped(rank)}</b><span class="name"><span></span></span><span class="made"></span>`
      + '<span class="stand"></span>');
    if (made !== undefined) {
      const lead = made - ai;
      const sum = place.querySelector('.made');
      sign(place.querySelector('.name span'), who);
      sum.textContent = dollars(made);
      sum.dataset.made = made;
      place.querySelector('.stand').append(element('b', lead > 0 ? 'ahead' : '', dollars(lead)), ' vs AI');
    }
    return place;
  }

  // A row of the board. The bar says how far ahead of the AI somebody finished, or how far behind, next to the one who was
  // the `furthest` from it.
  row({ rank, made, ai, ...who }, index, furthest) {
    const row = element('tr', `${who.mine ? 'mine' : ''}${rank > PLACES ? ' below' : ''}`);
    const lead = made - ai;
    row.style.setProperty('--index', index);
    row.append(element('td', 'rank', grouped(rank)), element('td', 'name', '<span></span>'),
      element('td', 'num', '<span></span>'), element('td', `num versus ${lead > 0 ? 'ahead' : 'behind'}`, '<div><i><b></b></i><span></span></div>'));
    if (made !== undefined) {
      const [player, sum, versus] = row.querySelectorAll('span');
      sign(player, who);
      sum.textContent = dollars(made);
      versus.textContent = dollars(lead);
      row.querySelector('i').style.setProperty('--part', (Math.abs(lead) / Math.max(furthest, 1)).toFixed(3));
    }
    return row;
  }
}
