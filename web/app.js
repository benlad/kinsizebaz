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
const fmtFiles = (n) => `${fmtNum(n)} ${n === 1 ? 'file' : 'files'}`;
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
/** `icon` with a ribbon in its corner, shown when its row is marked (`.row.marked`). */
function withMark(icon) {
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('class', 'mark-badge');
  p.setAttribute('d', 'M10.6 0.6h4.8v7.6l-2.4-1.9-2.4 1.9z');
  icon.append(p);
  return icon;
}
const folderIcon = () => withMark(svgIcon('icon folder', 'M1.5 3.5A1.5 1.5 0 0 1 3 2h3.3l1.6 1.7H13a1.5 1.5 0 0 1 1.5 1.5v7.3A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5z'));
const fileIcon = () => withMark(svgIcon('icon file', 'M3.5 1h5.8L13 4.7v9.8a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-13a.5.5 0 0 1 .5-.5z'));
const chevronIcon = () => svgIcon('', 'M6 4l4 4-4 4', true);

function pctCell(part, whole) {
  const p = whole == null ? 100 : pct(part, whole);
  const cell = el('div', 'pct c-pct');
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
$('#foot-sched').addEventListener('click', () => openSettings());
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

// ---------- pane splitter ----------
const splitter = $('#splitter');
const mainEl = $('main');
const SPLIT_DEFAULT = 55.5; // percent of the width for the tree pane
const SPLIT_MIN_PX = 260; // keep both panes usable

function setSplit(percent, save = true) {
  const w = mainEl.clientWidth;
  if (w > 0) {
    const minPct = (SPLIT_MIN_PX / w) * 100;
    percent = Math.min(100 - minPct, Math.max(minPct, percent));
  }
  mainEl.style.setProperty('--split', `${percent}%`);
  splitter.setAttribute('aria-valuenow', String(Math.round(percent)));
  if (save) saveView({ split: percent });
}

splitter.setAttribute('aria-valuemin', '0');
splitter.setAttribute('aria-valuemax', '100');
splitter.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  splitter.setPointerCapture(e.pointerId);
  splitter.classList.add('dragging');
  document.body.classList.add('resizing');
  const rect = mainEl.getBoundingClientRect();
  const move = (ev) => setSplit(((ev.clientX - rect.left) / rect.width) * 100, false);
  const end = (ev) => {
    splitter.removeEventListener('pointermove', move);
    splitter.removeEventListener('pointerup', end);
    splitter.removeEventListener('pointercancel', end);
    splitter.classList.remove('dragging');
    document.body.classList.remove('resizing');
    setSplit(((ev.clientX - rect.left) / rect.width) * 100);
  };
  splitter.addEventListener('pointermove', move);
  splitter.addEventListener('pointerup', end);
  splitter.addEventListener('pointercancel', end);
});
splitter.addEventListener('dblclick', () => setSplit(SPLIT_DEFAULT));
splitter.addEventListener('keydown', (e) => {
  const cur = Number(splitter.getAttribute('aria-valuenow')) || SPLIT_DEFAULT;
  const step = e.shiftKey ? 10 : 2;
  if (e.key === 'ArrowLeft') setSplit(cur - step);
  else if (e.key === 'ArrowRight') setSplit(cur + step);
  else if (e.key === 'Home') setSplit(0);
  else if (e.key === 'End') setSplit(100);
  else return;
  e.preventDefault();
});
setSplit(Number(loadView().split) || SPLIT_DEFAULT, false);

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
let tm3d = loadView().tm3d === true; // the treemap in 3D (city.js)
let tmMorph = null; // turning between 2D and 3D: 'rise' (waiting for the 3D view to draw), 'busy'

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Fade the 3D view `host`, which lies over the 2D chart `cv`, in or out; then hide the one not shown. */
function crossfade(host, cv, fadeIn, ms = 250) {
  return new Promise((resolve) => {
    cv.hidden = false;
    host.hidden = false;
    host.style.transition = 'none';
    host.style.opacity = fadeIn ? '0' : '1';
    void host.offsetWidth; // start from there
    host.style.transition = `opacity ${ms}ms ease`;
    host.style.opacity = fadeIn ? '1' : '0';
    setTimeout(() => {
      host.style.transition = '';
      host.style.opacity = '';
      (fadeIn ? cv : host).hidden = true;
      resolve();
    }, ms);
  });
}

/** From the 2D chart to the 3D view: it lies flat, seen from above like the 2D chart, fades in over it, then stands up. */
async function riseIn(view, host, cv, pad) {
  view.flat(pad);
  await crossfade(host, cv, true);
  await view.rise();
}

/** A rise that can't happen (no data, no WebGL): show the 3D view as it is. Returns the new morph state. */
function endRise(state, host, cv) {
  if (state !== 'rise') return state;
  host.style.opacity = '';
  host.hidden = false;
  cv.hidden = true;
  return null;
}
let detailToken = 0;

// Live view while a scan runs: folder totals so far, drawn from /api/live.
let liveData = null; // last /api/live tree
let liveFocus = ''; // folder shown in the treemap
const liveOpen = new Set(['']); // expanded folders in the live tree
let liveBusy = false;
let wantFocus = null; // remembered folder not yet in the live data
// During a scan, tabs drawn from what it has found so far; the others show the previous scan's
// results meanwhile, if there are any. The server keeps live data for the top LIVE_DEPTH folder
// levels; Strata needs it for the folder's subfolders too, so it is live one level less deep.
const LIVE_DEPTH = 3;
// Live tabs drawn by renderLiveDetail. History and Changes are drawn from the saved scans of the
// folder being scanned, which do not change during the scan, so they are drawn once per folder.
const LIVE_DETAIL = { strata: true, scatter: true, ext: true, top: true, history: true, changes: true };
const SAVED_TABS = { history: true, changes: true };
const relDepth = (rel) => (rel ? rel.split('/').length : 0);
/** During a scan, previous results of the same folder: complete, where live data is only rough. */
const prevSame = () => livePrev() && prevSameRoot();
/** During a scan, the tab is drawn from it (or, for History and Changes, from saved scans) rather
 *  than from previous results. Scatter's live ages are estimates, and Strata at the deepest live
 *  level has no subfolders, so there previous results of the same folder are shown instead. */
const isLiveTab = (tab = activeTab) => {
  if (tab === 'strata') return relDepth(liveFocus) < LIVE_DEPTH || !prevSame();
  if (tab === 'scatter') return !prevSame();
  return tab in TAB_NAMES || tab === 'treemap' || tab === 'rings';
};
let liveDetailKey = null; // what renderLiveDetail last drew: tab and folder
let liveDetailAt = 0; // when (ms)
let liveDetailBusy = false;
let prevFocus = ''; // folder shown in those tabs during a live scan
let lastLiveFocus = ''; // liveFocus when prevFocus was last kept in step with it
let prevShown = null; // what those tabs last drew: tab, folder and results

// ---------- status & scanning ----------
/** A scheduled rescan that keeps the previous results on screen until it is done. */
const showingPrevious = (s) => s.scheduled && s.has_results;
/** During a live scan, the previous results are of the folder being scanned (so folders match up). */
const prevSameRoot = () => !!lastStatus && lastStatus.results_root === rootName;
/** During a live scan, previous results that tabs not drawn live can show. */
const livePrev = () => !!liveData && !!lastStatus && lastStatus.has_results;
/** No results and no scan running, but saved history of the last scanned folder: History and
 *  Changes show it (at `savedFocus`). */
const savedOnly = () => !liveData && loadedId == null && !!histInfo && !!histInfo.root && histInfo.scans.length > 0
  && !!lastStatus && lastStatus.state !== 'running' && !lastStatus.has_results;
let savedFocus = '';
let savedShown = null; // what savedOnly last drew: tab, folder and scans

const viewNote = $('#view-note');
const TAB_NAMES = { strata: 'Strata', scatter: 'Scatter', changes: 'Changes', history: 'History', ext: 'File types', top: 'Largest files' };
const LIVE_NOTES = {
  treemap: () => 'folder totals so far, growing as the scan runs. Files appear when it finishes.',
  rings: () => 'folder totals so far, growing as the scan runs. Files appear when it finishes.',
  strata: () => (relDepth(liveFocus) < LIVE_DEPTH
    ? 'file ages of what has been scanned so far, growing as the scan runs.'
    : 'file ages of what has been scanned so far. Subfolders show separately when the scan finishes.'),
  scatter: () => 'subfolders found so far. When they were last used is estimated from the Strata age bands, and files directly in this folder show when the scan finishes.',
  ext: () => 'file types found so far, growing as the scan runs.',
  top: () => 'the largest files found so far. Bigger ones may still turn up until the scan finishes.',
};

/** The banner over the tabs: whether they show the scan in progress or the previous results. */
function renderViewNote() {
  if (activeTab === 'marked') { viewNote.hidden = true; return; } // the same whatever is scanned
  const s = lastStatus;
  let kind = null;
  const text = [];
  const scans = () => {
    const n = histInfo ? histInfo.scans.length : 0;
    return `${n ? `the ${fmtNum(n)} saved ${n === 1 ? 'scan' : 'scans'}` : 'no saved scans yet'} of ${histInfo ? histInfo.root : (s && s.root)}`;
  };
  const savedNote = (after) => {
    const what = activeTab === 'changes' ? 'Changes compares the newest of ' : '';
    text.push(el('b', null, 'Saved history'), `: ${what}${scans()}${what ? ' with an earlier one' : ''}. ${after}`);
    return 'saved';
  };
  if (savedOnly()) {
    if (SAVED_TABS[activeTab]) kind = savedNote('There are no scan results now: scan the folder to see the other tabs.');
    else {
      kind = 'saved';
      text.push(el('b', null, 'No scan results'), `. The History and Changes tabs show ${scans()}.`);
    }
  } else if (s && s.state === 'running' && SAVED_TABS[activeTab] && liveData) {
    kind = savedNote('The scan in progress is added when it finishes.');
  } else if (s && s.state === 'running' && activeTab === 'history' && showingPrevious(s)) {
    kind = savedNote('The scan in progress is added when it finishes.');
  } else if (s && s.state === 'running' && showingPrevious(s) && !liveData) {
    kind = 'prev';
    text.push(el('b', null, 'Previous results'),
      ` from ${fmtWhen(s.results_at)}. A rescan is running; they are replaced when it finishes.`);
  } else if (liveData && isLiveTab()) {
    kind = 'live';
    text.push(el('b', null, 'Live'), `: ${LIVE_NOTES[activeTab]()}`);
  } else if (livePrev()) {
    kind = 'prev';
    const of = prevSameRoot() ? '' : ` of ${s.results_root}`;
    // Only Strata (deepest live level) and Scatter come here, and only for the same folder.
    const why = ', as it has more detail than the scan in progress can give yet';
    text.push(el('b', null, 'Previous scan'),
      `: ${TAB_NAMES[activeTab]} shows the scan${of} from ${fmtWhen(s.results_at)} until this scan finishes${why}.`);
  }
  viewNote.hidden = !kind;
  if (!kind) return;
  viewNote.className = `view-note ${kind}`;
  viewNote.replaceChildren(...text);
}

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
  renderViewNote();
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
  else if (!s.has_results && !liveData) {
    // No results: the saved history of the last scanned folder may still be there to show.
    if (!histInfo || savedShown === null) await loadHistoryInfo();
    renderSavedOnly();
  }
  // Keep polling slowly so scheduled rescans show up.
  pollTimer = setTimeout(poll, 5000);
}

/** Load the results tree, keeping the folder that was selected (or focused in the live view). */
async function showResults(id, root) {
  const keep = liveData ? liveFocus : (loadedId != null && rootName === root ? selected : rememberedFolder(root));
  loadedId = id;
  rootName = root;
  liveData = null;
  liveDrives = new Map();
  liveDrivesAt = 0;
  prevShown = null;
  renderViewNote();
  await loadHistoryInfo();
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
  rgData = null;
  ctData = null;
  showStrata(null, '', message);
  showHistoryMessage(message);
  $('.tree-pane').classList.remove('with-change');
  drawTreemap();
  drawRings();
  drawCity();
  loadedId = null;
  selected = '';
  liveData = null;
  liveDrives = new Map();
  liveDrivesAt = 0;
  liveFocus = '';
  liveOpen.clear();
  liveOpen.add('');
  wantFocus = null;
  prevFocus = '';
  lastLiveFocus = '';
  prevShown = null;
  liveDetailKey = null;
  savedFocus = '';
  savedShown = null;
  renderViewNote();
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
    // History shows the saved scans of the folder being scanned, and the Changes tab compares
    // the previous results with the history before them.
    if (first) await loadHistoryInfo();
    liveData = annotateLoose(r.tree);
    await refreshLiveDrives();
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
  markRow(row, rel);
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
  name.append(chev, rel && liveDrives.has(rel) ? driveIcon() : folderIcon(), label);
  const state = el('div', 'muted c-mod');
  if (node.done) state.append(el('span', 'done', '✓ done'));
  else state.append(el('span', 'spin'), ' scanning');
  row.append(
    name,
    el('div', 'num', fmtSize(node.size)),
    liveDrives.has(rel) ? diskCell(liveDrives.get(rel), true) : pctCell(node.size, parentSize),
    el('div', 'c-change'),
    el('div', 'num muted c-alloc', fmtSize(node.alloc)),
    el('div', 'num muted c-files', fmtNum(node.files)),
    el('div', 'num muted c-dirs', fmtNum(node.dirs)),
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
    const bySize = treeSort.key === 'size' && treeSort.desc;
    if (bySize) {
      if (node.loose > 0) items.push({ loose: true, size: node.loose });
      items.sort((a, b) => b.size - a.size);
    } else {
      items.sort((a, b) => liveCompare(a.c, b.c));
      // The folder's own files are not a folder: after the folders.
      if (node.loose > 0) items.push({ loose: true, size: node.loose });
    }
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

  // Picking a folder in the live view moves the tabs showing previous results there too.
  if (liveFocus !== lastLiveFocus) {
    lastLiveFocus = liveFocus;
    prevFocus = prevSameRoot() ? liveFocus : '';
  }
  const focus = liveFind(liveFocus) || liveData;
  const usePrev = livePrev() && !isLiveTab();
  // Tabs showing previous results draw their own breadcrumbs.
  if (!usePrev) renderCrumbs(focus, liveFocus, (rel) => { liveFocus = rel; renderLive(); });
  tmData = { data: { ...focus, name: liveFocus ? focus.name : rootName }, rel: liveFocus, live: true };
  rgData = tmData;
  ctData = tmData;
  if (activeTab === 'treemap') drawTreemap();
  if (activeTab === 'rings') drawRings();
  $('.tree-pane').classList.remove('with-change');
  renderViewNote();
  if (usePrev) {
    // Draw once per tab and folder, not on every live update.
    const key = `${activeTab}|${prevFocus}|${lastStatus.results_at}`;
    if (prevShown !== key) {
      prevShown = key;
      renderDetail();
    }
    return;
  }
  if (LIVE_DETAIL[activeTab]) renderLiveDetail(focus);
}

/** Draw the live Strata, File types or Largest files tab for the live folder `focus`:
 *  at once for a new tab or folder, then every couple of seconds as the scan goes on. */
async function renderLiveDetail(focus) {
  const tab = activeTab;
  const rel = liveFocus;
  const key = `${tab}|${rel}`;
  if (liveDetailBusy || (key === liveDetailKey && (SAVED_TABS[tab] || Date.now() - liveDetailAt < 2000))) return;
  const fresh = key !== liveDetailKey;
  liveDetailBusy = true;
  liveDetailKey = key;
  liveDetailAt = Date.now();
  const q = `path=${encodeURIComponent(rel)}`;
  try {
    if (tab === 'strata') {
      const data = await api(`/api/live/strata?${q}&limit=40&sub=12`);
      if (!stillShowing(tab, rel)) return;
      if (fresh || !stData) showStrata(data, rel);
      else {
        // Keep the core sample under the mouse while the layers grow.
        stData = { data, rel };
        renderStrataLegend();
        drawStrata();
      }
    } else if (tab === 'scatter') {
      const data = await api(`/api/live/scatter?${q}&limit=150`);
      if (!stillShowing(tab, rel)) return;
      scData = { data, rel };
      if (fresh) scHover = null;
      drawScatter();
      renderScatterSummary();
    } else if (SAVED_TABS[tab]) {
      await drawSavedTab(tab, rel, { name: focus.name, size: focus.size }, () => stillShowing(tab, rel));
    } else if (tab === 'ext') {
      const list = await api(`/api/live/extensions?${q}&limit=200`);
      // The folder's total was read a moment earlier than the list: never show more than 100%.
      const listed = list.reduce((t, x) => t + x.size, 0);
      if (stillShowing(tab, rel)) fillExtTable(list, Math.max(focus.size, listed));
    } else {
      const list = await api(`/api/live/top?${q}&limit=200`);
      if (stillShowing(tab, rel)) fillTopTable(list, rel);
    }
  } catch (e) {
    liveDetailKey = null; // try again on the next update
  } finally {
    liveDetailBusy = false;
  }
}

/** Draw History or Changes at `rel` from the saved scans of the history's folder (during a scan,
 *  or with no results); `isCurrent` says whether the page still wants it. */
async function drawSavedTab(tab, rel, info, isCurrent) {
  if (tab === 'history') {
    const series = await api(`/api/history?path=${encodeURIComponent(rel)}&parts=6`);
    if (!isCurrent()) return;
    hsData = { series, rel, info };
    hsHover = null;
    drawHistory();
    renderHistSummary();
    renderHistLegend();
  } else {
    await renderChanges(rel, info, isCurrent, 'latest');
  }
}

/** With no results, draw History or Changes from the saved scans (once per tab and folder). */
function renderSavedOnly() {
  renderViewNote();
  if (!savedOnly()) return;
  if (!rootName) rootName = histInfo.root;
  const tab = activeTab;
  const rel = savedFocus;
  const key = `${tab}|${rel}|${histInfo.scans.length}`;
  if (key === savedShown) return;
  savedShown = key;
  renderCrumbs({ size: null }, rel);
  if (!SAVED_TABS[tab]) return;
  const name = rel ? rel.split('/').pop() : histInfo.root;
  drawSavedTab(tab, rel, { name }, () => savedOnly() && activeTab === tab && savedFocus === rel)
    .then(() => {
      // The size of the folder, from what was drawn.
      const size = tab === 'history' ? hsData && hsData.series.points.at(-1)?.size : null;
      if (savedOnly() && savedFocus === rel) renderCrumbs({ size: size ?? null }, rel);
    })
    .catch(() => { savedShown = null; });
}

/** The live view still shows `tab` at the folder `rel`. */
const stillShowing = (tab, rel) => !!liveData && activeTab === tab && liveFocus === rel && isLiveTab();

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
    changeCell(node),
    el('div', 'num muted c-alloc', fmtSize(node.alloc)),
    el('div', 'num muted c-files', node.dir ? fmtNum(node.files) : ''),
    el('div', 'num muted c-dirs', node.dir ? fmtNum(node.dirs) : ''),
    el('div', 'muted c-mod', fmtDate(node.mtime)),
  );

  const kids = el('div', 'kids');
  kids.hidden = true;
  kids.setAttribute('role', 'group');
  wrap.append(row, kids);

  const it = { node, rel, depth, row, kids, chev, loaded: false, open: false };
  items.set(rel, it);
  if (node.dir && drives.has(rel)) markDrive(it, drives.get(rel));
  if (node.dir) row.dataset.rel = rel;
  else row.dataset.file = rel;
  markRow(row, rel);

  if (node.dir) {
    row.addEventListener('click', () => select(rel));
    row.addEventListener('dblclick', () => toggle(it));
    chev.addEventListener('click', (e) => { e.stopPropagation(); toggle(it); });
  } else {
    row.addEventListener('click', () => highlight(rel));
  }
  return wrap;
}

/** Fill (or, after a sort change, reorder) `it`'s children; rows already made are kept, open or not. */
function renderChildren(it, data) {
  const wraps = [];
  const rels = new Set();
  for (const c of data.children || []) {
    const rel = join(it.rel, c.name);
    rels.add(rel);
    const old = items.get(rel);
    wraps.push(old ? old.row.parentElement : makeItem(c, rel, it.depth + 1, data.size));
  }
  // Children no longer shown (past the limit in the new order), and everything under them.
  for (const r of it.childRels || []) {
    if (rels.has(r)) continue;
    for (const k of [...items.keys()]) if (k === r || k.startsWith(`${r}/`)) items.delete(k);
  }
  it.childRels = rels;
  if (data.more) {
    const row = el('div', 'row more');
    const name = el('div', 'name');
    name.style.paddingLeft = `${(it.depth + 1) * 16 + 20}px`;
    const smaller = treeSort.key === 'size' && treeSort.desc;
    name.append(el('span', 'label', `${fmtNum(data.more)} more ${smaller ? 'smaller ' : ''}items`));
    row.append(name, el('div', 'num', fmtSize(data.more_size)), pctCell(data.more_size, data.size));
    wraps.push(row);
  }
  it.kids.replaceChildren(...wraps);
}

// ---------- tree sort ----------
/** Default direction per column: names A to Z, the rest largest (or newest) first. */
const sortDesc = (key) => key !== 'name';
let treeSort = (() => {
  const s = loadView().treeSort;
  const keys = ['name', 'size', 'change', 'alloc', 'files', 'dirs', 'mtime'];
  return s && keys.includes(s.key) ? { key: s.key, desc: !!s.desc } : { key: 'size', desc: true };
})();
let sortGen = 0;

/** The /api/node parameters for the tree's order (none for the default, largest first). */
const sortQuery = () =>
  (treeSort.key === 'size' && treeSort.desc ? '' : `&sort=${treeSort.key}&order=${treeSort.desc ? 'desc' : 'asc'}`);

/** Order live-tree nodes like the server orders the tree; folders without the value go last. */
function liveCompare(a, b) {
  const { key, desc } = treeSort;
  if (key === 'name') {
    const c = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    return desc ? -c : c;
  }
  // Live folders have no modified time or change yet: largest first.
  const field = { size: 'size', alloc: 'alloc', files: 'files', dirs: 'dirs' }[key];
  if (!field) return b.size - a.size;
  const c = (a[field] ?? -Infinity) - (b[field] ?? -Infinity);
  return (desc ? -c : c) || b.size - a.size;
}

function renderSortHeader() {
  for (const b of document.querySelectorAll('.tree-pane .row.head .sort')) {
    const on = b.dataset.sort === treeSort.key;
    const cell = b.parentElement;
    if (on) cell.setAttribute('aria-sort', treeSort.desc ? 'descending' : 'ascending');
    else cell.removeAttribute('aria-sort');
    b.classList.toggle('on', on);
    const dir = on && treeSort.desc ? 'descending' : 'ascending';
    b.title = on ? `Sorted ${dir}: click to reverse` : `Sort by ${b.textContent.trim()}`;
  }
}

/** Sort by `key`: a new column starts in its default direction, the same one reverses. */
async function setTreeSort(key) {
  treeSort = treeSort.key === key ? { key, desc: !treeSort.desc } : { key, desc: sortDesc(key) };
  saveView({ treeSort });
  renderSortHeader();
  if (liveData) { renderLive(); return; }
  // Reorder every loaded folder, keeping which ones are open and the selection.
  const gen = ++sortGen;
  const loaded = [...items.values()].filter((it) => it.loaded);
  const results = await Promise.all(loaded.map((it) =>
    api(nodeUrl(it.rel, `&depth=1&limit=500${sinceQuery()}${sortQuery()}`)).catch(() => null)));
  if (gen !== sortGen) return; // sorted again meanwhile
  loaded.forEach((it, i) => { if (results[i] && items.get(it.rel) === it) renderChildren(it, results[i]); });
  const sel = selected != null && items.get(selected);
  if (sel) sel.row.scrollIntoView({ block: 'nearest' });
}

for (const b of document.querySelectorAll('.tree-pane .row.head .sort')) {
  b.addEventListener('click', () => setTreeSort(b.dataset.sort).catch((e) => console.error(e)));
}
renderSortHeader();

async function expand(it) {
  if (!it.loaded) {
    const data = await api(nodeUrl(it.rel, `&depth=1&limit=500${sinceQuery()}${sortQuery()}`));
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
    root = await api(nodeUrl('', `&depth=1&limit=500${sinceQuery()}${sortQuery()}`));
  } catch (e) {
    emptyEl.textContent = e.message;
    emptyEl.hidden = false;
    return;
  }
  root.name = rootName;
  drives = new Map();
  treeEl.append(makeItem(root, '', 0, null));
  const it = items.get('');
  loadDrives();
  renderChildren(it, root);
  it.loaded = true;
  await expand(it);
  emptyEl.hidden = true;
  select('');
}

// ---------- drives ----------
// Where a drive starts (the top folder, and each other drive mounted inside it), the % column
// shows the share of that drive, with a drive icon, instead of the share of the parent folder.

/** Drives of the results, by folder (rel); and of the running scan. */
let drives = new Map();
let liveDrives = new Map();
let liveDrivesAt = 0;

const driveIcon = () => withMark(svgIcon('icon drive',
  'M2.5 9.5h11M2.5 9.5l1.6-5.1A1.5 1.5 0 0 1 5.5 3.3h5a1.5 1.5 0 0 1 1.4 1.1l1.6 5.1v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM10.8 11.5h.4', true));

/** The % cell for a drive from /api/disk; `live`: counted so far by a running scan. */
function diskCell(d, live = false) {
  const cell = pctCell(d.on_drive, d.total);
  cell.classList.add('disk');
  const kind = d.fs_type ? ` ${d.fs_type}` : '';
  let tip = `${fmtSize(d.on_drive)} on disk${live ? ' so far' : ''}: ${pct(d.on_drive, d.total).toFixed(1)}% of the ${fmtSize(d.total)}${kind} drive at ${d.mount}`
    + `\nThe drive: ${fmtSize(d.used)} used, ${fmtSize(d.free)} free`;
  if (d.inner) {
    tip += `\nNot counted: ${fmtSize(d.inner_bytes)} on ${d.inner === 1 ? 'another drive' : `${d.inner} other drives`} mounted inside`;
  }
  cell.title = tip;
  return cell;
}

/** Show a tree row as the start of a drive. */
function markDrive(it, d) {
  it.row.querySelector('.c-pct').replaceWith(diskCell(d));
  if (it.rel) {
    const icon = it.row.querySelector('.icon.folder');
    if (icon) icon.replaceWith(driveIcon());
  }
}

/** Load the results' drives and mark the rows already in the tree (rows made later mark themselves). */
async function loadDrives() {
  const top = items.get('');
  let d;
  try {
    d = await api('/api/disk');
  } catch {
    return; // the top row keeps 100%
  }
  if (items.get('') !== top) return; // the tree was reloaded meanwhile
  drives = new Map(d.drives.filter((x) => x.total).map((x) => [x.rel, x]));
  for (const [rel, x] of drives) {
    const it = items.get(rel);
    if (it) markDrive(it, x);
  }
}

/** The running scan's drives, refreshed with the live tree (at most every 3 s). */
async function refreshLiveDrives() {
  if (Date.now() - liveDrivesAt < 3000) return;
  liveDrivesAt = Date.now();
  try {
    const d = await api('/api/disk?live=true');
    liveDrives = new Map(d.drives.filter((x) => x.total).map((x) => [x.rel, x]));
  } catch {
    liveDrives = new Map();
  }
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
  if (savedOnly()) {
    savedFocus = rel;
    renderSavedOnly();
    return;
  }
  if (liveData) {
    if (isLiveTab()) {
      // From a live tab: go to the folder, or the nearest one above it with live data.
      let r = rel;
      while (r && !liveFind(r)) r = parentOf(r);
      liveFocus = r;
    } else {
      // A tab showing previous results moved to a folder: follow in the live view if it is there.
      prevFocus = rel;
      if (prevSameRoot() && liveFind(rel)) liveFocus = lastLiveFocus = rel;
    }
    renderLive();
    return;
  }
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
  if (info.size != null) crumbsEl.append(el('span', 'total', info.files == null ? fmtSize(info.size) : `${fmtSize(info.size)} · ${fmtNum(info.files)} files`));
}

for (const btn of document.querySelectorAll('.tabs button')) {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    saveView({ tab: activeTab });
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b === btn));
    for (const t of ['treemap', 'rings', 'strata', 'scatter', 'changes', 'history', 'ext', 'top', 'marked']) $(`#tab-${t}`).hidden = t !== activeTab;
    refreshDetail();
  });
}

/** Draw the selected tab again. */
function refreshDetail() {
  if (activeTab === 'marked') { renderViewNote(); return loadMarked(); } // the same whatever the folder
  if (liveData) {
    prevShown = null;
    liveDetailKey = null;
    renderLive();
  } else if (savedOnly()) {
    savedShown = null;
    renderSavedOnly();
  } else {
    renderViewNote();
    if (loadedId != null) return renderDetail();
  }
  return Promise.resolve();
}

// ---------- sortable tables ----------
/** Sort keys of the File types and Largest files tables; `asc`: keys that start A to Z. */
const TABLE_SORTS = {
  marked: { view: 'markedSort', keys: { path: (m) => m.path, size: (m) => m.size, files: (m) => m.files, added: (m) => m.added }, asc: ['path'] },
  ext: { view: 'extSort', keys: { ext: (x) => x.ext || '', size: (x) => x.size, files: (x) => x.files }, asc: ['ext'] },
  top: {
    view: 'topSort',
    keys: { name: (f) => f.path.slice(f.path.lastIndexOf('/') + 1), size: (f) => f.size, alloc: (f) => f.alloc, mtime: (f) => f.mtime },
    asc: ['name'],
  },
};
/** The current sort of each table, largest first unless chosen otherwise (remembered). */
const tableSort = {};
for (const [id, t] of Object.entries(TABLE_SORTS)) {
  const s = loadView()[t.view];
  tableSort[id] = s && s.key in t.keys ? { key: s.key, desc: !!s.desc } : { key: 'size', desc: true };
}
/** Redraws each table from its last data, after a sort change. */
const tableRefill = {};

/** `list` in table `id`'s order; ties largest first. */
function sortRows(id, list) {
  const { key, desc } = tableSort[id];
  const get = TABLE_SORTS[id].keys[key];
  return [...list].sort((a, b) => {
    const x = get(a);
    const y = get(b);
    const c = typeof x === 'string' ? x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true }) : x - y;
    return (desc ? -c : c) || b.size - a.size;
  });
}

function setTableSort(id, key) {
  const s = tableSort[id];
  const t = TABLE_SORTS[id];
  tableSort[id] = s.key === key ? { key, desc: !s.desc } : { key, desc: !t.asc.includes(key) };
  saveView({ [t.view]: tableSort[id] });
  if (tableRefill[id]) tableRefill[id]();
  // The header was redrawn: keep the focus on the clicked column.
  const b = document.querySelector(`#${id}-table th .sort[data-sort="${key}"]`);
  if (b) b.focus({ focusVisible: false });
}

/** Header row; `cols` are [label, class, sort key], and `id` makes the keyed columns sort the table. */
function headRow(table, cols, id) {
  const tr = el('tr');
  for (const [label, cls, key] of cols) {
    const th = el('th', cls);
    if (id && key) {
      const s = tableSort[id];
      const on = s.key === key;
      const b = el('button', on ? 'sort on' : 'sort', label);
      b.type = 'button';
      b.dataset.sort = key;
      b.title = on ? `Sorted ${s.desc ? 'descending' : 'ascending'}: click to reverse` : `Sort by ${label}`;
      b.addEventListener('click', () => setTableSort(id, key));
      if (on) th.setAttribute('aria-sort', s.desc ? 'descending' : 'ascending');
      th.append(b);
    } else {
      th.textContent = label;
    }
    tr.append(th);
  }
  const thead = el('thead');
  thead.append(tr);
  table.append(thead);
}

/** The File types table: `list` from /api/extensions, `total` the folder's size. */
function fillExtTable(list, total) {
  tableRefill.ext = () => fillExtTable(list, total);
  const table = $('#ext-table');
  table.textContent = '';
  headRow(table, [['Type', null, 'ext'], ['Size', 'num', 'size'], ['Share'], ['Files', 'num', 'files']], 'ext');
  table.rows[0].cells[2].title = 'Sorted with Size';
  const tbody = el('tbody');
  for (const x of sortRows('ext', list)) {
    const tr = el('tr');
    const share = el('td');
    share.append(pctCell(x.size, total));
    tr.append(el('td', null, x.ext ? `.${x.ext}` : '(no extension)'), el('td', 'num', fmtSize(x.size)), share, el('td', 'num muted', fmtNum(x.files)));
    tbody.append(tr);
  }
  table.append(tbody);
}

/** The Largest files table: `list` from /api/top, with paths relative to the folder `rel`. */
function fillTopTable(list, rel) {
  tableRefill.top = () => fillTopTable(list, rel);
  const table = $('#top-table');
  table.textContent = '';
  headRow(table, [['File', null, 'name'], ['Size', 'num', 'size'], ['On disk', 'num c-alloc', 'alloc'], ['Modified', null, 'mtime']], 'top');
  const tbody = el('tbody');
  for (const f of sortRows('top', list)) {
    const tr = el('tr', 'click');
    const cut = f.path.lastIndexOf('/');
    const name = el('td', 'path');
    name.append(el('div', null, f.path.slice(cut + 1)), el('div', 'muted', cut >= 0 ? f.path.slice(0, cut) : ''));
    tr.append(name, el('td', 'num', fmtSize(f.size)), el('td', 'num muted c-alloc', fmtSize(f.alloc)), el('td', 'muted', fmtDate(f.mtime)));
    tr.title = 'Show the containing folder';
    tr.addEventListener('click', () => select(parentOf(join(rel, f.path))));
    tr.addEventListener('contextmenu', (e) => {
      if (!rootName) return;
      e.preventDefault();
      const frel = join(rel, f.path);
      openMenu(e.clientX, e.clientY, absPath(parentOf(frel)), itemAt(frel, { dir: false, size: f.size }));
    });
    tbody.append(tr);
  }
  table.append(tbody);
}

async function renderDetail() {
  if (activeTab === 'marked') return; // not about the folder
  const token = ++detailToken;
  // During a live scan this draws the previous results, at their own folder.
  const rel = liveData ? prevFocus : selected;
  try {
    if (activeTab === 'strata') {
      const data = await api(`/api/strata?path=${encodeURIComponent(rel)}&limit=40&sub=12`);
      if (token !== detailToken) return;
      renderCrumbs(data, rel);
      showStrata(data, rel);
    } else if (activeTab === 'treemap' && tm3d) {
      const data = await api(nodeUrl(rel, `&depth=${CITY_LEVELS}&limit=300&min_frac=0.0003`));
      if (token !== detailToken) return;
      renderCrumbs(data, rel);
      ctData = { data, rel };
      drawTreemap();
    } else if (activeTab === 'treemap') {
      const data = await api(nodeUrl(rel, '&depth=3&limit=300&min_frac=0.0005'));
      if (token !== detailToken) return;
      renderCrumbs(data, rel);
      tmData = { data, rel };
      drawTreemap();
    } else if (activeTab === 'rings') {
      const data = await api(nodeUrl(rel, `&depth=${RING_LEVELS}&limit=300&min_frac=0.002`));
      if (token !== detailToken) return;
      renderCrumbs(data, rel);
      rgData = { data, rel };
      drawRings();
    } else if (activeTab === 'scatter') {
      const [info, data] = await Promise.all([
        api(nodeUrl(rel, '&depth=0')),
        api(`/api/scatter?path=${encodeURIComponent(rel)}&limit=150`),
      ]);
      if (token !== detailToken) return;
      renderCrumbs(info, rel);
      scData = { data, rel };
      scHover = null;
      drawScatter();
      renderScatterSummary();
    } else if (activeTab === 'changes') {
      const info = await api(nodeUrl(rel, '&depth=0'));
      if (token !== detailToken) return;
      renderCrumbs(info, rel);
      await renderChanges(rel, info, () => token === detailToken);
    } else if (activeTab === 'history') {
      const [info, series] = await Promise.all([
        api(nodeUrl(rel, '&depth=0')),
        api(`/api/history?path=${encodeURIComponent(rel)}&parts=6`),
      ]);
      if (token !== detailToken) return;
      renderCrumbs(info, rel);
      hsData = { series, rel, info };
      hsHover = null;
      drawHistory();
      renderHistSummary();
      renderHistLegend();
    } else if (activeTab === 'ext') {
      const [info, list] = await Promise.all([
        api(nodeUrl(rel, '&depth=0')),
        api(`/api/extensions?path=${encodeURIComponent(rel)}&limit=200`),
      ]);
      if (token !== detailToken) return;
      renderCrumbs(info, rel);
      fillExtTable(list, info.size);
    } else {
      const [info, list] = await Promise.all([
        api(nodeUrl(rel, '&depth=0')),
        api(`/api/top?path=${encodeURIComponent(rel)}&limit=200`),
      ]);
      if (token !== detailToken) return;
      renderCrumbs(info, rel);
      fillTopTable(list, rel);
    }
  } catch (e) {
    if (token !== detailToken) return;
    if (liveData && rel) {
      // A folder new since the previous scan: show the nearest one it has.
      prevFocus = parentOf(rel);
      prevShown = null;
      renderLive();
      return;
    }
    crumbsEl.textContent = e.message;
  }
}

// ---------- treemap ----------
const canvas = $('#treemap');
const tip = $('#tip');
let tmData = null;
let hits = [];
const isDark = () => document.documentElement.dataset.theme === 'dark';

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

const textColor = (dark, muted) => (dark ? (muted ? 'rgba(255,255,255,.72)' : '#fff') : (muted ? 'rgba(0,0,0,.6)' : '#111'));

/** `text` cut with an ellipsis to fit `maxW` in the current font, or null if fewer than `minChars` fit. */
function fitText(ctx, text, maxW, minChars = 1) {
  if (ctx.measureText(text).width <= maxW) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxW) lo = mid; else hi = mid - 1;
  }
  return lo >= minChars ? `${text.slice(0, lo)}…` : null;
}

function label(ctx, text, x, y, maxW, dark, bold, muted) {
  ctx.font = `${bold ? '600 ' : ''}12px system-ui, sans-serif`;
  ctx.fillStyle = textColor(dark, muted);
  const t = fitText(ctx, text, maxW);
  if (t) ctx.fillText(t, x, y);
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
  showTreemapStyle();
  if (tm3d) { drawCity(); return; }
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
  placeTip(tip, e);
});

/** Show a tooltip next to the pointer, kept inside its (positioned) parent. */
function placeTip(t, e) {
  t.hidden = false;
  const wr = t.parentElement.getBoundingClientRect();
  let left = e.clientX - wr.left + 14;
  let top = e.clientY - wr.top + 14;
  if (left + t.offsetWidth > wr.width) left = e.clientX - wr.left - t.offsetWidth - 10;
  if (top + t.offsetHeight > wr.height) top = e.clientY - wr.top - t.offsetHeight - 10;
  t.style.left = `${Math.max(0, left)}px`;
  t.style.top = `${Math.max(0, top)}px`;
}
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

new ResizeObserver(() => requestAnimationFrame(() => { if (!tm3d) drawTreemap(); })).observe(canvas.parentElement);

// ---------- rings ----------
// A sunburst: the folder in the centre, each ring one level deeper, each segment's angle its
// share of its parent. Click a folder to centre it, click the centre to go up.
const rgCanvas = $('#rings');
const rgTip = $('#ring-tip');
const RING_LEVELS = 4; // the most /api/node returns
const TAU = Math.PI * 2;
const MIN_ANGLE = 0.004; // radians (~0.25°); thinner segments are left out
let rgData = null; // { data, rel, live }
let rgSegs = []; // laid-out segments, for drawing and hit testing
let rgGeo = null; // { W, H, cx, cy, r0, center }
let rgHover = null;
let rgMouse = null; // last pointer position over the canvas, to restore the highlight after a redraw

/** Children in ring order: largest first, then the grey "files here" and "smaller items" parts. */
function ringItems(node) {
  const list = (node.children || []).filter((c) => c.size > 0).map((c) => ({ node: c }));
  list.sort((a, b) => b.node.size - a.node.size);
  if (node.loose > 0) list.push({ other: true, node: { name: 'Files in this folder', size: node.loose } });
  if (node.more_size > 0) list.push({ other: true, node: { name: `${fmtNum(node.more)} smaller items`, size: node.more_size } });
  return list;
}

/** Angles run clockwise from 12 o'clock, in [0, TAU). */
function ringLayout(node, rel, a0, span, depth, hue) {
  if (depth > RING_LEVELS || !node.size) return;
  const r1 = rgGeo.r0 + (depth - 1) * rgGeo.w;
  let a = a0;
  ringItems(node).forEach((it, i) => {
    const c = it.node;
    const s = (span * c.size) / node.size;
    const start = a;
    a += s;
    if (s < MIN_ANGLE) return;
    const crel = it.other ? rel : join(rel, c.name);
    const hh = depth === 1 ? (i * 137.508 + 210) % 360 : hue;
    // A folder whose contents are not drawn gets a mark on the outside, as in the levels it hides.
    const cut = !it.other && c.dir && c.count > 0 && !(c.children && c.children.length) && !(c.more_size > 0);
    rgSegs.push({ a0: start, a1: start + s, r1, r2: r1 + rgGeo.w, node: c, rel: crel, other: !!it.other, depth, hue: hh, cut });
    if (!it.other && c.children) ringLayout(c, crel, start, s, depth + 1, hh);
  });
}

function ringColor(seg, dark) {
  if (seg.other) return tileColor(0, 0, dark, 'other');
  const d = seg.depth - 1;
  const sat = seg.node.dir ? (dark ? 42 : 58) : (dark ? 22 : 30); // files are greyer than folders
  return `hsl(${seg.hue} ${sat}% ${dark ? 36 + d * 6 : 68 - d * 6}%)`;
}

function arcPath(ctx, r1, r2, a0, a1) {
  const { cx, cy } = rgGeo;
  ctx.beginPath();
  ctx.arc(cx, cy, r2, a0 - Math.PI / 2, a1 - Math.PI / 2);
  ctx.arc(cx, cy, r1, a1 - Math.PI / 2, a0 - Math.PI / 2, true);
  ctx.closePath();
}

/** The name along the ring if the arc has room for it, else along the radius. */
function ringLabel(ctx, seg, dark) {
  const span = seg.a1 - seg.a0;
  const th = seg.r2 - seg.r1;
  const rm = (seg.r1 + seg.r2) / 2;
  const mid = (seg.a0 + seg.a1) / 2 - Math.PI / 2; // canvas angle
  ctx.font = '12px system-ui, sans-serif';
  // Straight text drifts out of a curved ring: keep its ends within the ring.
  const reach = rm + th / 2 - 6;
  const along = Math.min(span * rm - 10, 2 * Math.sqrt(Math.max(0, reach * reach - rm * rm)));
  let text = th >= 18 && along >= 30 ? fitText(ctx, seg.node.name, along, 3) : null;
  let rot;
  let sizeText = null;
  if (text) {
    rot = Math.sin(mid) > 0 ? mid - Math.PI / 2 : mid + Math.PI / 2;
    const size = fmtSize(seg.node.size);
    if (th >= 36 && ctx.measureText(size).width <= along) sizeText = size;
  } else if (span * rm >= 15) {
    text = fitText(ctx, seg.node.name, th - 10, 3);
    rot = Math.cos(mid) < 0 ? mid + Math.PI : mid;
  }
  if (!text) return;
  ctx.save();
  ctx.translate(rgGeo.cx + rm * Math.cos(mid), rgGeo.cy + rm * Math.sin(mid));
  ctx.rotate(rot);
  ctx.fillStyle = textColor(dark);
  ctx.fillText(text, 0, sizeText ? -7 : 0);
  if (sizeText) {
    ctx.fillStyle = textColor(dark, true);
    ctx.fillText(sizeText, 0, 8);
  }
  ctx.restore();
}

function drawRings() {
  showRingStyle();
  if (rg3d) { drawRings3d(); return; }
  const wrap = rgCanvas.parentElement;
  const W = wrap.clientWidth - 16;
  const H = wrap.clientHeight - 16;
  if (W <= 0 || H <= 0) return;
  rgSegs = [];
  rgGeo = null;
  rgHover = null;
  const R = Math.min(W, H) / 2 - 8; // room for the marks outside the last ring
  if (rgData && rgData.data.dir && rgData.data.size && R > 40) {
    const r0 = Math.max(36, R * 0.2);
    rgGeo = { W, H, cx: W / 2, cy: H / 2, r0, w: (R - r0) / RING_LEVELS };
    rgGeo.center = { center: true, node: rgData.data, rel: rgData.rel };
    ringLayout(rgData.data, rgData.rel, 0, TAU, 1, 0);
  }
  paintRings();
  if (rgMouse) ringPointer(rgMouse);
}

function paintRings() {
  const W = rgCanvas.parentElement.clientWidth - 16;
  const H = rgCanvas.parentElement.clientHeight - 16;
  if (W <= 0 || H <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  if (rgCanvas.width !== Math.round(W * dpr) || rgCanvas.height !== Math.round(H * dpr)) {
    rgCanvas.width = Math.round(W * dpr);
    rgCanvas.height = Math.round(H * dpr);
    rgCanvas.style.width = `${W}px`;
    rgCanvas.style.height = `${H}px`;
  }
  const ctx = rgCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (!rgData) return;
  const dark = isDark();
  if (!rgGeo) {
    ctx.textBaseline = 'top';
    const { data } = rgData;
    const msg = !data.dir ? `${data.name}  ${fmtSize(data.size)}` : data.size ? '' : 'This folder is empty.';
    if (msg) label(ctx, msg, 6, 6, W - 12, dark, false, true);
    return;
  }
  const { cx, cy, r0 } = rgGeo;
  const gap = dark ? '#1c2027' : '#ffffff';
  ctx.lineWidth = 1;
  ctx.strokeStyle = gap;
  for (const s of rgSegs) {
    arcPath(ctx, s.r1, s.r2, s.a0, s.a1);
    ctx.fillStyle = ringColor(s, dark);
    ctx.fill();
    ctx.stroke();
  }
  // Folders with more inside than is drawn: a short mark outside, apart from its neighbours'.
  ctx.lineWidth = 2;
  ctx.strokeStyle = dark ? 'rgba(255,255,255,.45)' : 'rgba(0,0,0,.4)';
  for (const s of rgSegs) {
    const r = s.r2 + 4;
    const inset = 2 / r;
    if (!s.cut || (s.a1 - s.a0 - 2 * inset) * r < 3) continue;
    ctx.beginPath();
    ctx.arc(cx, cy, r, s.a0 + inset - Math.PI / 2, s.a1 - inset - Math.PI / 2);
    ctx.stroke();
  }
  // Centre: the folder itself.
  ctx.beginPath();
  ctx.arc(cx, cy, r0 - 2, 0, TAU);
  ctx.fillStyle = rgHover && rgHover.center && rgData.rel ? (dark ? '#2c323c' : '#e3e6eb') : (dark ? '#242a33' : '#f0f3f7');
  ctx.fill();
  if (rgHover && !rgHover.center) {
    arcPath(ctx, rgHover.r1, rgHover.r2, rgHover.a0, rgHover.a1);
    ctx.fillStyle = dark ? 'rgba(255,255,255,.18)' : 'rgba(255,255,255,.35)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = textColor(dark);
    ctx.stroke();
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const s of rgSegs) if (!s.other) ringLabel(ctx, s, dark);
  const name = rgData.rel ? rgData.data.name : rootName || rgData.data.name;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.fillStyle = textColor(dark);
  const t = fitText(ctx, name, r0 * 1.7);
  if (t) ctx.fillText(t, cx, cy - 8);
  ctx.font = '12px system-ui, sans-serif';
  ctx.fillStyle = textColor(dark, true);
  ctx.fillText(fmtSize(rgData.data.size), cx, cy + 9);
  ctx.textAlign = 'start';
}

function ringHit(e) {
  if (!rgGeo) return null;
  const r = rgCanvas.getBoundingClientRect();
  const x = e.clientX - r.left - rgGeo.cx;
  const y = e.clientY - r.top - rgGeo.cy;
  const d = Math.hypot(x, y);
  if (d < rgGeo.r0) return rgGeo.center;
  let a = Math.atan2(y, x) + Math.PI / 2;
  if (a < 0) a += TAU;
  return rgSegs.find((s) => d >= s.r1 && d < s.r2 && a >= s.a0 && a < s.a1) || null;
}

function ringPointer(e) {
  const h = ringHit(e);
  if (h !== rgHover) { rgHover = h; paintRings(); }
  if (!h) { rgTip.hidden = true; return; }
  rgTip.textContent = '';
  const total = rgData.data.size;
  if (h.center) {
    rgTip.append(el('div', null, h.rel || rootName || h.node.name));
    rgTip.append(el('div', null, `${fmtSize(h.node.size)} · ${fmtNum(h.node.files)} files`));
    if (h.rel) rgTip.append(el('div', null, 'Click to go up'));
  } else {
    rgTip.append(el('div', null, h.other ? h.node.name : h.rel));
    rgTip.append(el('div', null, `${fmtSize(h.node.size)} · ${pct(h.node.size, total).toFixed(1)}%`));
    if (h.node.dir) rgTip.append(el('div', null, `${fmtNum(h.node.files)} files`));
  }
  placeTip(rgTip, e);
}

/** Centre the ring chart on `rel`: in the live view as its focus, otherwise as the selection. */
function ringGo(rel) {
  rgTip.hidden = true;
  if (rgData.live) {
    if (rel !== liveFocus) { liveFocus = rel; renderLive(); }
  } else if (rel !== selected) {
    select(rel);
  }
}

rgCanvas.addEventListener('mousemove', (e) => {
  rgMouse = { clientX: e.clientX, clientY: e.clientY };
  ringPointer(e);
});
rgCanvas.addEventListener('mouseleave', () => {
  rgTip.hidden = true;
  rgMouse = null;
  if (rgHover) { rgHover = null; paintRings(); }
});
rgCanvas.addEventListener('click', (e) => {
  const h = ringHit(e);
  if (!h || h.other) return;
  if (h.center) { if (h.rel) ringGo(parentOf(h.rel)); return; }
  ringGo(h.node.dir || rgData.live ? h.rel : parentOf(h.rel));
});
rgCanvas.addEventListener('contextmenu', (e) => {
  const h = ringHit(e);
  if (!h || !rootName) return;
  e.preventDefault();
  rgTip.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(h.other || h.center || h.node.dir ? h.rel : parentOf(h.rel)), h.other ? null : itemAt(h.rel, h.node));
});

new ResizeObserver(() => requestAnimationFrame(() => { if (!rg3d) drawRings(); })).observe(rgCanvas.parentElement);

// ---------- rings in 3D ----------
// The ring chart raised into 3D with city.js: each segment a block of a ring, the folder a disc
// in the middle. The same data and the same clicks as the flat chart.
const rg3Host = $('#rings3d');
const rg3Height = $('#ring-height');
const R3 = { center: 10, gap: 0.25 }; // the disc's radius and the gaps (the ground's radius is 50)
let rg3d = loadView().ring3d === true;
let ring3d = null; // the 3D view, once loaded
let ring3dLoad = null;
let rg3Flying = false;
let rgMorph = null; // as tmMorph, for the rings
if (['size', 'levels', 'files', 'flat'].includes(loadView().ringHeight)) rg3Height.value = loadView().ringHeight;

function showRingStyle() {
  $('#ring-2d').setAttribute('aria-pressed', !rg3d);
  $('#ring-3d').setAttribute('aria-pressed', rg3d);
  $('#ring3d-tools').hidden = !rg3d;
  if (rg3d) rgTip.hidden = true;
  if (rgMorph) return; // the morph shows and hides the charts
  rgCanvas.hidden = rg3d;
  rg3Host.hidden = !rg3d;
}

function loadRing3d() {
  if (!ring3dLoad) {
    ring3dLoad = import('/city.js')
      .then((m) => (ring3d = m.createCity(rg3Host, { onHover: ring3Hover, onPick: ring3Pick, onMenu: ring3Menu })))
      .catch((e) => {
        console.error(e);
        ring3dLoad = null;
        rg3d = false; // back to the flat chart, which always works
        drawRings();
        return null;
      });
  }
  return ring3dLoad;
}

/** Segments for city.js: the folder `data` as a disc with rings around it. */
function ring3Layout(data, rel) {
  const dark = isDark();
  const mode = rg3Height.value;
  const totalFiles = Math.max(1, data.files || 1);
  const w = (50 - R3.center) / RING_LEVELS;
  const height = (node, other, depth) => {
    if (mode === 'flat') return 1.2;
    if (mode === 'levels') return 3 * (RING_LEVELS + 1 - depth);
    if (mode === 'files') return other || !node.dir ? 1 : 1 + (24 * Math.log1p(node.files || 0)) / Math.log1p(totalFiles);
    return 1 + 26 * Math.sqrt(node.size / data.size); // size
  };
  const items = [{
    sector: true, a0: 0, a1: TAU, r1: 0, r2: R3.center - R3.gap / 2, y: 0, h: height(data, false, 0),
    hsl: cityColor(210, 0, dark, 'platform'), node: data, rel, center: true,
    label: rel ? data.name : rootName || data.name, prio: Infinity,
  }];
  const level = (node, nrel, a0, span, depth, hue) => {
    if (depth > RING_LEVELS || !node.size) return;
    const r1 = R3.center + (depth - 1) * w + R3.gap / 2;
    const r2 = r1 + w - R3.gap;
    const rm = (r1 + r2) / 2;
    let a = a0;
    ringItems(node).forEach((it, i) => {
      const c = it.node;
      const s = (span * c.size) / node.size;
      const start = a;
      a += s;
      if (s < MIN_ANGLE || s * rm < 0.15) return;
      const other = !!it.other;
      const crel = other ? nrel : join(nrel, c.name);
      const hh = depth === 1 ? (i * 137.508 + 210) % 360 : hue;
      const g = Math.min(R3.gap / rm, s * 0.2) / 2; // the gap between neighbours, as an angle
      const hsl = cityColor(hh, depth, dark, other ? 'other' : c.dir ? 'folder' : 'file');
      if (i % 2 && !other) hsl[2] += dark ? 0.05 : -0.05; // neighbours of one hue a little apart
      const seg = {
        sector: true, a0: start + g, a1: start + s - g, r1, r2, y: 0, h: height(c, other, depth),
        hsl, node: c, rel: crel, other, depth,
      };
      if (depth <= 2 && !other) { seg.label = c.name; seg.prio = depth === 1 ? c.size : c.size / 4; }
      items.push(seg);
      if (!other && c.children) level(c, crel, start, s, depth + 1, hh);
    });
  };
  level(data, rel, 0, TAU, 1, 0);
  return items;
}

async function drawRings3d() {
  if (activeTab !== 'rings') return; // Three.js is only loaded for the tab
  const want = rgData;
  const view = ring3d || (await loadRing3d());
  if (!view) { rgMorph = endRise(rgMorph, rg3Host, rgCanvas); return; }
  if (want !== rgData || !rg3d) return;
  if (!rgData || !rgData.data.dir || !rgData.data.size) {
    view.show([], null);
    rgMorph = endRise(rgMorph, rg3Host, rgCanvas);
    return;
  }
  view.show(ring3Layout(rgData.data, rgData.rel), `${rootName}|${rgData.rel}`);
  if (rgMorph === 'rise') {
    rgMorph = 'busy';
    riseIn(view, rg3Host, rgCanvas, 16).finally(() => { rgMorph = null; });
  }
}

function ring3Hover(b, e) {
  if (!b || rg3Flying || rgMorph) { rgTip.hidden = true; return; }
  rgTip.textContent = '';
  const n = b.node;
  if (b.center) {
    rgTip.append(el('div', null, b.rel || rootName || n.name));
    rgTip.append(el('div', null, `${fmtSize(n.size)} · ${fmtNum(n.files)} files`));
    if (b.rel) rgTip.append(el('div', 'muted', 'Click to go up'));
  } else {
    rgTip.append(el('div', null, b.other ? n.name : b.rel));
    rgTip.append(el('div', null, `${fmtSize(n.size)} · ${pct(n.size, rgData.data.size).toFixed(1)}%`));
    if (n.dir) rgTip.append(el('div', null, `${fmtNum(n.files)} files`));
    if (!b.other && (n.dir || rgData.live)) rgTip.append(el('div', 'muted', 'Click to go in'));
  }
  placeTip(rgTip, e);
}
async function ring3Pick(b) {
  if (b.other || !rgData || rg3Flying || rgMorph) return;
  if (b.center) { if (b.rel) ringGo(parentOf(b.rel)); return; }
  const target = b.node.dir || rgData.live ? b.rel : parentOf(b.rel);
  if (target === rgData.rel) return;
  rgTip.hidden = true;
  rg3Flying = true;
  try { await ring3d.flyTo(b); } finally { rg3Flying = false; }
  ringGo(target);
}
function ring3Menu(b, e) {
  if (!rootName) return;
  rgTip.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(b.other || b.center || b.node.dir ? b.rel : parentOf(b.rel)), b.other ? null : itemAt(b.rel, b.node));
}

/** Switch the rings to 3D (`on`) or 2D, morphing from one to the other. */
async function ringsTo(on) {
  if (rg3d === on || rgMorph) return;
  if (on) {
    rg3d = true;
    saveView({ ring3d: rg3d });
    if (!reduceMotion()) { rgMorph = 'rise'; rg3Host.style.opacity = '0'; rg3Host.hidden = false; }
    drawRings();
    return;
  }
  if (ring3d && !rg3Host.hidden && !reduceMotion()) {
    rgMorph = 'busy';
    rgTip.hidden = true;
    await ring3d.sink(16);
  }
  rg3d = false;
  saveView({ ring3d: rg3d });
  try {
    drawRings();
    if (rgMorph) await crossfade(rg3Host, rgCanvas, false);
  } finally {
    rgMorph = null;
    showRingStyle();
  }
}
$('#ring-2d').addEventListener('click', () => ringsTo(false));
$('#ring-3d').addEventListener('click', () => ringsTo(true));
rg3Height.addEventListener('change', () => {
  saveView({ ringHeight: rg3Height.value });
  drawRings3d();
});
$('#ring-home').addEventListener('click', () => ring3d && ring3d.home());
$('#ring-top').addEventListener('click', () => ring3d && ring3d.top());

// ---------- city ----------
// The treemap in 3D: the folder is the ground, each subfolder a platform raised on it with its
// own contents standing on top, and files and the deepest folders as blocks. Footprint is size,
// as in the treemap; height is size, number of files, or nothing. Drawn by city.js (Three.js),
// which is loaded the first time the tab opens.
const ctHost = $('#city');
const ctTip = $('#city-tip');
const ctMsg = $('#city-msg');
const ctHeight = $('#city-height');
const CITY_LEVELS = 4; // the most /api/node returns
const CITY = { slab: 1.6, pad: 0.9, gap: 0.35, minSide: 0.12, platform: 3.5, maxH: 28 };
let ctData = null; // { data, rel, live }
let city = null; // from city.js, once loaded
let cityLoad = null;
let ctFlying = false;
if (['size', 'files', 'flat'].includes(loadView().cityHeight)) ctHeight.value = loadView().cityHeight;

function cityMessage(text) {
  ctMsg.textContent = text;
  ctMsg.hidden = !text;
}

/** Load city.js and Three.js; resolves to the view, or null if it could not be made. */
function loadCity() {
  if (!cityLoad) {
    cityMessage('Loading 3D view…');
    cityLoad = import('/city.js')
      .then((m) => {
        city = m.createCity(ctHost, { onHover: cityHover, onPick: cityPick, onMenu: cityMenu });
        $('#city-slow').hidden = !city.software;
        cityMessage('');
        return city;
      })
      .catch((e) => {
        console.error(e);
        cityLoad = null; // try again next time
        cityMessage(/webgl/i.test(String(e && e.message)) ? 'This browser cannot show 3D (WebGL is off or not supported).' : `Could not load the 3D view: ${e.message}`);
        return null;
      });
  }
  return cityLoad;
}

/** [hue, saturation, lightness] like the treemap's: each top-level folder its own hue, deeper levels lighter or darker. */
function cityColor(hue, depth, dark, kind) {
  if (kind === 'other') return dark ? [218, 0.11, 0.26] : [215, 0.14, 0.84];
  if (kind === 'platform') return [hue, 0.3, (dark ? 22 + depth * 5 : 86 - depth * 6) / 100];
  if (kind === 'file') return [hue, dark ? 0.22 : 0.3, (dark ? 40 + depth * 5 : 66 - depth * 5) / 100];
  return [hue, dark ? 0.42 : 0.58, (dark ? 38 + depth * 5 : 64 - depth * 5) / 100];
}

/** Boxes for city.js: the folder `data` on a 100 × 100 ground. */
function cityLayout(data, rel) {
  const dark = isDark();
  const mode = ctHeight.value;
  const boxes = [];
  const maxFiles = Math.max(1, data.files || 1);
  const blockHeight = (node, other, w, d) => {
    if (mode === 'flat') return 0.6;
    if (mode === 'files') {
      if (other || !node.dir) return 0.6;
      return 0.6 + (CITY.maxH * Math.log1p(node.files || 0)) / Math.log1p(maxFiles);
    }
    return Math.min(CITY.maxH * 1.6, Math.max(0.4, Math.sqrt(w * d) * 0.75)); // about a cube
  };
  // The ground has the 2D treemap's shape, so that one can turn into the other.
  const stage = ctHost.parentElement;
  const sw = stage.clientWidth - 16, sh = stage.clientHeight - 16;
  const D = sw > 0 && sh > 0 ? Math.min(250, Math.max(40, (100 * sh) / sw)) : 100;
  const z0 = 50 - D / 2;
  boxes.push({ x: 0, z: z0, w: 100, d: D, y: 0, h: CITY.slab, hsl: cityColor(210, 0, dark, 'platform'), node: data, rel, base: true });

  const level = (node, nrel, x, z, w, d, y, depth, hue) => {
    if (!node.size || w <= 0 || d <= 0) return;
    const list = ringItems(node).map((it) => ({ ...it, value: it.node.size })).sort((a, b) => b.value - a.value);
    squarify(list, x, z, w, d).forEach((r, i) => {
      const c = r.item.node;
      const other = !!r.item.other;
      const g = Math.min(CITY.gap, r.w * 0.2, r.h * 0.2);
      const b = { x: r.x + g / 2, z: r.y + g / 2, w: r.w - g, d: r.h - g, y, node: c, rel: other ? nrel : join(nrel, c.name), other, depth };
      if (b.w < CITY.minSide || b.d < CITY.minSide) return;
      const hh = depth === 1 ? (i * 137.508 + 210) % 360 : hue;
      const nested = !other && c.dir && c.children && c.children.length > 0 && b.w >= CITY.platform && b.d >= CITY.platform;
      if (depth <= 2 && !other) { b.label = c.name; b.prio = depth === 1 ? c.size : c.size / 4; }
      if (nested) {
        b.h = CITY.slab;
        b.hsl = cityColor(hh, depth, dark, 'platform');
        boxes.push(b);
        level(c, b.rel, b.x + CITY.pad, b.z + CITY.pad, b.w - 2 * CITY.pad, b.d - 2 * CITY.pad, y + CITY.slab, depth + 1, hh);
      } else {
        b.h = blockHeight(c, other, b.w, b.d);
        b.hsl = cityColor(hh, depth, dark, other ? 'other' : c.dir ? 'folder' : 'file');
        boxes.push(b);
      }
    });
  };
  level(data, rel, CITY.pad * 1.5, z0 + CITY.pad * 1.5, 100 - 3 * CITY.pad, D - 3 * CITY.pad, CITY.slab, 1, 0);
  return boxes;
}

async function drawCity() {
  if (activeTab !== 'treemap' || !tm3d) return; // Three.js is only loaded for the 3D treemap
  ctTip.hidden = true;
  if (!ctData) {
    if (city) city.show([], null);
    cityMessage('');
    return;
  }
  const want = ctData;
  const view = city || (await loadCity());
  if (!view) { tmMorph = endRise(tmMorph, ctHost, canvas); return; }
  if (want !== ctData || activeTab !== 'treemap' || !tm3d) return;
  const { data, rel } = ctData;
  if (!data.dir || !data.size) {
    view.show([], null);
    cityMessage(!data.dir ? `${data.name}  ${fmtSize(data.size)}` : 'This folder is empty.');
    tmMorph = endRise(tmMorph, ctHost, canvas);
    return;
  }
  cityMessage('');
  view.show(cityLayout(data, rel), `${rootName}|${rel}`);
  if (tmMorph === 'rise') {
    tmMorph = 'busy';
    riseIn(view, ctHost, canvas, 8).finally(() => { tmMorph = null; });
  }
}

function cityHover(b, e) {
  if (!b || ctFlying || tmMorph) { ctTip.hidden = true; return; }
  ctTip.textContent = '';
  const total = ctData ? ctData.data.size : 0;
  const n = b.node;
  ctTip.append(el('div', null, b.other ? n.name : b.rel || rootName || n.name));
  ctTip.append(el('div', null, b.base ? fmtSize(n.size) : `${fmtSize(n.size)} · ${pct(n.size, total).toFixed(1)}%`));
  if (n.dir) ctTip.append(el('div', null, `${fmtNum(n.files)} files`));
  if (!b.base && !b.other && (n.dir || ctData.live)) ctTip.append(el('div', 'muted', 'Click to go in'));
  placeTip(ctTip, e);
}

/** Fly into a clicked folder, then show it: as the live focus during a scan, else as the selection. */
async function cityPick(b) {
  if (b.base || b.other || !ctData || ctFlying || tmMorph) return;
  const target = b.node.dir || ctData.live ? b.rel : parentOf(b.rel);
  if (target === ctData.rel) return;
  ctTip.hidden = true;
  ctFlying = true;
  try { await city.flyTo(b); } finally { ctFlying = false; }
  if (ctData.live) {
    if (target !== liveFocus) { liveFocus = target; renderLive(); }
  } else if (target !== selected) {
    select(target);
  }
}

function cityMenu(b, e) {
  if (!rootName) return;
  ctTip.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(b.other || b.base || b.node.dir ? b.rel : parentOf(b.rel)), b.other ? null : itemAt(b.rel, b.node));
}

ctHeight.addEventListener('change', () => {
  saveView({ cityHeight: ctHeight.value });
  drawCity();
});
$('#city-home').addEventListener('click', () => city && city.home());

/** Show the 2D or the 3D treemap, as chosen. */
function showTreemapStyle() {
  $('#tm-2d').setAttribute('aria-pressed', !tm3d);
  $('#tm-3d').setAttribute('aria-pressed', tm3d);
  $('#tm3d-tools').hidden = !tm3d;
  if (tm3d) $('#tip').hidden = true; else ctTip.hidden = true;
  if (tmMorph) return; // the morph shows and hides the charts
  canvas.hidden = tm3d;
  ctHost.hidden = !tm3d;
}

/** Switch the treemap to 3D (`on`) or 2D, morphing from one to the other. */
async function treemapTo(on) {
  if (tm3d === on || tmMorph) return;
  if (on) {
    tm3d = true;
    saveView({ tm3d });
    // Show the 3D view, still see-through over the 2D chart, so it has a size to lay out in.
    if (!reduceMotion()) { tmMorph = 'rise'; ctHost.style.opacity = '0'; ctHost.hidden = false; }
    if (liveData) drawTreemap(); else refreshDetail(); // previous results need the data for 3D
    return;
  }
  if (city && !ctHost.hidden && !reduceMotion()) {
    tmMorph = 'busy';
    ctTip.hidden = true;
    await city.sink(8);
  }
  tm3d = false;
  saveView({ tm3d });
  try {
    await (liveData ? drawTreemap() : refreshDetail());
    if (tmMorph) await crossfade(ctHost, canvas, false);
  } finally {
    tmMorph = null;
    showTreemapStyle();
  }
}
$('#tm-2d').addEventListener('click', () => treemapTo(false));
$('#tm-3d').addEventListener('click', () => treemapTo(true));
$('#city-top').addEventListener('click', () => city && city.top());

// ---------- scatter ----------
// The folder's subfolders and files as bubbles: across, how long since half their bytes were last
// used (old on the right); up, how many files (or how big they are on average); size, disk space.
// Big bubbles far right are the cleanup candidates.
const scCanvas = $('#scatter');
const scTip = $('#sc-tip');
const scMsg = $('#sc-msg');
const scY = $('#sc-y');
const HOUR = 3600, DAY = 86400, YEAR = 365 * DAY;
let scData = null; // { data, rel }
let scDots = []; // laid out, for hit testing
let scHover = null;
scY.value = loadView().scY === 'avg' ? 'avg' : 'files';

/** "3 hours", "5 days", "4 months", "2.5 years". */
function fmtAge(s) {
  if (s < HOUR) return 'under an hour';
  if (s < DAY) return `${Math.round(s / HOUR)} hours`;
  if (s < 14 * DAY) return `${Math.round(s / DAY)} days`;
  if (s < 60 * DAY) return `${Math.round(s / (7 * DAY))} weeks`;
  if (s < 2 * YEAR) return `${Math.round(s / (30.4 * DAY))} months`;
  return `${+(s / YEAR).toFixed(1)} years`;
}

const scValue = (it) => (scY.value === 'avg' ? it.size / Math.max(1, it.files) : it.files);

function drawScatter() {
  const stage = scCanvas.parentElement;
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  if (W <= 0 || H <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  scCanvas.width = Math.round(W * dpr);
  scCanvas.height = Math.round(H * dpr);
  scCanvas.style.width = `${W}px`;
  scCanvas.style.height = `${H}px`;
  const ctx = scCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  scDots = [];
  const say = (t) => { scMsg.textContent = t; scMsg.hidden = !t; };
  if (!scData) return;
  const items = scData.data.items;
  if (!items.length) return say('Nothing in this folder takes up space.');
  say('');
  const dark = isDark();
  const L = 70, R = 24, T = 26, B = 36;
  const pw = W - L - R, ph = H - T - B;
  const avg = scY.value === 'avg';
  // Bubble centres stay this far inside the plot, so even the biggest bubble is drawn whole.
  const rMax = Math.max(12, Math.min(pw, ph) / 9);
  const pad = rMax + 4;

  // Log scales; ages under an hour count as an hour. The ranges always cover a day to five years.
  const ages = items.map((it) => Math.max(HOUR, it.age));
  const lx0 = Math.log(Math.min(DAY, ...ages) / 1.5), lx1 = Math.log(Math.max(5 * YEAR, ...ages) * 1.5);
  const ys = items.map((it) => Math.max(1, scValue(it)));
  const ly0 = Math.log(Math.min(...ys) / 2), ly1 = Math.log(Math.max(...ys) * 3);
  const x = (age) => L + pad + ((Math.log(Math.max(HOUR, age)) - lx0) / (lx1 - lx0)) * (pw - 2 * pad);
  const y = (v) => T + ph - pad - ((Math.log(Math.max(1, v)) - ly0) / (ly1 - ly0)) * (ph - 2 * pad);

  // Shade the "not used for over a year" side.
  const xOld = x(YEAR);
  ctx.fillStyle = dark ? 'rgba(227, 154, 76, .07)' : 'rgba(199, 115, 27, .06)';
  ctx.fillRect(xOld, T, L + pw - xOld, ph);
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = textColor(dark, true);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.fillText('Not used for over a year', L + pw, T - 6);

  // Grid and axes.
  ctx.strokeStyle = dark ? '#2c323c' : '#e3e6eb';
  ctx.lineWidth = 1;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  for (const [s, t] of [[HOUR, '1 hour'], [DAY, '1 day'], [7 * DAY, '1 week'], [30 * DAY, '1 month'], [91 * DAY, '3 months'],
    [YEAR, '1 year'], [2 * YEAR, '2 years'], [5 * YEAR, '5 years'], [10 * YEAR, '10 years'], [20 * YEAR, '20 years']]) {
    const px = x(s);
    if (px < L + 10 || px > L + pw - 10) continue;
    ctx.beginPath();
    ctx.moveTo(Math.round(px) + 0.5, T);
    ctx.lineTo(Math.round(px) + 0.5, T + ph);
    ctx.stroke();
    ctx.fillText(t, px, T + ph + 6);
  }
  ctx.fillText('Last used (half of the bytes) →', L + pw / 2, T + ph + 20);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const ticks = [];
  if (avg) {
    for (let u = 0; u <= UNITS.length; u++) for (const m of [1, 10, 100]) ticks.push([m * 1024 ** u, u ? `${m} ${UNITS[u - 1]}` : `${m} B`]);
  } else {
    for (const v of [1, 10, 100, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8]) ticks.push([v, v >= 1e6 ? `${v / 1e6}M` : v >= 1e3 ? `${v / 1e3}k` : String(v)]);
  }
  for (const [v, t] of ticks) {
    const py = y(v);
    if (py < T + 4 || py > T + ph - 4) continue;
    ctx.beginPath();
    ctx.moveTo(L, Math.round(py) + 0.5);
    ctx.lineTo(L + pw, Math.round(py) + 0.5);
    ctx.stroke();
    ctx.fillText(t, L - 8, py);
  }
  ctx.save();
  ctx.translate(14, T + ph / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillText(avg ? 'Average file size' : 'Files', 0, 0);
  ctx.restore();

  // Bubbles: area for disk space, the biggest drawn first so small ones stay visible on top.
  const maxSize = Math.max(...items.map((it) => it.size));
  items.forEach((it, i) => {
    scDots.push({ it, i, x: x(it.age), y: y(scValue(it)), r: Math.max(3, Math.sqrt(it.size / maxSize) * rMax) });
  });
  ctx.save();
  ctx.beginPath();
  ctx.rect(L, T, pw, ph);
  ctx.clip();
  for (const d of scDots) {
    const hue = (d.i * 137.508 + 210) % 360;
    ctx.beginPath();
    ctx.arc(d.x, d.y, d.r, 0, TAU);
    ctx.globalAlpha = 0.8;
    ctx.fillStyle = d.it.dir ? tileColor(hue, 0, dark, 'leaf') : `hsl(${hue} ${dark ? 22 : 30}% ${dark ? 40 : 66}%)`;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = d === scHover ? 2 : 1;
    ctx.strokeStyle = d === scHover ? textColor(dark) : (dark ? '#1c2027' : '#ffffff');
    ctx.stroke();
  }
  // Names for the biggest bubbles, where they don't run into each other.
  ctx.font = '12px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  const placed = [];
  for (const d of scDots.slice(0, 30)) {
    const name = fitText(ctx, d.it.name, 140, 3);
    if (!name) continue;
    const w = ctx.measureText(name).width;
    const inside = d.r * 2 >= w + 8;
    const bx = inside ? d.x - w / 2 : d.x + d.r + 4;
    const box = [bx - 2, d.y - 8, bx + w + 2, d.y + 8];
    if (box[2] > L + pw || placed.some((p) => box[0] < p[2] && box[2] > p[0] && box[1] < p[3] && box[3] > p[1])) continue;
    placed.push(box);
    ctx.textAlign = 'left';
    ctx.fillStyle = textColor(dark);
    ctx.fillText(name, bx, d.y);
  }
  ctx.restore();
  ctx.textAlign = 'start';
}

function renderScatterSummary() {
  const sum = $('#sc-sum');
  sum.textContent = '';
  if (!scData) return;
  const { data } = scData;
  if (data.old > 0 && data.size > 0) {
    sum.append(el('b', null, fmtSize(data.old)), ` (${pct(data.old, data.size).toFixed(0)}%) not used for over a year`);
  }
  if (data.more) sum.append(`${data.old > 0 ? ' · ' : ''}${fmtNum(data.more)} smaller items not shown`);
}

function scatterHit(e) {
  const r = scCanvas.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  // The smallest bubble under the pointer: it is the one drawn on top.
  let best = null;
  for (const d of scDots) if (Math.hypot(d.x - mx, d.y - my) <= d.r + 2 && (!best || d.r < best.r)) best = d;
  return best;
}

scCanvas.addEventListener('mousemove', (e) => {
  const d = scatterHit(e);
  if (d !== scHover) { scHover = d; drawScatter(); }
  scCanvas.style.cursor = d && d.it.dir ? 'pointer' : 'default';
  if (!d) { scTip.hidden = true; return; }
  const { it } = d;
  scTip.textContent = '';
  scTip.append(
    el('div', null, join(scData.rel, it.name) || rootName),
    el('div', null, `${fmtSize(it.size)} · ${pct(it.size, scData.data.size).toFixed(1)}% · ${it.dir ? fmtFiles(it.files) : 'file'}`),
    el('div', null, it.dir ? `Half the bytes last used over ${fmtAge(it.age)} ago` : `Last used ${fmtAge(it.age)} ago`),
  );
  if (it.dir) scTip.append(el('div', null, `Average file ${fmtSize(Math.round(it.size / Math.max(1, it.files)))}`));
  if (it.dir && it.old) scTip.append(el('div', null, `${fmtSize(it.old)} not used for over a year`));
  placeTip(scTip, e);
});
scCanvas.addEventListener('mouseleave', () => { scTip.hidden = true; if (scHover) { scHover = null; drawScatter(); } });
scCanvas.addEventListener('click', (e) => {
  const d = scatterHit(e);
  if (!d || !d.it.dir) return;
  scTip.hidden = true;
  select(join(scData.rel, d.it.name));
});
scCanvas.addEventListener('contextmenu', (e) => {
  const d = scatterHit(e);
  if (!d || !rootName) return;
  e.preventDefault();
  scTip.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(d.it.dir ? join(scData.rel, d.it.name) : scData.rel), d.it.other ? null : itemAt(join(scData.rel, d.it.name), d.it));
});
scY.addEventListener('change', () => { saveView({ scY: scY.value }); scHover = null; drawScatter(); });
new ResizeObserver(() => requestAnimationFrame(drawScatter)).observe(scCanvas.parentElement);

// ---------- history: shared ----------
// The server keeps a summary (the largest folders) of each finished scan. The Change column and
// the Changes tab compare the current results with one of them; the History tab charts them all.
let histInfo = null; // /api/history/scans
const sinceSel = $('#since');
const fmtDelta = (d) => `${d > 0 ? '+' : d < 0 ? '−' : '±'}${fmtSize(Math.abs(d))}`;
const deltaClass = (d) => (d > 0 ? 'grow' : d < 0 ? 'shrink' : 'muted');

/** Stored summaries from before the current results, newest first. */
/** The scan Changes compares from: the current results, or (during a scan or with no results) the
 *  newest saved scan. */
const histCurrent = () => {
  if (!histInfo) return null;
  if (liveData || loadedId == null) return histInfo.scans.length ? histInfo.scans[histInfo.scans.length - 1] : null;
  return histInfo.current;
};
const earlierScans = () => {
  const cur = histCurrent();
  return cur ? histInfo.scans.filter((t) => t < cur).reverse() : [];
};
/** The chosen summary's time, or '' for the latest earlier one. */
function sinceValue() {
  const v = String(loadView().since || '');
  return earlierScans().includes(Number(v)) ? v : '';
}
/** The summary compared with: the chosen one, or the latest earlier one; null if there is none. */
const sinceAt = () => Number(sinceValue()) || earlierScans()[0] || null;
const sinceQuery = () => (sinceAt() ? `&since=${sinceValue() || 'last'}` : '');

async function loadHistoryInfo() {
  try {
    histInfo = await api('/api/history/scans');
  } catch (e) {
    histInfo = null;
  }
  renderSinceSelect();
  renderRecordsBtn();
  if (!recPanel.hidden) loadRecords();
}

function renderSinceSelect() {
  const earlier = earlierScans();
  sinceSel.textContent = '';
  if (!earlier.length) {
    sinceSel.append(el('option', null, 'No earlier scans yet'));
    sinceSel.disabled = true;
  } else {
    sinceSel.disabled = false;
    earlier.forEach((at, i) => {
      const o = el('option', null, `${i ? '' : 'Previous scan · '}${fmtWhen(at)} · ${fmtSpan(serverNow() - at)} ago`);
      o.value = i ? String(at) : '';
      sinceSel.append(o);
    });
    sinceSel.value = sinceValue();
  }
  const on = earlier.length > 0 && !liveData;
  $('.tree-pane').classList.toggle('with-change', on);
  $('#change-head').title = on ? `Change since the scan of ${fmtDate(sinceAt())}` : '';
  if (records && !recPanel.hidden) renderRecords(); // its "compared in Changes" tag
}

sinceSel.addEventListener('change', async () => {
  saveView({ since: sinceSel.value });
  renderSinceSelect();
  // During a live scan the tree is live, with no Change column: just redraw the Changes tab.
  if (liveData || savedOnly()) { refreshDetail(); return; }
  // The tree's Change column is filled in as folders load: reload it where we are.
  const keep = selected;
  await loadTree();
  if (keep) await select(keep);
});

function changeCell(node) {
  const c = el('div', 'num c-change');
  if (node.new) {
    c.textContent = 'new';
    c.classList.add('new');
    c.title = 'Not in the compared scan: new, or grown from too small to be recorded';
  } else if (node.change != null && node.change !== 0) {
    c.textContent = fmtDelta(node.change);
    c.classList.add(deltaClass(node.change));
  }
  return c;
}

// ---------- changes ----------
/** The Changes tab for the folder `rel`: the current results compared with a saved scan, or with
 *  `of` ("latest"), the newest saved scan compared with an earlier one. */
async function renderChanges(rel, info, isCurrent, of = null) {
  const body = $('#changes-body');
  const say = (text) => body.replaceChildren(el('div', 'empty', text));
  if (!histInfo) await loadHistoryInfo();
  if (!isCurrent()) return;
  if (!histInfo) return say('History is not available.');
  if (!histInfo.folders && !earlierScans().length) {
    return say('Scan history is off. Turn it on under Scan history in Settings to see what changed between scans.');
  }
  const since = sinceValue();
  const data = await api(`/api/changes?path=${encodeURIComponent(rel)}${since ? `&since=${since}` : ''}${of ? `&of=${of}` : ''}`);
  if (!isCurrent()) return;
  const root = of ? histInfo.root : rootName;
  if (of && data.of == null) return say(`No saved scans of ${root} yet.`);
  if (data.since == null) {
    return say(of
      ? `Only one saved scan of ${root} so far: what changed shows here after the next one.`
      : `History starts with this scan. What changed will show here after the next scan of ${root}.`);
  }
  const c = data.changes;
  if (!c) {
    return say(`This folder was too small to be recorded in the scan of ${fmtDate(data.since)} (folders under ${fmtSize(data.cut)} were not kept). Its parent folders show what changed.`);
  }
  const frag = document.createDocumentFragment();
  const head = el('div', 'changes-head');
  head.append(
    el('span', `big ${deltaClass(c.delta)}`, fmtDelta(c.delta)),
    el('span', 'muted', of
      ? `from ${fmtDate(data.since)} to ${fmtDate(data.of)} · ${fmtSize(c.then)} then, ${fmtSize(c.now)} at the later scan`
      : `since ${fmtDate(data.since)} · ${fmtSize(c.then)} then, ${fmtSize(c.now)} now`),
  );
  const grew = c.rows.filter((r) => r.delta > 0).length;
  const shrank = c.rows.filter((r) => r.delta < 0).length;
  if (c.rows.length) head.append(el('span', 'muted', `· ${grew} grew, ${shrank} shrank or went`));
  frag.append(head);
  if (data.opts_changed) {
    frag.append(el('p', 'changes-note', 'The scan options (excluded folders, one file system) have changed since then, so part of the difference may come from that.'));
  }
  if (!c.rows.length) {
    frag.append(el('div', 'empty', `No folder changed by ${fmtSize(c.min_change)} or more.`));
  } else {
    const table = el('table', 'list changes');
    headRow(table, [['Folder'], ['', 'dbar-cell'], ['Change', 'num'], ['Now', 'num'], ['']]);
    const tbody = el('tbody');
    const max = Math.max(...c.rows.map((r) => Math.abs(r.delta)), Math.abs(c.other));
    const bar = (d) => {
      const b = el('div', 'dbar');
      const s = el('span', d > 0 ? 'up' : 'down');
      s.style.width = `${(Math.abs(d) / max) * 50}%`;
      b.append(s);
      return b;
    };
    const rowFor = (label, d, now, tag, target, note, markable = false) => {
      const tr = el('tr', target != null ? 'click' : null);
      const name = el('td', 'path');
      name.append(label);
      if (note) name.title = note;
      const tdBar = el('td', 'dbar-cell');
      tdBar.append(bar(d));
      const tdTag = el('td');
      if (tag) tdTag.append(el('span', `tag ${tag}`, tag));
      tr.append(name, tdBar, el('td', `num ${deltaClass(d)}`, fmtDelta(d)), el('td', 'num muted', now == null ? '' : fmtSize(now)), tdTag);
      if (target != null) tr.addEventListener('click', () => select(target));
      if (target != null) {
        tr.addEventListener('contextmenu', (e) => {
          if (!root) return;
          e.preventDefault();
          const path = target ? childPath(root, target) : root;
          openMenu(e.clientX, e.clientY, path, markable ? { path, dir: true, size: now || 0, files: 0 } : null);
        });
      }
      tbody.append(tr);
    };
    for (const r of c.rows) {
      const here = r.path || info.name || root;
      const label = el('span', r.rest ? 'rest' : null, r.rest ? `${here} — other contents` : here);
      const note = r.rest ? 'Files directly in this folder, and subfolders that changed too little to list'
        : r.kind === 'new' && data.cut ? `Not in the earlier scan: new, or grown from under ${fmtSize(data.cut)}`
          : r.kind === 'gone' && data.now_cut ? `Not in the later scan: removed, or shrunk to under ${fmtSize(data.now_cut)}` : '';
      const tag = r.kind === 'new' || r.kind === 'gone' ? r.kind : null;
      rowFor(label, r.delta, r.now, tag, r.kind === 'gone' ? null : join(rel, r.path), note, !r.rest);
    }
    if (Math.abs(c.other) >= 1024) {
      rowFor(el('span', 'muted', `Smaller changes (under ${fmtSize(c.min_change)} each)`), c.other, null, null, null);
    }
    table.append(tbody);
    frag.append(table);
  }
  if (data.cut) {
    frag.append(el('p', 'changes-note', `Folders under ${fmtSize(data.cut)} were not recorded in that scan, so changes inside them count toward the folder that holds them.`));
  }
  body.replaceChildren(frag);
}

// ---------- history chart ----------
// The folder's size over time, stacked by its largest subfolders, in the treemap's colours.
const hsCanvas = $('#hist');
const hsTip = $('#hist-tip');
const hsMsg = $('#hist-msg');
const rangeSel = $('#hist-range');
let hsData = null; // { series, rel, info }
let hsPlot = null; // laid-out points, for hover
let hsHover = null; // { i, band }
rangeSel.value = loadView().histRange ?? '90';

function histColors(n, dark) {
  const c = [];
  for (let i = 0; i < n; i++) c.push(tileColor((i * 137.508 + 210) % 360, 0, dark, 'leaf'));
  c.push(tileColor(0, 0, dark, 'other'));
  return c;
}

/** Points in the chosen range; bands per point: the series' sizes, then "other". */
function histPoints() {
  const { series } = hsData;
  const days = Number(rangeSel.value);
  const from = days ? serverNow() - days * 86400 : -Infinity;
  return series.points.filter((p) => p.at >= from).map((p) => {
    const parts = p.parts.map((x) => x || 0);
    const known = parts.reduce((a, b) => a + b, 0);
    return { ...p, bands: p.size == null ? null : [...parts, Math.max(0, p.size - known)] };
  });
}

/** A round step for about `n` axis ticks up to `max` bytes, and its unit. */
function byteTicks(max, n = 4) {
  let u = 0;
  while (u < UNITS.length && max >= 1024 ** (u + 1) * 1.5) u++;
  const unit = 1024 ** u;
  const raw = max / unit / n;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * mag * unit;
  return { step, label: (v) => (v === 0 ? '0' : `${+(v / unit).toFixed(2)} ${u ? UNITS[u - 1] : 'B'}`) };
}

function drawHistory() {
  const stage = hsCanvas.parentElement;
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  if (W <= 0 || H <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  hsCanvas.width = Math.round(W * dpr);
  hsCanvas.height = Math.round(H * dpr);
  hsCanvas.style.width = `${W}px`;
  hsCanvas.style.height = `${H}px`;
  const ctx = hsCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  hsPlot = null;
  hsTip.hidden = true;
  const say = (t) => { hsMsg.textContent = t; hsMsg.hidden = !t; };
  if (!hsData) return;
  const { series } = hsData;
  const pts = histPoints();
  const shown = pts.filter((p) => p.bands);
  if (!series.points.length) return say(histInfo && !histInfo.folders ? 'Scan history is off. Turn it on under Scan history in Settings.' : 'No history yet: it starts with the next finished scan.');
  if (!shown.length) return say(pts.length ? 'This folder was too small to be recorded in these scans.' : 'No scans in this period.');
  if (shown.length === 1) say('Only one scan so far in this period: growth shows after the next one.');
  else say('');

  const dark = isDark();
  const colors = histColors(series.names.length, dark);
  const L = 64, R = 18, T = 14, B = 30;
  const pw = W - L - R, ph = H - T - B;
  const t0 = shown[0].at, t1 = shown[shown.length - 1].at;
  const max = Math.max(...shown.map((p) => p.size)) * 1.08 || 1;
  const x = (t) => L + (t1 > t0 ? ((t - t0) / (t1 - t0)) * pw : pw / 2);
  const y = (v) => T + ph - (v / max) * ph;

  // Grid and axes.
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = textColor(dark, true);
  ctx.strokeStyle = dark ? '#2c323c' : '#e3e6eb';
  ctx.lineWidth = 1;
  const { step, label: tick } = byteTicks(max);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let v = 0; v <= max; v += step) {
    ctx.beginPath();
    ctx.moveTo(L, Math.round(y(v)) + 0.5);
    ctx.lineTo(L + pw, Math.round(y(v)) + 0.5);
    ctx.stroke();
    ctx.fillText(tick(v), L - 8, y(v));
  }
  const span = t1 - t0;
  const fmtAxis = (t) => new Date(t * 1000).toLocaleString(undefined, span > 300 * 86400
    ? { month: 'short', year: 'numeric' } : span > 2 * 86400 ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  ctx.textBaseline = 'top';
  const nx = span > 0 ? Math.max(2, Math.min(6, Math.floor(pw / 110))) : 1;
  for (let k = 0; k < nx; k++) {
    const t = span > 0 ? t0 + (span * k) / (nx - 1) : t0;
    ctx.textAlign = span > 0 ? (k === 0 ? 'left' : k === nx - 1 ? 'right' : 'center') : 'center';
    ctx.fillText(fmtAxis(t), x(t), T + ph + 8);
  }

  // Bands, bottom (largest subfolder) to top ("other"), in runs of points the folder was recorded in.
  const runs = [];
  let run = [];
  for (const p of pts) {
    if (p.bands) run.push(p); else if (run.length) { runs.push(run); run = []; }
  }
  if (run.length) runs.push(run);
  const nb = series.names.length + 1;
  const plot = [];
  for (const r of runs) {
    const cum = r.map((p) => { let a = 0; return [0, ...p.bands.map((b) => (a += b))]; });
    for (let b = 0; b < nb; b++) {
      ctx.beginPath();
      if (r.length === 1) {
        const px = x(r[0].at);
        ctx.rect(px - 3, y(cum[0][b + 1]), 6, y(cum[0][b]) - y(cum[0][b + 1]));
      } else {
        r.forEach((p, i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, x(p.at), y(cum[i][b + 1])));
        for (let i = r.length - 1; i >= 0; i--) ctx.lineTo(x(r[i].at), y(cum[i][b]));
        ctx.closePath();
      }
      ctx.fillStyle = colors[b];
      ctx.fill();
    }
    // The total as a line on top.
    ctx.beginPath();
    r.forEach((p, i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, x(p.at), y(p.size)));
    ctx.strokeStyle = textColor(dark);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    r.forEach((p, i) => plot.push({ p, x: x(p.at), cum: cum[i] }));
  }
  // Breaks where the scan options changed.
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = textColor(dark, true);
  ctx.lineWidth = 1;
  for (const p of shown.filter((q) => q.opts_changed)) {
    ctx.beginPath();
    ctx.moveTo(Math.round(x(p.at)) + 0.5, T);
    ctx.lineTo(Math.round(x(p.at)) + 0.5, T + ph);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  hsPlot = { plot, y, T, ph, colors };

  if (hsHover && plot[hsHover.i]) {
    const h = plot[hsHover.i];
    ctx.beginPath();
    ctx.moveTo(Math.round(h.x) + 0.5, T);
    ctx.lineTo(Math.round(h.x) + 0.5, T + ph);
    ctx.strokeStyle = textColor(dark);
    ctx.stroke();
    for (let b = 1; b <= nb; b++) {
      ctx.beginPath();
      ctx.arc(h.x, y(h.cum[b]), b === hsHover.band + 1 ? 4.5 : 3, 0, TAU);
      ctx.fillStyle = colors[b - 1];
      ctx.fill();
      ctx.strokeStyle = dark ? '#1c2027' : '#fff';
      ctx.stroke();
    }
  }
}

function renderHistSummary() {
  const sum = $('#hist-sum');
  sum.textContent = '';
  if (!hsData) return;
  const shown = histPoints().filter((p) => p.bands);
  if (shown.length < 2) return;
  const d = shown[shown.length - 1].size - shown[0].size;
  sum.append(el('span', deltaClass(d), fmtDelta(d)), ` since ${fmtDate(shown[0].at)} · ${shown.length} scans`);
}

function renderHistLegend() {
  const lg = $('#hist-legend');
  lg.textContent = '';
  if (!hsData || !hsData.series.points.length) return;
  const { series, rel } = hsData;
  const colors = histColors(series.names.length, isDark());
  const last = [...series.points].reverse().find((p) => p.size != null);
  const item = (name, color, size, target) => {
    const it = el('div', `item${target == null ? ' other' : ''}`);
    const sw = el('span', 'sw');
    sw.style.background = color;
    it.append(sw, el('span', null, name));
    if (size != null) it.append(el('span', 'muted', fmtSize(size)));
    if (target != null) {
      it.title = `Show ${name}`;
      it.addEventListener('click', () => select(target));
    }
    lg.append(it);
  };
  series.names.forEach((n, i) => item(n, colors[i], last && last.parts[i], join(rel, n)));
  if (last && (otherShown() || !series.names.length)) {
    const other = last.size - last.parts.reduce((a, b) => a + (b || 0), 0);
    item(series.names.length ? 'Everything else' : 'Total', colors[series.names.length], other, null);
  }
}

/** Whether the "everything else" band has anything in it, in the points shown. */
const otherShown = () => histPoints().some((p) => p.bands && p.bands[p.bands.length - 1] > 0);

function histHit(e) {
  if (!hsPlot || !hsPlot.plot.length) return null;
  const r = hsCanvas.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  let best = 0;
  hsPlot.plot.forEach((q, i) => { if (Math.abs(q.x - mx) < Math.abs(hsPlot.plot[best].x - mx)) best = i; });
  const h = hsPlot.plot[best];
  let band = -1;
  for (let b = 0; b < h.cum.length - 1; b++) {
    if (my <= hsPlot.y(h.cum[b]) && my >= hsPlot.y(h.cum[b + 1])) band = b;
  }
  return { i: best, band };
}

hsCanvas.addEventListener('mousemove', (e) => {
  const h = histHit(e);
  if (!h) return;
  if (!hsHover || h.i !== hsHover.i || h.band !== hsHover.band) { hsHover = h; drawHistory(); }
  const { p, cum } = hsPlot.plot[h.i];
  const names = [...hsData.series.names, hsData.series.names.length ? 'Everything else' : 'Total'];
  hsTip.textContent = '';
  hsTip.append(el('div', null, fmtDate(p.at)), el('div', null, `Total ${fmtSize(p.size)}`));
  for (let b = names.length - 1; b >= 0; b--) {
    const v = cum[b + 1] - cum[b];
    if (b === names.length - 1 && hsData.series.names.length && !otherShown()) continue;
    const line = el('div', null, `${names[b]}: ${hsData.series.names[b] != null && p.parts[b] == null ? `under ${fmtSize(p.cut)}` : fmtSize(v)}`);
    if (b === h.band) line.style.fontWeight = '600';
    hsTip.append(line);
  }
  if (p.opts_changed) hsTip.append(el('div', null, 'Scan options changed here'));
  placeTip(hsTip, e);
});
hsCanvas.addEventListener('mouseleave', () => { hsTip.hidden = true; if (hsHover) { hsHover = null; drawHistory(); } });
hsCanvas.addEventListener('click', (e) => {
  const h = histHit(e);
  if (!h || h.band < 0 || h.band >= hsData.series.names.length) return;
  hsTip.hidden = true;
  select(join(hsData.rel, hsData.series.names[h.band]));
});
rangeSel.addEventListener('change', () => {
  saveView({ histRange: rangeSel.value });
  hsHover = null;
  drawHistory();
  renderHistSummary();
});
new ResizeObserver(() => requestAnimationFrame(drawHistory)).observe(hsCanvas.parentElement);

/** Empty the Scatter, Changes and History tabs, with a message. */
function showHistoryMessage(text, { history = true } = {}) {
  scData = null;
  drawScatter();
  renderScatterSummary();
  scMsg.textContent = text;
  scMsg.hidden = !text;
  $('#changes-body').replaceChildren(el('div', 'empty', text));
  if (!history) return;
  hsData = null;
  drawHistory();
  hsMsg.textContent = text;
  hsMsg.hidden = !text;
  renderHistSummary();
  renderHistLegend();
}

// ---------- saved scans (above the History chart) ----------
const recPanel = $('#hist-records');
const recBtn = $('#hist-records-btn');
const recTable = $('#hist-records-table');
const recDel = $('#hist-records-del');
let records = null; // /api/history/records, oldest first
const recPicked = new Set(); // times of the ticked scans
let recToken = 0;

function setRecordsOpen(open) {
  recPanel.hidden = !open;
  recBtn.setAttribute('aria-expanded', String(open));
  saveView({ histRecords: open });
  if (open) loadRecords();
}
recBtn.addEventListener('click', () => setRecordsOpen(recPanel.hidden));
recPanel.hidden = !loadView().histRecords;
recBtn.setAttribute('aria-expanded', String(!recPanel.hidden));

function renderRecordsBtn() {
  const n = histInfo ? histInfo.scans.length : 0;
  recBtn.textContent = `Saved scans (${fmtNum(n)})`;
  recBtn.disabled = !histInfo || !histInfo.root;
}

async function loadRecords() {
  const token = ++recToken;
  $('#hist-records-err').textContent = '';
  try {
    const list = await api('/api/history/records');
    if (token !== recToken) return;
    records = list;
  } catch {
    if (token !== recToken) return;
    records = null;
  }
  const have = new Set((records || []).map((r) => r.at));
  for (const at of [...recPicked]) if (!have.has(at)) recPicked.delete(at);
  renderRecords();
}

/** Mark a saved scan on the History chart (null: none). */
function markRecord(at) {
  const i = at != null && hsPlot ? hsPlot.plot.findIndex((h) => h.p.at === at) : -1;
  const next = i >= 0 ? { i, band: -1 } : null;
  if ((hsHover && hsHover.i) !== (next && next.i)) {
    hsHover = next;
    drawHistory();
  }
}

/** Show the Changes tab compared with the saved scan at `at`. */
function compareWith(at) {
  sinceSel.value = at === earlierScans()[0] ? '' : String(at);
  sinceSel.dispatchEvent(new Event('change'));
  document.querySelector('.tabs button[data-tab="changes"]').click();
}

function renderRecords() {
  const title = $('#hist-records-title');
  recTable.textContent = '';
  const list = records ? [...records].reverse() : [];
  if (!histInfo || !histInfo.root || !records) {
    title.textContent = 'No saved scans to show.';
  } else {
    const bytes = list.reduce((t, r) => t + r.bytes, 0);
    const where = histInfo.dir ? `${fmtSize(bytes)} on disk` : 'kept in memory until the server restarts';
    title.textContent = `${fmtNum(list.length)} saved ${list.length === 1 ? 'scan' : 'scans'} of ${histInfo.root} · ${where}`;
  }
  recDel.disabled = recPicked.size === 0;
  recDel.textContent = recPicked.size ? `Delete selected (${fmtNum(recPicked.size)})` : 'Delete selected';
  if (!list.length) return;

  const all = el('input');
  all.type = 'checkbox';
  all.setAttribute('aria-label', 'Select all');
  all.checked = recPicked.size === list.length;
  all.indeterminate = recPicked.size > 0 && !all.checked;
  all.addEventListener('change', () => {
    recPicked.clear();
    if (all.checked) for (const r of list) recPicked.add(r.at);
    renderRecords();
  });
  const head = el('tr');
  const pickTh = el('th', 'pick');
  pickTh.append(all);
  head.append(pickTh);
  for (const [label, cls] of [['Scanned'], ['Size', 'num'], ['Files', 'num'], ['Folders', 'num'], ['On disk', 'num'], ['']]) head.append(el('th', cls, label));
  const thead = el('thead');
  thead.append(head);
  recTable.append(thead);

  const tbody = el('tbody');
  const compared = sinceAt();
  list.forEach((r, k) => {
    const older = list[k + 1];
    const tr = el('tr', 'click');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = recPicked.has(r.at);
    box.setAttribute('aria-label', `Select the scan of ${fmtWhen(r.at)}`);
    box.addEventListener('change', () => {
      if (box.checked) recPicked.add(r.at); else recPicked.delete(r.at);
      renderRecords();
    });
    const pick = el('td', 'pick');
    pick.append(box);
    const when = el('td', 'when');
    // The date, and under it how long ago and what this scan is used for.
    const sub = el('div', 'sub muted', `${fmtSpan(serverNow() - r.at)} ago`);
    if (r.at === histInfo.current) sub.append(el('span', 'tag', 'on screen'));
    if (r.at === compared) sub.append(el('span', 'tag', 'compared in Changes'));
    if (older && older.opts !== r.opts) {
      const t = el('span', 'tag warn', 'scan options changed');
      t.title = `${older.opts}\n→ ${r.opts}`;
      sub.append(t);
    }
    when.append(el('div', null, fmtWhen(r.at)), sub);
    const kept = el('td', 'num muted', fmtNum(r.folders));
    kept.title = `Folders kept: ${r.cut ? `every folder of ${fmtSize(r.cut)} or more` : 'every folder'}`;
    const act = el('td', 'num');
    if (histCurrent() && r.at < histCurrent()) {
      const b = el('button', 'link', 'Compare');
      b.type = 'button';
      b.title = 'Show what changed since this scan';
      b.addEventListener('click', () => compareWith(r.at));
      act.append(b);
    }
    tr.append(pick, when, el('td', 'num', fmtSize(r.size)), el('td', 'num muted', fmtNum(r.files)), kept,
      el('td', 'num muted', histInfo.dir ? fmtSize(r.bytes) : '—'), act);
    // Clicking a row ticks it; hovering marks the scan on the chart.
    tr.addEventListener('click', (e) => {
      if (e.target.closest('input, button')) return;
      box.checked = !box.checked;
      box.dispatchEvent(new Event('change'));
    });
    tr.addEventListener('mouseenter', () => markRecord(r.at));
    tr.addEventListener('mouseleave', () => markRecord(null));
    tbody.append(tr);
  });
  recTable.append(tbody);
}

recDel.addEventListener('click', async () => {
  const ats = [...recPicked];
  if (!ats.length || !histInfo) return;
  const n = ats.length;
  if (!confirm(`Delete ${fmtNum(n)} saved ${n === 1 ? 'scan' : 'scans'} of ${histInfo.root}? This can't be undone.`)) return;
  $('#hist-records-err').textContent = '';
  try {
    histInfo = await api('/api/history/records', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ats }),
    });
    recPicked.clear();
    renderSinceSelect();
    renderRecordsBtn();
    renderHistInfo();
    await loadRecords();
    refreshDetail();
  } catch (e) {
    $('#hist-records-err').textContent = e.message;
  }
});

// ---------- history settings (a section of the Settings dialog) ----------
function renderHistInfo() {
  const info = $('#hist-info');
  info.textContent = '';
  if (!histInfo) return;
  const n = histInfo.scans.length;
  if (histInfo.root) {
    info.append(el('div', null, `${fmtNum(n)} ${n === 1 ? 'scan' : 'scans'} of ${histInfo.root} kept${histInfo.dir ? `, ${fmtSize(histInfo.bytes)}` : ''}`));
  }
  info.append(el('div', null, histInfo.dir ? `Saved in ${histInfo.dir}` : 'Kept in memory until the server restarts (there is no settings folder)'));
}

// ---------- strata ----------
// Folders as hills (width = size), file age as layers: recently used at the surface, data
// untouched for years in the deep, dark layers. An ordinal one-hue ramp, validated for both modes.
const LAYER_NAMES = ['< 1 month', '1–3 months', '3–6 months', '6–12 months', '1–2 years', '2–3 years', '3–5 years', '5+ years'];
const ERODE_NAMES = ['off', '1 month', '3 months', '6 months', '1 year', '2 years', '3 years', '5 years'];
const RAMP_LIGHT = ['#e0a640', '#cf8f2c', '#bb7a22', '#a5661c', '#8d5417', '#744413', '#5c3610', '#46290c'];
const RAMP_DARK = ['#fde9c6', '#f6d293', '#ebba69', '#dca048', '#c98830', '#b07225', '#97601f', '#7e501a'];
const NL = LAYER_NAMES.length;
const stCanvas = $('#strata');
const stMsg = $('#strata-msg');
const core = $('#core');
const erodeInput = $('#erode');
let stData = null; // { data, rel }
let stCols = []; // laid-out columns, for hit testing
let stMouse = null;
const recentInput = $('#hide-recent');
// Hidden layers: old ones from erodeK on (0 = none), recent ones below recentK (0 = none).
let erodeK = Math.min(NL - 1, Math.max(0, Number(loadView().erode) || 0));
let recentK = Math.min(NL - 1, Math.max(0, Number(loadView().hideRecent) || 0));
if (erodeK && recentK >= erodeK) recentK = 0;
erodeInput.value = erodeK;
recentInput.value = recentK;
const isHidden = (i) => (erodeK && i >= erodeK) || i < recentK;
const anyHidden = () => erodeK > 0 || recentK > 0;

const ramp = () => (isDark() ? RAMP_DARK : RAMP_LIGHT);
const sum = (a) => a.reduce((t, x) => t + x, 0);
/** Largest in the middle, smaller ones alternating outwards: reads as a ridge. */
function centerOut(arr) {
  const out = [];
  arr.forEach((x, i) => (i % 2 ? out.unshift(x) : out.push(x)));
  return out;
}

function showStrata(data, rel, message) {
  stData = data ? { data, rel } : null;
  stMsg.hidden = !!data || !message;
  stMsg.textContent = message || '';
  core.hidden = true;
  renderStrataLegend();
  drawStrata();
}

function renderErodeOut() {
  $('#erode-label').textContent = ERODE_NAMES[erodeK];
  $('#recent-label').textContent = ERODE_NAMES[recentK];
  const out = $('#erode-out');
  out.textContent = '';
  if (!stData) return;
  const L = stData.data.layers;
  const total = sum(L.bytes);
  if (!anyHidden()) {
    out.append('Slide to hide old or recent files and see how much space they take');
    return;
  }
  let gone = 0, goneFiles = 0, shownFiles = 0;
  for (let i = 0; i < NL; i++) {
    if (isHidden(i)) { gone += L.bytes[i]; goneFiles += L.files[i]; } else shownFiles += L.files[i];
  }
  const shown = total - gone;
  // What is still showing, in words.
  const window = erodeK && recentK ? `last used between ${ERODE_NAMES[recentK]} and ${ERODE_NAMES[erodeK]} ago`
    : erodeK ? `used in the last ${ERODE_NAMES[erodeK]}` : `not used in ${ERODE_NAMES[recentK]}`;
  out.append('Hidden ', el('b', null, fmtSize(gone)), ` (${pct(gone, total).toFixed(1)}%, ${fmtFiles(goneFiles)}) · showing `,
    el('b', null, fmtSize(shown)), ` (${pct(shown, total).toFixed(1)}%, ${fmtFiles(shownFiles)}) ${window}`);
}

function renderStrataLegend() {
  const t = $('#strata-legend');
  t.textContent = '';
  renderErodeOut();
  if (!stData) return;
  const L = stData.data.layers;
  const total = sum(L.bytes);
  t.append(el('caption', null, 'Last used (access or change time) — layer sizes for this folder'));
  const rows = [el('tr'), el('tr'), el('tr')];
  const colors = ramp();
  for (let i = 0; i < NL; i++) {
    const gone = isHidden(i);
    const name = el('td');
    const sw = el('span', 'swatch');
    sw.style.background = colors[i];
    name.append(sw, ` ${LAYER_NAMES[i]}`);
    rows[0].append(name);
    rows[1].append(el('td', 'num', fmtSize(L.bytes[i])));
    rows[2].append(el('td', 'num', `${pct(L.bytes[i], total).toFixed(1)}%`));
    for (const r of rows) r.lastChild.classList.toggle('gone', !!gone);
  }
  const tb = el('tbody');
  tb.append(...rows);
  t.append(tb);
}

/** Columns grouped into hills, with x positions; heights come in drawStrata. */
function strataLayout(W) {
  const { data, rel } = stData;
  const groups = centerOut(data.hills.filter((h) => h.size > 0)).map((h) => {
    const hrel = join(rel, h.name);
    let cols;
    if (!h.dir) {
      cols = [{ name: h.name, rel: hrel, size: h.size, layers: h.layers, file: true }];
    } else {
      cols = centerOut(h.parts.filter((p) => p.size > 0)).map((p) => ({ name: `${h.name}/${p.name}`, rel: join(hrel, p.name), size: p.size, layers: p.layers }));
      if (h.rest.size > 0) cols.push({ name: `${h.name} (other)`, rel: hrel, size: h.rest.size, layers: h.rest.layers, rest: true });
    }
    return { name: h.name, rel: hrel, size: h.size, cols };
  });
  if (data.loose.size > 0) groups.unshift({ name: 'files here', rel, size: data.loose.size, cols: [{ name: data.loose.name, rel, size: data.loose.size, layers: data.loose.layers, group: true }] });
  if (data.more.size > 0) groups.push({ name: data.more.name, rel, size: data.more.size, cols: [{ name: data.more.name, rel, size: data.more.size, layers: data.more.layers, group: true }] });
  const total = sum(groups.map((g) => g.size));
  const gap = 2;
  const scale = total > 0 ? Math.max(0, W - gap * (groups.length - 1)) / total : 0;
  let x = 0;
  for (const g of groups) {
    g.x0 = x;
    for (const c of g.cols) {
      c.x0 = x;
      x += c.size * scale;
      c.x1 = x;
    }
    g.x1 = x;
    x += gap;
  }
  return groups;
}

/**
 * Each column's height (taller for bigger folders) and its layer boundaries `bounds`, from the
 * surface (0) down to the ground (NL), with the hidden layers taken out so the hill sinks.
 */
function columnHeights(groups, plotH, minH) {
  const maxCol = Math.max(1, ...groups.flatMap((g) => g.cols.map((c) => c.size)));
  for (const g of groups) {
    for (const c of g.cols) {
      // Height grows with size too (sqrt, so small folders stay visible as low mounds, not needles).
      c.h = Math.max(minH, plotH * Math.sqrt(c.size / maxCol));
      // Layer boundaries from the bottom (oldest) up; each layer's share of the column is its share of the bytes.
      let y = 0;
      c.bounds = new Array(NL + 1).fill(0);
      for (let i = NL - 1; i >= 0; i--) {
        const t = isHidden(i) || !c.size ? 0 : (c.layers.bytes[i] / c.size) * c.h;
        c.bounds[i + 1] = y; // bottom of layer i
        y += t;
      }
      c.bounds[0] = y; // surface
    }
  }
}

/** The points [x, height] the outline of layer boundary `k` of hill `g` goes through; `edge`: its shoulders' widest. */
function hillPoints(g, k, edge) {
  const pts = [[g.x0, 0]];
  g.cols.forEach((c, i) => {
    const cw = c.x1 - c.x0;
    if (i === 0) pts.push([c.x0 + Math.min(cw * 0.3, edge), c.bounds[k]]);
    pts.push([(c.x0 + c.x1) / 2, c.bounds[k]]);
    if (i === g.cols.length - 1) pts.push([c.x1 - Math.min(cw * 0.3, edge), c.bounds[k]]);
  });
  pts.push([g.x1, 0]);
  return pts;
}

/** The smooth line `smoothLine` draws through `pts`, as a polyline. */
function smoothPoints(pts, steps = 8) {
  const out = [pts[0]];
  let cur = pts[0];
  for (let i = 1; i < pts.length - 1; i++) {
    const c = pts[i];
    const end = [(c[0] + pts[i + 1][0]) / 2, (c[1] + pts[i + 1][1]) / 2];
    for (let s = 1; s <= steps; s++) {
      const t = s / steps, u = 1 - t;
      out.push([u * u * cur[0] + 2 * u * t * c[0] + t * t * end[0], u * u * cur[1] + 2 * u * t * c[1] + t * t * end[1]]);
    }
    cur = end;
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/** The height of polyline `line` (x rising) at `x`. */
function heightAt(line, x) {
  let lo = 0, hi = line.length - 1;
  if (x <= line[0][0]) return line[0][1];
  if (x >= line[hi][0]) return line[hi][1];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (line[m][0] <= x) lo = m; else hi = m; }
  const [x0, y0] = line[lo], [x1, y1] = line[hi];
  return x1 > x0 ? y0 + ((y1 - y0) * (x - x0)) / (x1 - x0) : Math.max(y0, y1);
}

/** A closed smooth hill outline through `pts` (x, y) — quadratic curves through midpoints. */
function smoothLine(ctx, pts) {
  ctx.lineTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
  }
  ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
}

function drawStrata() {
  showStrataStyle();
  if (st3d) { stCols = []; drawStrata3d(); return; }
  const stage = stCanvas.parentElement;
  const W = stage.clientWidth - 16;
  const H = stage.clientHeight;
  if (W <= 0 || H <= 0 || $('#tab-strata').hidden) return;
  const dpr = window.devicePixelRatio || 1;
  stCanvas.width = Math.round(W * dpr);
  stCanvas.height = Math.round(H * dpr);
  stCanvas.style.width = `${W}px`;
  stCanvas.style.height = `${H}px`;
  const ctx = stCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  stCols = [];
  if (!stData) return;
  const dark = isDark();
  const colors = ramp();
  const ink = dark ? '#e3e6eb' : '#1c2026';
  const muted = dark ? '#8b93a1' : '#6b7380';
  const top = 34, base = H - 18, plotH = Math.max(20, base - top);
  const groups = strataLayout(W);
  columnHeights(groups, plotH, 3);
  for (const g of groups) stCols.push(...g.cols);

  // Each hill: layers as smooth bands, tapering to the ground at the hill's edges.
  for (const g of groups) {
    const w = g.x1 - g.x0;
    if (w < 0.5) continue;
    const pointsFor = (k) => hillPoints(g, k, 10).map(([x, h]) => [x, base - h]);
    for (let i = NL - 1; i >= 0; i--) {
      if (isHidden(i)) continue;
      const upper = pointsFor(i); // top of layer i
      const lower = pointsFor(i + 1).reverse();
      ctx.beginPath();
      ctx.moveTo(upper[0][0], upper[0][1]);
      smoothLine(ctx, upper);
      smoothLine(ctx, lower);
      ctx.closePath();
      ctx.fillStyle = colors[i];
      ctx.fill();
    }
    // The original surface, dashed, while eroding.
    if (anyHidden()) {
      const ghost = g.cols.map((c) => {
        let y = 0;
        for (let i = 0; i < NL; i++) y += c.size ? (c.layers.bytes[i] / c.size) * c.h : 0;
        return y;
      });
      const pts = [[g.x0, base]];
      g.cols.forEach((c, i) => pts.push([(c.x0 + c.x1) / 2, base - ghost[i]]));
      pts.push([g.x1, base]);
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      smoothLine(ctx, pts);
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // Ground line.
  ctx.fillStyle = muted;
  ctx.fillRect(0, base, W, 1);

  // Hill names over the peaks, where they fit.
  ctx.textBaseline = 'bottom';
  ctx.textAlign = 'center';
  ctx.font = '600 12px system-ui, sans-serif';
  for (const g of groups) {
    const w = g.x1 - g.x0;
    const peak = Math.max(...g.cols.map((c) => (anyHidden() ? c.h : c.bounds[0])));
    const text = w > 90 ? `${g.name} · ${fmtSize(g.size)}` : g.name;
    if (ctx.measureText(text).width + 6 > w) continue;
    ctx.fillStyle = ink;
    ctx.fillText(text, (g.x0 + g.x1) / 2, base - peak - 4);
  }
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = muted;
  ctx.fillText('↑ surface: used recently', 2, 2);
  ctx.textBaseline = 'bottom';
  ctx.fillText('width = size · deeper, darker layers = unused for longer', 2, H - 1);

  // Drill line and core sample under the pointer.
  if (stMouse) drawCore(ctx, base);
}

/** A Strata column's file or folder, for the menu's Mark; none for the groups and a hill's other contents. */
function strataItem(c) {
  if (c.group || c.rest) return null;
  return itemAt(c.rel, { dir: !c.file, size: c.size, files: sum(c.layers.files) });
}

function colAt(x) {
  return stCols.find((c) => x >= c.x0 && x < c.x1) || null;
}

function drawCore(ctx, base) {
  const c = colAt(stMouse.x);
  if (!c) { core.hidden = true; return; }
  const dark = isDark();
  ctx.strokeStyle = dark ? '#ffffff' : '#111111';
  ctx.lineWidth = 1.5;
  const x = Math.round(stMouse.x) + 0.5;
  ctx.beginPath();
  ctx.moveTo(x, base - c.bounds[0] - 6);
  ctx.lineTo(x, base);
  ctx.stroke();
  // Which layer the drill tip is in.
  const depth = base - stMouse.y;
  let hit = -1;
  for (let i = 0; i < NL; i++) if (depth <= c.bounds[i] && depth > c.bounds[i + 1]) hit = i;
  fillCore(c, hit);
  placeCore(stMouse.x, stMouse.y);
}

/** The core sample of column `c`, layer `hit` (-1 for none) picked out, in the box beside the pointer. */
function fillCore(c, hit) {
  core.textContent = '';
  const other = c.name.endsWith('(other)') ? ' — its files and smaller folders' : '';
  core.append(el('div', 'core-title', c.group ? c.name : absPath(c.rel) + other));
  core.append(el('div', 'core-sub', `${fmtSize(c.size)} · core sample`));
  const table = el('table');
  const colors = ramp();
  for (let i = 0; i < NL; i++) {
    if (!c.layers.bytes[i]) continue;
    const tr = el('tr');
    if (i === hit) tr.classList.add('hit');
    if (isHidden(i)) tr.classList.add('gone');
    const sw = el('span', 'swatch');
    sw.style.background = colors[i];
    const name = el('td');
    name.append(sw, ` ${LAYER_NAMES[i]}`);
    tr.append(name, el('td', 'num', fmtSize(c.layers.bytes[i])), el('td', 'num', `${pct(c.layers.bytes[i], c.size).toFixed(0)}%`), el('td', 'num', fmtFiles(c.layers.files[i])));
    table.append(tr);
  }
  core.append(table);
  if (!c.group && !c.file) core.append(el('div', 'hint', 'Click to dig into this folder'));
  core.hidden = false;
}

/** Put the core sample beside the pointer at `x`, `y` (from the stage's top left). */
function placeCore(x, y) {
  const stage = stCanvas.parentElement.getBoundingClientRect();
  let left = x + 22;
  if (left + core.offsetWidth > stage.width - 4) left = x - core.offsetWidth - 14;
  core.style.left = `${Math.max(4, left)}px`;
  core.style.top = `${Math.max(4, Math.min(y - 20, stage.height - core.offsetHeight - 4))}px`;
}

stCanvas.addEventListener('mousemove', (e) => {
  const r = stCanvas.getBoundingClientRect();
  stMouse = { x: e.clientX - r.left, y: e.clientY - r.top };
  drawStrata();
});
stCanvas.addEventListener('mouseleave', () => { stMouse = null; core.hidden = true; drawStrata(); });
stCanvas.addEventListener('click', (e) => {
  const r = stCanvas.getBoundingClientRect();
  const c = colAt(e.clientX - r.left);
  if (!c || c.group || c.file || c.rel === (liveData ? (isLiveTab() ? liveFocus : prevFocus) : selected)) return;
  stMouse = null;
  core.hidden = true;
  select(c.rel);
});
stCanvas.addEventListener('contextmenu', (e) => {
  const r = stCanvas.getBoundingClientRect();
  const c = colAt(e.clientX - r.left);
  if (!c || !rootName) return;
  e.preventDefault();
  core.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(c.file ? parentOf(c.rel) : c.rel), strataItem(c));
});
// The two sliders can't cross: something always stays visible.
function onHideChange(which) {
  erodeK = Number(erodeInput.value);
  recentK = Number(recentInput.value);
  if (erodeK && recentK >= erodeK) {
    if (which === 'old') recentK = erodeK - 1;
    else erodeK = recentK + 1 < NL ? recentK + 1 : 0;
    erodeInput.value = erodeK;
    recentInput.value = recentK;
  }
  saveView({ erode: erodeK, hideRecent: recentK });
  renderStrataLegend();
  drawStrata();
}
erodeInput.addEventListener('input', () => onHideChange('old'));
recentInput.addEventListener('input', () => onHideChange('recent'));
new ResizeObserver(() => requestAnimationFrame(drawStrata)).observe(stCanvas.parentElement);

// ---------- strata in 3D ----------
// The 2D hills as a landscape, cut open at the front like a geologist's block diagram: each hill a
// mound, highest at the cut and falling away to the back, its age layers showing on the cut face
// and the youngest layer left on top. Seen from the front, the cut face is the 2D chart: the
// switch turns the camera between the two.
const st3Host = $('#strata3d');
let st3d = loadView().strata3d === true;
let stMorph = null; // as tmMorph, for the strata
let strata3d = null; // from city.js, once loaded
let strata3dLoad = null;
let st3Flying = false;
const ST3 = { zSteps: 14, xStep: 0.4, ground: 0.6 };

/** '#rrggbb' as [hue 0–360, saturation 0–1, lightness 0–1], as city.js takes colours. */
function hexHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, d / (1 - Math.abs(2 * l - 1)), l];
}

function loadStrata3d() {
  if (!strata3dLoad) {
    strata3dLoad = import('/city.js')
      .then((m) => (strata3d = m.createCity(st3Host, { onHover: strata3Hover, onPick: strata3Pick, onMenu: strata3Menu })))
      .catch((e) => {
        console.error(e);
        strata3dLoad = null;
        st3d = false; // back to the flat chart, which always works
        stMorph = null;
        st3Host.style.opacity = '';
        drawStrata();
        return null;
      });
  }
  return strata3dLoad;
}

/** How the 2D chart lies on the stage: pixels per unit, and the 3D ground point at the stage's middle. */
function strataScale() {
  const stage = st3Host.parentElement;
  const W = Math.max(1, stage.clientWidth - 16), H = Math.max(1, stage.clientHeight);
  const base = H - 18, plotH = Math.max(20, base - 34);
  const scale = W / 100; // the 2D chart's width is 100 units
  return { scale, plotH: plotH / scale, W, at: [(stage.clientWidth / 2 - 8) / scale, (base - H / 2) / scale, 0] };
}

/**
 * Shapes for city.js: for each column and layer, its band on the cut face, and for each column
 * the top of its youngest layer, sloping away to the back. The cut is at the ground's front edge.
 */
function strata3Layout() {
  const dark = isDark();
  const colors = ramp().map(hexHsl);
  const sc = strataScale();
  const groups = strataLayout(sc.W).map((g) => {
    g.x0 /= sc.scale; g.x1 /= sc.scale;
    for (const c of g.cols) { c.x0 /= sc.scale; c.x1 /= sc.scale; }
    return g;
  });
  columnHeights(groups, sc.plotH, 0.5);
  // Each hill reaches back about as far as it is wide, so it looks round.
  const depthOf = (g) => Math.min(60, Math.max(2, (g.x1 - g.x0) * 0.6));
  const D = Math.max(10, ...groups.map(depthOf)) + 4;
  const front = 50 + D / 2; // the cut, and the ground's front edge
  sc.at[2] = front;
  const items = [{ x: 0, z: front - D, w: 100, d: D, y: -ST3.ground, h: ST3.ground, hsl: cityColor(210, 0, dark, 'platform'), base: true }];
  const fall = (t) => Math.cos((t * Math.PI) / 2); // how high, going back from the cut (1) to the far end (0)
  for (const g of groups) {
    if (g.x1 - g.x0 < 0.05) continue;
    const depth = depthOf(g);
    const lines = [];
    for (let k = 0; k <= NL; k++) lines.push(smoothPoints(hillPoints(g, k, 1.8)));
    let top = null; // the hilltop: { it (the item under the name), top (its height), x }
    for (const c of g.cols) {
      const n = Math.min(60, Math.max(2, Math.ceil((c.x1 - c.x0) / ST3.xStep)));
      const xs = [];
      for (let j = 0; j <= n; j++) xs.push(c.x0 + ((c.x1 - c.x0) * j) / n);
      const hs = xs.map((x) => lines.map((line) => heightAt(line, x))); // [sample][boundary]
      const peak = Math.max(...hs.map((h) => h[0]));
      if (peak < 0.01) continue; // all of it hidden
      const mid = (c.x0 + c.x1) / 2;
      const make = (layer) => ({
        tris: [], y: 0, h: peak, hsl: colors[layer].slice(), col: c, layer,
        bound: { x: c.x0, z: front - depth, w: c.x1 - c.x0, d: depth, y: 0, h: peak },
        peak: [mid, c.bounds[layer], front], across: [[[c.x0, c.bounds[layer], front], [c.x1, c.bounds[layer], front]]],
      });
      // The bands on the cut face.
      const byLayer = new Map();
      for (let k = 0; k < NL; k++) {
        if (isHidden(k)) continue;
        const it = make(k);
        for (let j = 0; j < n; j++) {
          const a0 = hs[j][k + 1], a1 = hs[j + 1][k + 1], b0 = hs[j][k], b1 = hs[j + 1][k];
          if (b0 - a0 < 1e-3 && b1 - a1 < 1e-3) continue;
          it.tris.push(xs[j], a0, front, xs[j + 1], a1, front, xs[j + 1], b1, front);
          it.tris.push(xs[j], a0, front, xs[j + 1], b1, front, xs[j], b0, front);
        }
        if (it.tris.length) byLayer.set(k, it);
      }
      // The top, in the colour of the youngest layer still there, falling away to the back.
      let youngest = -1;
      for (let k = 0; k < NL && youngest < 0; k++) if (!isHidden(k) && c.layers.bytes[k] && c.bounds[k] - c.bounds[k + 1] > 1e-3) youngest = k;
      if (youngest < 0) continue;
      const it = byLayer.get(youngest) || make(youngest);
      byLayer.set(youngest, it);
      const zs = [];
      for (let m = 0; m <= ST3.zSteps; m++) zs.push([front - (depth * m) / ST3.zSteps, fall(m / ST3.zSteps)]);
      for (let j = 0; j < n; j++) {
        for (let m = 0; m < ST3.zSteps; m++) {
          const [z0, f0] = zs[m], [z1, f1] = zs[m + 1];
          const h0 = hs[j][0], h1 = hs[j + 1][0];
          it.tris.push(xs[j], h0 * f0, z0, xs[j + 1], h1 * f0, z0, xs[j + 1], h1 * f1, z1);
          it.tris.push(xs[j], h0 * f0, z0, xs[j + 1], h1 * f1, z1, xs[j], h0 * f1, z1);
        }
      }
      items.push(...byLayer.values());
      if (!top || peak > top.top) top = { it, top: peak, x: xs[hs.findIndex((h) => h[0] === peak)] };
    }
    if (top) { // the name over the hilltop
      Object.assign(top.it, { label: g.name, prio: g.size, peak: [top.x, top.top, front], across: [[[g.x0, 0, front], [g.x1, 0, front]]] });
    }
  }
  strata3Side = { at: sc.at, scale: sc.scale };
  return items;
}
let strata3Side = null; // the side view that matches the 2D chart, from the last layout

async function drawStrata3d() {
  if (activeTab !== 'strata' || !st3d) return; // Three.js is only loaded for the 3D view
  core.hidden = true; // what it shows may have changed; hovering again brings it back
  const want = stData;
  const view = strata3d || (await loadStrata3d());
  if (!view) { stMorph = endRise(stMorph, st3Host, stCanvas); return; }
  if (want !== stData || activeTab !== 'strata' || !st3d) return;
  if (!stData) {
    view.show([], null);
    stMorph = endRise(stMorph, st3Host, stCanvas);
    return;
  }
  view.show(strata3Layout(), `${rootName}|${stData.rel}`);
  if (stMorph === 'rise') {
    stMorph = 'busy';
    standUp(view).finally(() => { stMorph = null; });
  }
}

/** From the 2D chart to the 3D view: seen from the side like the 2D chart, it fades in over it, then the camera rises. */
async function standUp(view) {
  view.side(strata3Side);
  await crossfade(st3Host, stCanvas, true);
  await view.rise();
}

function strata3Hover(b, e) {
  if (!b || b.base || st3Flying || stMorph) { core.hidden = true; return; }
  fillCore(b.col, b.layer);
  const r = stCanvas.parentElement.getBoundingClientRect();
  placeCore(e.clientX - r.left, e.clientY - r.top);
}

/** Fly to a clicked folder's column, then dig into it. */
async function strata3Pick(b) {
  if (b.base || st3Flying || stMorph) return;
  const c = b.col;
  if (c.group || c.file || c.rel === (liveData ? (isLiveTab() ? liveFocus : prevFocus) : selected)) return;
  core.hidden = true;
  st3Flying = true;
  try { await strata3d.flyTo(b); } finally { st3Flying = false; }
  select(c.rel);
}

function strata3Menu(b, e) {
  if (b.base || !rootName) return;
  core.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(b.col.file ? parentOf(b.col.rel) : b.col.rel), strataItem(b.col));
}

/** Show the 2D or the 3D strata, as chosen. */
function showStrataStyle() {
  $('#st-2d').setAttribute('aria-pressed', !st3d);
  $('#st-3d').setAttribute('aria-pressed', st3d);
  $('#st3d-tools').hidden = !st3d;
  if (stMorph) return; // the morph shows and hides the charts
  stCanvas.hidden = st3d;
  st3Host.hidden = !st3d;
}

/** Switch the strata to 3D (`on`) or 2D, turning the camera from the side view to above or back. */
async function strataTo(on) {
  if (st3d === on || stMorph) return;
  stMouse = null;
  core.hidden = true;
  if (on) {
    st3d = true;
    saveView({ strata3d: st3d });
    // Show the 3D view, still see-through over the 2D chart, so it has a size to lay out in.
    if (!reduceMotion()) { stMorph = 'rise'; st3Host.style.opacity = '0'; st3Host.hidden = false; }
    drawStrata();
    return;
  }
  if (strata3d && !st3Host.hidden && !reduceMotion()) {
    stMorph = 'busy';
    await strata3d.toSide(strata3Side);
  }
  st3d = false;
  saveView({ strata3d: st3d });
  try {
    drawStrata();
    if (stMorph) await crossfade(st3Host, stCanvas, false);
  } finally {
    stMorph = null;
    showStrataStyle();
  }
}
$('#st-2d').addEventListener('click', () => strataTo(false));
$('#st-3d').addEventListener('click', () => strataTo(true));
$('#st-home').addEventListener('click', () => strata3d && strata3d.home());
$('#st-side').addEventListener('click', () => strata3d && strata3Side && strata3d.toSide(strata3Side));
$('#st-top').addEventListener('click', () => strata3d && strata3d.top());

// ---------- theme ----------
// Auto follows the system setting; Light and Dark override it. Remembered with the view.
const THEMES = {
  auto: { label: 'Auto', next: 'light', tip: 'Theme: Auto (follows your system). Click for Light' },
  light: { label: 'Light', next: 'dark', tip: 'Theme: Light. Click for Dark' },
  dark: { label: 'Dark', next: 'auto', tip: 'Theme: Dark. Click for Auto' },
};
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const themeBtn = $('#theme-btn');
let themePref = THEMES[loadView().theme] ? loadView().theme : 'auto';

function themeIcon(pref) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = (d, filled) => {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    p.setAttribute('fill', filled ? 'currentColor' : 'none');
    if (!filled) {
      p.setAttribute('stroke', 'currentColor');
      p.setAttribute('stroke-width', '1.5');
      p.setAttribute('stroke-linecap', 'round');
      p.setAttribute('stroke-linejoin', 'round');
    }
    svg.append(p);
  };
  if (pref === 'light') {
    path('M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6zM8 1.2v1.4M8 13.4v1.4M1.2 8h1.4M13.4 8h1.4M3.2 3.2l1 1M11.8 11.8l1 1M3.2 12.8l1-1M11.8 4.2l1-1');
  } else if (pref === 'dark') {
    path('M13.6 10.1A5.8 5.8 0 0 1 5.9 2.4a5.8 5.8 0 1 0 7.7 7.7z');
  } else {
    path('M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2z');
    path('M8 2a6 6 0 0 0 0 12z', true);
  }
  return svg;
}

function applyTheme() {
  const dark = themePref === 'dark' || (themePref === 'auto' && systemDark.matches);
  const changed = isDark() !== dark;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const t = THEMES[themePref];
  themeBtn.replaceChildren(themeIcon(themePref), el('span', null, t.label));
  themeBtn.title = t.tip;
  themeBtn.setAttribute('aria-label', t.tip);
  if (changed) {
    // Canvases pick their colours when drawn.
    drawTreemap();
    drawRings();
    drawCity();
    drawScatter();
    drawHistory();
    renderHistLegend();
    renderStrataLegend();
    drawStrata();
  }
}

themeBtn.addEventListener('click', () => {
  themePref = THEMES[themePref].next;
  saveView({ theme: themePref });
  applyTheme();
});
systemDark.addEventListener('change', () => { if (themePref === 'auto') applyTheme(); });
applyTheme();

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

// ---------- settings dialog ----------
const settingsDlg = $('#settings');
// What the dialog's sections held when it opened, so Save only sends what changed.
let schedSaved = null;
let histSaved = null;
let titleSaved = null;
let threadsSaved = null; // the saved scan threads as shown in the field; null: can't be changed here
let threadsConfig = null;

/** Show the window title from /api/config's answer. */
function applyTitle(config) {
  const t = config.title || '';
  document.title = t || 'KinSizeBaz';
  $('#brand-name').textContent = t;
  $('#brand-name').hidden = !t;
  if (config.version) {
    $('#brand-version').textContent = `v${config.version}`;
    $('#brand-version').hidden = false;
  }
}

/** Fill the schedule section from /api/schedule's answer, optionally with the folder set to `path`. */
function fillSchedule(c, path) {
  const spec = c.rescan || '';
  const weekly = /^(\w+)\s+(\d\d:\d\d)$/.exec(spec);
  if (!spec) {
    setKind('off');
  } else if (weekly) {
    setKind('weekly');
    $('#sched-day').value = weekly[1];
    $('#sched-wtime').value = weekly[2];
  } else if (spec.includes(':')) {
    setKind('daily');
    $('#sched-time').value = spec;
  } else {
    setKind('every');
    $('#sched-n').value = spec.slice(0, -1);
    $('#sched-unit').value = spec.slice(-1);
  }
  $('#sched-path').value = c.path ?? '';
  $('#sched-startup').checked = c.scan_at_startup;
  schedSaved = c.locked ? null : scheduleBody();
  if (path != null) {
    $('#sched-path').value = path;
    // Choosing a folder for rescans implies wanting a schedule.
    if (!spec) setKind('daily');
  }
  $('#sched-locked').hidden = !c.locked;
  $('#sched-fields').disabled = c.locked;
  renderScheduleInfo(c);
}

const settingsTabs = [...document.querySelectorAll('.settings-nav [role="tab"]')];

/** Show one section of the Settings dialog: its panel's id. */
function showSettingsSection(id) {
  for (const t of settingsTabs) {
    const on = t.getAttribute('aria-controls') === id;
    t.setAttribute('aria-selected', on);
    t.tabIndex = on ? 0 : -1;
    $(`#${t.getAttribute('aria-controls')}`).hidden = !on;
  }
  $('.settings-body').scrollTop = 0;
}

/** Whether the Settings tabs show only icons: as last chosen, else on small windows. */
function settingsNavCollapsed() {
  const v = loadView().settingsNav;
  return v ? v === 'collapsed' : matchMedia('(max-width: 720px)').matches;
}

function applySettingsNav(collapsed) {
  $('#settings-side').classList.toggle('collapsed', collapsed);
  const btn = $('#settings-collapse');
  btn.setAttribute('aria-expanded', !collapsed);
  btn.title = collapsed ? 'Show section names' : 'Show icons only';
  btn.setAttribute('aria-label', btn.title);
  // With icons only, the name shows on hover.
  for (const t of settingsTabs) t.title = collapsed ? t.querySelector('.full').textContent : '';
}

$('#settings-collapse').addEventListener('click', () => {
  const collapsed = !$('#settings-side').classList.contains('collapsed');
  applySettingsNav(collapsed);
  saveView({ settingsNav: collapsed ? 'collapsed' : 'expanded' });
});
applySettingsNav(settingsNavCollapsed());

for (const t of settingsTabs) t.addEventListener('click', () => showSettingsSection(t.getAttribute('aria-controls')));
$('.settings-nav').addEventListener('keydown', (e) => {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
  const i = settingsTabs.indexOf(document.activeElement);
  if (!step && e.key !== 'Home' && e.key !== 'End') return;
  e.preventDefault();
  const n = settingsTabs.length;
  const next = settingsTabs[e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + step + n) % n];
  next.focus();
  showSettingsSection(next.getAttribute('aria-controls'));
});

/** Open the Settings dialog at one of its sections; `path` sets the folder to rescan. */
async function openSettings({ path, section = 'settings-sched' } = {}) {
  schedErr.textContent = '';
  $('#hist-err').textContent = '';
  $('#title-err').textContent = '';
  $('#threads-err').textContent = '';
  const [c, config] = await Promise.all([
    api('/api/schedule').catch((e) => e),
    api('/api/config').catch((e) => e),
    loadHistoryInfo(),
  ]);
  if (config instanceof Error) {
    titleSaved = null;
    $('#title-input').disabled = true;
    $('#title-err').textContent = `Could not load the title: ${config.message}`;
    threadsSaved = null;
    $('#threads-fields').disabled = true;
    $('#threads-err').textContent = `Could not load the scan settings: ${config.message}`;
  } else {
    fillThreads(config);
    applyTitle(config);
    $('#title-input').value = config.title || '';
    $('#title-input').disabled = config.title_locked;
    $('#title-locked').hidden = !config.title_locked;
    titleSaved = config.title_locked ? null : $('#title-input').value.trim();
  }
  if (c instanceof Error) {
    schedSaved = null;
    $('#sched-fields').disabled = true;
    $('#sched-now').disabled = true;
    schedErr.textContent = `Could not load the schedule: ${c.message}`;
  } else {
    fillSchedule(c, path);
  }
  $('#hist-folders').disabled = !histInfo;
  if (histInfo) {
    $('#hist-folders').value = histInfo.folders;
    $('#hist-folders').max = histInfo.max_folders;
    $('#hist-default').textContent = fmtNum(histInfo.default_folders);
    histSaved = histInfo.folders;
  } else {
    histSaved = null;
    $('#hist-err').textContent = 'Could not load the history settings.';
  }
  renderHistInfo();
  showSettingsSection(section);
  if (!settingsDlg.open) applySettingsNav(settingsNavCollapsed());
  if (!settingsDlg.open) settingsDlg.showModal();
  // Focus the open section's tab, not the scrolling body.
  $(`.settings-nav [aria-controls="${section}"]`).focus({ focusVisible: false });
}

/** The Scanning section from /api/config. */
/** The Scanning section from /api/config: the saved setting ("", "16" or "4x") as the radio buttons. */
function fillThreads(config) {
  threadsConfig = config;
  const cores = config.cores === 1 ? '1 core' : `${config.cores} cores`;
  $('#threads-auto').textContent = `(4 per core, 16 to 64: ${config.scan_threads_default} threads here)`;
  for (const e of document.querySelectorAll('.threads-cores')) e.textContent = cores;
  const t = config.scan_threads || '';
  const per = t.match(/^([\d.]+)x$/);
  // The other field keeps a sensible starting value, for switching to it.
  $('#threads-n').value = !t || per ? config.scan_threads_count : t;
  $('#threads-x').value = per ? per[1] : 4;
  setThreadsKind(!t ? 'auto' : per ? 'core' : 'fixed');
  $('#threads-fields').disabled = config.scan_threads_locked;
  $('#threads-locked').hidden = !config.scan_threads_locked;
  threadsSaved = config.scan_threads_locked ? null : threadsValue();
}

const threadsKind = () => document.querySelector('input[name="threads-kind"]:checked')?.value || 'auto';
function setThreadsKind(v) {
  document.querySelector(`input[name="threads-kind"][value="${v}"]`).checked = true;
  showThreadsTotal();
}

/** The setting as saved: "" for automatic, "16", or "4x". */
function threadsValue() {
  const kind = threadsKind();
  if (kind === 'fixed') return $('#threads-n').value.trim();
  if (kind === 'core') return `${$('#threads-x').value.trim()}x`;
  return '';
}

/** What so many per core comes to on this server, as it is typed. */
function showThreadsTotal() {
  const c = threadsConfig;
  if (!c) return;
  const x = Number($('#threads-x').value);
  const n = x > 0 ? Math.min(256, Math.max(1, Math.round(c.cores * x))) : null;
  $('#threads-total').textContent = n == null ? '?' : `${n} thread${n === 1 ? '' : 's'}`;
}
$('#threads-n').addEventListener('input', () => setThreadsKind('fixed'));
$('#threads-x').addEventListener('input', () => setThreadsKind('core'));
for (const r of document.querySelectorAll('input[name="threads-kind"]')) r.addEventListener('change', showThreadsTotal);

/** The schedule section as sent to PUT /api/schedule. */
function scheduleBody() {
  return JSON.stringify({ rescan: scheduleSpec(), path: $('#sched-path').value, scan_at_startup: $('#sched-startup').checked });
}

function scheduleSpec() {
  const kind = schedKind();
  if (kind === 'daily') return $('#sched-time').value;
  if (kind === 'weekly') return `${$('#sched-day').value} ${$('#sched-wtime').value}`;
  if (kind === 'every') return `${$('#sched-n').value}${$('#sched-unit').value}`;
  return null;
}

$('#settings-btn').addEventListener('click', () => openSettings());
$('#settings-close').addEventListener('click', () => settingsDlg.close());
settingsDlg.addEventListener('click', (e) => { if (e.target === settingsDlg) settingsDlg.close(); });
// Editing a field selects its option.
$('#sched-time').addEventListener('input', () => setKind('daily'));
for (const r of document.querySelectorAll('input[name="sched-kind"]')) {
  r.addEventListener('change', () => schedCfg && renderScheduleInfo(schedCfg));
}
$('#sched-path').addEventListener('input', () => schedCfg && renderScheduleInfo(schedCfg));
for (const id of ['#sched-n', '#sched-unit']) $(id).addEventListener('input', () => setKind('every'));
for (const id of ['#sched-day', '#sched-wtime']) $(id).addEventListener('input', () => setKind('weekly'));
$('#sched-browse').addEventListener('click', () => openPicker({
  initial: $('#sched-path').value || rootName || pathInput.value,
  title: 'Choose a folder to rescan',
  okLabel: 'Choose',
  onChoose: (p) => { $('#sched-path').value = p; },
}));

/** Save the sections that changed; the dialog closes if all of them were saved. */
$('#settings-save').addEventListener('click', async () => {
  schedErr.textContent = '';
  $('#hist-err').textContent = '';
  $('#title-err').textContent = '';
  $('#threads-err').textContent = '';
  let ok = true;
  if (schedSaved !== null && scheduleBody() !== schedSaved) {
    try {
      const body = scheduleBody();
      const c = await api('/api/schedule', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
      schedSaved = body;
      renderScheduleInfo(c);
      poll();
    } catch (e) {
      ok = false;
      schedErr.textContent = e.message;
    }
  }
  const folders = Number($('#hist-folders').value);
  if (histSaved !== null && folders !== histSaved) {
    try {
      histInfo = await api('/api/history/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folders }),
      });
      histSaved = folders;
      renderHistInfo();
      renderSinceSelect();
      refreshDetail();
    } catch (e) {
      ok = false;
      $('#hist-err').textContent = e.message;
    }
  }
  const threads = threadsValue();
  if (threadsSaved !== null && threads !== threadsSaved) {
    try {
      fillThreads(await api('/api/scan-threads', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threads }),
      }));
    } catch (e) {
      ok = false;
      $('#threads-err').textContent = e.message;
    }
  }
  const title = $('#title-input').value.trim();
  if (titleSaved !== null && title !== titleSaved) {
    try {
      const config = await api('/api/title', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      titleSaved = title;
      applyTitle(config);
    } catch (e) {
      ok = false;
      $('#title-err').textContent = e.message;
    }
  }
  if (ok) {
    settingsDlg.close();
  } else {
    // Show the first section that could not be saved.
    const failed = ['#sched-err', '#hist-err', '#threads-err', '#title-err'].find((id) => $(id).textContent);
    if (failed) showSettingsSection($(failed).closest('.settings-section').id);
  }
});
$('#sched-now').addEventListener('click', async () => {
  schedErr.textContent = '';
  try {
    await api('/api/rescan', { method: 'POST' });
    settingsDlg.close();
    poll();
  } catch (e) {
    schedErr.textContent = e.message;
  }
});

// ---------- marked ----------
// Files and folders marked from any view's menu, kept by the server, collected on the Marked tab:
// there they can be had as CSV, or as a bash script that deletes them after a loud warning.
let marked = []; // /api/marked items
let markedRoot = null; // the folder of the current results, which `rel` is from
const markedPaths = new Set();
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** A view's file or folder `rel` (in the folder shown) with what it knows of it, for the menu's Mark. */
const itemAt = (rel, node) => ({
  path: absPath(rel), dir: !!node.dir, size: node.size || 0, files: node.dir ? node.files || 0 : 1,
});

/** Show whether the tree row for `rel` is marked. */
function markRow(row, rel) {
  const on = !!rootName && markedPaths.has(absPath(rel));
  row.classList.toggle('marked', on);
  row.title = on ? 'Marked: on the Marked tab' : '';
}

function setMarked(data) {
  marked = data.items;
  markedRoot = data.root;
  markedPaths.clear();
  for (const m of marked) markedPaths.add(m.path);
  $('#marked-count').textContent = marked.length ? fmtNum(marked.length) : '';
  for (const row of treeEl.querySelectorAll('.row')) {
    const rel = row.dataset.rel ?? row.dataset.file;
    if (rel !== undefined) markRow(row, rel);
  }
  if (activeTab === 'marked') renderMarked();
}

async function loadMarked() {
  try { setMarked(await api('/api/marked')); } catch (e) { console.error(e); }
}
async function markItem(item) {
  try {
    setMarked(await api('/api/marked', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(item) }));
  } catch (e) { alert(`Could not mark ${item.path}: ${e.message}`); }
}
async function unmark(paths, all = false) {
  try {
    setMarked(await api('/api/marked', { method: 'DELETE', headers: JSON_HEADERS, body: JSON.stringify({ paths, all }) }));
  } catch (e) { alert(`Could not unmark: ${e.message}`); }
}

/** The marked folder each item is inside of, if any: deleting that deletes it too. */
function markedInside() {
  const dirs = marked.filter((m) => m.dir).map((m) => m.path);
  const inside = new Map();
  for (const m of marked) {
    const outer = dirs.find((d) => d !== m.path && m.path.startsWith(d === '/' ? '/' : `${d}/`));
    if (outer) inside.set(m.path, outer);
  }
  return inside;
}

function renderMarked() {
  const body = $('#marked-body');
  const inside = markedInside();
  const top = marked.filter((m) => !inside.has(m.path));
  const total = sum(top.map((m) => m.size));
  const away = marked.filter((m) => !m.here).length;
  const sumEl = $('#marked-sum');
  sumEl.textContent = '';
  for (const id of ['#marked-csv-copy', '#marked-csv-dl', '#marked-sh-copy', '#marked-sh-dl', '#marked-clear']) $(id).disabled = !marked.length;
  if (!marked.length) {
    sumEl.append(el('span', 'muted', 'Nothing marked'));
    const note = el('div', 'marked-note');
    note.append(
      el('p', null, 'Right-click a file or folder in any view (the folder tree, Treemap, Rings, Strata, Scatter, Largest files or Changes) and choose Add to Marked, to collect what you might delete.'),
      el('p', null, 'The list is kept on the server. Copy or download it as CSV, or as a bash script that deletes everything on it: the script lists what it will delete and asks you to type DELETE first.'),
    );
    body.replaceChildren(note);
    return;
  }
  sumEl.append(el('b', null, fmtSize(total)), ` in ${fmtNum(top.length)} ${top.length === 1 ? 'item' : 'items'}`);
  if (inside.size) sumEl.append(el('span', 'muted', ` · ${fmtNum(inside.size)} inside marked folders (counted once)`));
  if (away) sumEl.append(el('span', 'muted', ` · ${fmtNum(away)} not in the current results: sizes as when marked`));
  tableRefill.marked = renderMarked;
  const table = el('table', 'list marked');
  table.id = 'marked-table';
  headRow(table, [['Path', 'path', 'path'], ['Size', 'num', 'size'], ['Files', 'num', 'files'], ['Marked', null, 'added'], ['']], 'marked');
  const tbody = el('tbody');
  for (const m of sortRows('marked', marked)) {
    const tr = el('tr', m.here && !liveData ? 'click' : null);
    if (inside.has(m.path)) tr.classList.add('inside');
    const name = el('td', 'path');
    const cut = m.path.lastIndexOf('/');
    const line = el('div');
    line.append(m.dir ? folderIcon() : fileIcon(), ` ${m.path.slice(cut + 1)}`);
    if (inside.has(m.path)) {
      const t = el('span', 'tag', 'inside a marked folder');
      t.title = `Deleting ${inside.get(m.path)} deletes this too`;
      line.append(t);
    }
    if (!m.here) {
      const t = el('span', 'tag', 'not in these results');
      t.title = markedRoot ? `Not found in the scan of ${markedRoot}: the size is from when it was marked` : 'No scan results: the size is from when it was marked';
      line.append(t);
    }
    name.append(line, el('div', 'muted', cut > 0 ? m.path.slice(0, cut) : '/'));
    name.title = m.path;
    const x = el('button', 'unmark', '✕');
    x.type = 'button';
    x.title = 'Unmark';
    x.setAttribute('aria-label', `Unmark ${m.path}`);
    x.addEventListener('click', (e) => { e.stopPropagation(); unmark([m.path]); });
    const tdX = el('td');
    tdX.append(x);
    tr.append(name, el('td', 'num', fmtSize(m.size)), el('td', 'num muted', fmtNum(m.files)), el('td', 'muted', fmtDate(m.added)), tdX);
    if (m.here && !liveData) {
      tr.title = m.dir ? 'Show this folder' : 'Show the folder it is in';
      tr.addEventListener('click', () => select(m.dir ? m.rel : parentOf(m.rel)));
    }
    tr.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openMenu(e.clientX, e.clientY, m.dir ? m.path : m.path.slice(0, Math.max(1, cut)), m);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  body.replaceChildren(table);
}

/** The marked list as CSV: every item, with whether a marked folder holds it. */
function markedCsv() {
  const inside = markedInside();
  const q = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const rows = [['path', 'type', 'bytes', 'size', 'files', 'marked', 'inside_marked_folder', 'in_current_results']];
  for (const m of sortRows('marked', marked)) {
    rows.push([m.path, m.dir ? 'folder' : 'file', m.size, fmtSize(m.size), m.files, new Date(m.added * 1000).toISOString(),
      inside.has(m.path) ? 'yes' : 'no', m.here ? 'yes' : 'no']);
  }
  return rows.map((r) => r.map(q).join(',')).join('\n') + '\n';
}

/** A bash script that deletes the marked files and folders, after a warning and typing DELETE. */
function markedScript() {
  const inside = markedInside();
  const list = marked.filter((m) => !inside.has(m.path)).sort((a, b) => a.path.localeCompare(b.path));
  const total = sum(list.map((m) => m.size));
  const sq = (t) => `'${t.replace(/'/g, `'\\''`)}'`;
  const when = new Date().toLocaleString();
  const what = `${list.length} ${list.length === 1 ? 'item' : 'items'}, ${fmtSize(total)}`;
  return `#!/usr/bin/env bash
# Deletes the files and folders marked in KinSizeBaz: ${what}.
# Made ${when}${markedRoot ? ` (results of ${markedRoot.replace(/\n/g, ' ')})` : ''}.
#
#   bash ${'kinsizebaz-delete.sh'} --dry-run   lists what it would delete, and deletes nothing
#   bash ${'kinsizebaz-delete.sh'}             lists it, then asks you to type DELETE
#
# Run it on the machine the files are on (with the paths as below), as a user allowed to delete
# them. Nothing goes to a wastebasket: what it deletes is gone. Folders go with everything in them.
# Something that is no longer what was marked (a folder that is now a file, a link) is left alone.
set -u

kinds=(
${list.map((m) => `  ${m.dir ? 'folder' : 'file'}`).join('\n')}
)
sizes=(
${list.map((m) => `  ${sq(fmtSize(m.size))}`).join('\n')}
)
paths=(
${list.map((m) => `  ${sq(m.path)}`).join('\n')}
)

if [ -t 1 ]; then red=$'\\e[1;37;41m'; bold=$'\\e[1m'; off=$'\\e[0m'; else red=; bold=; off=; fi

echo "$red                                                                    $off"
echo "$red   WARNING: THIS SCRIPT PERMANENTLY DELETES FILES AND FOLDERS.      $off"
echo "$red   There is no undo and no wastebasket. Read the list below first.  $off"
echo "$red                                                                    $off"
echo
for i in "\${!paths[@]}"; do
  printf '  %-6s %10s  %s\\n' "\${kinds[$i]}" "\${sizes[$i]}" "\${paths[$i]}"
done
echo
echo "\${bold}${what.replace(/"/g, '')} in total.\${off}"
if [ "$(id -u)" = 0 ]; then echo "\${bold}You are root: nothing will stop it deleting any of these.\${off}"; fi

if [ "\${1:-}" = --dry-run ]; then
  echo "Dry run: nothing deleted."
  exit 0
fi
if [ ! -t 0 ]; then
  echo "Not run from a terminal, so there is no one to confirm: nothing deleted." >&2
  exit 1
fi
echo
read -r -p "To delete all of the above for good, type DELETE (anything else stops): " answer
if [ "$answer" != DELETE ]; then
  echo "Not confirmed: nothing deleted."
  exit 1
fi

# Stay on one file system inside folders, where rm can (GNU): a drive mounted inside one is left alone.
one_fs=
if rm --help 2>&1 | grep -q -- --one-file-system; then one_fs=--one-file-system; fi

deleted=0 gone=0 skipped=0 failed=0
for i in "\${!paths[@]}"; do
  p=\${paths[$i]}
  case "$p" in /?*) ;; *) echo "skipped (not a full path): $p"; skipped=$((skipped + 1)); continue ;; esac
  if [ ! -e "$p" ] && [ ! -L "$p" ]; then
    echo "already gone: $p"; gone=$((gone + 1)); continue
  fi
  if [ "\${kinds[$i]}" = folder ]; then
    if [ -L "$p" ] || [ ! -d "$p" ]; then echo "skipped (no longer a folder): $p"; skipped=$((skipped + 1)); continue; fi
    rm -rf $one_fs -- "$p"
  else
    if [ -d "$p" ] && [ ! -L "$p" ]; then echo "skipped (now a folder): $p"; skipped=$((skipped + 1)); continue; fi
    rm -f -- "$p"
  fi
  if [ -e "$p" ] || [ -L "$p" ]; then
    echo "FAILED: $p"; failed=$((failed + 1))
  else
    echo "deleted: $p"; deleted=$((deleted + 1))
  fi
done
echo
echo "Deleted $deleted, already gone $gone, skipped $skipped, failed $failed."
[ "$failed" = 0 ]
`;
}

/** Save `text` as the file `name`. */
function download(name, text, type) {
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** Copy `text`, saying on `btn` whether it worked. */
async function copyFrom(btn, text) {
  const ok = await copyText(text);
  const label = btn.querySelector('span');
  const was = label.textContent;
  label.textContent = ok ? 'Copied' : 'Could not copy';
  setTimeout(() => { label.textContent = was; }, 1400);
}

$('#marked-csv-copy').addEventListener('click', (e) => copyFrom(e.currentTarget, markedCsv()));
$('#marked-csv-dl').addEventListener('click', () => download('kinsizebaz-marked.csv', markedCsv(), 'text/csv'));
$('#marked-sh-copy').addEventListener('click', (e) => copyFrom(e.currentTarget, markedScript()));
$('#marked-sh-dl').addEventListener('click', () => download('kinsizebaz-delete.sh', markedScript(), 'text/x-shellscript'));
$('#marked-clear').addEventListener('click', () => {
  if (confirm(`Unmark all ${marked.length} files and folders? This only empties the list: nothing is deleted.`)) unmark([], true);
});

// ---------- folder context menu ----------
const ctx = $('#ctx');
const absPath = (rel) => (rel ? childPath(rootName, rel) : rootName);

function closeMenu() {
  ctx.hidden = true;
}

/** Copy `text`; navigator.clipboard only exists on https and localhost, so fall back to a selection. */
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall back */ }
  }
  const ta = el('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* not allowed */ }
  ta.remove();
  return ok;
}

const COPY_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
const CHECK_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * The menu for the folder `path`; `item` ({path, dir, size, files}), if given, is the file or
 * folder clicked, which can be marked (for a file, `path` is the folder it is in).
 */
function openMenu(x, y, path, item = null) {
  const file = item && !item.dir;
  const entries = [
    [file ? 'Scan the folder it is in' : 'Scan this folder', () => { pathInput.value = path; startScan(path); }],
    [file ? 'Set its folder as scan folder' : 'Set as scan folder', () => { pathInput.value = path; pathInput.focus(); }],
    [file ? 'Rescan its folder on a schedule…' : 'Rescan this folder on a schedule…', () => openSettings({ path })],
  ];
  if (item && item.path !== '/') {
    entries.push(null, markedPaths.has(item.path)
      ? ['Remove from Marked', () => unmark([item.path])]
      : ['Add to Marked', () => markItem({ path: item.path, dir: item.dir, size: item.size, files: item.files })]);
  }
  const shown = item ? item.path : path;
  ctx.textContent = '';
  const head = el('div', 'ctx-head');
  const name = el('span', 'ctx-path', shown);
  name.title = shown;
  const copy = el('button', 'ctx-copy');
  copy.type = 'button';
  copy.title = 'Copy path';
  copy.setAttribute('aria-label', 'Copy path');
  copy.innerHTML = COPY_ICON;
  copy.addEventListener('click', async () => {
    const ok = await copyText(shown);
    copy.innerHTML = ok ? CHECK_ICON : COPY_ICON;
    copy.title = ok ? 'Copied' : 'Could not copy: select the path and copy it';
    copy.classList.toggle('done', ok);
    if (ok) setTimeout(() => { if (ctx.contains(copy)) closeMenu(); }, 700);
  });
  head.append(name, copy);
  ctx.append(head);
  for (const entry of entries) {
    if (!entry) { ctx.append(el('hr')); continue; }
    const [label, action] = entry;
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
  ctx.querySelector('button[role="menuitem"]').focus();
}

treeEl.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.row');
  const rel = row && (row.dataset.rel ?? row.dataset.file);
  if (rel === undefined || rel === null || !rootName) return;
  e.preventDefault();
  const node = row.classList.contains('live') ? { ...(liveFind(rel) || {}), dir: true } : items.get(rel)?.node;
  const dir = row.dataset.rel !== undefined;
  openMenu(e.clientX, e.clientY, absPath(dir ? rel : parentOf(rel)), node ? itemAt(rel, { ...node, dir }) : null);
});
canvas.addEventListener('contextmenu', (e) => {
  const h = hitAt(e);
  if (!h || !rootName) return;
  e.preventDefault();
  tip.hidden = true;
  openMenu(e.clientX, e.clientY, absPath(h.other || h.node.dir ? h.rel : parentOf(h.rel)), h.other ? null : itemAt(h.rel, h.node));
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
    applyTitle(config);
    const dl = $('#roots');
    for (const r of config.roots) {
      const o = el('option');
      o.value = r;
      dl.append(o);
    }
    pathInput.value = config.last_scanned || config.roots[0] || '';
    loadMarked();
    let tab = loadView().tab;
    if (tab === 'city') { tab = 'treemap'; tm3d = true; saveView({ tab, tm3d }); } // the City tab became the 3D treemap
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
