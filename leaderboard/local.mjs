// The page and its leaderboard on a laptop, without AWS: the same server, with its table in memory. The page's checks
// play against it too.
//
//   node leaderboard/local.mjs SITE_DIR [PORT]
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEngine } from './engine.mjs';
import { createServer } from './server.mjs';

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.tm': 'text/plain',
};
const PREFIX = '/leaderboard';  // where the page finds the server here

// Keeps what store.mjs does, for as long as the program runs.
export function memoryStore() {
  const boards = new Map();  // by day, each a map by name
  const levels = {};
  const work = new Map();  // games played again, by day
  const on = (day) => [...boards.get(day)?.values() ?? []].sort((one, other) => other.made - one.made);
  return {
    async spend(day, most) {
      const games = work.get(day) ?? 0;
      if (games >= most) {
        return false;
      }
      work.set(day, games + 1);
      return true;
    },
    async count(level, { won, newPlayer, newWinner }) {
      const counts = levels[level] ??= { games: 0, wins: 0, players: 0, winners: 0 };
      counts.games += 1;
      counts.wins += Number(won);
      counts.players += Number(newPlayer);
      counts.winners += Number(newWinner);
    },
    async levels() {
      return structuredClone(levels);
    },
    async enter(day, entry) {
      const board = boards.get(day) ?? new Map();
      boards.set(day, board);
      const key = entry.name.toLowerCase();
      if (board.has(key)) {
        return board.get(key).record === entry.record;
      }
      board.set(key, entry);
      return true;
    },
    async board(day, places) {
      return { players: on(day).length, top: on(day).slice(0, places).map(({ name, made, ai }) => ({ name, made, ai })) };
    },
    async ahead(day, made) {
      return on(day).filter((entry) => entry.made > made).length;
    },
  };
}

// Serves the page as GitHub Pages would, and the leaderboard beside it. Returns the page's address and the HTTP server.
export async function serve(siteDir, { port = 0, answer }) {
  const root = resolve(siteDir);
  const server = createHttpServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname);
    if (path.startsWith(`${PREFIX}/`)) {
      const chunks = await Array.fromAsync(request);
      const reply = await answer({
        method: request.method, path: path.slice(PREFIX.length), query: Object.fromEntries(url.searchParams),
        body: Buffer.concat(chunks).toString(),
      });
      response.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body);
      return;
    }
    const file = normalize(join(root, path.endsWith('/') ? `${path}index.html` : path));
    if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    const content = readFileSync(file);
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    response.end(file.endsWith('index.html')
      ? content.toString().replace(/(<meta name="leaderboard" content=")[^"]*/, `$1${PREFIX}`) : content);
  });
  await new Promise((ready) => server.listen(port, '127.0.0.1', ready));
  return { site: `http://127.0.0.1:${server.address().port}/`, server };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [siteDir, port = '8317'] = process.argv.slice(2);
  if (!siteDir) {
    console.error('usage: node leaderboard/local.mjs SITE_DIR [PORT]');
    process.exit(2);
  }
  const engine = await loadEngine(pathToFileURL(`${resolve(siteDir)}/`));
  const { site } = await serve(siteDir, { port: Number(port), answer: createServer({ engine, store: memoryStore() }) });
  console.log(`The page is at ${site}?view=duel, and its leaderboard lasts until this stops.`);
}
