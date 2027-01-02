// The bots on the day's board. They give people somebody to beat besides the AI, and keep the board from being empty. The
// page shows them as bots, and never counts them as players.
//
// Each goes by one simple rule. It sees what a player sees, looks every few seconds, and acts a second and a half after
// each look, as a person would: rl/people.py measures how well such rules do. A bot plays a market in the same way on
// everyone's page, so everyone finds the same scores. None of them may give away where the price will go, as one that
// only ever bought would.
import { DAILY_LEVEL } from './shared.js';

const ROWS = 7;  // of the order book that a player sees
const SECONDS = 180;
const HALF_SECOND = 50;  // steps of the engine

const shares = (levels) => levels.reduce((sum, [, quantity]) => sum + quantity, 0);
const lean = (bids, asks) => (shares(bids) - shares(asks)) / Math.max(shares(bids) + shares(asks), 1);

// What a rule wants to hold: all it may (1), to owe as much (-1), or no change (null).
const follow = (signal, least) => (Math.abs(signal) < least ? null : Math.sign(signal));

const trend = ({ middles }) => follow(middles.at(-1) - (middles.at(-6) ?? middles[0]), 2);
const bestPrices = ({ bids, asks }) => follow(lean(bids.slice(0, 1), asks.slice(0, 1)), 1 / 3);
const wholeBook = ({ bids, asks }) => follow(lean(bids, asks), 1 / 3);
const guess = ({ random }) => (random % 3) - 1;

// The first ones stay the longest as people fill the board.
const BOTS = [
  { name: 'Trendy Tess', rule: trend, every: 3, most: 1_000 },
  { name: 'Coin-flip Kit', rule: guess, every: 10, most: 500 },
  { name: 'Front-row Fay', rule: bestPrices, every: 3, most: 1_000 },
  { name: 'Careful Carl', rule: trend, every: 3, most: 500 },
  { name: 'Bookworm Bo', rule: wholeBook, every: 3, most: 1_000 },
];

// Plays one bot's game, and returns what both sides made, in cents, and what it did.
function* play(tradematch, market, { rule, every, most }) {
  const game = new tradematch.LiveDuel(market, DAILY_LEVEL);
  try {
    const look = () => JSON.parse(game.snapshot(ROWS, Number.MAX_SAFE_INTEGER));
    const middles = [];  // of the best bid and offer, by second
    let random = market;
    let wanted = null;
    for (let second = 0; second < SECONDS; second += 1) {
      const { bids, asks } = look();
      middles.push(bids.length && asks.length ? (bids[0][0] + asks[0][0]) / 2 : middles.at(-1) ?? 0);
      if (second % every === 0) {
        random = (random * 48_271) % 2_147_483_647;
        wanted = rule({ bids, asks, middles, random });
      }
      game.step(HALF_SECOND);
      if (second % every === 1 && wanted !== null) {
        const change = wanted * most - look().you.position;
        if (change !== 0) {
          game.send(change > 0 ? 'BUY' : 'SELL', Math.abs(change), 0);
        }
      }
      game.step(HALF_SECOND);
      yield;
    }
    game.step(1_000);  // through the closing auction
    const { you, ai } = JSON.parse(game.result());
    return { made: you.value - 10_000_000, ai: ai.value - 10_000_000, record: JSON.parse(game.record()) };
  } finally {
    game.delete();
  }
}

// Plays a market with every bot. It pauses after each second of a game, so that the page can do it on the side.
export function* playBots(tradematch, market) {
  const scores = [];
  for (const bot of BOTS) {
    scores.push({ bot: true, name: bot.name, ...(yield* play(tradematch, market, bot)) });
  }
  return scores;
}
