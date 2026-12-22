// Push decks to a hosted copy of this editor that serves the slides MCP tools (list_files, write_file,
// slides_command, …) over HTTP. One-way: this machine → the remote.
//
// Configure it in remote.local.json at the repo root (never committed):
//   {"name": "my-server", "url": "https://example.org/mcp", "token": "…"}
// or with SLIDES_REMOTE_URL, SLIDES_REMOTE_TOKEN and SLIDES_REMOTE_NAME.
//
// What was last pushed is kept per deck in decks/<deck>/.remote-sync.json (path → size and mtime), so a sync only
// sends files that changed here, removes remote slides that were deleted here, and never overwrites a file that was
// changed on the remote since the last sync (reported as a conflict; --force pushes it anyway). Hidden files and
// folders (.history, .renders, …), __pycache__, *.pyc and claims.json stay local.
import fs from 'node:fs';
import path from 'node:path';
import * as store from './store.mjs';

const CONFIG_FILE = path.join(store.ROOT, 'remote.local.json');
const STATE = '.remote-sync.json';
const MAX_BYTES = 40e6; // the remote drops larger request bodies
const TEXT = /\.(html|css|json|js|mjs|py|csv|txt|md|svg|sh|r|jl|tsv|xml)$/i;

export function remoteConfig() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  const url = process.env.SLIDES_REMOTE_URL || c.url, token = process.env.SLIDES_REMOTE_TOKEN || c.token;
  if (!url) return null;
  let name = process.env.SLIDES_REMOTE_NAME || c.name;
  if (!name) { try { name = new URL(url).hostname; } catch { name = 'remote'; } }
  return { name, url, token };
}

async function call(cfg, tool, args, tries = 3) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } });
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(cfg.url, {
        method: 'POST', body, signal: AbortSignal.timeout(300_000),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}) },
      });
      const text = await r.text();
      if (r.status === 401 || r.status === 403) throw Object.assign(new Error(`${cfg.name} refused the key (HTTP ${r.status})`), { fatal: true });
      if (!r.ok) throw new Error(`${cfg.name}: HTTP ${r.status} ${text.slice(0, 200)}`);
      // plain JSON, or a single server-sent event carrying it
      const msg = JSON.parse(text.trimStart().startsWith('{') ? text : (text.match(/^data: (.*)$/m) || [])[1] || '{}');
      if (msg.error) throw Object.assign(new Error(`${cfg.name}: ${msg.error.message || JSON.stringify(msg.error)}`), { fatal: true });
      const out = (msg.result?.content || []).map((c) => c.text || '').join('\n');
      if (msg.result?.isError) throw Object.assign(new Error(out || `${tool} failed`), { fatal: true });
      return out;
    } catch (e) {
      last = e;
      if (e.fatal) throw e;
      if (e.cause?.code === 'ETIMEDOUT' || e.cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || e.name === 'TimeoutError') last = new Error(`Can't reach ${cfg.name} (${cfg.url}): connection timed out. Is this machine allowed through its firewall?`);
      await new Promise((ok) => setTimeout(ok, 1500 * (i + 1)));
    }
  }
  throw last;
}

/** Files of a deck that are synced: path relative to the deck → { size, mtime }. */
function localFiles(deck) {
  const root = store.deckDir(deck), out = {};
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === '__pycache__' || e.name.endsWith('.pyc')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const rel = path.relative(root, p).split(path.sep).join('/');
        if (rel === 'claims.json') continue;
        const st = fs.statSync(p);
        out[rel] = { size: st.size, mtime: Math.round(st.mtimeMs) };
      }
    }
  })(root);
  return out;
}

async function remoteFiles(cfg, deck) {
  const t = await call(cfg, 'list_files', { path: deck });
  const out = {}, re = new RegExp(`^${deck.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(.+?)  (\\d+) bytes$`, 'gm');
  for (const m of t.matchAll(re)) out[m[1]] = Number(m[2]);
  return out;
}
const remoteDecks = async (cfg) => new Set([...(await call(cfg, 'list_decks', {})).matchAll(/^(\S+)\s+\d+ slides/gm)].map((m) => m[1]));

function readState(deck, cfg) {
  try { const s = JSON.parse(fs.readFileSync(path.join(store.deckDir(deck), STATE), 'utf8')); if (s.url === cfg.url) return s; } catch {}
  return null;
}
function writeState(deck, cfg, files) {
  const f = path.join(store.deckDir(deck), STATE);
  fs.writeFileSync(f + '.tmp', JSON.stringify({ url: cfg.url, at: new Date().toISOString(), files }, null, 1));
  fs.renameSync(f + '.tmp', f);
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

/**
 * Push one deck. Returns { deck, created, pushed: [paths], removed: [slide ids], conflicts: [{path, why}],
 * skipped: [{path, why}], kept: [remote-only paths], failed: [{path, error}] }.
 * opts: force (overwrite remote changes too), dryRun, onProgress(text).
 */
export async function syncDeck(deck, opts = {}) {
  const cfg = opts.config || remoteConfig();
  if (!cfg) throw new store.UserError('No remote configured: add remote.local.json (see lib/remote.mjs)');
  if (!store.deckExists(deck)) throw new store.UserError(`No deck "${deck}"`, 404);
  const say = opts.onProgress || (() => {});
  const R0 = { deck, remote: cfg.name, created: false, pushed: [], removed: [], conflicts: [], skipped: [], kept: [], failed: [] };

  const local = localFiles(deck);
  const state = readState(deck, cfg);
  const prev = state?.files || {};
  let remote = {};
  if ((opts.decks || await remoteDecks(cfg)).has(deck)) remote = await remoteFiles(cfg, deck);
  else {
    R0.created = true;
    if (!opts.dryRun) {
      const meta = store.readMeta(deck);
      await call(cfg, 'slides_command', { args: ['new', deck, '--title', meta.title || deck, '--theme', meta.theme || 'clean'] });
      remote = await remoteFiles(cfg, deck); // the new deck's starter files (title slide, theme fonts, logos)
    }
  }

  const next = {}; // the state after this sync
  const todo = [];
  for (const [p, f] of Object.entries(local)) {
    const r = remote[p], was = prev[p];
    const changedHere = !was || was.size !== f.size || was.mtime !== f.mtime;
    const changedThere = was ? r !== was.size : false; // sizes are all the remote tells us without downloading
    if (f.size > MAX_BYTES) { R0.skipped.push({ path: p, why: `${(f.size / 1e6).toFixed(0)} MB is over the ${MAX_BYTES / 1e6} MB limit` }); continue; }
    if (!changedHere && !changedThere) { next[p] = was; continue; }
    if (!was && r === f.size) {
      // no record yet (first sync): same size counts as the same file, but compare small text files to be sure
      if (!TEXT.test(p) || f.size > 80_000) { next[p] = f; continue; }
      try {
        const there = await call(cfg, 'read_file', { path: `${deck}/${p}` });
        const here = fs.readFileSync(path.join(store.deckDir(deck), p), 'utf8');
        if (there.replace(/\r/g, '').trim() === here.replace(/\r/g, '').trim()) { next[p] = f; continue; }
      } catch {}
    }
    if (changedThere && !opts.force) {
      R0.conflicts.push({ path: p, why: changedHere ? `changed both here and on ${cfg.name}` : `changed on ${cfg.name}` });
      if (was) next[p] = was;
      continue;
    }
    todo.push(p);
  }
  // deck.json goes last, after the slides it lists exist; comments.json just before it
  const rank = (p) => (p === 'deck.json' ? 3 : p === 'comments.json' ? 2 : p.startsWith('slides/') || p === 'theme.css' ? 1 : 0);
  todo.sort((a, b) => rank(a) - rank(b) || local[a].mtime - local[b].mtime);

  // slides deleted here since the last sync are removed there; other remote-only files are left (and reported)
  const gone = Object.keys(remote).filter((p) => !(p in local));
  const toRemove = gone.filter((p) => /^slides\/[^/]+\.html$/.test(p) && (p in prev || R0.created));
  R0.kept = gone.filter((p) => !toRemove.includes(p));

  if (opts.dryRun) return { ...R0, pushed: todo, removed: toRemove.map((p) => p.slice(7, -5)), dryRun: true };

  let done = 0;
  const write = async (p) => {
    try {
      const buf = fs.readFileSync(path.join(store.deckDir(deck), p));
      await call(cfg, 'write_file', { path: `${deck}/${p}`, content: buf.toString('base64'), encoding: 'base64' });
      next[p] = local[p]; R0.pushed.push(p);
    } catch (e) { R0.failed.push({ path: p, error: e.message }); if (prev[p]) next[p] = prev[p]; }
    say(`${deck}: ${++done} / ${todo.length} files`);
  };
  const early = todo.filter((p) => rank(p) < 2);
  await pool(early, 4, write);
  for (const p of todo.filter((p) => rank(p) >= 2)) await write(p);
  for (const p of toRemove) {
    const id = p.slice(7, -5);
    try { await call(cfg, 'slides_command', { args: ['rm', deck, id] }); R0.removed.push(id); }
    catch (e) { R0.failed.push({ path: p, error: e.message }); }
  }
  if (R0.removed.length && !todo.includes('deck.json') && local['deck.json']) await write('deck.json'); // keep the order exact
  writeState(deck, cfg, next);
  return R0;
}

export async function syncDecks(decks, opts = {}) {
  const cfg = opts.config || remoteConfig();
  if (!cfg) throw new store.UserError('No remote configured: add remote.local.json (see lib/remote.mjs)');
  const have = await remoteDecks(cfg);
  const out = [];
  for (const d of decks) out.push(await syncDeck(d, { ...opts, config: cfg, decks: have }).catch((e) => ({ deck: d, error: e.message })));
  return out;
}

/** One-line summary of a syncDeck result. */
export function describeSync(r) {
  if (r.error) return `${r.deck}: ${r.error}`;
  const bits = [];
  if (r.created) bits.push(`created on ${r.remote}`);
  bits.push(r.pushed.length ? `${r.pushed.length} file${r.pushed.length > 1 ? 's' : ''} ${r.dryRun ? 'to push' : 'pushed'}` : 'up to date');
  if (r.removed.length) bits.push(`${r.removed.length} slide${r.removed.length > 1 ? 's' : ''} ${r.dryRun ? 'to remove' : 'removed'} (${r.removed.join(', ')})`);
  if (r.conflicts.length) bits.push(`${r.conflicts.length} not overwritten: ${r.conflicts.map((c) => `${c.path} (${c.why})`).join(', ')}`);
  if (r.skipped.length) bits.push(`skipped ${r.skipped.map((s) => `${s.path} (${s.why})`).join(', ')}`);
  if (r.failed.length) bits.push(`FAILED ${r.failed.map((f) => `${f.path}: ${f.error}`).join('; ')}`);
  return `${r.deck}: ${bits.join(' · ')}`;
}
