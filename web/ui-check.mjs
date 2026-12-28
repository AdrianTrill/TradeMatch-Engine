// Checks the playground page itself in headless Chrome: it must start without errors, draw the market, respond to its
// controls, and fit a phone's screen. web/check.mjs checks the engine's WebAssembly build; this checks the page.
//
//   npm ci --prefix web && node web/ui-check.mjs SITE_DIR [--screenshots DIR]
//
// Chrome comes from the CHROME_PATH environment variable, or else from the usual places it is installed.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const siteDir = args[0];
const screenshots = args.includes('--screenshots') ? args[args.indexOf('--screenshots') + 1] : null;
if (!siteDir || siteDir.startsWith('--')) {
  console.error('usage: node web/ui-check.mjs SITE_DIR [--screenshots DIR]');
  process.exit(2);
}

// The site, served as GitHub Pages would serve it.
const root = resolve(siteDir);
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.tm': 'text/plain',
};
const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  const file = normalize(join(root, path.endsWith('/') ? `${path}index.html` : path));
  if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  response.end(readFileSync(file));
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const site = `http://127.0.0.1:${server.address().port}/`;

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

await page.setViewport({ width: 1440, height: 900 });
await page.goto(`${site}?seed=7&skip=30`, { waitUntil: 'load' });
await check('the engine starts', async () => {
  await page.waitForSelector('#market:not([hidden])', { timeout: 20_000 });
  await sleep(1_500);
});
await screenshot('market-desktop');

await check('the order book shows both sides', async () => {
  const sides = await page.evaluate(() => ['ask', 'bid'].map((side) =>
    [...document.querySelectorAll(`.level.${side} .px`)].filter((node) => node.textContent !== '').length));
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
  const prices = await page.$$eval('.level .px', (cells) => cells.map((cell) => cell.textContent).filter(Boolean));
  expect(prices.length > 0 && prices.every((text) => Math.round(Number(text) * 100) % 10 === 0),
    `grouped prices: ${prices.slice(0, 4)}`);
  await page.hover('.level.bid:nth-child(3)');
  await sleep(150);
  const tooltip = await page.$eval('.book-tooltip', (node) => (node.hidden ? '' : node.textContent));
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
    await page.click('.level.bid:nth-child(3)');
    await page.click('#submit');
    await sleep(200);
    expect((await read('[data-count="open"]')) === '1', 'the resting bid should be an open order');
    expect(await page.$('.level.bid.mine') !== null, 'the book should mark the bid');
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
  await page.click('.level.bid:nth-child(4)');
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
  await page.click('.level.bid:nth-child(6)');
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
  expect((await read('#engine-state')) === 'Engine paused', 'the status bar should say the engine is paused');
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
  expect((await page.$$eval('.level', (levels) => levels.filter((level) => level.tabIndex === 0).length)) === 1,
    'one level of the book should be a tab stop');
  await page.click('#play');
  await page.focus('.level[tabindex="0"]');
  await page.keyboard.press('ArrowDown');
  const picked = await page.evaluate(() => document.activeElement.querySelector('.px').textContent);
  await page.keyboard.press('Enter');
  await page.click('#play');
  const limit = await page.$eval('#price', (input) => input.value);
  expect(picked !== '' && limit === picked, `Enter should pick ${picked}, but the limit is ${limit}`);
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

await check('nothing went wrong in the console', () => {
  expect(problems.length === 0, problems.join('; '));
});

await browser.close();
server.close();
process.exit(failures === 0 ? 0 : 1);
