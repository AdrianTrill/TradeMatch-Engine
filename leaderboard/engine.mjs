// The engine's WebAssembly build, the same one the page runs, for playing games again.
import { readFile } from 'node:fs/promises';
import { buildOf } from '../web/js/shared.js';

// `folder` is the URL of the one that has tradematch.js and tradematch.wasm.
export async function loadEngine(folder) {
  const { default: createTradeMatch } = await import(new URL('tradematch.js', folder).href);
  const wasmBinary = await readFile(new URL('tradematch.wasm', folder));
  const start = () => createTradeMatch({ wasmBinary });
  let engine = await start();
  return {
    build: await buildOf(wasmBinary),

    // What both sides end with, in cents, as { you, ai, close }, or { error } if this can't have been a game.
    async replay(market, level, record) {
      engine ??= await start();
      try {
        return JSON.parse(engine.replayDuel(market, level, record));
      } catch (error) {
        engine = null;  // whatever went wrong in there, the next game gets a fresh one
        throw error;
      }
    },
  };
}
