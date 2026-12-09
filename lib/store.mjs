// File-backed deck store. The filesystem is the single source of truth:
// the web editor, the CLI and agents editing files directly all meet here.
//
// decks/<deck>/
//   deck.json        { title, theme, slides: [slideId, ...] }   (order)
//   theme.css        deck-local copy of a theme (edit freely)
//   slides/<id>.html one <section class="slide"> per file
//   assets/          images etc. referenced as "assets/<file>"
//   comments.json    notes between human and agent
//   .status.json     render diagnostics (overflow) written by editor / CLI
//   rehearsals.json  timed practice runs from the presenter view (newest last)
//   .history/<id>/   earlier versions of each slide (<ms>-<source>.html), newest last
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMathIn } from './math.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DECKS_DIR = path.resolve(process.env.SLIDES_DECKS_DIR || path.join(ROOT, 'decks'));
export const TEMPLATES_DIR = path.join(ROOT, 'templates');
export const CORE_CSS = path.join(ROOT, 'core', 'slides.css');

export class UserError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function slugify(s, fallback = 'slide') {
  const out = String(s ?? '').toLowerCase().normalize('NFKD')
    .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9\s_-]/g, '')
    .trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
    .replace(/-$/, '');
  return out || fallback;
}

function check(name, what) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new UserError(`Invalid ${what} "${name}" (use lowercase letters, digits, "-" or "_")`);
  }
  return name;
}

export const deckDir = (d) => path.join(DECKS_DIR, check(d, 'deck name'));
export const slidePath = (d, id) => path.join(deckDir(d), 'slides', check(id, 'slide id') + '.html');

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw new UserError(`Could not parse ${p}: ${e.message}`, 500); }
}

export function writeFileAtomic(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, p);
}
const writeJSON = (p, o) => writeFileAtomic(p, JSON.stringify(o, null, 2) + '\n');

export const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------------------------------------------------------------- decks

export function deckExists(d) { return fs.existsSync(path.join(deckDir(d), 'deck.json')); }
function requireDeck(d) { if (!deckExists(d)) throw new UserError(`No deck named "${d}"`, 404); }

function slideFiles(d) {
  try {
    return fs.readdirSync(path.join(deckDir(d), 'slides'))
      .filter((f) => f.endsWith('.html') && NAME_RE.test(f.slice(0, -5)))
      .map((f) => f.slice(0, -5));
  } catch { return []; }
}

/** deck.json, with `slides` reconciled against files on disk (agents may add/remove files directly). */
export function readMeta(d) {
  requireDeck(d);
  const meta = readJSON(path.join(deckDir(d), 'deck.json'), {});
  const files = new Set(slideFiles(d));
  const order = [];
  for (const id of Array.isArray(meta.slides) ? meta.slides : []) {
    if (files.has(id) && !order.includes(id)) order.push(id);
  }
  for (const id of [...files].sort()) if (!order.includes(id)) order.push(id);
  meta.slides = order;
  meta.title ??= d;
  meta.theme ??= 'clean';
  return meta;
}

export function writeMeta(d, meta) {
  const { title, theme, slides, ...rest } = meta;
  writeJSON(path.join(deckDir(d), 'deck.json'), { title, theme, ...rest, slides });
}

function latestMtime(d) {
  let t = 0;
  const visit = (p) => { try { t = Math.max(t, fs.statSync(p).mtimeMs); } catch {} };
  visit(path.join(deckDir(d), 'deck.json'));
  visit(path.join(deckDir(d), 'theme.css'));
  for (const id of slideFiles(d)) visit(slidePath(d, id));
  return t;
}

export function listDecks() {
  if (!fs.existsSync(DECKS_DIR)) return [];
  return fs.readdirSync(DECKS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && NAME_RE.test(e.name) && fs.existsSync(path.join(DECKS_DIR, e.name, 'deck.json')))
    .map((e) => {
      const m = readMeta(e.name);
      const first = m.slides[0];
      return {
        name: e.name, title: m.title, theme: m.theme, slideCount: m.slides.length, folder: (() => { try { return normFolder(m.folder); } catch { return ''; } })(),
        firstHtml: first ? readSlide(e.name, first) : '',
        updated: latestMtime(e.name),
        openComments: readComments(e.name).filter((c) => c.status !== 'resolved').length,
      };
    })
    .sort((a, b) => b.updated - a.updated);
}

export function readDeck(d) {
  const meta = readMeta(d);
  return {
    name: d,
    ...meta,
    slides: meta.slides.map((id) => ({ id, html: readSlide(d, id) })),
    comments: readComments(d),
    status: readStatus(d),
  };
}

export function createDeck(d, { title, theme = 'clean', folder = '' } = {}) {
  check(d, 'deck name');
  if (deckExists(d)) throw new UserError(`Deck "${d}" already exists`, 409);
  folder = normFolder(folder);
  const dir = deckDir(d);
  fs.mkdirSync(path.join(dir, 'slides'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(TEMPLATES_DIR, 'placeholder.svg'), path.join(dir, 'assets', 'placeholder.svg'));
  fs.copyFileSync(themePath(theme), path.join(dir, 'theme.css'));
  copyThemeAssets(d, theme);
  writeMeta(d, { title: title || d, theme, ...(folder ? { folder } : {}), created: new Date().toISOString(), slides: [] });
  if (folder) registerFolders([folder]);
  addSlide(d, { layout: 'title', id: 'title', title: title || d });
  return readMeta(d);
}

// ---------------------------------------------------------------- folders
// A deck's folder is metadata: "folder": "Customers/Acme" in its deck.json ("/" nests; none = top level). The deck itself
// stays at decks/<name>/, so URLs, the CLI and history never change. Folders are kept in decks/folders.json too, so empty
// ones persist until deleted.
export const FOLDERS_JSON = path.join(DECKS_DIR, 'folders.json');
export function normFolder(f) {
  if (f == null) return '';
  const parts = String(f).split('/').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean);
  for (const x of parts) {
    if (x === '.' || x === '..' || x.length > 60 || /[\\<>:"|?*\x00-\x1f]/.test(x)) throw new UserError(`Bad folder name "${x}"`);
  }
  if (parts.length > 8) throw new UserError('Folders nest at most 8 deep');
  return parts.join('/');
}
const inFolder = (f, root) => f === root || f.startsWith(root + '/');
const parentFolder = (f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
const withAncestors = (list) => { const out = new Set(); for (const f of list) { let x = f; while (x) { out.add(x); x = parentFolder(x); } } return out; };
function deckNamesOnDisk() {
  try {
    return fs.readdirSync(DECKS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && NAME_RE.test(e.name) && fs.existsSync(path.join(DECKS_DIR, e.name, 'deck.json'))).map((e) => e.name);
  } catch { return []; }
}
const deckFolderOf = (d) => { try { return normFolder(readJSON(path.join(deckDir(d), 'deck.json'), {}).folder); } catch { return ''; } };
/** Folders saved in folders.json (empty ones included). */
export function readFolders() {
  const j = readJSON(FOLDERS_JSON, {});
  const out = [];
  for (const f of Array.isArray(j.folders) ? j.folders : []) { try { const n = normFolder(f); if (n) out.push(n); } catch {} }
  return out;
}
function writeFolders(list) { writeJSON(FOLDERS_JSON, { folders: [...withAncestors(list)].sort((a, b) => a.localeCompare(b)) }); }
function registerFolders(list) { const cur = readFolders(); if (list.some((f) => f && !withAncestors(cur).has(f))) writeFolders([...cur, ...list.filter(Boolean)]); }
/** Every folder (saved, or used by a deck), with how many decks are directly in it and in it or below. */
export function listFolders() {
  const decks = deckNamesOnDisk().map((d) => ({ d, f: deckFolderOf(d) }));
  const all = withAncestors([...readFolders(), ...decks.map((x) => x.f).filter(Boolean)]);
  return [...all].sort((a, b) => a.localeCompare(b)).map((f) => ({
    path: f, decks: decks.filter((x) => x.f === f).map((x) => x.d), total: decks.filter((x) => inFolder(x.f, f)).length,
  }));
}
export function createFolder(f) {
  f = normFolder(f);
  if (!f) throw new UserError('Folder name is required');
  registerFolders([f]);
  return f;
}
/** Put a deck in a folder ('' = top level). */
export function setDeckFolder(d, f) {
  requireDeck(d);
  f = normFolder(f);
  const meta = readMeta(d);
  const old = normFolder(meta.folder);
  if (f) meta.folder = f; else delete meta.folder;
  writeMeta(d, meta);
  registerFolders([old, f]); // the folder it left stays, even if now empty
  return f;
}
/** Rename or move a folder (and everything in it): "A/B" → "C" or "A/X" … Decks inside follow. */
export function renameFolder(from, to) {
  from = normFolder(from); to = normFolder(to);
  if (!from || !to) throw new UserError('Folder names are required');
  if (from === to) return to;
  if (inFolder(to, from)) throw new UserError(`Can't move "${from}" into itself`);
  const known = new Set(listFolders().map((x) => x.path));
  if (!known.has(from)) throw new UserError(`No folder "${from}"`, 404);
  if (known.has(to)) throw new UserError(`Folder "${to}" already exists`, 409);
  const map = (f) => (inFolder(f, from) ? to + f.slice(from.length) : f);
  for (const d of deckNamesOnDisk()) {
    const f = deckFolderOf(d);
    if (f && inFolder(f, from)) { const meta = readMeta(d); meta.folder = map(f); writeMeta(d, meta); }
  }
  writeFolders([...readFolders().map(map), to]);
  return to;
}
/** Delete a folder. Its decks and subfolders move up one level; no deck is ever deleted. */
export function deleteFolder(f) {
  f = normFolder(f);
  if (!f) throw new UserError('Folder name is required');
  const up = parentFolder(f);
  const map = (x) => (inFolder(x, f) ? (up ? up + x.slice(f.length) : x.slice(f.length + 1)) : x);
  const moved = [];
  for (const d of deckNamesOnDisk()) {
    const x = deckFolderOf(d);
    if (x && inFolder(x, f)) { const meta = readMeta(d); const n = map(x); if (n) meta.folder = n; else delete meta.folder; writeMeta(d, meta); moved.push(d); }
  }
  // drop f itself (but keep its parent), move its subfolders up
  const rest = readFolders().filter((x) => x !== f).map(map).filter(Boolean);
  const keep = new Set(rest); for (const x of withAncestors(rest)) keep.add(x);
  writeJSON(FOLDERS_JSON, { folders: [...keep].filter((x) => x !== f).sort((a, b) => a.localeCompare(b)) });
  return { moved, to: up };
}

export function updateDeck(d, { title, theme, slides } = {}) {
  const meta = readMeta(d);
  if (title !== undefined) meta.title = String(title);
  if (theme !== undefined && theme !== meta.theme) {
    fs.copyFileSync(themePath(theme), path.join(deckDir(d), 'theme.css'));
    copyThemeAssets(d, theme);
    meta.theme = theme;
  }
  if (slides !== undefined) {
    if (!Array.isArray(slides)) throw new UserError('slides must be an array of slide ids');
    const cur = new Set(meta.slides);
    const next = slides.filter((id, i) => cur.has(id) && slides.indexOf(id) === i);
    for (const id of meta.slides) if (!next.includes(id)) next.push(id);
    meta.slides = next;
  }
  writeMeta(d, meta);
  return meta;
}

export function readThemeCss(d) {
  requireDeck(d);
  try { return fs.readFileSync(path.join(deckDir(d), 'theme.css'), 'utf8'); } catch { return ''; }
}
export function writeThemeCss(d, css) {
  requireDeck(d);
  writeFileAtomic(path.join(deckDir(d), 'theme.css'), String(css));
}

// ---------------------------------------------------------------- slides

export function readSlide(d, id) {
  try { return fs.readFileSync(slidePath(d, id), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') throw new UserError(`No slide "${id}" in deck "${d}"`, 404); throw e; }
}

/** Make sure html is a single <section class="slide">; wrap loose markup. */
export function normalizeSlide(html) {
  const s = String(html ?? '').trim();
  if (/^<section\b[^>]*\bclass\s*=\s*["'][^"']*\bslide\b/i.test(s)) return s + '\n';
  return `<section class="slide layout-blank" data-layout="custom">\n${s}\n</section>\n`;
}

// ---------- section timeline (<nav class="toc">): one per deck, kept identical on every slide that has one
const TOC_RE = /<nav\b[^>]*\bclass\s*=\s*["'][^"']*\btoc\b[^"']*["'][^>]*>[\s\S]*?<\/nav>/i;
const SECTION_TAG_RE = /^\s*<section\b[^>]*>/i;
export const tocOf = (html) => (String(html ?? '').match(TOC_RE) || [])[0] || null;
const normToc = (t) => t && t.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();
/** The labels of a timeline, in order. */
export const tocLabels = (toc) => [...String(toc ?? '').replace(/^<nav\b[^>]*>|<\/nav>$/gi, '')
  .matchAll(/<(\w+)\b[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
export const sectionOf = (html) => (String(html ?? '').match(SECTION_TAG_RE)?.[0].match(/\bdata-section\s*=\s*["']([^"']*)["']/i) || [])[1];

/**
 * Copy the timeline of slide `from` to every other slide of the deck that has one.
 * With `labels`, first rewrite `from`'s timeline to those labels. Returns the ids that changed.
 */
export function syncToc(d, from, { labels } = {}) {
  const meta = readMeta(d);
  if (!from) { // default: the most recently edited slide that has a timeline
    const mt = (id) => { try { return fs.statSync(slidePath(d, id)).mtimeMs; } catch { return 0; } };
    from = meta.slides.filter((id) => tocOf(safeRead(d, id))).sort((a, b) => mt(b) - mt(a))[0];
  }
  if (!from) throw new UserError(`No slide in "${d}" has a <nav class="toc"> timeline`);
  let src = tocOf(readSlide(d, from));
  if (!src) throw new UserError(`Slide "${from}" has no <nav class="toc"> timeline`);
  if (labels) {
    const open = src.match(/^<nav\b[^>]*>/i)[0];
    src = open + labels.map((l) => `<span>${escapeHtml(l)}</span>`).join('') + '</nav>';
  }
  const changed = [];
  for (const id of meta.slides) {
    const html = safeRead(d, id), cur = tocOf(html);
    if (!cur || normToc(cur) === normToc(src)) continue;
    writeSlideFile(d, id, html.replace(TOC_RE, () => src), WRITER === 'editor' ? 'timeline' : WRITER);
    changed.push(id);
  }
  return changed;
}
/**
 * Rewrite the deck's chapters: `labels` is the new list, `map[k]` the new 0-based index of old chapter k
 * (-1 = removed; its slides move to the nearest earlier chapter that survives, or lose their chapter).
 * Updates the timeline on every slide that has one and renumbers data-section everywhere.
 */
export function setChapters(d, labels, map = null) {
  labels = (labels || []).map((l) => String(l).replace(/\s+/g, ' ').trim());
  if (!labels.length) throw new UserError('A timeline needs at least one chapter');
  const meta = readMeta(d);
  const changed = [];
  const remap = (n) => {
    if (!map) return n;
    for (let k = n - 1; k >= 0; k--) if (map[k] != null && map[k] >= 0) return map[k] + 1;
    return null;
  };
  for (const id of meta.slides) {
    let html = safeRead(d, id);
    const before = html;
    const toc = tocOf(html);
    if (toc) {
      const open = toc.match(/^<nav\b[^>]*>/i)[0];
      html = html.replace(TOC_RE, () => open + labels.map((l) => `<span>${escapeHtml(l)}</span>`).join('') + '</nav>');
    }
    const cur = sectionOf(html);
    if (cur && /^\d+$/.test(cur)) {
      let n = remap(Number(cur));
      if (n != null) n = Math.min(n, labels.length);
      html = html.replace(SECTION_TAG_RE, (tag) => n == null
        ? tag.replace(/\s+data-section\s*=\s*["'][^"']*["']/i, '')
        : tag.replace(/\bdata-section\s*=\s*["'][^"']*["']/i, `data-section="${n}"`));
    }
    if (html !== before) { writeSlideFile(d, id, html, WRITER === 'editor' ? 'timeline' : WRITER); changed.push(id); }
  }
  return changed;
}
function safeRead(d, id) { try { return fs.readFileSync(slidePath(d, id), 'utf8'); } catch { return ''; } }

export function writeSlide(d, id, html, { source } = {}) {
  requireDeck(d);
  check(id, 'slide id');
  const before = tocOf(safeRead(d, id));
  writeSlideFile(d, id, normalizeSlide(html), source);
  const after = tocOf(html);
  if (after && normToc(after) !== normToc(before)) syncToc(d, id); // editing the timeline on one slide updates them all
  const raw = readJSON(path.join(deckDir(d), 'deck.json'), {});
  if (!Array.isArray(raw.slides) || !raw.slides.includes(id)) writeMeta(d, readMeta(d)); // record new slide in the order
  return id;
}

function uniqueId(existing, base) {
  base = slugify(base);
  let id = base, n = 2;
  while (existing.includes(id)) id = `${base}-${n++}`;
  return id;
}

function setHeading(html, text) {
  return html.replace(/(<(h1|h2)\b[^>]*>)[\s\S]*?(<\/\2>)/i, (m, open, _t, close) => open + escapeHtml(text) + close);
}

/**
 * Add a slide. Options:
 *   layout  name from templates/layouts (default "bullets"), ignored if html given
 *   html    full slide markup
 *   title   text for the first <h1>/<h2>, also used to derive the id
 *   id      explicit id (must be unused)
 *   after   insert after this slide id;  index  insert at 0-based position
 */
export function addSlide(d, { layout, html, title, id, after, index } = {}) {
  const meta = readMeta(d);
  const fromLayout = html == null;
  if (fromLayout) html = getLayout(layout || 'bullets', meta.theme).html;
  if (title) html = setHeading(html, title);
  if (id) {
    check(id, 'slide id');
    if (meta.slides.includes(id)) throw new UserError(`Slide "${id}" already exists in "${d}"`, 409);
  } else {
    id = uniqueId(meta.slides, title || layout || 'slide');
  }
  let pos = meta.slides.length;
  if (after != null && after !== '') {
    const i = meta.slides.indexOf(after);
    if (i < 0) throw new UserError(`No slide "${after}" to insert after`, 404);
    pos = i + 1;
  } else if (index != null && index !== '') {
    pos = Math.max(0, Math.min(meta.slides.length, Number(index)));
  }
  if (tocOf(html)) {
    // a new slide takes the deck's current timeline, and the chapter of the slide before it
    const before = meta.slides.slice(0, pos).reverse(), others = [...before, ...meta.slides.slice(pos)];
    const deckToc = others.map((s) => tocOf(safeRead(d, s))).find(Boolean);
    if (deckToc) html = html.replace(TOC_RE, () => deckToc);
    const prevSec = before.map((s) => sectionOf(safeRead(d, s))).find((v) => v);
    if (prevSec && fromLayout && sectionOf(html) !== undefined)
      html = html.replace(SECTION_TAG_RE, (tag) => tag.replace(/\bdata-section\s*=\s*["'][^"']*["']/i, `data-section="${prevSec}"`));
  }
  writeSlideFile(d, id, normalizeSlide(html));
  meta.slides.splice(pos, 0, id);
  writeMeta(d, meta);
  return id;
}

export function duplicateSlide(d, id) {
  const html = readSlide(d, id);
  const meta = readMeta(d);
  return addSlide(d, { html, id: uniqueId(meta.slides, `${id}-copy`), after: id });
}

// ---------------------------------------------------------------- copy slides between decks

// attributes whose value is a deck-relative path (data-inputs: several, space-separated; srcset: "url 2x, url 1x")
const REF_ATTR_RE = /(\s(?:src|href|poster|data-src|data-poster|data-source|data-inputs|srcset)\s*=\s*)(["'])([^"']*)\2/gi;
const CSS_URL_RE = /url\(\s*(["']?)([^)"']+)\1\s*\)/gi;
const isLocalRef = (u) => u && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#|\.\.)/i.test(u.trim());
const splitRef = (u) => { const m = u.match(/^([^?#]*)(.*)$/); return [m[1], m[2]]; };
function refsIn(html) { // every deck-relative path the slide mentions (attributes and CSS url())
  const out = new Set();
  const add = (u) => { u = u.trim(); if (isLocalRef(u)) out.add(path.posix.normalize(splitRef(u)[0])); };
  html.replace(REF_ATTR_RE, (m, pre, q, v) => {
    const name = pre.trim().replace(/\s*=$/, '').toLowerCase();
    if (name === 'srcset') v.split(',').forEach((c) => add(c.trim().split(/\s+/)[0] || ''));
    else if (name === 'data-inputs') v.split(/\s+/).forEach((x) => x && add(x));
    else add(v);
    return m;
  });
  html.replace(CSS_URL_RE, (m, q, u) => { add(u.replace(/&quot;/g, '')); return m; });
  return [...out].filter((r) => r && !r.startsWith('..'));
}
function rewriteRefs(html, map) { // map: [[fromPath, toPath, isDir]]
  if (!map.length) return html;
  const one = (u) => {
    const lead = u.match(/^\s*/)[0], t = u.trim();
    if (!isLocalRef(t)) return u;
    const [p, rest] = splitRef(t), n = path.posix.normalize(p);
    for (const [from, to, dir] of map) {
      if (dir ? n.startsWith(from + '/') : n === from) return lead + (dir ? to + n.slice(from.length) : to) + rest;
    }
    return u;
  };
  return html
    .replace(REF_ATTR_RE, (m, pre, q, v) => {
      const name = pre.trim().replace(/\s*=$/, '').toLowerCase();
      if (name === 'srcset') v = v.split(',').map((c) => { const [u, ...d] = c.trim().split(/\s+/); return [one(u), ...d].join(' '); }).join(', ');
      else if (name === 'data-inputs') v = v.split(/(\s+)/).map((x) => (x.trim() ? one(x) : x)).join('');
      else v = one(v);
      return pre + q + v + q;
    })
    .replace(CSS_URL_RE, (m, q, u) => `url(${q}${one(u)}${q})`);
}
function walkFiles(dir, base = '') { // relative file list of a folder (dotfiles skipped)
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out = out.concat(walkFiles(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}
const sameFile = (a, b) => { try { const sa = fs.statSync(a), sb = fs.statSync(b); return sa.size === sb.size && fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };
function sameTree(a, b) {
  try { const fa = walkFiles(a).sort(), fb = walkFiles(b).sort(); return fa.length === fb.length && fa.every((f, i) => f === fb[i] && sameFile(path.join(a, f), path.join(b, f))); }
  catch { return false; }
}
// assets/x.png → the first of assets/x-2.png, x-3.png… (folder-2…) that is free or already holds the same content
function freePath(dir, rel, isDir, same) {
  const ext = isDir ? '' : path.posix.extname(rel), stem = rel.slice(0, rel.length - ext.length);
  for (let n = 2; ; n++) { const cand = `${stem}-${n}${ext}`; const p = path.join(dir, cand); if (!fs.existsSync(p) || same(p)) return cand; }
}
function copyTree(src, dst) { for (const f of walkFiles(src)) { fs.mkdirSync(path.dirname(path.join(dst, f)), { recursive: true }); fs.copyFileSync(path.join(src, f), path.join(dst, f)); } }

/**
 * Copy slides from deck `from` into deck `to` (the same deck duplicates them). Each copy gets a free id (the original
 * if unused), and everything it references inside `from` comes along: asset files, whole embed folders, figure scripts
 * and their data inputs. A file that already exists in `to` with the same bytes is reused; a different one with the
 * same name is copied under a new name and the slide is rewritten to point at it. `from` is never changed.
 * Returns { ids (new, in order), sources (the copied ids, same order), assets: [{from, to, renamed}], warnings }.
 */
export function copySlides(from, ids, to, { after, index } = {}) {
  requireDeck(from); requireDeck(to);
  const src = readMeta(from), dstMeta = readMeta(to), A = deckDir(from), B = deckDir(to);
  ids = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  if (!ids.length) throw new UserError('No slides to copy');
  for (const id of ids) if (!src.slides.includes(id)) throw new UserError(`No slide "${id}" in deck "${from}"`, 404);
  ids = src.slides.filter((id) => ids.includes(id)); // keep the source deck's order
  if (after != null && after !== '' && !dstMeta.slides.includes(after)) throw new UserError(`No slide "${after}" in "${to}" to paste after`, 404);
  const units = new Map(), assets = [], warnings = [];
  // the files (or embed folders) each slide needs, resolved once for all slides
  const unitOf = (rel) => {
    const em = rel.match(/^(assets\/embeds\/[^/]+)\//);
    if (em) return { rel: em[1], dir: true };
    return { rel, dir: false };
  };
  const htmls = ids.map((id) => readSlide(from, id));
  for (const html of htmls) for (const r of refsIn(html)) {
    const u = unitOf(r), abs = path.join(A, u.rel);
    if (units.has(u.rel) || !abs.startsWith(A + path.sep) || !fs.existsSync(abs)) continue; // missing or outside: leave the ref alone
    if (u.dir ? !fs.statSync(abs).isDirectory() : !fs.statSync(abs).isFile()) continue;
    units.set(u.rel, u);
  }
  const map = [];
  for (const u of units.values()) {
    const a = path.join(A, u.rel);
    let target = u.rel;
    if (from !== to) {
      const b = path.join(B, u.rel);
      const same = (p) => (u.dir ? sameTree(a, p) : sameFile(a, p));
      if (fs.existsSync(b) && !same(b)) target = freePath(B, u.rel, u.dir, same);
      const t = path.join(B, target);
      if (!fs.existsSync(t)) { if (u.dir) copyTree(a, t); else { fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(a, t); } }
      assets.push({ from: u.rel, to: target, renamed: target !== u.rel });
      if (target !== u.rel) map.push([u.rel, target, u.dir]);
    }
  }
  const layouts = new Set(listLayouts(dstMeta.theme).map((l) => l.name));
  const newIds = [];
  let prev = after != null && after !== '' ? after : null, pos = index;
  for (let k = 0; k < ids.length; k++) {
    let html = rewriteRefs(htmls[k], map);
    const lay = (html.match(/\bdata-layout\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (from !== to && lay && !layouts.has(lay)) warnings.push(`${ids[k]}: layout "${lay}" isn't one of ${to}'s (theme ${dstMeta.theme}); kept as is`);
    const existing = readMeta(to).slides;
    const id = existing.includes(ids[k]) ? uniqueId(existing, from === to ? `${ids[k]}-copy` : ids[k]) : ids[k];
    const newId = addSlide(to, { html, id, ...(prev ? { after: prev } : pos != null ? { index: pos + k } : {}) });
    // the chapter of the slide it was pasted after (the source deck's chapter numbers mean nothing here)
    if (from !== to && tocOf(html)) {
      const order = readMeta(to).slides, i = order.indexOf(newId);
      const prevSec = order.slice(0, i).reverse().map((s) => sectionOf(safeRead(to, s))).find((v) => v);
      let cur = safeRead(to, newId);
      const fixed = cur.replace(SECTION_TAG_RE, (tag) => prevSec
        ? (/\bdata-section\s*=/i.test(tag) ? tag.replace(/\bdata-section\s*=\s*["'][^"']*["']/i, `data-section="${prevSec}"`) : tag.replace(/<section\b/i, `<section data-section="${prevSec}"`))
        : tag.replace(/\s+data-section\s*=\s*["'][^"']*["']/i, ''));
      if (fixed !== cur) writeSlideFile(to, newId, fixed);
    }
    newIds.push(newId); prev = newId;
  }
  return { ids: newIds, sources: ids, assets, warnings };
}

export function deleteSlide(d, id) {
  const meta = readMeta(d);
  try { fs.unlinkSync(slidePath(d, id)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  meta.slides = meta.slides.filter((s) => s !== id);
  writeMeta(d, meta);
  dropClaim(d, id);
}

export function moveSlide(d, id, { after, index } = {}) {
  const meta = readMeta(d);
  if (!meta.slides.includes(id)) throw new UserError(`No slide "${id}"`, 404);
  const rest = meta.slides.filter((s) => s !== id);
  let pos;
  if (after === '' || after === null) pos = 0;
  else if (after !== undefined) {
    const i = rest.indexOf(after);
    if (i < 0) throw new UserError(`No slide "${after}"`, 404);
    pos = i + 1;
  } else pos = Math.max(0, Math.min(rest.length, Number(index ?? rest.length)));
  rest.splice(pos, 0, id);
  meta.slides = rest;
  writeMeta(d, meta);
}

export function renameSlide(d, id, newId) {
  check(newId, 'slide id');
  const meta = readMeta(d);
  if (!meta.slides.includes(id)) throw new UserError(`No slide "${id}"`, 404);
  if (meta.slides.includes(newId)) throw new UserError(`Slide "${newId}" already exists`, 409);
  fs.renameSync(slidePath(d, id), slidePath(d, newId));
  try { if (!fs.existsSync(historyDir(d, newId))) fs.renameSync(historyDir(d, id), historyDir(d, newId)); } catch {}
  meta.slides = meta.slides.map((s) => (s === id ? newId : s));
  writeMeta(d, meta);
  const comments = readComments(d);
  if (comments.some((c) => c.slide === id)) writeComments(d, comments.map((c) => (c.slide === id ? { ...c, slide: newId } : c)));
  const cl = readClaimsRaw(d);
  if (cl[id]) { cl[newId] = cl[id]; delete cl[id]; writeJSON(claimsPath(d), cl); }
}

// ---------------------------------------------------------------- claims (who is working on which slide)
// decks/<deck>/claims.json: {"<slide id>": {"by": "agent-2", "note": "…", "since": iso, "renewed": iso}}.
// Advisory: nothing is ever blocked by a claim (the editor always saves; CLI writes only warn). A claim lapses
// CLAIM_TTL_MS after it was last made or renewed, so a crashed agent doesn't hold a slide forever.
export const CLAIM_TTL_MS = 2 * 3600 * 1000;
const claimsPath = (d) => path.join(deckDir(d), 'claims.json');
const NAME_MAX = 40;
/** The agent name for claims: --as NAME, else $SLIDES_AGENT, else ''. */
export function agentName(as) {
  const n = (typeof as === 'string' && as.trim()) || (process.env.SLIDES_AGENT || '').trim();
  return n.replace(/[\u0000-\u001f]/g, '').slice(0, NAME_MAX);
}
function readClaimsRaw(d) {
  const c = readJSON(claimsPath(d), {});
  return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
}
const claimLive = (c, now = Date.now()) => c && typeof c.by === 'string' && now - Date.parse(c.renewed || c.since) < CLAIM_TTL_MS;
/** Live claims: {id: {by, note, since, renewed, expires}}. */
export function readClaims(d) {
  const out = {}, now = Date.now();
  for (const [id, c] of Object.entries(readClaimsRaw(d))) {
    if (claimLive(c, now)) out[id] = { ...c, expires: new Date(Date.parse(c.renewed || c.since) + CLAIM_TTL_MS).toISOString() };
  }
  return out;
}
function writeClaims(d, cur) {
  const now = Date.now(), keep = {};
  for (const [id, c] of Object.entries(cur)) if (claimLive(c, now)) { const { expires, ...rest } = c; keep[id] = rest; }
  writeJSON(claimsPath(d), keep);
}
/** Claim (or renew) slides for `as`. Fails if another name holds one, unless force. Returns the claimed ids. */
export function claimSlides(d, ids, { as, note, force = false } = {}) {
  requireDeck(d);
  const by = agentName(as);
  if (!by) throw new UserError('Say who is claiming: --as <name> (or set SLIDES_AGENT)');
  const meta = readMeta(d);
  for (const id of ids) if (!meta.slides.includes(id)) throw new UserError(`No slide "${id}"`, 404);
  const cur = readClaims(d);
  const taken = ids.filter((id) => cur[id] && cur[id].by !== by);
  if (taken.length && !force) {
    throw new UserError(taken.map((id) => `"${id}" is claimed by ${cur[id].by}${cur[id].note ? ` (${cur[id].note})` : ''} since ${cur[id].since}`).join('; ') +
      '. Leave them a note (slides comment) or pass --force if they are gone.', 409);
  }
  const now = new Date().toISOString();
  for (const id of ids) {
    const prev = cur[id] && cur[id].by === by ? cur[id] : null;
    cur[id] = { by, note: typeof note === 'string' ? note.slice(0, 200) : prev?.note || '', since: prev?.since || now, renewed: now };
    if (!cur[id].note) delete cur[id].note;
  }
  writeClaims(d, cur);
  return ids;
}
/** Release slides (ids, or every slide when ids is null). Only `as`'s own claims unless any (the human taking over). */
export function releaseSlides(d, ids, { as, any = false } = {}) {
  requireDeck(d);
  const by = agentName(as);
  if (!any && !by) throw new UserError('Say whose claims to release: --as <name> (or set SLIDES_AGENT)');
  const cur = readClaims(d), done = [];
  for (const id of ids ?? Object.keys(cur)) {
    if (cur[id] && (any || cur[id].by === by)) { delete cur[id]; done.push(id); }
  }
  if (done.length) writeClaims(d, cur);
  return done;
}
/** The claim on a slide held by someone other than `as`, or null. */
export function claimedByOther(d, id, as) {
  let c;
  try { c = readClaims(d)[id]; } catch { return null; }
  return c && c.by !== agentName(as) ? c : null;
}
function dropClaim(d, id) {
  try { const cur = readClaimsRaw(d); if (cur[id]) { delete cur[id]; writeJSON(claimsPath(d), cur); } } catch {}
}


// ---------------------------------------------------------------- history
// Every change to a slide keeps a copy in decks/<deck>/.history/<id>/<ms>-<source>.html (newest = current).
// Sources: original (first copy seen), editor, cli, file (a direct edit to the file), timeline, restore.
// The first entry of a slide is its content before anyone changed it through the store; direct file edits are
// picked up by the editor server's poller and by `slides resolve`. Plain files, no index: safe for several writers.
export const HISTORY_MAX = 50;
let WRITER = 'cli';
/** Who store writes are attributed to in the history ("editor" in the server, "cli" otherwise). */
export function setWriter(w) { WRITER = String(w); }
const VER_RE = /^(\d{13})-([a-z]+)(?:-\d+)?\.html$/;
const historyDir = (d, id) => path.join(deckDir(d), '.history', check(id, 'slide id'));
function versionFiles(d, id) {
  try { return fs.readdirSync(historyDir(d, id)).filter((f) => VER_RE.test(f)).sort(); } catch { return []; }
}
const versionInfo = (f, size) => { const m = f.match(VER_RE); return { id: f.slice(0, -5), time: Number(m[1]), source: m[2], ...(size != null ? { size } : {}) }; };

/** Versions of a slide, oldest first: [{id, time, source, size}]. */
export function listVersions(d, id) {
  requireDeck(d);
  const dir = historyDir(d, id);
  return versionFiles(d, id).map((f) => { let size; try { size = fs.statSync(path.join(dir, f)).size; } catch {} return versionInfo(f, size); });
}
export function readVersion(d, id, v) {
  requireDeck(d);
  const f = String(v).replace(/\.html$/, '') + '.html';
  if (!VER_RE.test(f)) throw new UserError(`Invalid version "${v}"`);
  try { return fs.readFileSync(path.join(historyDir(d, id), f), 'utf8'); }
  catch { throw new UserError(`No version "${v}" of slide "${id}"`, 404); }
}
/** Find a version by id, by a unique prefix, or by "-N" (N versions before the newest). */
export function resolveVersion(d, id, v) {
  const files = versionFiles(d, id).map((f) => f.slice(0, -5));
  if (/^-\d+$/.test(String(v))) { const f = files[files.length - 1 + Number(v)]; if (f) return f; }
  const hits = files.filter((f) => f === v || f.startsWith(String(v)));
  if (hits.length === 1 || hits.includes(v)) return hits.includes(v) ? v : hits[0];
  throw new UserError(hits.length ? `Version "${v}" is ambiguous` : `No version "${v}" of slide "${id}" (see: slides history ${d} ${id})`, 404);
}
/**
 * Record `html` as the newest version unless it already is. A slide without history first gets
 * source "original". Returns the version id. Never throws (history must not break a save).
 */
export function recordVersion(d, id, html, source = WRITER, { time } = {}) {
  try {
    const dir = historyDir(d, id), files = versionFiles(d, id);
    const last = files[files.length - 1];
    if (last) { try { if (fs.readFileSync(path.join(dir, last), 'utf8') === html) return last.slice(0, -5); } catch {} }
    else source = 'original';
    const ts = Math.floor(Math.max(time || Date.now(), last ? Number(last.slice(0, 13)) + 1 : 0));
    let name = `${String(ts).padStart(13, '0')}-${String(source).replace(/[^a-z]/g, '') || 'file'}`;
    for (let n = 2; files.includes(name + '.html'); n++) name = name.replace(/(-\d+)?$/, '') + `-${n}`;
    writeFileAtomic(path.join(dir, name + '.html'), html);
    for (const f of files.slice(0, Math.max(0, files.length + 1 - HISTORY_MAX))) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
    return name;
  } catch { return null; }
}
/** Make sure the content on disk is in the history before it is overwritten. */
function keepCurrent(d, id) {
  let html, st;
  try { html = fs.readFileSync(slidePath(d, id), 'utf8'); st = fs.statSync(slidePath(d, id)); } catch { return null; }
  // not in the history yet: either the first time we see it, or a direct edit nobody recorded
  return recordVersion(d, id, html, 'file', { time: versionFiles(d, id).length ? undefined : st.mtimeMs });
}
/** Async variant for the server's poller: records the file's current content (a direct edit) if it is new. */
export async function recordFromDisk(d, id, { source = 'file', onlyIfNone = false } = {}) {
  const fsp = fs.promises, dir = historyDir(d, id);
  let files = [];
  try { files = (await fsp.readdir(dir)).filter((f) => VER_RE.test(f)).sort(); } catch {}
  if (onlyIfNone && files.length) return null;
  let html;
  try { html = await fsp.readFile(slidePath(d, id), 'utf8'); } catch { return null; }
  const last = files[files.length - 1];
  if (last) { try { if (await fsp.readFile(path.join(dir, last), 'utf8') === html) return last.slice(0, -5); } catch {} }
  let time;
  if (!last) { try { time = (await fsp.stat(slidePath(d, id))).mtimeMs; } catch {} }
  return recordVersion(d, id, html, source, { time });
}
function writeSlideFile(d, id, html, source = WRITER) {
  try { html = renderMathIn(html); } catch (e) { console.error('equation rendering failed:', e.message); } // equations: data-tex → KaTeX HTML
  keepCurrent(d, id);
  writeFileAtomic(slidePath(d, id), html);
  recordVersion(d, id, html, source);
}
/** Put an earlier version back (itself a new version, so it can be undone too). */
export function restoreVersion(d, id, v) {
  const ver = resolveVersion(d, id, v);
  writeSlide(d, id, readVersion(d, id, ver), { source: 'restore' });
  return ver;
}

// ---------------------------------------------------------------- assets

export function saveAsset(d, filename, buf) {
  requireDeck(d);
  const ext = (path.extname(filename || '').toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || ['.bin'])[0];
  const base = slugify(path.basename(filename || 'file', path.extname(filename || '')), 'image');
  const dir = path.join(deckDir(d), 'assets');
  fs.mkdirSync(dir, { recursive: true });
  let name = base + ext, n = 2;
  while (fs.existsSync(path.join(dir, name))) name = `${base}-${n++}${ext}`;
  fs.writeFileSync(path.join(dir, name), buf);
  return `assets/${name}`;
}

// ---------------------------------------------------------------- templates

export function themePath(name) {
  const p = path.join(TEMPLATES_DIR, 'themes', check(name, 'theme') + '.css');
  if (!fs.existsSync(p)) throw new UserError(`No theme "${name}" (see templates/themes)`, 404);
  return p;
}

function leadingComment(text, re) {
  const m = text.match(re);
  return m ? m[1].trim() : '';
}

export function listThemes() {
  const dir = path.join(TEMPLATES_DIR, 'themes');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.css')).sort().map((f) => {
    const css = fs.readFileSync(path.join(dir, f), 'utf8');
    return { name: f.slice(0, -4), description: leadingComment(css, /^\s*\/\*([\s\S]*?)\*\//), css };
  });
}

/** Copy files a theme references as url("assets/...") from templates/themes/assets into the deck. */
export function copyThemeAssets(d, theme) {
  const src = path.join(TEMPLATES_DIR, 'themes');
  const css = fs.readFileSync(themePath(theme), 'utf8');
  for (const m of css.matchAll(/url\(\s*["']?(assets\/[^"')]+)["']?\s*\)/g)) {
    const from = path.resolve(src, m[1]);
    const to = path.resolve(deckDir(d), m[1]);
    if (!from.startsWith(path.join(src, 'assets') + path.sep) || !fs.existsSync(from) || fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

function parseLayout(name, text, theme = null) {
  const description = leadingComment(text, /^\s*<!--([\s\S]*?)-->/);
  const html = text.replace(/^\s*<!--[\s\S]*?-->\s*/, '').trim() + '\n';
  return { name, description, html, theme };
}

const layoutDir = (theme) => path.join(TEMPLATES_DIR, 'layouts', ...(theme ? [check(theme, 'theme')] : []));
const htmlNames = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.html')).map((f) => f.slice(0, -5)); } catch { return []; } };

const ORDER = ['title', 'content', 'split', 'outline', 'section', 'agenda', 'bullets', 'text-figure', 'figure', 'two-col', 'cards', 'approach', 'image-right', 'image-full', 'diagram-stats', 'stats', 'table', 'summary', 'quote', 'code', 'closing', 'blank'];
/**
 * Layouts available to a deck: the global ones in templates/layouts plus, when a theme is
 * given, the theme's own layouts in templates/layouts/<theme>/ (which win on name clashes).
 */
export function listLayouts(theme = null) {
  const rank = (n) => (ORDER.includes(n) ? ORDER.indexOf(n) : ORDER.length);
  const own = theme ? htmlNames(layoutDir(theme)) : [];
  // a theme folder containing ".exclusive" offers only its own layouts
  const exclusive = theme && fs.existsSync(path.join(layoutDir(theme), '.exclusive'));
  const names = [...new Set([...own, ...(exclusive ? [] : htmlNames(layoutDir()))])];
  return names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map((n) => getLayout(n, theme));
}

export function getLayout(name, theme = null) {
  check(name, 'layout');
  for (const t of theme ? [theme, null] : [null]) {
    const p = path.join(layoutDir(t), name + '.html');
    if (fs.existsSync(p)) return parseLayout(name, fs.readFileSync(p, 'utf8'), t);
  }
  throw new UserError(`No layout "${name}". Available: ${listLayouts(theme).map((l) => l.name).join(', ')}`, 404);
}

export function saveLayout(name, html, description = '', theme = null) {
  check(name, 'layout name');
  let s = normalizeSlide(html).replace(/<aside class="notes">[\s\S]*?<\/aside>/i, '<aside class="notes"></aside>');
  s = s.replace(/data-layout="[^"]*"/, `data-layout="${name}"`);
  const desc = String(description || 'Custom layout').replace(/--/g, '-');
  writeFileAtomic(path.join(layoutDir(theme), name + '.html'), `<!-- ${desc} -->\n${s}`);
  return name;
}

// ---------------------------------------------------------------- comments

const commentsPath = (d) => path.join(deckDir(d), 'comments.json');
export function readComments(d) { const c = readJSON(commentsPath(d), []); return Array.isArray(c) ? c : []; }
export function writeComments(d, list) { writeJSON(commentsPath(d), list); }

export function addComment(d, { slide, target, text, author = 'human', x, y, near, step }) {
  requireDeck(d);
  if (!text || !String(text).trim()) throw new UserError('Comment text is required');
  if (slide && NAME_RE.test(slide)) keepCurrent(d, slide); // so "See change" can later show the slide as it was now
  const list = readComments(d);
  const n = list.reduce((m, c) => Math.max(m, Number(String(c.id).replace(/\D/g, '')) || 0), 0) + 1;
  const c = { id: `c${n}`, slide: slide || null, target: target || null, author, text: String(text).trim(), status: 'open', created: new Date().toISOString() };
  // optional pin position on the 1920x1080 slide, plus a snippet of the element that was clicked
  if (Number.isFinite(Number(x)) && Number.isFinite(Number(y)) && x !== null && y !== null) { c.x = Math.round(Number(x)); c.y = Math.round(Number(y)); }
  if (near) c.near = String(near).slice(0, 120);
  // click-build snapshot the note was left on: 0 = before any click, N = after the Nth click
  if (step !== undefined && step !== null && Number.isInteger(Number(step)) && Number(step) >= 0) c.step = Number(step);
  list.push(c);
  writeComments(d, list);
  return c;
}

export function updateComment(d, id, patch) {
  const list = readComments(d);
  const c = list.find((x) => x.id === id);
  if (!c) throw new UserError(`No comment "${id}"`, 404);
  if (patch.status) {
    c.status = patch.status === 'resolved' ? 'resolved' : 'open';
    if (c.status === 'resolved') {
      c.resolved = new Date().toISOString();
      // the slide when the note was left vs. now: the editor's "See change" shows the two side by side
      delete c.change;
      if (c.slide && NAME_RE.test(c.slide) && fs.existsSync(slidePath(d, c.slide))) {
        const after = keepCurrent(d, c.slide);
        const created = Date.parse(c.created) || 0;
        const before = versionFiles(d, c.slide).map((f) => f.slice(0, -5)).filter((v) => Number(v.slice(0, 13)) <= created).pop();
        if (after && before && after !== before) c.change = { before, after };
      }
    } else { delete c.resolved; delete c.change; }
  }
  if (patch.reply !== undefined) c.reply = String(patch.reply);
  if (patch.text !== undefined) c.text = String(patch.text);
  writeComments(d, list);
  return c;
}

export function deleteComment(d, id) {
  writeComments(d, readComments(d).filter((c) => c.id !== id));
}

// ---------------------------------------------------------------- status

const statusPath = (d) => path.join(deckDir(d), '.status.json');
export function readStatus(d) { return readJSON(statusPath(d), {}); }
export function writeStatus(d, patch) {
  requireDeck(d);
  const cur = readStatus(d);
  for (const [id, v] of Object.entries(patch || {})) {
    if (NAME_RE.test(id)) cur[id] = { ...v, checked: new Date().toISOString() };
  }
  writeJSON(statusPath(d), cur);
  return cur;
}

// ---------------------------------------------------------------- talk timing (targets + rehearsals)

/** Target length of the talk (deck.json "talkMinutes") and of each slide (data-time="seconds" on its <section>). */
export function readTargets(d) {
  const meta = readMeta(d);
  const slides = meta.slides.map((id) => ({ id, seconds: slideTimeOf(readSlide(d, id)) }));
  return { talkMinutes: Number.isFinite(+meta.talkMinutes) && +meta.talkMinutes > 0 ? +meta.talkMinutes : null, slides };
}
export const slideTimeOf = (html) => { const v = (String(html ?? '').match(SECTION_TAG_RE)?.[0].match(/\bdata-time\s*=\s*["']([^"']*)["']/i) || [])[1]; return v != null && +v > 0 ? +v : null; };
export function setTalkMinutes(d, minutes) {
  const meta = readMeta(d);
  if (minutes == null || minutes === '' || +minutes <= 0) delete meta.talkMinutes;
  else if (!Number.isFinite(+minutes)) throw new UserError('minutes must be a number');
  else meta.talkMinutes = +minutes;
  writeMeta(d, meta);
  return meta.talkMinutes ?? null;
}
/** Set (or with null/0 remove) data-time="seconds" on a slide's <section>. */
export function setSlideTime(d, id, seconds) {
  if (seconds != null && seconds !== '' && !(+seconds >= 0)) throw new UserError('seconds must be a number');
  const html = readSlide(d, id);
  const tag = html.match(SECTION_TAG_RE)?.[0];
  if (!tag) throw new UserError(`${id} has no <section>`);
  let t = tag.replace(/\s+data-time\s*=\s*["'][^"']*["']/i, '');
  if (+seconds > 0) t = t.replace(/^(\s*<section\b)/i, `$1 data-time="${Math.round(+seconds)}"`);
  if (t !== tag) writeSlide(d, id, html.replace(tag, t));
  return +seconds > 0 ? Math.round(+seconds) : null;
}
const rehearsalsPath = (d) => path.join(deckDir(d), 'rehearsals.json');
export function readRehearsals(d) { requireDeck(d); const r = readJSON(rehearsalsPath(d), []); return Array.isArray(r) ? r : []; }
export function addRehearsal(d, run) {
  requireDeck(d);
  const slides = (Array.isArray(run?.slides) ? run.slides : [])
    .filter((s) => s && NAME_RE.test(String(s.id)))
    .map((s) => ({ id: String(s.id), ms: Math.max(0, Math.round(+s.ms || 0)), ...(+s.target > 0 ? { target: +s.target } : {}) }));
  if (!slides.length) throw new UserError('rehearsal has no slides');
  const rec = { at: new Date().toISOString(), totalMs: slides.reduce((a, s) => a + s.ms, 0), ...(+run.talkMinutes > 0 ? { talkMinutes: +run.talkMinutes } : {}), slides };
  const list = [...readRehearsals(d), rec].slice(-20);
  writeJSON(rehearsalsPath(d), list);
  return rec;
}

/** Distinct click-build values on a slide, ascending (step k shows elements whose data-build <= the kth value). */
export function buildStepsOf(html) {
  return [...new Set([...String(html).matchAll(/\sdata-build="([^"]*)"/g)].map((m) => parseFloat(m[1])).filter(Number.isFinite))].sort((a, b) => a - b);
}
