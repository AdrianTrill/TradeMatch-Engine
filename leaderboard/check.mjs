// Checks the leaderboard's server with the engine's WebAssembly build: that it works out every score itself, keeps the
// board as it should, and refuses what it should.
//
//   node leaderboard/check.mjs SITE_DIR                             # here, with its table in memory
//   node leaderboard/check.mjs SITE_DIR --lambda LAMBDA DYNAMODB    # as check-lambda.sh has it running, at these addresses
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DAILY_LEVEL, FREE_MARKETS, buildOf, dayOf, marketOf, untilTomorrow } from '../web/js/shared.js';
import { loadEngine } from './engine.mjs';
import { memoryStore } from './local.mjs';
import { readName } from './names.mjs';
import { createServer } from './server.mjs';

const [siteDir, option, lambda, dynamodb] = process.argv.slice(2);
if (!siteDir || (option && !(option === '--lambda' && dynamodb))) {
  console.error('usage: node leaderboard/check.mjs SITE_DIR [--lambda LAMBDA DYNAMODB]');
  process.exit(2);
}
const site = pathToFileURL(`${resolve(siteDir)}/`);
const engine = await loadEngine(site);
const { default: createTradeMatch } = await import(new URL('tradematch.js', site).href);
const tradematch = await createTradeMatch();

let failures = 0;
const expect = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
async function check(name, run) {
  try {
    const detail = await run();
    console.log(`[PASS] ${name}${detail ? `: ${detail}` : ''}`);
  } catch (error) {
    failures += 1;
    console.log(`[FAIL] ${name}: ${error.message}`);
  }
}

// A game as the page plays it: somebody who trades `shares` every few seconds, one way and then the other.
function play(market, level, shares) {
  const duel = new tradematch.LiveDuel(market, level);
  for (let second = 0; second < 180; second += 1) {
    if (second % 20 === 5) {
      duel.send(second % 40 === 5 ? 'BUY' : 'SELL', shares, 0);
    }
    duel.step(100);
  }
  duel.step(1_000);
  const { you, ai } = JSON.parse(duel.result());
  const game = { build: engine.build, market, level, record: JSON.parse(duel.record()) };
  duel.delete();
  return { game, made: you.value - 10_000_000, ai: ai.value - 10_000_000 };
}

// Lambda goes by the real clock, and a server here by the one it is given.
const TODAY = lambda ? dayOf(Date.now()) : '2027-01-20';
const NOON = Date.parse(`${TODAY}T12:00:00Z`);
const MIDNIGHT = NOON + 43_200_000;
const TOMORROW = dayOf(MIDNIGHT);

// Asks DynamoDB itself, and returns its reply, or null if it refused.
async function askTable(action, body) {
  const response = await fetch(dynamodb, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-target': `DynamoDB_20120810.${action}`,
      authorization: 'AWS4-HMAC-SHA256 Credential=none/20270101/eu-north-1/dynamodb/aws4_request, SignedHeaders=host, Signature=0',
    },
    body: JSON.stringify({ TableName: 'tradematch-leaderboard', ...body }),
  });
  return response.ok ? response.json() : null;
}

// The table as leaderboard/terraform/main.tf makes it, empty.
async function emptyTable() {
  await askTable('DeleteTable');
  expect(await askTable('CreateTable', {
    BillingMode: 'PROVISIONED',
    ProvisionedThroughput: { ReadCapacityUnits: 25, WriteCapacityUnits: 25 },
    AttributeDefinitions: [['board', 'S'], ['name', 'S'], ['made', 'N']].map(([AttributeName, AttributeType]) =>
      ({ AttributeName, AttributeType })),
    KeySchema: [{ AttributeName: 'board', KeyType: 'HASH' }, { AttributeName: 'name', KeyType: 'RANGE' }],
    LocalSecondaryIndexes: [{
      IndexName: 'by_money',
      KeySchema: [{ AttributeName: 'board', KeyType: 'HASH' }, { AttributeName: 'made', KeyType: 'RANGE' }],
      Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['shown', 'ai'] },
    }],
  }), 'the table could not be made');
}

// Asks Lambda as API Gateway would.
async function askLambda({ method, path, query, body }) {
  const response = await fetch(`${lambda}/2015-03-31/functions/function/invocations`, {
    method: 'POST',
    body: JSON.stringify({
      version: '2.0', rawPath: path, requestContext: { http: { method } }, isBase64Encoded: false,
      ...(query && { queryStringParameters: query }), ...(body !== undefined && { body }),
    }),
  });
  const reply = await response.json();
  expect(reply.statusCode, `Lambda says ${JSON.stringify(reply).slice(0, 200)}`);
  return { status: reply.statusCode, body: reply.body };
}

// A server of its own for each check, whose clock the check sets.
async function fresh(time = NOON, store = memoryStore()) {
  const clock = { time };
  const answer = lambda ? askLambda : createServer({ engine, store, now: () => clock.time });
  if (lambda) {
    await emptyTable();
  }
  const ask = async (route, body) => {
    const [method, path] = route.split(' ');
    const reply = await answer(method === 'GET' ? { method, path, query: body }
      : { method, path, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: reply.status, ...JSON.parse(reply.body) };
  };
  return { clock, ask, store };
}

// What check-lambda.sh has just started takes some seconds to answer.
for (const address of lambda ? [dynamodb, lambda] : []) {
  for (let tries = 0; tries < 60 && !await fetch(address).catch(() => null); tries += 1) {
    await new Promise((done) => setTimeout(done, 500));
  }
}

await check('a day has one market, which free play never draws', () => {
  const days = ['2027-01-01', '2027-01-02', '2027-02-01', '2028-01-01'];
  expect(days.map(marketOf).join() === '1000000,1000001,1000031,1000365', `the markets: ${days.map(marketOf)}`);
  expect(marketOf('2027-01-01') > FREE_MARKETS, 'the first is above those of free play');
  expect(dayOf(MIDNIGHT - 1) === TODAY && dayOf(MIDNIGHT) === TOMORROW, 'a day ends at midnight, in UTC');
  expect(untilTomorrow(MIDNIGHT - 5_000) === 5_000 && untilTomorrow(NOON) === 43_200_000, 'the time left of a day');
});

await check('the server and the page name the engine alike', async () => {
  const page = await buildOf(readFileSync(new URL('tradematch.wasm', site)));
  expect(page === engine.build && /^[0-9a-f]{16}$/.test(page), `${page} and ${engine.build}`);
  return page;
});

await check('a game is worked out again from what was done in it, whatever its sender claims', async () => {
  const { ask } = await fresh();
  const counts = [];
  for (const [market, level] of [[48_213, 'easy'], [31, 'hard']]) {
    const { game, made, ai } = play(market, level, 500);
    const reply = await ask('POST /games', { ...game, before: 'new', made: 99_999_900, ai: -99_999_900, you: 1e9 });
    expect(reply.status === 200 && reply.made === made && reply.ai === ai,
      `it ended with ${made} and ${ai}, and the server says ${JSON.stringify(reply)}`);
    counts.push(reply.levels[level]);
    expect(counts.at(-1).wins === Number(made > ai) && counts.at(-1).games === 1, `counted: ${JSON.stringify(reply.levels)}`);
  }
});

await check('it counts games, players, and those who have beaten a level', async () => {
  const { ask } = await fresh();
  // Markets in which this way of playing beats Easy, and one in which it doesn't.
  const games = Array.from({ length: 12 }, (_, index) => play(100 + index, 'easy', 300));
  const won = games.find(({ made, ai }) => made > ai);
  const lost = games.find(({ made, ai }) => made < ai);
  expect(won && lost, 'there should be one of each');
  let reply;
  for (const [{ game }, before] of [[lost, 'new'], [won, 'played'], [won, 'beaten'], [won, 'new']]) {
    reply = await ask('POST /games', { ...game, before });
  }
  expect(JSON.stringify(reply.levels) === '{"easy":{"games":4,"wins":3,"players":2,"winners":2}}', JSON.stringify(reply.levels));
});

await check('the board has the day’s games, the best first', async () => {
  const { ask } = await fresh();
  const entries = [['Ana', 300], ['Zoë 2', 900], ['bob_b', 600]].map(([name, shares]) =>
    ({ name, ...play(marketOf(TODAY), DAILY_LEVEL, shares) }));
  const places = [];
  for (const { name, game } of entries) {
    const reply = await ask('POST /today', { ...game, day: TODAY, name: `  ${name} `, made: 1e9 });
    expect(reply.status === 200, `${name}: ${reply.error}`);
    places.push(reply.place);
  }
  const ranked = [...entries].sort((one, other) => other.made - one.made);
  const { board } = await ask('GET /today');
  expect(board.players === 3 && board.top.map(({ name }) => name).join() === ranked.map(({ name }) => name).join(),
    `the board: ${JSON.stringify(board)}`);
  expect(board.top.every(({ made, ai }, place) => made === ranked[place].made && ai === ranked[place].ai), 'the scores');
  expect(places.every((place, index) => place === 1 + entries.slice(0, index).filter(({ made }) => made > entries[index].made).length),
    `the places when each came in: ${places}`);
  expect(!JSON.stringify(board).includes('record'), 'nobody gets to see what the others did');
  const now = await ask('GET /today', { made: String(ranked[2].made) });
  expect(now.place === 3 && (await ask('GET /today', { made: 'most' })).place === undefined, `the last of them is ${now.place}rd`);
  return ranked.map(({ name, made }) => `${name} ${made / 100}`).join(', ');
});

await check('a name is on a board once, and the first game under it counts', async () => {
  const { ask } = await fresh();
  const [first, second] = [300, 600].map((shares) => play(marketOf(TODAY), DAILY_LEVEL, shares));
  await ask('POST /today', { ...first.game, day: TODAY, name: 'Ana' });
  const again = await ask('POST /today', { ...second.game, day: TODAY, name: 'ANA' });
  expect(again.status === 409 && again.error.includes('ANA'), `a second game as ANA: ${JSON.stringify(again)}`);
  const retry = await ask('POST /today', { ...first.game, day: TODAY, name: 'Ana' });
  expect(retry.status === 200 && retry.place === 1 && retry.players === 1, 'the same game again is no second entry');
  expect((await ask('GET /today')).board.top[0].made === first.made, 'the first game should stand');
});

// The page promises this to its visitors.
if (lambda) await check('it keeps the nickname and the game, for 90 days, and otherwise only counts', async () => {
  const { ask } = await fresh();
  const { game, made, ai } = play(marketOf(TODAY), DAILY_LEVEL, 300);
  await ask('POST /games', { ...game, before: 'new' });
  await ask('POST /today', { ...game, day: TODAY, name: 'Ana' });
  await ask('POST /today', { ...game, day: TODAY, name: 'Ana' });
  const { Items } = await askTable('Scan');
  const rows = Items.map((row) => Object.fromEntries(Object.entries(row).map(([key, { S, N }]) => [key, S ?? Number(N)])))
    .sort((one, other) => (one.board < other.board ? -1 : 1));
  const expires = Date.parse(TODAY) / 1000 + 90 * 86_400;
  const sorted = (row) => JSON.stringify(Object.entries(row).sort());
  const kept = [
    { board: TODAY, name: 'ana', shown: 'Ana', made, ai, record: JSON.stringify(game.record), expires },
    { board: 'days', name: TODAY, games: 3, players: 1, expires },
    { board: 'levels', name: DAILY_LEVEL, games: 1, wins: Number(made > ai), players: 1, winners: Number(made > ai) },
  ];
  expect(rows.map(sorted).join() === kept.map(sorted).join(), `it kept ${JSON.stringify(rows)}`);
});

// Those that set the clock, or break the table, need the server here.
if (!lambda) await check('a day’s market closes soon after midnight', async () => {
  const { ask, clock } = await fresh(MIDNIGHT - 60_000);
  const { game } = play(marketOf(TODAY), DAILY_LEVEL, 300);
  const tomorrow = play(marketOf(TOMORROW), DAILY_LEVEL, 300).game;
  const enter = (body, day, name) => ask('POST /today', { ...body, day, name });
  expect((await enter(tomorrow, TOMORROW, 'Early')).status === 400, 'tomorrow’s market isn’t open yet');
  expect((await ask('POST /games', { ...tomorrow, before: 'new' })).status === 400, 'nor does a game on it count');
  clock.time = MIDNIGHT + 5 * 60_000;
  expect((await enter(game, TODAY, 'Late')).status === 200, 'a game begun before midnight can finish');
  expect((await ask('GET /today')).board.players === 0, 'on its own day’s board, not on the new one');
  clock.time = MIDNIGHT + 11 * 60_000;
  expect((await enter(game, TODAY, 'Later')).status === 400, 'but not much later');
});

await check('it refuses what can’t have been a game', async () => {
  const { ask } = await fresh();
  const { game } = play(48_213, 'easy', 500);
  const daily = { ...play(marketOf(TODAY), DAILY_LEVEL, 500).game, day: TODAY, name: 'Ana' };
  const refused = [
    ['POST /games', { ...game, build: '0000000000000000' }, 409], ['POST /games', { ...game, market: 0 }, 400],
    ['POST /games', { ...game, market: FREE_MARKETS + 1 }, 400], ['POST /games', { ...game, market: 1.5 }, 400],
    ['POST /games', { ...game, market: '31' }, 400], ['POST /games', { ...game, level: 'impossible' }, 400],
    ['POST /games', { ...game, level: ['easy'] }, 400],
    ['POST /games', { ...game, market: marketOf(TODAY), level: 'easy' }, 400], ['POST /games', { ...game, record: [] }, 400],
    ['POST /games', { ...game, record: [...game.record].reverse() }, 400], ['POST /games', { ...game, record: 'BBBB' }, 400],
    ['POST /games', { ...game, record: [['B', 10, 5_000, 0]] }, 400], ['POST /games', { ...game, record: { length: 2 } }, 400],
    ['POST /today', { ...daily, day: '2026-12-31' }, 400], ['POST /today', { ...daily, day: 'tomorrow' }, 400],
    ['POST /today', { ...daily, name: '<b>Ana</b>' }, 400], ['POST /today', { ...daily, name: undefined }, 400],
    ['POST /games', 'nonsense', 400], ['POST /games', 'null', 400], ['POST /games', '7', 400], ['POST /games', undefined, 413],
    ['POST /games', JSON.stringify({ ...game, more: 'x'.repeat(70_000) }), 413],
    ['GET /games', undefined, 404], ['POST /constructor', '{}', 404], ['DELETE /today', '{}', 404],
  ];
  for (const [route, body, status] of refused) {
    const reply = await ask(route, body);
    expect(reply.status === status && typeof reply.error === 'string',
      `${route} with ${String(JSON.stringify(body)).slice(0, 90)} got ${reply.status} ${reply.error ?? ''}`);
  }
  const { levels, board } = await ask('GET /today');
  expect(Object.keys(levels).length === 0 && board.players === 0, 'none of it should have left a trace');
  expect((await ask('POST /games', { ...game, before: 'new' })).status === 200, 'and the next game counts as ever');
  return `${refused.length} ways`;
});

if (!lambda) await check('a day’s work has a limit, and a broken table is no reason to fall over', async () => {
  const { game } = play(48_213, 'easy', 500);
  const store = memoryStore();
  let asked = 0;
  const { ask } = await fresh(NOON, { ...store, spend: (day, most) => store.spend(day, Math.min(most, 2)).finally(() => { asked = most; }) });
  const replies = [];
  for (let count = 0; count < 3; count += 1) {
    replies.push((await ask('POST /games', { ...game, before: 'played' })).status);
  }
  expect(replies.join() === '200,200,429' && asked === 10_000, `${replies}, of ${asked}`);
  const { error } = console;
  console.error = () => {};
  const broken = await (await fresh(NOON, { ...store, levels: () => Promise.reject(new Error('no table')) })).ask('GET /today');
  console.error = error;
  expect(broken.status === 500 && !broken.error.includes('table'), `a broken table: ${JSON.stringify(broken)}`);
});

await check('nicknames are short and plain', () => {
  const fine = { 'Ana': 'Ana', '  Zoë   de  Wit ': 'Zoë de Wit', 'x_X-2.0': 'x_X-2.0', '李雷': '李雷', 'ＡＢＣ': 'ABC', 'Cassandra': 'Cassandra' };
  for (const [asked, name] of Object.entries(fine)) {
    expect(readName(asked).name === name, `${asked}: ${JSON.stringify(readName(asked))}`);
  }
  const plain = (word) => word.replace(/[a-z]/gi, (letter) => {  // from ROT13
    const first = letter < 'a' ? 65 : 97;
    return String.fromCharCode(((letter.charCodeAt(0) - first + 13) % 26) + first);
  });
  const refused = ['', '   ', '-', '_Ana', 'x'.repeat(17), 'a\u202Eb', 'Ana 😀', '<i>', null, 7, ['Ana'],
    ...['Shpx', 's.H.p-x', 'shhhpxx', 'c0ea', 'Anmv 88'].map(plain)];
  for (const asked of refused) {
    expect(readName(asked).problem, `${JSON.stringify(asked)} should be refused`);
  }
});

console.log(failures === 0 ? 'All leaderboard checks passed.' : `${failures} leaderboard checks failed.`);
process.exit(failures === 0 ? 0 : 1);
