'use strict';

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const UNITS = ['KB', 'MB', 'GB', 'TB', 'PB', 'EB'];
function fmtSize(b) {
  if (b < 1024) return `${b} B`;
  let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < UNITS.length - 1);
  return `${b.toFixed(b < 10 ? 2 : b < 100 ? 1 : 0)} ${UNITS[i]}`;
}
const fmtNum = (n) => n.toLocaleString();
const fmtDate = (s) => (s ? new Date(s * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
/** A short time: "14:05" today, "Tue 03:00" within a week, else a date. */
function fmtWhen(secs) {
  const d = new Date(secs * 1000);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  if (Math.abs(d - now) < 6 * 86400e3) return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
const pct = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
const join = (base, name) => (base ? `${base}/${name}` : name);
const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const nodeUrl = (rel, params) => `/api/node?path=${encodeURIComponent(rel)}${params}`;

async function api(url, opts) {
  let r;
  try {
    r = await fetch(url, opts);
  } catch (e) {
    setConnected(false);
    throw e;
  }
  setConnected(true);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).error || msg; } catch { /* not json */ }
    throw new Error(msg);
  }
  return r.status === 204 ? null : r.json();
}

const SVG = 'http://www.w3.org/2000/svg';
function svgIcon(cls, d, stroke) {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', d);
  if (stroke) {
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.6');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
  } else {
    p.setAttribute('fill', 'currentColor');
  }
  s.append(p);
  return s;
}
const folderIcon = () => svgIcon('icon folder', 'M1.5 3.5A1.5 1.5 0 0 1 3 2h3.3l1.6 1.7H13a1.5 1.5 0 0 1 1.5 1.5v7.3A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5z');
const fileIcon = () => svgIcon('icon file', 'M3.5 1h5.8L13 4.7v9.8a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-13a.5.5 0 0 1 .5-.5z');
const chevronIcon = () => svgIcon('', 'M6 4l4 4-4 4', true);

function pctCell(part, whole) {
  const p = whole == null ? 100 : pct(part, whole);
  const cell = el('div', 'pct');
  const track = el('div', 'track');
  const fill = el('div', 'fill');
  fill.style.width = `${Math.min(100, p)}%`;
  track.append(fill);
  cell.append(track, el('span', null, `${p.toFixed(1)}%`));
  return cell;
}

// ---------- footer: next rescan countdown ----------
let lastStatus = null;
let clockOffset = 0; // server clock minus ours, in ms
const serverNow = () => (Date.now() + clockOffset) / 1000;

/** "5 h 12 min", "4 min 05 s", "42 s". */
function fmtSpan(secs) {
  secs = Math.max(0, Math.floor(secs));
  const d = Math.floor(secs / 86400), h = Math.floor((secs % 86400) / 3600), m = Math.floor((secs % 3600) / 60), sec = secs % 60;
  if (d) return h ? `${d} d ${h} h` : `${d} d`;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min ${String(sec).padStart(2, '0')} s`;
  return `${sec} s`;
}

function renderFooter() {
  const s = lastStatus;
  const btn = $('#foot-sched');
  const res = $('#foot-results');
  btn.textContent = '';
  res.textContent = '';
  if (!s) return;
  btn.append(svgIcon('icon', 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM8 4.5V8l2.5 1.5', true));
  if (!s.rescan) {
    btn.append(el('span', 'muted', 'No rescans scheduled\u00a0·\u00a0'), el('span', 'link', 'Set up…'));
  } else if (s.state === 'running' && s.scheduled) {
    btn.append(el('span', null, 'Rescanning\u00a0'), el('b', null, s.root), el('span', null, '\u00a0now…'));
  } else if (s.next_rescan) {
    const left = s.next_rescan - serverNow();
    btn.append(el('span', null, 'Next rescan\u00a0'), el('b', null, fmtWhen(s.next_rescan)), el('span', 'muted', '\u00a0·\u00a0'));
    btn.append(el('span', 'countdown', left > 1 ? `in ${fmtSpan(left)}` : 'starting…'));
  } else if (s.state === 'running') {
    btn.append(el('span', null, 'Next rescan:\u00a0'), el('b', null, `${s.rescan.replace(/^every /, '')} after this scan`));
  } else {
    btn.append(el('span', 'muted', 'Rescans start after the first scan'));
  }
  if (s.rescan) {
    btn.append(el('span', 'muted', `\u00a0· ${s.rescan}${s.rescan_target ? ` · ${s.rescan_target}` : ''}`));
  }
  if (s.results_at) {
    res.append(el('span', 'muted', `Results from ${fmtWhen(s.results_at)} · ${fmtSpan(serverNow() - s.results_at)} ago`));
  }
}
$('#foot-sched').addEventListener('click', () => openSchedule());
setInterval(renderFooter, 1000);

// ---------- remembered view ----------
// The folder and tab last looked at, per browser, restored when the page opens on the same results.
const VIEW_KEY = 'kinsizebaz.view';
function loadView() {
  try { return JSON.parse(localStorage.getItem(VIEW_KEY)) || {}; } catch { return {}; }
}
function saveView(patch) {
  try { localStorage.setItem(VIEW_KEY, JSON.stringify({ ...loadView(), ...patch })); } catch { /* storage off */ }
}
/** The remembered folder (relative path) if it belongs to results for `root`. */
const rememberedFolder = (root) => { const v = loadView(); return v.root === root ? v.rel || '' : ''; };

// ---------- connection banner ----------
const banner = $('#offline');
let connected = true;
let bannerTimer = null;

function setConnected(ok) {
  if (ok === connected) return;
  connected = ok;
  clearTimeout(bannerTimer);
  banner.textContent = '';
  if (!ok) {
    const at = new Date().toLocaleTimeString();
    banner.className = 'banner offline';
    banner.append(el('b', null, 'Disconnected from the server'), ` since ${at}. Retrying…`);
    banner.hidden = false;
  } else {
    banner.className = 'banner online';
    banner.append(el('b', null, 'Reconnected.'));
    bannerTimer = setTimeout(() => { banner.hidden = true; }, 3000);
  }
}

// ---------- state ----------
const treeEl = $('#tree');
const emptyEl = $('#empty');
const statusEl = $('#status');
const pathInput = $('#path');
const cancelBtn = $('#cancel-btn');
const crumbsEl = $('#crumbs');

const items = new Map(); // rel path -> tree item
let rootName = '';
let selected = '';
let highlighted = null;
let loadedId = null;
let serverInstance = null; // changes when the server restarts
let pollTimer = null;
let activeTab = 'treemap';
let detailToken = 0;

// Live view while a scan runs: folder totals so far, drawn from /api/live.
let liveData = null; // last /api/live tree
let liveFocus = ''; // folder shown in the treemap
const liveOpen = new Set(['']); // expanded folders in the live tree
let liveBusy = false;
let wantFocus = null; // remembered folder not yet in the live data

// ---------- status & scanning ----------
/** A scheduled rescan that keeps the previous results on screen until it is done. */
const showingPrevious = (s) => s.scheduled && s.has_results;

function renderStatus(s) {
  statusEl.textContent = '';
  const secs = `${(s.elapsed_ms / 1000).toFixed(1)} s`;
  const counts = `${fmtNum(s.files)} files · ${fmtNum(s.dirs)} folders · ${fmtSize(s.bytes)}`;
  const resultsFrom = s.results_at ? ` · showing results from ${fmtWhen(s.results_at)}` : '';
  const tips = [];
  if (s.state === 'running') {
    statusEl.textContent = `${s.scheduled ? 'Rescanning' : 'Scanning'}… ${counts} · ${secs}`;
    if (showingPrevious(s)) statusEl.append(el('span', 'muted', resultsFrom));
    if (s.current) {
      statusEl.append(el('span', 'muted', ` — ${s.current}`));
      tips.push(s.current);
    }
  } else if (s.state === 'cancelled' && showingPrevious(s)) {
    statusEl.append(el('span', 'err', 'Rescan cancelled'), el('span', 'muted', resultsFrom));
  } else if (s.state === 'done' || s.state === 'cancelled') {
    const prefix = s.state === 'cancelled' ? 'Cancelled, partial results: ' : '';
    statusEl.textContent = `${prefix}${counts} in ${secs}`;
    if (s.errors) statusEl.append(el('span', 'err', ` · ${fmtNum(s.errors)} unreadable`));
    if (s.results_at) statusEl.append(el('span', 'muted', ` · scanned ${fmtWhen(s.results_at)}`));
  } else if (s.state === 'failed') {
    statusEl.append(el('span', 'err', `${s.scheduled ? 'Rescan' : 'Scan'} failed: ${s.error}`));
    if (s.has_results) statusEl.append(el('span', 'muted', resultsFrom));
  }
  statusEl.title = tips.join('\n');
  cancelBtn.hidden = s.state !== 'running';
}

async function poll() {
  clearTimeout(pollTimer);
  let s;
  try {
    s = await api('/api/status');
  } catch {
    pollTimer = setTimeout(poll, 2000);
    return;
  }
  if (serverInstance !== null && s.instance !== serverInstance && loadedId !== null) {
    // The server restarted: the results on screen are gone, and scan ids start over.
    clearResults(s.state === 'running' ? 'Scanning…' : 'The server restarted, so its results are gone. Scan again.');
  }
  serverInstance = s.instance;
  lastStatus = s;
  clockOffset = s.now_ms - Date.now();
  renderStatus(s);
  renderFooter();
  if (s.state === 'running') {
    if (showingPrevious(s)) {
      // Keep the previous results; load them if this page has none yet.
      if (loadedId == null && !liveData) await showResults('prev', s.root);
    } else {
      rootName = s.root;
      refreshLive();
    }
    pollTimer = setTimeout(poll, 700);
    return;
  }
  if (s.has_results && loadedId !== s.id) await showResults(s.id, s.root);
  // Keep polling slowly so scheduled rescans show up.
  pollTimer = setTimeout(poll, 5000);
}

/** Load the results tree, keeping the folder that was selected (or focused in the live view). */
async function showResults(id, root) {
  const keep = liveData ? liveFocus : (loadedId != null && rootName === root ? selected : rememberedFolder(root));
  loadedId = id;
  rootName = root;
  liveData = null;
  await loadTree();
  if (keep) {
    try {
      await api(nodeUrl(keep, '&depth=0'));
      await select(keep);
    } catch { /* gone in the new results */ }
  }
}

function clearResults(message) {
  upRow.hidden = true;
  items.clear();
  treeEl.textContent = '';
  emptyEl.textContent = message;
  emptyEl.hidden = false;
  crumbsEl.textContent = '';
  $('#ext-table').textContent = '';
  $('#top-table').textContent = '';
  tmData = null;
  drawTreemap();
  loadedId = null;
  selected = '';
  liveData = null;
  liveFocus = '';
  liveOpen.clear();
  liveOpen.add('');
  wantFocus = null;
}

async function startScan(path, { reuse = false } = {}) {
  try {
    await api('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, reuse }),
    });
    clearResults('Scanning…');
    poll();
  } catch (err) {
    statusEl.textContent = '';
    statusEl.append(el('span', 'err', err.message));
  }
}

$('#scan-form').addEventListener('submit', (e) => {
  e.preventDefault();
  startScan(pathInput.value);
});

cancelBtn.addEventListener('click', () => api('/api/scan/cancel', { method: 'POST' }).then(poll));

// ---------- live view ----------
/** The live node at `rel`, or null if it is not in the data we have. */
function liveFind(rel) {
  let n = liveData;
  if (rel) for (const part of rel.split('/')) {
    n = n && (n.children || []).find((c) => c.name === part);
  }
  return n || null;
}

/** Live nodes list folders only: `loose` is the size of files lying directly in the folder. */
function annotateLoose(n) {
  if (n.children) {
    n.loose = Math.max(0, n.size - n.children.reduce((t, c) => t + c.size, 0) - (n.more_size || 0));
    n.children.forEach(annotateLoose);
  }
  return n;
}

async function refreshLive() {
  if (liveBusy) return;
  liveBusy = true;
  try {
    const r = await api('/api/live?depth=3&limit=200');
    if (r.state !== 'running' && r.state !== 'idle') return; // final results are on their way
    const first = !liveData;
    liveData = annotateLoose(r.tree);
    if (first && !liveFocus) wantFocus = rememberedFolder(rootName) || null;
    // Go to the remembered folder as soon as the scan has reached it.
    if (wantFocus && liveFind(wantFocus)) {
      liveFocus = wantFocus;
      wantFocus = null;
      for (let p = parentOf(liveFocus); ; p = parentOf(p)) { liveOpen.add(p); if (!p) break; }
    }
    if (!liveFind(liveFocus)) liveFocus = '';
    renderLive();
  } catch (e) {
    console.error(e);
  } finally {
    liveBusy = false;
  }
}

function liveRow(node, rel, depth, parentSize, out) {
  const row = el('div', 'row live');
  row.setAttribute('role', 'treeitem');
  row.dataset.rel = rel;
  if (rel === liveFocus) row.classList.add('selected');
  const name = el('div', 'name');
  name.style.paddingLeft = `${depth * 16}px`;
  const open = liveOpen.has(rel);
  const expandable = (node.children && node.children.length > 0) || node.more > 0;
  const chev = el('button', expandable ? `chev${open ? ' open' : ''}` : 'chev none');
  chev.type = 'button';
  chev.tabIndex = -1;
  chev.setAttribute('aria-label', open ? 'Collapse' : 'Expand');
  chev.append(chevronIcon());
  const label = el('span', 'label', node.name);
  label.title = node.name;
  name.append(chev, folderIcon(), label);
  const state = el('div', 'muted');
  if (node.done) state.append(el('span', 'done', '✓ done'));
  else state.append(el('span', 'spin'), ' scanning');
  row.append(
    name,
    el('div', 'num', fmtSize(node.size)),
    pctCell(node.size, parentSize),
    el('div', 'num muted c-alloc', fmtSize(node.alloc)),
    el('div', 'num muted', fmtNum(node.files)),
    el('div', 'num muted', fmtNum(node.dirs)),
    state,
  );
  const toggleOpen = () => {
    if (open) liveOpen.delete(rel); else liveOpen.add(rel);
    renderLive();
  };
  row.addEventListener('click', () => { liveFocus = rel; renderLive(); });
  row.addEventListener('dblclick', toggleOpen);
  chev.addEventListener('click', (e) => { e.stopPropagation(); toggleOpen(); });
  out.append(row);

  if (open && node.children) {
    const items = node.children.map((c) => ({ c, size: c.size }));
    if (node.loose > 0) items.push({ loose: true, size: node.loose });
    items.sort((a, b) => b.size - a.size);
    for (const x of items) {
      if (!x.loose) { liveRow(x.c, join(rel, x.c.name), depth + 1, node.size, out); continue; }
      const r = el('div', 'row more');
      const n = el('div', 'name');
      n.style.paddingLeft = `${(depth + 1) * 16 + 20}px`;
      n.append(fileIcon(), el('span', 'label', 'Files in this folder'));
      r.append(n, el('div', 'num', fmtSize(x.size)), pctCell(x.size, node.size));
      out.append(r);
    }
    if (node.more) {
      const more = el('div', 'row more');
      const n = el('div', 'name');
      n.style.paddingLeft = `${(depth + 1) * 16 + 20}px`;
      n.append(el('span', 'label', `${fmtNum(node.more)} more folders`));
      more.append(n, el('div', 'num', fmtSize(node.more_size)), pctCell(node.more_size, node.size));
      out.append(more);
    }
  }
}

function renderLive() {
  if (!liveData) return;
  updateUpRow();
  saveView({ root: rootName, rel: liveFocus });
  const root = { ...liveData, name: rootName };
  const frag = document.createDocumentFragment();
  liveRow(root, '', 0, null, frag);
  const note = el('div', 'live-note muted', 'Showing folders scanned so far. Files and full details appear when the scan finishes.');
  frag.append(note);
  treeEl.replaceChildren(frag);
  emptyEl.hidden = true;

  const focus = liveFind(liveFocus) || liveData;
  renderCrumbs(focus, liveFocus, (rel) => { liveFocus = rel; renderLive(); });
  tmData = { data: { ...focus, name: liveFocus ? focus.name : rootName }, rel: liveFocus, live: true };
  if (activeTab === 'treemap') drawTreemap();
  for (const id of ['#ext-table', '#top-table']) {
    const t = $(id);
    if (!t.dataset.waiting) {
      t.replaceChildren(el('caption', 'empty', 'Available when the scan finishes.'));
      t.dataset.waiting = '1';
    }
  }
}

// ---------- tree ----------
function makeItem(node, rel, depth, parentSize) {
  const wrap = el('div', 'item');
  const row = el('div', 'row');
  row.setAttribute('role', 'treeitem');

  const name = el('div', 'name');
  name.style.paddingLeft = `${depth * 16}px`;
  const expandable = node.dir && node.count > 0;
  const chev = el('button', expandable ? 'chev' : 'chev none');
  chev.type = 'button';
  chev.tabIndex = -1;
  chev.setAttribute('aria-label', 'Expand');
  chev.append(chevronIcon());
  const label = el('span', 'label', node.name);
  label.title = node.name;
  name.append(chev, node.dir ? folderIcon() : fileIcon(), label);
  if (node.err) {
    const w = el('span', 'warn', '⚠');
    w.title = 'Some contents could not be read';
    name.append(w);
  }

  row.append(
    name,
    el('div', 'num', fmtSize(node.size)),
    pctCell(node.size, parentSize),
    el('div', 'num muted c-alloc', fmtSize(node.alloc)),
    el('div', 'num muted', node.dir ? fmtNum(node.files) : ''),
    el('div', 'num muted', node.dir ? fmtNum(node.dirs) : ''),
    el('div', 'muted', fmtDate(node.mtime)),
  );

  const kids = el('div', 'kids');
  kids.hidden = true;
  kids.setAttribute('role', 'group');
  wrap.append(row, kids);

  const it = { node, rel, depth, row, kids, chev, loaded: false, open: false };
  items.set(rel, it);
  if (node.dir) row.dataset.rel = rel;

  if (node.dir) {
    row.addEventListener('click', () => select(rel));
    row.addEventListener('dblclick', () => toggle(it));
    chev.addEventListener('click', (e) => { e.stopPropagation(); toggle(it); });
  } else {
    row.addEventListener('click', () => highlight(rel));
  }
  return wrap;
}

function renderChildren(it, data) {
  for (const c of data.children || []) {
    it.kids.append(makeItem(c, join(it.rel, c.name), it.depth + 1, data.size));
  }
  if (data.more) {
    const row = el('div', 'row more');
    const name = el('div', 'name');
    name.style.paddingLeft = `${(it.depth + 1) * 16 + 20}px`;
    name.append(el('span', 'label', `${fmtNum(data.more)} more smaller items`));
    row.append(name, el('div', 'num', fmtSize(data.more_size)), pctCell(data.more_size, data.size));
    it.kids.append(row);
  }
}

async function expand(it) {
  if (!it.loaded) {
    const data = await api(nodeUrl(it.rel, '&depth=1&limit=500'));
    renderChildren(it, data);
    it.loaded = true;
  }
  it.kids.hidden = false;
  it.open = true;
  it.chev.classList.add('open');
}

function collapse(it) {
  it.kids.hidden = true;
  it.open = false;
  it.chev.classList.remove('open');
}

function toggle(it) {
  if (it.open) collapse(it);
  else expand(it).catch((e) => console.error(e));
}

async function loadTree() {
  items.clear();
  treeEl.textContent = '';
  let root;
  try {
    root = await api(nodeUrl('', '&depth=1&limit=500'));
  } catch (e) {
    emptyEl.textContent = e.message;
    emptyEl.hidden = false;
    return;
  }
  root.name = rootName;
  treeEl.append(makeItem(root, '', 0, null));
  const it = items.get('');
  renderChildren(it, root);
  it.loaded = true;
  await expand(it);
  emptyEl.hidden = true;
  select('');
}

/** Expand ancestors so that `rel` is visible in the tree. */
async function reveal(rel) {
  const chain = [''];
  let acc = '';
  if (rel) for (const part of rel.split('/')) chain.push((acc = join(acc, part)));
  for (const r of chain.slice(0, -1)) {
    const it = items.get(r);
    if (!it) return;
    if (!it.open) await expand(it);
  }
}

function highlight(rel) {
  if (highlighted) highlighted.classList.remove('selected');
  const it = items.get(rel);
  highlighted = it ? it.row : null;
  if (highlighted) {
    highlighted.classList.add('selected');
    highlighted.scrollIntoView({ block: 'nearest' });
  }
}

// ---------- ".." row ----------
const upRow = $('#up-row');
/** Absolute parent of an absolute path ("/usr/lib" -> "/usr", "/usr" -> "/"); null for "/". */
const absParent = (p) => (p === '/' || !p ? null : p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/');

function updateUpRow() {
  const live = !!liveData;
  const cur = live ? liveFocus : selected;
  const showing = live || loadedId != null;
  const outside = !cur && absParent(rootName);
  upRow.hidden = !showing || !rootName || (!cur && !outside);
  if (upRow.hidden) return;
  const name = el('div', 'name');
  const label = el('span', 'label', '..');
  name.append(svgIcon('icon up-icon', 'M8 13V3M3.5 7.5 8 3l4.5 4.5', true), label);
  if (cur) {
    const p = parentOf(cur);
    name.append(el('span', 'muted', p ? p.split('/').pop() : rootName));
    upRow.title = 'Up to the parent folder (Backspace)';
  } else {
    name.append(el('span', 'muted', `${outside} — scan parent folder`));
    upRow.title = `Scan ${outside}, reusing what has been scanned of ${rootName}`;
  }
  upRow.replaceChildren(name);
}

function goUp() {
  const cur = liveData ? liveFocus : selected;
  if (cur) {
    if (liveData) { liveFocus = parentOf(liveFocus); renderLive(); } else select(parentOf(selected));
    return;
  }
  const parent = absParent(rootName);
  if (parent) scanUp(parent);
}

/** Scan `parent` (which contains the current scan's folder), carrying on from the current scan,
 *  and keep looking at the folder we came from. */
async function scanUp(parent) {
  const from = rootName.replace(/\/+$/, '');
  const rel = from.slice(parent.length).replace(/^\/+/, '');
  saveView({ root: parent, rel });
  pathInput.value = parent;
  await startScan(parent, { reuse: true });
}
upRow.addEventListener('click', goUp);
upRow.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goUp(); } });

async function select(rel) {
  selected = rel;
  updateUpRow();
  saveView({ root: rootName, rel });
  try { await reveal(rel); } catch (e) { console.error(e); }
  highlight(rel);
  renderDetail();
}

document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || picker.open) return;
  if (!(e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp'))) return;
  if (liveData && liveFocus) {
    e.preventDefault();
    liveFocus = parentOf(liveFocus);
    renderLive();
  } else if (selected && loadedId != null) {
    e.preventDefault();
    select(parentOf(selected));
  }
});

// ---------- detail pane ----------
function renderCrumbs(info, at = selected, pick = select) {
  crumbsEl.textContent = '';
  const segs = [[rootName, '']];
  let acc = '';
  if (at) for (const part of at.split('/')) segs.push([part, (acc = join(acc, part))]);
  segs.forEach(([name, rel], i) => {
    if (i) crumbsEl.append(el('span', 'sep', '›'));
    if (i === segs.length - 1) {
      crumbsEl.append(el('span', 'cur', name));
    } else {
      const a = el('a', null, name);
      a.addEventListener('click', () => pick(rel));
      crumbsEl.append(a);
    }
  });
  crumbsEl.append(el('span', 'total', `${fmtSize(info.size)} · ${fmtNum(info.files)} files`));
}

for (const btn of document.querySelectorAll('.tabs button')) {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    saveView({ tab: activeTab });
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b === btn));
    for (const t of ['treemap', 'ext', 'top']) $(`#tab-${t}`).hidden = t !== activeTab;
    if (liveData) renderLive();
    else if (loadedId != null) renderDetail();
  });
}

function headRow(table, cols) {
  const tr = el('tr');
  for (const [label, cls] of cols) tr.append(el('th', cls, label));
  const thead = el('thead');
  thead.append(tr);
  table.append(thead);
}

async function renderDetail() {
  const token = ++detailToken;
  const rel = selected;
  try {
    if (activeTab === 'treemap') {
      const data = await api(nodeUrl(rel, '&depth=3&limit=300&min_frac=0.0005'));
      if (token !== detailToken) return;
      renderCrumbs(data);
      tmData = { data, rel };
      drawTreemap();
    } else if (activeTab === 'ext') {
      const [info, list] = await Promise.all([
        api(nodeUrl(rel, '&depth=0')),
        api(`/api/extensions?path=${encodeURIComponent(rel)}&limit=200`),
      ]);
      if (token !== detailToken) return;
      renderCrumbs(info);
      const table = $('#ext-table');
      table.textContent = '';
      delete table.dataset.waiting;
      headRow(table, [['Type'], ['Size', 'num'], ['Share'], ['Files', 'num']]);
      const tbody = el('tbody');
      for (const x of list) {
        const tr = el('tr');
        const share = el('td');
        share.append(pctCell(x.size, info.size));
        tr.append(el('td', null, x.ext ? `.${x.ext}` : '(no extension)'), el('td', 'num', fmtSize(x.size)), share, el('td', 'num muted', fmtNum(x.files)));
        tbody.append(tr);
      }
      table.append(tbody);
    } else {
      const [info, list] = await Promise.all([
        api(nodeUrl(rel, '&depth=0')),
        api(`/api/top?path=${encodeURIComponent(rel)}&limit=200`),
      ]);
      if (token !== detailToken) return;
      renderCrumbs(info);
      const table = $('#top-table');
      table.textContent = '';
      delete table.dataset.waiting;
      headRow(table, [['File'], ['Size', 'num'], ['On disk', 'num c-alloc'], ['Modified']]);
      const tbody = el('tbody');
      for (const f of list) {
        const tr = el('tr', 'click');
        const cut = f.path.lastIndexOf('/');
        const name = el('td', 'path');
        name.append(el('div', null, f.path.slice(cut + 1)), el('div', 'muted', cut >= 0 ? f.path.slice(0, cut) : ''));
        tr.append(name, el('td', 'num', fmtSize(f.size)), el('td', 'num muted c-alloc', fmtSize(f.alloc)), el('td', 'muted', fmtDate(f.mtime)));
        tr.title = 'Show the containing folder';
        tr.addEventListener('click', () => select(parentOf(join(rel, f.path))));
        tbody.append(tr);
      }
      table.append(tbody);
    }
  } catch (e) {
    if (token === detailToken) crumbsEl.textContent = e.message;
  }
}

// ---------- treemap ----------
const canvas = $('#treemap');
const tip = $('#tip');
let tmData = null;
let hits = [];
const isDark = () => matchMedia('(prefers-color-scheme: dark)').matches;

/** Squarified treemap layout (Bruls, Huizing, van Wijk). Items must be sorted by value, descending. */
function squarify(items, x, y, w, h) {
  const out = [];
  const total = items.reduce((s, it) => s + it.value, 0);
  if (!total || w < 1 || h < 1) return out;
  const scale = (w * h) / total;
  const nodes = items.map((item) => ({ item, area: item.value * scale }));
  const worst = (row, side) => {
    if (!row.length) return Infinity;
    let sum = 0, max = 0, min = Infinity;
    for (const n of row) { sum += n.area; max = Math.max(max, n.area); min = Math.min(min, n.area); }
    const s2 = side * side, sum2 = sum * sum;
    return Math.max((s2 * max) / sum2, sum2 / (s2 * min));
  };
  let row = [];
  const place = () => {
    const sum = row.reduce((s, n) => s + n.area, 0);
    if (w >= h) {
      const cw = sum / h;
      let cy = y;
      for (const n of row) { const nh = n.area / cw; out.push({ item: n.item, x, y: cy, w: cw, h: nh }); cy += nh; }
      x += cw; w -= cw;
    } else {
      const rh = sum / w;
      let cx = x;
      for (const n of row) { const nw = n.area / rh; out.push({ item: n.item, x: cx, y, w: nw, h: rh }); cx += nw; }
      y += rh; h -= rh;
    }
    row = [];
  };
  let i = 0;
  while (i < nodes.length) {
    const side = Math.min(w, h);
    const next = row.concat(nodes[i]);
    if (!row.length || worst(next, side) <= worst(row, side)) { row = next; i++; } else place();
  }
  if (row.length) place();
  return out;
}

function tileColor(hue, depth, dark, kind) {
  if (kind === 'other') return dark ? '#363b44' : '#d9dde3';
  if (kind === 'frame') return `hsl(${hue} 30% ${dark ? 20 + depth * 4 : 88 - depth * 5}%)`;
  return `hsl(${hue} ${dark ? 42 : 58}% ${dark ? 36 + depth * 5 : 70 - depth * 5}%)`;
}

function label(ctx, text, x, y, maxW, dark, bold, muted) {
  ctx.font = `${bold ? '600 ' : ''}12px system-ui, sans-serif`;
  ctx.fillStyle = dark ? (muted ? 'rgba(255,255,255,.72)' : '#fff') : (muted ? 'rgba(0,0,0,.6)' : '#111');
  if (ctx.measureText(text).width > maxW) {
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxW) lo = mid; else hi = mid - 1;
    }
    if (lo === 0) return;
    text = `${text.slice(0, lo)}…`;
  }
  ctx.fillText(text, x, y);
}

function drawLevel(ctx, node, rel, x, y, w, h, depth, hue, dark) {
  const list = (node.children || []).filter((c) => c.size > 0).map((c) => ({ node: c, value: c.size }));
  // squarify needs the list sorted by value, descending (extra tiles are appended below).
  if (node.loose > 0) {
    list.push({ other: true, node: { name: 'Files in this folder', size: node.loose }, value: node.loose });
  }
  if (node.more_size > 0) {
    list.push({ other: true, node: { name: `${fmtNum(node.more)} smaller items`, size: node.more_size }, value: node.more_size });
  }
  list.sort((a, b) => b.value - a.value);
  squarify(list, x, y, w, h).forEach((r, i) => {
    const c = r.item.node;
    const other = !!r.item.other;
    const crel = other ? rel : join(rel, c.name);
    const hh = depth === 0 ? (i * 137.508 + 210) % 360 : hue;
    const nested = !other && c.dir && c.children && c.children.length > 0 && r.w >= 48 && r.h >= 40;
    ctx.fillStyle = tileColor(hh, depth, dark, other ? 'other' : nested ? 'frame' : 'leaf');
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = dark ? '#1c2027' : '#ffffff';
    ctx.lineWidth = 1;
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
    hits.push({ x: r.x, y: r.y, w: r.w, h: r.h, node: c, rel: crel, other });
    if (nested) {
      label(ctx, `${c.name}  ${fmtSize(c.size)}`, r.x + 4, r.y + 3, r.w - 8, dark, true);
      drawLevel(ctx, c, crel, r.x + 3, r.y + 18, r.w - 6, r.h - 21, depth + 1, hh, dark);
    } else if (r.w > 36 && r.h > 18) {
      label(ctx, c.name, r.x + 4, r.y + 3, r.w - 8, dark);
      if (r.h > 34) label(ctx, fmtSize(c.size), r.x + 4, r.y + 18, r.w - 8, dark, false, true);
    }
  });
}

function drawTreemap() {
  const wrap = canvas.parentElement;
  const W = wrap.clientWidth - 16;
  const H = wrap.clientHeight - 16;
  if (W <= 0 || H <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = `${W}px`;
  canvas.style.height = `${H}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.textBaseline = 'top';
  hits = [];
  hovered = null;
  hoverBox.hidden = true;
  if (!tmData) return;
  const { data, rel } = tmData;
  const dark = isDark();
  if (!data.dir) {
    ctx.fillStyle = tileColor(210, 0, dark, 'leaf');
    ctx.fillRect(0, 0, W, H);
    label(ctx, `${data.name}  ${fmtSize(data.size)}`, 6, 6, W - 12, dark);
    return;
  }
  if (!data.size) {
    label(ctx, 'This folder is empty.', 6, 6, W - 12, dark, false, true);
    return;
  }
  drawLevel(ctx, data, rel, 0, 0, W, H, 0, 0, dark);
  if (mouseAt) showHover(hitAt(mouseAt));
}

function hitAt(e) {
  const r = canvas.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i];
    if (x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h) return h;
  }
  return null;
}

const hoverBox = el('div', 'tm-hover');
hoverBox.hidden = true;
canvas.parentElement.append(hoverBox);
let hovered = null;
let mouseAt = null; // last pointer position over the canvas, to restore the highlight after a redraw

function showHover(h) {
  if (h === hovered) return;
  hovered = h;
  if (!h) { hoverBox.hidden = true; return; }
  hoverBox.style.left = `${canvas.offsetLeft + h.x}px`;
  hoverBox.style.top = `${canvas.offsetTop + h.y}px`;
  hoverBox.style.width = `${h.w}px`;
  hoverBox.style.height = `${h.h}px`;
  hoverBox.classList.toggle('other', !!h.other);
  hoverBox.hidden = false;
}

canvas.addEventListener('mousemove', (e) => {
  mouseAt = { clientX: e.clientX, clientY: e.clientY };
  const h = hitAt(e);
  showHover(h);
  if (!h) { tip.hidden = true; return; }
  tip.textContent = '';
  tip.append(el('div', null, h.other ? h.node.name : h.rel || rootName));
  const total = tmData ? tmData.data.size : 0;
  tip.append(el('div', null, `${fmtSize(h.node.size)} · ${pct(h.node.size, total).toFixed(1)}%`));
  if (h.node.dir) tip.append(el('div', null, `${fmtNum(h.node.files)} files`));
  tip.hidden = false;
  const wr = canvas.parentElement.getBoundingClientRect();
  let left = e.clientX - wr.left + 14;
  let top = e.clientY - wr.top + 14;
  if (left + tip.offsetWidth > wr.width) left = e.clientX - wr.left - tip.offsetWidth - 10;
  if (top + tip.offsetHeight > wr.height) top = e.clientY - wr.top - tip.offsetHeight - 10;
  tip.style.left = `${Math.max(0, left)}px`;
  tip.style.top = `${Math.max(0, top)}px`;
});
canvas.addEventListener('mouseleave', () => { tip.hidden = true; mouseAt = null; showHover(null); });
canvas.addEventListener('click', (e) => {
  const h = hitAt(e);
  if (!h || h.other) return;
  if (tmData && tmData.live) {
    if (h.rel !== liveFocus) { tip.hidden = true; liveFocus = h.rel; renderLive(); }
    return;
  }
  const target = h.node.dir ? h.rel : parentOf(h.rel);
  if (target !== selected) { tip.hidden = true; select(target); }
});

new ResizeObserver(() => requestAnimationFrame(drawTreemap)).observe(canvas.parentElement);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', drawTreemap);

// ---------- folder picker ----------
const picker = $('#picker');
const pickerTree = $('#picker-tree');
const pickerPath = $('#picker-path');
const pickerOk = $('#picker-ok');
const pickItems = new Map(); // absolute path -> picker item
let pickChosen = null;
let pickOnChoose = null;

const childPath = (dir, name) => (dir.endsWith('/') ? dir : `${dir}/`) + name;

function pickChoose(it) {
  if (pickChosen) pickChosen.row.classList.remove('selected');
  pickChosen = it;
  it.row.classList.add('selected');
  it.row.scrollIntoView({ block: 'nearest' });
  pickerPath.textContent = it.path;
  pickerPath.title = it.path;
  pickerOk.disabled = false;
}

function pickItem(d, depth) {
  const wrap = el('div', 'item');
  const row = el('div', 'prow');
  row.setAttribute('role', 'treeitem');
  row.style.paddingLeft = `${8 + depth * 16}px`;
  const chev = el('button', 'chev');
  chev.type = 'button';
  chev.tabIndex = -1;
  chev.setAttribute('aria-label', 'Expand');
  chev.append(chevronIcon());
  const label = el('span', 'label', d.name);
  label.title = d.path;
  row.append(chev, folderIcon(), label);
  const kids = el('div', 'kids');
  kids.hidden = true;
  wrap.append(row, kids);
  const it = { path: d.path, depth, row, kids, chev, loaded: false, open: false };
  pickItems.set(d.path, it);
  row.addEventListener('click', () => pickChoose(it));
  row.addEventListener('dblclick', () => pickToggle(it));
  chev.addEventListener('click', (e) => { e.stopPropagation(); pickToggle(it); });
  return wrap;
}

async function pickExpand(it) {
  if (!it.loaded) {
    it.loaded = true;
    it.chev.classList.add('busy');
    try {
      const list = await api(`/api/browse?path=${encodeURIComponent(it.path)}`);
      for (const d of list) it.kids.append(pickItem(d, it.depth + 1));
      if (!list.length) it.chev.classList.add('none');
    } catch (e) {
      const msg = el('div', 'prow muted', e.message);
      msg.style.paddingLeft = `${8 + (it.depth + 1) * 16 + 20}px`;
      it.kids.append(msg);
    } finally {
      it.chev.classList.remove('busy');
    }
  }
  it.kids.hidden = false;
  it.open = true;
  it.chev.classList.add('open');
}

function pickToggle(it) {
  if (it.open) {
    it.kids.hidden = true;
    it.open = false;
    it.chev.classList.remove('open');
  } else {
    pickExpand(it);
  }
}

/** Show the folder picker, opened at `initial`; `onChoose(path)` runs when the user confirms. */
async function openPicker({ initial = pathInput.value, title = 'Choose a folder to scan', okLabel = 'Scan', onChoose } = {}) {
  pickItems.clear();
  pickChosen = null;
  pickOnChoose = onChoose || ((path) => { pathInput.value = path; startScan(path); });
  $('#picker-title').textContent = title;
  pickerOk.textContent = okLabel;
  pickerTree.textContent = '';
  pickerPath.textContent = '';
  pickerOk.disabled = true;
  picker.showModal();
  let tops;
  try {
    tops = await api('/api/browse');
  } catch (e) {
    pickerTree.append(el('div', 'prow muted', e.message));
    return;
  }
  for (const d of tops) pickerTree.append(pickItem(d, 0));

  // Open the tree at the folder in the path box, as far as it exists.
  const target = initial.trim().replace(/(.)\/+$/, '$1');
  const top = tops
    .filter((t) => target === t.path || target.startsWith(childPath(t.path, '')))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!top) {
    if (tops.length === 1) await pickExpand(pickItems.get(tops[0].path));
    return;
  }
  let it = pickItems.get(top.path);
  pickChoose(it);
  for (const part of target.slice(top.path.length).split('/').filter(Boolean)) {
    await pickExpand(it);
    const next = pickItems.get(childPath(it.path, part));
    if (!next) break;
    it = next;
    pickChoose(it);
  }
  await pickExpand(it);
}

$('#browse-btn').addEventListener('click', () => openPicker());
$('#picker-cancel').addEventListener('click', () => picker.close());
picker.addEventListener('click', (e) => { if (e.target === picker) picker.close(); }); // backdrop
pickerOk.addEventListener('click', () => {
  if (!pickChosen) return;
  picker.close();
  pickOnChoose(pickChosen.path);
});
picker.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && pickChosen && e.target.tagName !== 'BUTTON') { e.preventDefault(); pickerOk.click(); }
});

// ---------- schedule ----------
const sched = $('#sched');
const schedErr = $('#sched-err');
const schedKind = () => (document.querySelector('input[name="sched-kind"]:checked') || {}).value;
const setKind = (v) => {
  document.querySelector(`input[name="sched-kind"][value="${v}"]`).checked = true;
  $('#sched-startup').disabled = v === 'off';
};

let schedCfg = null;
function renderScheduleInfo(c) {
  schedCfg = c;
  const info = $('#sched-info');
  info.textContent = '';
  const lines = [];
  if (c.label) {
    lines.push(c.next_rescan ? `Next rescan ${fmtWhen(c.next_rescan)}` : (c.target ? 'Next rescan after the current scan' : 'Waiting for a first scan'));
  }
  const target = $('#sched-path').value.trim() || (c.locked ? c.target : rootName) || c.target;
  if (target) lines.push(`Rescans ${target}`);
  lines.push(c.locked ? 'Set on the command line' : c.settings_path ? `Saved in ${c.settings_path}` : 'Not saved: changes last until the server restarts');
  for (const l of lines) info.append(el('div', null, l));
  // Scanning at startup only applies while a schedule is on.
  $('#sched-startup').disabled = schedKind() === 'off';
  $('#sched-now').disabled = !c.target;
  $('#sched-now').title = c.target ? `Rescan ${c.target} now, keeping the current results until it finishes` : 'Scan a folder first';
}

/** Open the schedule dialog, optionally with the folder field set to `path`. */
async function openSchedule({ path } = {}) {
  schedErr.textContent = '';
  let c;
  try {
    c = await api('/api/schedule');
  } catch (e) {
    statusEl.textContent = '';
    statusEl.append(el('span', 'err', e.message));
    return;
  }
  const spec = c.rescan || '';
  if (!spec) {
    setKind('off');
  } else if (spec.includes(':')) {
    setKind('daily');
    $('#sched-time').value = spec;
  } else {
    setKind('every');
    $('#sched-n').value = spec.slice(0, -1);
    $('#sched-unit').value = spec.slice(-1);
  }
  $('#sched-path').value = path ?? c.path ?? '';
  $('#sched-startup').checked = c.scan_at_startup;
  // Choosing a folder for rescans implies wanting a schedule.
  if (path && !spec) setKind('daily');
  $('#sched-locked').hidden = !c.locked;
  $('#sched-fields').disabled = c.locked;
  $('#sched-save').hidden = c.locked;
  renderScheduleInfo(c);
  if (!sched.open) sched.showModal();
}

function scheduleSpec() {
  const kind = schedKind();
  if (kind === 'daily') return $('#sched-time').value;
  if (kind === 'every') return `${$('#sched-n').value}${$('#sched-unit').value}`;
  return null;
}

$('#sched-btn').addEventListener('click', () => openSchedule());
$('#sched-cancel').addEventListener('click', () => sched.close());
sched.addEventListener('click', (e) => { if (e.target === sched) sched.close(); });
// Editing a field selects its option.
$('#sched-time').addEventListener('input', () => setKind('daily'));
for (const r of document.querySelectorAll('input[name="sched-kind"]')) {
  r.addEventListener('change', () => schedCfg && renderScheduleInfo(schedCfg));
}
$('#sched-path').addEventListener('input', () => schedCfg && renderScheduleInfo(schedCfg));
for (const id of ['#sched-n', '#sched-unit']) $(id).addEventListener('input', () => setKind('every'));
$('#sched-browse').addEventListener('click', () => openPicker({
  initial: $('#sched-path').value || rootName || pathInput.value,
  title: 'Choose a folder to rescan',
  okLabel: 'Choose',
  onChoose: (p) => { $('#sched-path').value = p; },
}));
$('#sched-save').addEventListener('click', async () => {
  schedErr.textContent = '';
  try {
    const c = await api('/api/schedule', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rescan: scheduleSpec(), path: $('#sched-path').value, scan_at_startup: $('#sched-startup').checked }),
    });
    renderScheduleInfo(c);
    sched.close();
    poll();
  } catch (e) {
    schedErr.textContent = e.message;
  }
});
$('#sched-now').addEventListener('click', async () => {
  schedErr.textContent = '';
  try {
    await api('/api/rescan', { method: 'POST' });
    sched.close();
    poll();
  } catch (e) {
    schedErr.textContent = e.message;
  }
});

// ---------- folder context menu ----------
const ctx = $('#ctx');
const absPath = (rel) => (rel ? childPath(rootName, rel) : rootName);

function closeMenu() {
  ctx.hidden = true;
}

function openMenu(x, y, path) {
  const entries = [
    ['Scan this folder', () => { pathInput.value = path; startScan(path); }],
    ['Set as scan folder', () => { pathInput.value = path; pathInput.focus(); }],
    ['Rescan this folder on a schedule…', () => openSchedule({ path })],
  ];
  if (navigator.clipboard) entries.push(['Copy path', () => navigator.clipboard.writeText(path)]);
  ctx.textContent = '';
  const head = el('div', 'ctx-head', path);
  head.title = path;
  ctx.append(head);
  for (const [label, action] of entries) {
    const b = el('button', null, label);
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.addEventListener('click', () => { closeMenu(); action(); });
    ctx.append(b);
  }
  ctx.hidden = false;
  const r = ctx.getBoundingClientRect();
  ctx.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  ctx.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  ctx.querySelector('button').focus();
}

treeEl.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.row');
  if (!row || row.dataset.rel === undefined || !rootName) return; // files: keep the browser menu
  e.preventDefault();
  openMenu(e.clientX, e.clientY, absPath(row.dataset.rel));
});
canvas.addEventListener('contextmenu', (e) => {
  const h = hitAt(e);
  if (!h || !rootName) return;
  e.preventDefault();
  tip.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(h.other || h.node.dir ? h.rel : parentOf(h.rel)));
});
document.addEventListener('pointerdown', (e) => { if (!ctx.hidden && !ctx.contains(e.target)) closeMenu(); });
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);
$('main').addEventListener('scroll', closeMenu, true);
ctx.addEventListener('keydown', (e) => {
  const buttons = [...ctx.querySelectorAll('button')];
  const i = buttons.indexOf(document.activeElement);
  if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); buttons[(i + 1) % buttons.length].focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); buttons[(i - 1 + buttons.length) % buttons.length].focus(); }
  else if (e.key === 'Tab') closeMenu();
});

// ---------- init ----------
(async function init() {
  try {
    const config = await api('/api/config');
    const dl = $('#roots');
    for (const r of config.roots) {
      const o = el('option');
      o.value = r;
      dl.append(o);
    }
    pathInput.value = config.last_scanned || config.roots[0] || '';
    const tab = loadView().tab;
    const tabBtn = tab && document.querySelector(`.tabs button[data-tab="${tab}"]`);
    if (tabBtn) tabBtn.click();
    const s = await api('/api/status');
    if (s.root) pathInput.value = s.root;
    if (s.state === 'running' && !showingPrevious(s)) clearResults('Scanning…');
  } catch (e) {
    statusEl.append(el('span', 'err', `Cannot reach server: ${e.message}`));
  }
  poll();
})();
