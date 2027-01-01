// What the page and the leaderboard's server (leaderboard/) must agree on: which market everyone plays on a day, and
// which build of the engine plays it.

export const DAILY_LEVEL = 'medium';
export const FREE_MARKETS = 999_999;  // free play has the markets from 1 to this, and the days have those above

const DAY = 86_400_000;  // milliseconds
const FIRST_DAY = Date.parse('2027-01-01');

// The day a time is on, in UTC, such as 2027-01-02.
export const dayOf = (time) => new Date(time).toISOString().slice(0, 10);

export const marketOf = (day) => FREE_MARKETS + 1 + (Date.parse(day) - FIRST_DAY) / DAY;

// Milliseconds until the next day's market.
export const untilTomorrow = (time) => DAY - (time % DAY);

// A name for a build of the engine, made from its WebAssembly. A game comes out the same again only on the same build.
export async function buildOf(binary) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', binary));
  return [...hash.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
