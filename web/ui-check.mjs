// Checks the playground page itself in headless Chrome: it must start without errors, draw the market, respond to its
// controls, and fit a phone's screen. web/check.mjs checks the engine's WebAssembly build; this checks the page.
//
//   npm ci --prefix web && node web/ui-check.mjs SITE_DIR [--screenshots DIR]
//
// Chrome comes from the CHROME_PATH environment variable, or else from the usual places it is installed.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';
import { loadEngine } from '../leaderboard/engine.mjs';
import { memoryStore, serve } from '../leaderboard/local.mjs';
import { createServer } from '../leaderboard/server.mjs';
import { BOT_COUNT } from './js/bots.js';
import { dayOf, marketOf } from './js/shared.js';

const args = process.argv.slice(2);
const siteDir = args[0];
const screenshots = args.includes('--screenshots') ? args[args.indexOf('--screenshots') + 1] : null;
if (!siteDir || siteDir.startsWith('--')) {
  console.error('usage: node web/ui-check.mjs SITE_DIR [--screenshots DIR]');
  process.exit(2);
}

// The site, served as GitHub Pages would serve it, with a leaderboard of its own that starts out empty. `broken` makes it
// fail, as when it can't be reached, and `updated` makes it say that it runs another build of the engine than the page.
const engine = await loadEngine(pathToFileURL(`${resolve(siteDir)}/`));
const store = memoryStore();
const leaderboard = createServer({ engine, store });
let broken = false;
let updated = false;
const { site, server } = await serve(siteDir, {
  answer: async (request) => {
    const { status, body } = broken ? { status: 503, body: '<html>' } : await leaderboard(request);
    return { status, body: updated ? body.replace(engine.build, 'f'.repeat(16)) : body };
  },
});

const chrome = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find((path) => path && existsSync(path));
if (!chrome) {
  console.error('Chrome not found: set CHROME_PATH');
  process.exit(2);
}
// GitHub's Ubuntu runners don't allow Chrome's sandbox; the page under test is our own, served locally.
const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: process.platform === 'linux' ? ['--no-sandbox'] : [],
});
const page = await browser.newPage();
const problems = [];
page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
page.on('console', (message) => {
  if (message.type() === 'error') {
    problems.push(`console: ${message.text()}`);
  }
});
page.on('response', (response) => {
  if (response.status() >= 400) {
    problems.push(`HTTP ${response.status()}: ${response.url()}`);
  }
});

// Takes back the problems that a check has caused on purpose.
const forgive = () => problems.splice(0, problems.length, ...problems.filter((problem) => !/\b(400|503)\b/.test(problem)));

let failures = 0;
const sleep = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));
const expect = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
const read = (selector) => page.$eval(selector, (node) => node.textContent);
// Waits for the page to show something, for as long as a busy machine may take to draw its next frame. If it never does,
// the check that follows says what it shows instead.
const shows = (selector, words) => page.waitForFunction((where, what) =>
  document.querySelector(where)?.textContent.trim() === what, { timeout: 5_000 }, selector, words).catch(() => {});

async function check(name, run) {
  try {
    const detail = await run();
    console.log(`[PASS] ${name}${detail ? `: ${detail}` : ''}`);
  } catch (error) {
    failures += 1;
    console.log(`[FAIL] ${name}: ${error.message}`);
  }
}

async function screenshot(name) {
  if (screenshots) {
    mkdirSync(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, `${name}.png`) });
  }
}

// Lets the checks wind the page's clock forward, which is the one the duel goes by.
await page.evaluateOnNewDocument(() => {
  let ahead = 0;
  const now = performance.now.bind(performance);
  const nextFrame = window.requestAnimationFrame.bind(window);
  performance.now = () => now() + ahead;
  window.requestAnimationFrame = (draw) => nextFrame(() => draw(performance.now()));
  window.wind = (milliseconds) => {
    ahead += milliseconds;
  };
});

await page.setViewport({ width: 1440, height: 900 });
await page.goto(`${site}?seed=7&skip=30`, { waitUntil: 'load' });
await check('the engine starts', async () => {
  await page.waitForSelector('#market:not([hidden])', { timeout: 20_000 });
  await sleep(1_500);
});
await screenshot('market-desktop');

await check('the order book shows both sides', async () => {
  const sides = await page.evaluate(() => ['ask', 'bid'].map((side) =>
    [...document.querySelectorAll(`#book .level.${side} .px`)].filter((node) => node.textContent !== '').length));
  expect(sides[0] >= 5 && sides[1] >= 5, `${sides[0]} asks and ${sides[1]} bids shown`);
  return `${sides[1]} bid levels and ${sides[0]} ask levels`;
});

await check('the tape lists trades', async () => {
  const count = await page.$$eval('#tape li', (rows) => rows.length);
  expect(count >= 5, `${count} trades shown`);
  return `${count} trades`;
});

await check('the charts draw', async () => {
  const painted = await page.evaluate(() => ['candles', 'depth'].map((id) => {
    const canvas = document.getElementById(id);
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let count = 0;
    for (let index = 3; index < pixels.length; index += 4) {
      count += pixels[index] > 0 ? 1 : 0;
    }
    return count;
  }));
  expect(painted.every((count) => count > 2_000), `painted pixels: ${painted}`);
  return `${painted.join(' and ')} pixels painted`;
});

await check('the chart zooms, scrolls back, returns to live, and changes timeframe', async () => {
  const box = await (await page.$('#candles')).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let notch = 0; notch < 4; notch += 1) {
    await page.mouse.wheel({ deltaY: 200 });
  }
  await page.mouse.move(box.x + 100, box.y + 150);
  await page.mouse.down();
  await page.mouse.move(box.x + 400, box.y + 150, { steps: 6 });
  await page.mouse.up();
  await sleep(100);
  expect(await page.$eval('#live', (button) => !button.hidden), 'scrolling back should offer a way back to live');
  await page.click('#live');
  await sleep(100);
  expect(await page.$eval('#live', (button) => button.hidden), 'the live button should take the chart back');
  await page.click('#timeframes button:nth-child(3)');
  await sleep(150);
  const timeframe = await read('[data-field="timeframe"]');
  expect(timeframe === '15s', `the legend shows ${timeframe}`);
  await page.click('#timeframes button:nth-child(1)');
  // Its buttons and the keyboard do what the wheel and dragging do.
  await page.click('#chart-tools [data-move="in"]');
  await sleep(50);
  await page.click('#chart-tools [data-move="in"]');
  await sleep(50);
  await page.click('#chart-tools [data-move="back"]');
  await sleep(100);
  expect(await page.$eval('#live', (button) => !button.hidden), 'the look back button should scroll the chart back');
  await page.focus('#candles');
  await page.keyboard.press('End');
  await sleep(100);
  expect(await page.$eval('#live', (button) => button.hidden), 'End should take the chart back to live');
});

await check('the order book groups prices and reads out a sweep', async () => {
  await page.click('#grouping-button');
  await page.click('#grouping .menu-item:nth-child(3)');
  await sleep(150);
  const prices = await page.$$eval('#book .level .px', (cells) => cells.map((cell) => cell.textContent).filter(Boolean));
  expect(prices.length > 0 && prices.every((text) => Math.round(Number(text) * 100) % 10 === 0),
    `grouped prices: ${prices.slice(0, 4)}`);
  await page.hover('#book .level.bid:nth-child(3)');
  await sleep(150);
  const tooltip = await page.$eval('#book-tooltip', (node) => (node.hidden ? '' : node.textContent));
  expect(tooltip.includes('Selling down to') && tooltip.includes('Average price'), `tooltip: ${tooltip}`);
  await page.mouse.move(5, 5);
  await page.click('#grouping-button');
  await page.click('#grouping .menu-item:nth-child(1)');
  return `${prices.length} rows of 0.10`;
});

await check('a visitor trades against the agents', async () => {
  // Paused, the agents can't fill or trade around the visitor's orders between one step of the check and the next.
  await page.click('#play');
  try {
    // A bid picked from the book rests, and shows in the open orders, the book, and on the chart.
    await page.click('#book .level.bid:nth-child(3)');
    await page.click('#submit');
    await sleep(200);
    expect((await read('[data-count="open"]')) === '1', 'the resting bid should be an open order');
    expect(await page.$('#book .level.bid.mine') !== null, 'the book should mark the bid');
    // A market order takes the offers at once, and its fills build a position.
    await page.click('[data-type="MARKET"]');
    await page.click('[data-shares="1000"]');
    await page.click('#submit');
    await sleep(300);
    const fills = Number(await read('[data-count="fills"]'));
    expect(fills > 0, 'taking the offers should fill');
    await page.click('.tab[data-tab="positions"]');
    await sleep(150);
    const position = await read('.account-table');
    expect(position.includes('+1,000'), `the position: ${position.replace(/\s+/g, ' ').slice(0, 120)}`);
    // Cancel all leaves nothing working.
    await page.click('.tab[data-tab="open"]');
    await sleep(150);
    expect((await read('[data-count="open"]')) === '1', 'the bid should still be working');
    await page.click('[data-action="cancel-all"]');
    await sleep(200);
    expect((await read('[data-count="open"]')) === '0', 'cancel all should cancel the bid');
    return `${fills} fills`;
  } finally {
    await page.click('[data-type="LIMIT"]');
    await page.click('#play');
  }
});

await check('a position closes with a press while the market runs', async () => {
  // The figures in its row change many times a second, and a press on its button lasts longer than that.
  await page.click('.tab[data-tab="positions"]');
  await page.waitForSelector('[data-action="flatten"]');
  const box = await (await page.$('[data-action="flatten"]')).boundingBox();
  const panel = await (await page.$('.orders-panel')).boundingBox();
  expect(box.x + box.width <= panel.x + panel.width, 'the Close button should show inside its panel');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await sleep(100);
  await page.mouse.up();
  await shows('[data-count="positions"]', '0');
  expect((await read('[data-count="positions"]')) === '0', 'pressing Close should close the position');
  await page.click('.tab[data-tab="open"]');
});

await check('the ticket keeps its figures when a label is clicked, and says what is missing', async () => {
  const quantity = () => page.$eval('#quantity', (input) => input.value);
  const focused = () => page.evaluate(() => document.activeElement.id);
  const before = await quantity();
  await page.click('label[for="quantity"]');
  expect((await quantity()) === before && (await focused()) === 'quantity',
    `a click on the label should only focus the field, but ${before} became ${await quantity()}`);
  await page.$eval('#quantity', (input) => {
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.click('#book .level.bid:nth-child(4)');
  await page.click('#submit');
  await sleep(100);
  expect((await read('#quantity-error')).includes('whole number') && (await focused()) === 'quantity',
    `the field should say what is missing, but says "${await read('#quantity-error')}"`);
  await page.keyboard.type('300');
  expect(await page.$eval('#quantity-error', (note) => note.hidden), 'the message should go once the order is complete');
  await page.keyboard.press('ArrowUp');
  expect((await quantity()) === '400', `the up arrow should add 100 shares to 300, not make ${await quantity()}`);
});

await check('a new market asks first while something is at stake', async () => {
  await page.evaluate(() => {
    Math.random = () => 0.0000115;  // the dice throw seed 11
  });
  await page.click('#play');  // paused, the agents can't fill the order the question is about
  await page.click('#book .level.bid:nth-child(6)');
  await page.click('#submit');
  await shows('[data-count="open"]', '1');
  await page.click('#reseed');
  expect((await read('#leave-text')).includes('1 open order'), `the question: ${await read('#leave-text')}`);
  await page.keyboard.press('Escape');
  await sleep(100);
  expect((await read('#seed')) === '7' && (await read('[data-count="open"]')) === '1', 'Escape should change nothing');
  await page.click('#reseed');
  await page.click('#leave [value="leave"]');
  await shows('[data-count="open"]', '0');
  expect((await read('#seed')) === '11' && (await read('[data-count="open"]')) === '0', 'the new market should start');
  await page.click('#play');
});

await check('the market runs, and pausing stops it', async () => {
  const before = await read('#clock');
  await sleep(500);
  const running = await read('#clock');
  expect(running !== before, `the clock stayed at ${before}`);
  await page.click('#play');
  const paused = await read('#clock');
  await sleep(500);
  expect((await read('#clock')) === paused, 'the clock moved while paused');
  expect((await read('#phase')) === 'Paused', 'the page should say that the market is paused');
  await page.click('#play');
});

await check('the symbols and speeds switch', async () => {
  await page.click('.ticker:nth-child(2)');
  await page.click('#speed-button');
  await page.click('#speed .menu-item:nth-child(5)');
  await sleep(300);
  const selected = await page.$$eval('.ticker', (tickers) => tickers.map((ticker) => ticker.getAttribute('aria-selected')));
  const speed = await read('#speed-label');
  expect(selected.join() === 'false,true,false', `selected tickers: ${selected}`);
  expect(speed === '10×', `speed ${speed}`);
  expect(await page.$eval('#speed', (menu) => menu.hidden), 'the speed menu should close');
});

await check('the keyboard drives the page, and ? lists the shortcuts', async () => {
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('3');
  await page.keyboard.press('Minus');
  await page.keyboard.press('s');
  await shows('.ticker[aria-selected="true"] .ticker-name', 'INITECH');
  const selected = await page.$$eval('.ticker', (tickers) => tickers.map((ticker) => ticker.getAttribute('aria-selected')));
  expect(selected.join() === 'false,false,true', `3 should show the third stock: ${selected}`);
  expect((await read('#speed-label')) === '5×', 'minus should slow 10× to 5×');
  expect(await page.$eval('.side-button.sell', (button) => button.getAttribute('aria-checked')) === 'true',
    's should turn the ticket to selling');
  await page.keyboard.press('?');
  await sleep(200);
  const rows = await page.$$eval('#shortcuts[open] dt', (terms) => terms.length);
  expect(rows >= 8, `? should list the shortcuts, but ${rows} are shown`);
  await page.keyboard.press('Escape');
  await sleep(100);
  expect(await page.$eval('#shortcuts', (dialog) => !dialog.open), 'Escape should close the list');
  await page.keyboard.press('b');
  return `${rows} shortcuts listed`;
});

await check('menus, choices, and the order book work from the keyboard', async () => {
  const focused = () => page.evaluate(() => document.activeElement.textContent.trim().replace(/\s+/g, ' '));
  await page.focus('#speed-button');
  await page.keyboard.press('Enter');
  expect((await focused()).startsWith('5×'), `the menu should open on its choice, not on "${await focused()}"`);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  expect((await read('#speed-label')) === '2×', 'the arrow keys and Enter should choose 2×');
  expect((await page.evaluate(() => document.activeElement.id)) === 'speed-button', 'the button should get the focus back');
  await page.focus('button[data-type="LIMIT"]');
  await page.keyboard.press('ArrowRight');
  expect(await page.$eval('button[data-type="MARKET"]', (button) => button.getAttribute('aria-checked')) === 'true',
    'the right arrow should choose the next order type');
  await page.keyboard.press('Home');
  // The book is one stop in the tab order; the arrow keys move through its levels.
  expect((await page.$$eval('#book .level', (levels) => levels.filter((level) => level.tabIndex === 0).length)) === 1,
    'one level of the book should be a tab stop');
  await page.click('#play');
  await page.focus('#book .level[tabindex="0"]');
  await page.keyboard.press('ArrowDown');
  const picked = await page.evaluate(() => document.activeElement.querySelector('.px').textContent);
  await page.keyboard.press('Enter');
  await page.click('#play');
  const limit = await page.$eval('#price', (input) => input.value);
  expect(picked !== '' && limit === picked, `Enter should pick ${picked}, but the limit is ${limit}`);
});

// The duel's clock is the visitor's own. Winding it forward plays the three minutes in a moment.
const wind = async (seconds) => {
  await page.evaluate((milliseconds) => window.wind(milliseconds), seconds * 1000);
  await sleep(250);
};
const cents = (text) => Math.round(Number(text.replace(/[+$,]/g, '').replace('−', '-')) * 100);

await check('a duel starts against the level chosen, and shows no fair value', async () => {
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('d');
  await page.waitForSelector('#duel-start:not([hidden])', { timeout: 5_000 });
  expect((await read('#duel-start > .duel-notice')).includes('financial advice'), 'the page should say this is no advice');
  await page.focus('input[value="easy"]');
  await page.keyboard.press('ArrowRight');
  await page.click('#duel-play');
  await page.waitForSelector('#duel-board[data-stage="countdown"]', { timeout: 5_000 });
  expect(await page.$eval('.trade-button.buy', (button) => button.disabled), 'nobody should trade before the start');
  await wind(3);
  await page.waitForSelector('#duel-board[data-stage="playing"]', { timeout: 5_000 });
  expect((await read('#ai-name')) === 'Medium AI', `the opponent: ${await read('#ai-name')}`);
  expect(!/fair/i.test(await read('#duel')), 'the hidden fair value should not be on the page');
  const levels = await page.$$eval('#duel-book .level .px', (cells) => cells.filter((cell) => cell.textContent).length);
  expect(levels >= 10, `the order book shows ${levels} levels`);
  expect(await page.$eval('#duel-hint', (hint) => hint.hidden), 'only Easy should give hints');
  await screenshot('duel');
});

await check('a player trades at once, rests an order and cancels it, and is held to the limit', async () => {
  const holds = () => read('#duel-position');
  await page.click('#duel-ticket [data-shares="500"]');
  await page.click('.trade-button.buy');
  await sleep(100);
  expect((await holds()).startsWith('500 at '), `after buying 500: ${await holds()}`);
  await page.click('#duel-ticket [data-shares="1000"]');
  await sleep(50);
  expect((await read('#duel-buy-note')) === 'Room for 500', `buying 1,000 more: ${await read('#duel-buy-note')}`);
  await page.click('#duel-ticket [data-shares="500"]');
  await page.keyboard.press('s');
  await page.keyboard.press('s');
  await sleep(100);
  expect((await holds()).startsWith('−500 at '), `S twice should sell 1,000: ${await holds()}`);
  await page.keyboard.press('f');
  await sleep(100);
  expect((await holds()) === 'No shares', `F should close the position: ${await holds()}`);
  // A price picked from the book is a limit, and the order waits there until it is cancelled.
  await page.click('#duel-book .level.bid:nth-child(6)');
  await sleep(50);
  expect((await read('#duel-buy-note')).startsWith('waits at '), `the button: ${await read('#duel-buy-note')}`);
  await page.click('.trade-button.buy');
  await page.waitForSelector('#duel-orders [data-order]', { timeout: 2_000 });
  await page.click('#duel-orders [data-order]');
  await sleep(100);
  expect(await page.$('#duel-orders [data-order]') === null, 'the × should cancel the order');
  await page.click('#duel-kinds [data-kind="market"]');
  await page.click('#duel-ticket [data-shares="1000"]');
  await page.click('.trade-button.sell');
  await page.click('.trade-button.sell');
  await sleep(100);
  const refusal = await read('#toasts');
  expect(refusal.includes('position limit') && (await read('#duel-sell-note')) === 'At your limit',
    `selling 2,000 should be refused: ${refusal}`);
  return holds();
});

await check('a duel fits a small window, so that nobody scrolls for a button', async () => {
  const sizes = [[1366, 650], [1280, 600], [1024, 690], [900, 700]];
  for (const [width, height] of sizes) {
    await page.setViewport({ width, height });
    await sleep(150);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(wide <= width, `the page is ${wide}px wide in a ${width}px window`);
    for (const selector of ['.trade-button.buy', '#duel-close', '#duel-clock', '#duel-candles']) {
      const { y, height: tall } = await (await page.$(selector)).boundingBox();
      expect(y >= 0 && y + tall <= height, `${selector} ends ${Math.round(y + tall)}px down a ${width} × ${height} window`);
    }
  }
  await page.setViewport({ width: 1440, height: 900 });
  await sleep(150);
  return sizes.map((size) => size.join(' × ')).join(', ');
});

await check('the market does not wait for a player who looks away', async () => {
  const seconds = async () => (await read('#duel-clock')).split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  const before = await seconds();
  await page.click('.view-tab[data-view="market"]');
  await wind(30);
  await page.click('.view-tab[data-view="duel"]');
  await sleep(150);
  const after = await seconds();
  expect(before - after >= 30, `the clock went from ${before} to ${after} seconds`);
});

await check('a duel ends with a verdict that adds up, a result to share, and a rematch', async () => {
  await browser.defaultBrowserContext().overridePermissions(new URL(site).origin, ['clipboard-read', 'clipboard-sanitized-write']);
  await wind(180);
  await wind(3);
  await page.waitForSelector('#duel-result:not([hidden])', { timeout: 10_000 });
  await sleep(300);
  const [mine, theirs] = [cents(await read('#result-you')), cents(await read('#result-ai'))];
  const verdict = await read('#duel-verdict');
  const lead = cents(verdict.match(/\$[\d,.]+/)[0]);
  expect(Math.abs(mine - theirs) === lead && verdict.startsWith(mine > theirs ? 'You beat' : 'The AI wins'),
    `${mine} against ${theirs}, but "${verdict}"`);
  expect((await page.evaluate(() => document.activeElement.id)) === 'duel-result', 'the result should get the focus');
  const squares = await page.$$eval('#result-squares i', (cells) => cells.map((cell) => cell.className));
  expect(squares.length === 18 && squares.at(-1) === (mine > theirs ? 'you' : 'ai'), `the squares: ${squares}`);
  await screenshot('duel-result');
  await page.click('#duel-share');
  await sleep(200);
  const shared = await page.evaluate(() => navigator.clipboard.readText());
  const link = new URL(shared.split('\n').at(-1));
  const market = link.searchParams.get('market');
  expect(link.searchParams.get('level') === 'medium' && /^[0-9]+$/.test(market) &&
    (shared.match(/🟩|🟥|⬜/gu) ?? []).length === 18, `shared: ${shared}`);
  await page.click('#duel-rematch');
  await page.waitForSelector('#duel-board[data-stage="countdown"]', { timeout: 5_000 });
  expect((await page.evaluate(() => window.location.search)).includes(`market=${market}`), 'a rematch is on the same market');
  await wind(3);
  await wind(181);
  await wind(3);
  await page.waitForSelector('#duel-result:not([hidden])', { timeout: 10_000 });
  await page.click('#duel-fresh');
  expect(await page.$eval('#duel-start', (start) => !start.hidden), 'a new duel starts with the choice of an opponent');
  await page.goto(`${site}${link.search}`, { waitUntil: 'load' });
  await page.waitForSelector('#duel-start:not([hidden])', { timeout: 20_000 });
  expect((await read('#duel-market')).includes(market), 'the link should open the market it was shared from');
  await page.waitForSelector('#board[aria-busy="false"]', { timeout: 20_000 });
  expect(/^Beaten by [01] of 1 person$/.test(await read('[data-people="medium"]')), 'both games should be counted, for one '
    + `person: ${await read('[data-people="medium"]')}`);
  await page.click('.view-tab[data-view="market"]');
  return verdict;
});

// The day's board once everyone has come in: who is on it, whether they are the computer's, and what they made. The first
// three are on the podium.
const visitBoard = async () => {
  await page.goto(`${site}?view=duel`, { waitUntil: 'load' });
  await page.waitForSelector('#duel-start:not([hidden])', { timeout: 20_000 });
  await page.waitForSelector('#board[aria-busy="false"]', { timeout: 20_000 });
  await page.waitForSelector('#daily:not(.entering)', { timeout: 20_000 });
};
const dollars = (money) => Number(money.replace('−', '-').replace(/[+$,]/g, ''));
const readBoard = async () => (await page.$$eval('#podium li, #board tbody tr', (rows) => rows.map((row) => ({
  rank: Number(row.querySelector('.medal, .rank').textContent),
  name: row.querySelector('.name span').textContent,  // without what only a screen reader says
  computer: row.querySelector('.by-computer .icon') !== null && row.querySelector('.name').textContent.endsWith(', played by the computer'),
  mine: row.classList.contains('mine'),
  made: row.querySelector('.made, .num').textContent,
  versus: row.querySelector('.stand b, .versus span').textContent,
})))).map((row) => ({ ...row, made: dollars(row.made), versus: dollars(row.versus) }));

await check('the day’s market is played once, and its game goes on the board under a nickname', async () => {
  await visitBoard();
  const before = await readBoard();
  expect((await page.$$eval('#podium li', (places) => places.map(({ className }) => className).join())) === 'place-1,place-2,place-3'
    && await page.$('#podium .place-1 .crown') !== null, 'three should be on the podium, and the first have the crown');
  expect(before.length === BOT_COUNT && before.every(({ computer, mine }) => computer && !mine)
    && (await read('#daily-status')).endsWith('be the first to play'),
    `a board without people should have the computer's players, marked as such: ${JSON.stringify(before)} ${await read('#daily-status')}`);
  expect(!(await page.$eval('#daily-computers', (node) => node.hidden)) && (await read('#daily-computers')) === 'Played by the computer',
    'the mark should be explained');
  expect(/^Next market in (\d+ h )?\d+ min$/.test(await read('#daily-next')), `the next market: ${await read('#daily-next')}`);
  await screenshot('daily');
  await page.click('#daily-play');
  await wind(3);
  await page.waitForSelector('#duel-board[data-stage="playing"]', { timeout: 5_000 });
  const address = page.url();
  expect(!address.includes('market=') && !address.includes(String(marketOf(dayOf(Date.now())))), `the address gives the market away: ${address}`);
  await page.click('.trade-button.buy');
  await wind(181);
  await wind(3);
  await page.waitForSelector('#duel-result:not([hidden])', { timeout: 10_000 });
  await sleep(300);
  expect(await page.$eval('#duel-rematch', (button) => button.hidden), 'nobody gets a second game on it');
  const mine = await read('#result-you');

  // While the leaderboard can't be reached, the game waits; and a name it doesn't take can be changed.
  const enter = async (name) => {
    await page.$eval('#nickname', (input) => { input.value = ''; });
    await page.type('#nickname', name);
    await page.click('#board-entry button');
    await sleep(250);
    return read('#nickname-error');
  };
  broken = true;
  expect((await enter('Ana')).includes('can’t be reached'), `with the leaderboard away: ${await read('#nickname-error')}`);
  broken = false;
  expect((await enter('<b>')).includes('letters and digits'), `a name with a tag in it: ${await read('#nickname-error')}`);
  const named = before[2].name.toLowerCase();  // like one of the computer's players, who then has to leave
  expect((await enter(named)) === '', await read('#duel-result'));
  const standing = /^You are (\d+)(st|nd|rd|th) on the board\.$/.exec(await read('#result-place'));
  await screenshot('daily-result');
  await page.click('#duel-fresh');
  await sleep(300);
  expect(await page.evaluate(() => document.activeElement.id) === 'daily', 'the way back should lead to the board');
  expect(await page.$eval('#daily', (panel) => panel.classList.contains('entering')), 'where everyone comes in again');
  await page.waitForSelector('#daily:not(.entering)', { timeout: 20_000 });
  const board = await readBoard();
  const own = board.filter((row) => row.mine);
  expect(board.length === BOT_COUNT && own.length === 1 && own[0].name === named && !own[0].computer
    && Math.abs(own[0].made - dollars(mine)) <= 0.5 && board.filter(({ computer }) => computer).length === BOT_COUNT - 1,
    `the board: ${JSON.stringify(board)}`);
  expect(board.every(({ rank, made }) => rank === 1 + board.filter((other) => other.made > made).length)
    && board.every(({ made }, index) => index === 0 || made <= board[index - 1].made), `the best first: ${JSON.stringify(board)}`);
  expect(own[0].rank === Number(standing?.[1]), `the result said ${standing?.[0]}, and the board ${own[0].rank}`);
  await visitBoard();
  expect(await page.$eval('#daily-play', (button) => button.hidden)
    && (await read('#daily-note')) === `You made ${mine} today, ${standing[1]}${standing[2]} on the board.`
    && (await read('#daily-status')).endsWith('1 person so far'), `after a reload: ${await read('#daily')}`);
  forgive();
  await page.click('.view-tab[data-view="market"]');
  return mine;
});

await check('a full board has only people on it, and whoever plays here finds themselves further down', async () => {
  const today = dayOf(Date.now());
  for (let index = 0; index < 11; index += 1) {
    store.enter(today, { name: `Player ${index}`, made: 900_000 - index * 1_000, ai: 50_000, record: String(index) });
  }
  await visitBoard();
  const board = await readBoard();
  expect(board.length === 11 && !board.some(({ computer }) => computer) && await page.$eval('#daily-computers', (node) => node.hidden),
    `ten people and me: ${JSON.stringify(board)}`);
  expect(board[10].mine && board[10].rank === 12 && board.slice(0, 10).every(({ rank, mine }, index) => rank === index + 1 && !mine),
    `I come after eleven others: ${JSON.stringify(board[10])}`);
  expect((await read('#daily-note')).endsWith(', 12th of 12 people.'), await read('#daily-note'));
  await screenshot('daily-full');
  await page.click('.view-tab[data-view="market"]');
});

await check('leaving the day’s market uses it up, and without a leaderboard the rest works', async () => {
  await page.evaluate(() => localStorage.removeItem('tradematch-daily'));
  broken = true;
  await page.goto(`${site}?view=duel`, { waitUntil: 'load' });
  await page.waitForSelector('#duel-start:not([hidden])', { timeout: 20_000 });
  await sleep(300);
  expect(await page.$eval('#daily-away', (node) => !node.hidden) && await page.$eval('#board', (node) => node.hidden),
    `with the leaderboard away: ${await read('#daily')}`);
  broken = false;
  updated = true;
  await page.click('#daily-retry');
  await sleep(300);
  expect((await read('#daily-note')).includes('has just been updated') && await page.$eval('#daily-play', (button) => button.disabled),
    `nobody should use up their game on an engine the leaderboard no longer has: ${await read('#daily')}`);
  updated = false;
  await visitBoard();
  expect((await read('#daily-status')).endsWith('12 people so far'), `after another try: ${await read('#daily-status')}`);
  await page.click('#daily-play');
  await wind(3);
  await page.waitForSelector('#duel-board[data-stage="playing"]', { timeout: 5_000 });
  page.once('dialog', (dialog) => dialog.accept());
  await page.goto(`${site}?view=duel`, { waitUntil: 'load' });
  await page.waitForSelector('#duel-start:not([hidden])', { timeout: 20_000 });
  await sleep(300);
  expect(await page.$eval('#daily-play', (button) => button.hidden) && (await read('#daily-note')).startsWith('You left today’s market'),
    `after leaving: ${await read('#daily')}`);
  forgive();
  await page.click('.view-tab[data-view="market"]');
});

await check('whoever beats the AI gets paper in the air, unless they have asked for less motion', async () => {
  const win = async () => {
    await page.goto(`${site}?view=duel&level=easy&market=343`, { waitUntil: 'load' });  // where the price only rises
    await page.waitForSelector('#duel-start:not([hidden])', { timeout: 20_000 });
    await page.click('#duel-play');
    await wind(3);
    await page.waitForSelector('#duel-board[data-stage="playing"]', { timeout: 5_000 });
    await page.click('.trade-button.buy');
    await wind(181);
    await wind(3);
    await page.waitForSelector('#duel-result:not([hidden])', { timeout: 10_000 });
    return read('#duel-verdict');
  };
  const verdict = await win();
  expect(verdict.startsWith('You beat the AI') && await page.$('canvas.paper') !== null, `no paper for this: ${verdict}`);
  await wind(4);
  await sleep(300);
  expect(await page.$('canvas.paper') === null, 'the paper should be gone after a while');
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await win();
  expect(await page.$('canvas.paper') === null, 'with less motion, there should be no paper');
  await visitBoard();
  expect((await readBoard()).length > BOT_COUNT && await page.evaluate(() => document.getAnimations().length === 0), 'nor anything else that moves');
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
  await page.click('.view-tab[data-view="market"]');
  return verdict;
});

await check('the command line plays an example in color, and completes commands', async () => {
  await page.click('.view-tab[data-view="terminal"]');
  await page.click('#examples button:first-child');
  await page.waitForFunction(() => document.querySelector('#output').textContent.includes('The session stays open'),
    { timeout: 20_000 });
  const output = await read('#output');
  expect(output.includes('trade #1  70 @ 100.25  buy #3  sell #4'), 'the price-time priority example should trade');
  expect(await page.$('#examples .example.played:first-child') !== null, 'the example should be marked as played');
  expect(await page.$('#output .t-trade') !== null && await page.$('#output .t-side.t-sell') !== null,
    'trades and order sides should be colored');
  await page.type('#command', 'boo');
  await page.keyboard.press('Tab');
  const completed = await page.$eval('#command', (input) => input.value);
  expect(completed === 'book ', `Tab completed boo to "${completed}"`);
  const hint = await read('#command-hint');
  expect(hint.includes('book [SYMBOL] [LEVELS]'), `the hint: ${hint}`);
  await page.keyboard.press('Enter');
  await sleep(100);
  expect((await read('#output')).includes('ACME  CONTINUOUS  last 100.00  resting 1'),
    'book should run in the session the example left');
  await screenshot('command-line');
  await page.click('.view-tab[data-view="market"]');
});

await check('the address keeps the view, the stock, and the timeframe', async () => {
  await page.click('.ticker:nth-child(2)');
  await page.click('#timeframes button:nth-child(2)');
  await page.click('.view-tab[data-view="terminal"]');
  const address = await page.evaluate(() => window.location.search);
  for (const part of ['symbol=GLOBEX', 'candles=5s', 'view=terminal']) {
    expect(address.includes(part), `${address} should have ${part}`);
  }
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#terminal:not([hidden])', { timeout: 20_000 });
  await page.evaluate(() => window.history.back());
  await page.waitForSelector('#market:not([hidden])', { timeout: 5_000 });
  await shows('.legend-symbol', 'GLOBEX');
  expect((await read('.legend-symbol')) === 'GLOBEX' && (await read('[data-field="timeframe"]')) === '5s',
    'Back should show the same stock and timeframe');
  await page.click('.ticker:nth-child(1)');
  await page.click('#timeframes button:nth-child(1)');
});

await check('the theme turns light, is remembered, and turns dark again', async () => {
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  // The depth chart's average shade, read from a copy so the page's own canvas is read only once in the checks.
  const shade = () => page.evaluate(() => {
    const canvas = document.getElementById('depth');
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext('2d', { willReadFrequently: true });
    context.drawImage(canvas, 0, 0);
    const pixels = context.getImageData(0, 0, copy.width, copy.height).data;
    let sum = 0;
    let count = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] > 128) {
        sum += 0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2];
        count += 1;
      }
    }
    return Math.round(sum / count);
  });
  const dark = await shade();
  await page.click('#theme');
  await sleep(600);
  expect((await theme()) === 'light', 'the page should turn light');
  const light = await shade();
  expect(light < dark * 0.85, `the depth chart should redraw darker on white, but went from ${dark} to ${light}`);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('#market:not([hidden])', { timeout: 20_000 });
  expect((await theme()) === 'light', 'the light theme should be remembered');
  await sleep(1_000);
  await screenshot('market-light');
  await page.click('#theme');
  await sleep(600);
  expect((await theme()) === 'dark', 'the page should turn dark again');
  return `the depth chart's shade went from ${dark} to ${light}`;
});

await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
await page.reload({ waitUntil: 'load' });
await check('a phone screen fits the page', async () => {
  await page.waitForSelector('#market:not([hidden])', { timeout: 20_000 });
  await sleep(1_000);
  const widths = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(widths[0] <= widths[1], `the page is ${widths[0]}px wide on a ${widths[1]}px screen`);
  await page.click('#speed-button');
  const menu = await (await page.$('#speed')).boundingBox();
  expect(menu.x >= 0 && menu.x + menu.width <= widths[1], `the speed menu runs from ${menu.x} to ${menu.x + menu.width}px`);
  await page.click('#speed-button');
});
await screenshot('market-phone');

await check('a duel fits a phone, with its buttons in reach', async () => {
  await page.tap('.view-tab[data-view="duel"]');
  await page.tap('.level-card:has([value="easy"])');
  await page.tap('#duel-play');
  await wind(3);
  await page.waitForSelector('#duel-board[data-stage="playing"]', { timeout: 5_000 });
  await sleep(500);
  const [wide, screen, bar] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth,
    document.querySelector('.topbar-end').getBoundingClientRect().right]);
  expect(wide <= screen && bar <= screen, `the page is ${wide}px wide and its top bar ${bar}px on a ${screen}px screen`);
  const buy = await (await page.$('.trade-button.buy')).boundingBox();
  expect(buy.y + buy.height <= 844, `the Buy button ends ${buy.y + buy.height}px down an 844px screen`);
  const hint = await read('#duel-hint');
  expect(/^(↑ Up|↓ Down) \d+\.\d\d in 5 seconds|hardly moved/.test(hint), `on Easy, the hint should say where the price goes: ${hint}`);
  await screenshot('duel-phone');
});

await check('nothing went wrong in the console', () => {
  expect(problems.length === 0, problems.join('; '));
});

await browser.close();
server.close();
process.exit(failures === 0 ? 0 : 1);
