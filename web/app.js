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
const pct = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
const join = (base, name) => (base ? `${base}/${name}` : name);
const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const nodeUrl = (rel, params) => `/api/node?path=${encodeURIComponent(rel)}${params}`;

async function api(url, opts) {
  const r = await fetch(url, opts);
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
let pollTimer = null;
let activeTab = 'treemap';
let detailToken = 0;

// ---------- status & scanning ----------
function renderStatus(s) {
  statusEl.textContent = '';
  statusEl.title = '';
  const secs = `${(s.elapsed_ms / 1000).toFixed(1)} s`;
  if (s.state === 'running') {
    statusEl.textContent = `Scanning… ${fmtNum(s.files)} files · ${fmtNum(s.dirs)} folders · ${fmtSize(s.bytes)} · ${secs}`;
    if (s.current) {
      statusEl.append(el('span', 'muted', ` — ${s.current}`));
      statusEl.title = s.current;
    }
  } else if (s.state === 'done' || s.state === 'cancelled') {
    const prefix = s.state === 'cancelled' ? 'Cancelled, partial results: ' : '';
    statusEl.textContent = `${prefix}${fmtNum(s.files)} files · ${fmtNum(s.dirs)} folders · ${fmtSize(s.bytes)} in ${secs}`;
    if (s.errors) statusEl.append(el('span', 'err', ` · ${fmtNum(s.errors)} unreadable`));
  } else if (s.state === 'failed') {
    statusEl.append(el('span', 'err', `Scan failed: ${s.error}`));
  }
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
  renderStatus(s);
  if (s.state === 'running') {
    pollTimer = setTimeout(poll, 500);
  } else if ((s.state === 'done' || s.state === 'cancelled') && loadedId !== s.id) {
    loadedId = s.id;
    rootName = s.root;
    await loadTree();
  }
}

function clearResults(message) {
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
}

$('#scan-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathInput.value }),
    });
    clearResults('Scanning…');
    poll();
  } catch (err) {
    statusEl.textContent = '';
    statusEl.append(el('span', 'err', err.message));
  }
});

cancelBtn.addEventListener('click', () => api('/api/scan/cancel', { method: 'POST' }).then(poll));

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

async function select(rel) {
  selected = rel;
  try { await reveal(rel); } catch (e) { console.error(e); }
  highlight(rel);
  renderDetail();
}

document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if ((e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) && selected && loadedId != null) {
    e.preventDefault();
    select(parentOf(selected));
  }
});

// ---------- detail pane ----------
function renderCrumbs(info) {
  crumbsEl.textContent = '';
  const segs = [[rootName, '']];
  let acc = '';
  if (selected) for (const part of selected.split('/')) segs.push([part, (acc = join(acc, part))]);
  segs.forEach(([name, rel], i) => {
    if (i) crumbsEl.append(el('span', 'sep', '›'));
    if (i === segs.length - 1) {
      crumbsEl.append(el('span', 'cur', name));
    } else {
      const a = el('a', null, name);
      a.addEventListener('click', () => select(rel));
      crumbsEl.append(a);
    }
  });
  crumbsEl.append(el('span', 'total', `${fmtSize(info.size)} · ${fmtNum(info.files)} files`));
}

for (const btn of document.querySelectorAll('.tabs button')) {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b === btn));
    for (const t of ['treemap', 'ext', 'top']) $(`#tab-${t}`).hidden = t !== activeTab;
    if (loadedId != null) renderDetail();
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
  if (node.more_size > 0) {
    list.push({ other: true, node: { name: `${fmtNum(node.more)} smaller items`, size: node.more_size }, value: node.more_size });
  }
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

canvas.addEventListener('mousemove', (e) => {
  const h = hitAt(e);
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
canvas.addEventListener('mouseleave', () => { tip.hidden = true; });
canvas.addEventListener('click', (e) => {
  const h = hitAt(e);
  if (!h || h.other) return;
  const target = h.node.dir ? h.rel : parentOf(h.rel);
  if (target !== selected) { tip.hidden = true; select(target); }
});

new ResizeObserver(() => requestAnimationFrame(drawTreemap)).observe(canvas.parentElement);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', drawTreemap);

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
    pathInput.value = config.roots[0] || '';
    const s = await api('/api/status');
    if (s.root) pathInput.value = s.root;
    if (s.state === 'running') clearResults('Scanning…');
  } catch (e) {
    statusEl.append(el('span', 'err', `Cannot reach server: ${e.message}`));
  }
  poll();
})();
