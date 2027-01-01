// The leaderboard's server: what may be asked of it, and the rules it goes by. It takes nobody's word for a score. A
// game arrives as its market and what the player did in it, and is played again here to find out how it ended.
//
// It doesn't know where it runs: index.mjs gives it DynamoDB, on AWS, and local.mjs a table in memory, on a laptop.
import { readName } from './names.mjs';
import { DAILY_LEVEL, FREE_MARKETS, dayOf, marketOf } from '../web/js/shared.js';

const CASH = 10_000_000;  // cents each side starts a game with
const LEVELS = ['easy', 'medium', 'hard'];
const PLACES = 10;  // of a day's board that are shown
const GRACE = 600_000;  // milliseconds after midnight in which the day before's market can still be finished
const GAMES_A_DAY = 10_000;  // played again at most, which limits what a flood of them could cost
const LONGEST = 65_536;  // characters in a request: a game with a thousand actions in it takes about 30,000

class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// `engine` is loadEngine()'s, `store` keeps what there is to keep, and `now` tells the time in milliseconds.
export function createServer({ engine, store, now = Date.now }) {
  // The days whose market can be played: today, and just after midnight, still yesterday.
  const openDays = () => [dayOf(now()), dayOf(now() - GRACE)];

  // Plays a game again, and returns what both sides made, in cents.
  async function replay({ build, record }, market, level) {
    if (build !== engine.build) {
      throw new Refusal(409, 'The game has been updated since this one was played, so it can’t be checked any more.');
    }
    if (!Array.isArray(record) || record.length === 0) {
      throw new Refusal(400, 'Nothing was done in this game.');
    }
    if (!await store.spend(dayOf(now()), GAMES_A_DAY)) {
      throw new Refusal(429, 'The leaderboard has checked as many games as it can today. Come back tomorrow.');
    }
    const { you, ai, error } = await engine.replay(market, level, record);
    if (error) {
      throw new Refusal(400, `This can’t have been a game: ${error}.`);
    }
    return { made: you - CASH, ai: ai - CASH };
  }

  const routes = {
    // What the start screen shows: today's board, and how people have done against each level. Somebody on the board
    // also says what they `made`, to hear their place, which changes as others come in.
    'GET /today': async ({ made }) => {
      const day = dayOf(now());
      const [levels, board, ahead] = await Promise.all([
        store.levels(), store.board(day, PLACES), /^-?[0-9]{1,9}$/.test(made ?? '') ? store.ahead(day, Number(made)) : null,
      ]);
      return { time: now(), build: engine.build, levels, board, ...(ahead !== null && { place: ahead + 1 }) };
    },

    // A finished game, to count who beats the AI. Nothing else of it is kept. `before` is what its player has done to
    // this level so far, 'new', 'played', or 'beaten', which only their browser knows: nothing here tells people apart.
    'POST /games': async (game) => {
      const { market, level, before } = game;
      const free = Number.isInteger(market) && market >= 1 && market <= FREE_MARKETS && LEVELS.includes(level);
      if (!free && !(level === DAILY_LEVEL && openDays().some((day) => marketOf(day) === market))) {
        throw new Refusal(400, 'There is no such market to play now.');
      }
      const { made, ai } = await replay(game, market, level);
      const won = made > ai;
      await store.count(level, { won, newPlayer: before === 'new', newWinner: won && before !== 'beaten' });
      return { made, ai, levels: await store.levels() };
    },

    // A game on the day's market, to put on its board under a nickname. The first one under each counts.
    'POST /today': async (game) => {
      const { name, problem } = readName(game.name);
      if (problem) {
        throw new Refusal(400, problem);
      }
      const { day } = game;
      if (!openDays().includes(day)) {
        throw new Refusal(400, 'This day’s market has closed.');
      }
      const { made, ai } = await replay(game, marketOf(day), DAILY_LEVEL);
      if (!await store.enter(day, { name, made, ai, record: JSON.stringify(game.record) })) {
        throw new Refusal(409, `${name} is on this board already. Choose another nickname.`);
      }
      const [ahead, { players }] = await Promise.all([store.ahead(day, made), store.board(day, PLACES)]);
      return { name, made, ai, place: ahead + 1, players };
    },
  };

  // Answers a request, given as { method, path, query, body }, with { status, body }. Both bodies are JSON.
  return async ({ method, path, query, body }) => {
    try {
      const route = Object.hasOwn(routes, `${method} ${path}`) ? routes[`${method} ${path}`] : null;
      if (route === null) {
        throw new Refusal(404, 'There is nothing here.');
      }
      let asked = query ?? {};
      if (method === 'POST') {
        if (typeof body !== 'string' || body.length > LONGEST) {
          throw new Refusal(413, 'This is too long to be a game.');
        }
        try {
          asked = JSON.parse(body);
        } catch {
          asked = null;
        }
        if (asked === null || typeof asked !== 'object') {
          throw new Refusal(400, 'This is no game.');
        }
      }
      return { status: 200, body: JSON.stringify(await route(asked)) };
    } catch (error) {
      if (error instanceof Refusal) {
        return { status: error.status, body: JSON.stringify({ error: error.message }) };
      }
      console.error(error);
      return { status: 500, body: JSON.stringify({ error: 'The leaderboard has a problem. Try again later.' }) };
    }
  };
}
