// City: the folder as a 3D city, drawn with Three.js. app.js lays the boxes out (the treemap
// layout, raised a level per folder) and handles what they mean; this module draws them and
// handles the camera, picking and labels. Loaded the first time the City tab opens.
import {
  BoxGeometry, BufferAttribute, BufferGeometry, Color, DoubleSide, DirectionalLight, HemisphereLight, InstancedMesh, MOUSE, Matrix4, Mesh,
  MeshLambertMaterial, OrbitControls, PerspectiveCamera, Raycaster, SRGBColorSpace, Scene, TOUCH,
  Vector2, Vector3, WebGLRenderer,
} from './vendor/three.min.js';

const FOV = 45;
const MARGIN = 0.9; // the starting view keeps the city within this much of the canvas (1 = edge to edge)
const FIT_BOXES = 400; // the starting view frames the tallest this many boxes (and the ground)
const VIEW_DIR = new Vector3(0.42, 0.78, 0.98).normalize(); // the starting view: from the front right, above
const FRONT_DIR = new Vector3(0.32, 0.5, 1).normalize(); // for shapes (the strata): more from the front, to see the cut
const MAX_LABELS = 60; // shown at once
const LABEL_POOL = 160; // boxes that can have a label: the biggest
const LABEL_MAX_W = 220;
const SLOW_MS = 40; // frames slower than this while moving lower the resolution
const MIN_LABEL_PX = 46; // a block narrower than this on screen gets no label
const FLY_MS = 450;
const TAU = Math.PI * 2;
const SECTOR_STEP = Math.PI / 90; // curved faces get a facet every 2°

// Items are boxes {x, z, w, d} on the 100 × 100 ground, or ring sectors {sector: true, a0, a1, r1, r2}
// around its middle (angles clockwise from the far side, 12 o'clock seen from above), both with a
// base y and height h; or shapes {tris: [x, y, z, ...] (triangles), bound: {x, z, w, d, y, h},
// peak: [x, y, z] (where its label goes), across: [[p, q], ...] (lines across it)}, in ground
// coordinates. The helpers below give world coordinates: the ground's middle is at 0.
const world = ([x, y, z]) => [x - 50, y, z - 50];

/** A point of a ring at radius `r` and angle `a`. */
const polar = (r, a, y) => [r * Math.sin(a), y, -r * Math.cos(a)];

/** The middle of an item's top. */
function topOf(b) {
  if (b.tris) return world(b.peak);
  if (!b.sector) return [b.x + b.w / 2 - 50, b.y + b.h, b.z + b.d / 2 - 50];
  if (b.r1 <= 0 && b.a1 - b.a0 >= TAU - 1e-6) return [0, b.y + b.h, 0]; // a whole disc
  return polar((b.r1 + b.r2) / 2, (b.a0 + b.a1) / 2, b.y + b.h);
}

/** How big an item is across, in world units. */
function sizeOf(b) {
  if (b.tris) return Math.max(b.bound.w, b.bound.d, b.bound.h);
  if (!b.sector) return Math.max(b.w, b.d);
  return Math.min(2 * b.r2, Math.max(b.r2 - b.r1, ((b.a1 - b.a0) * (b.r1 + b.r2)) / 2));
}

/** Pairs of points across an item's top: how wide it looks on screen is the widest of them. */
function acrossOf(b) {
  if (b.tris) return b.across.map(([p, q]) => [world(p), world(q)]);
  const y = b.y + b.h;
  if (!b.sector) {
    const x = b.x - 50, z = b.z - 50;
    return [[[x, y, z], [x + b.w, y, z + b.d]], [[x + b.w, y, z], [x, y, z + b.d]]];
  }
  const m = (b.a0 + b.a1) / 2, rm = (b.r1 + b.r2) / 2;
  if (b.r1 <= 0 && b.a1 - b.a0 >= TAU - 1e-6) return [[[-b.r2, y, 0], [b.r2, y, 0]], [[0, y, -b.r2], [0, y, b.r2]]];
  const half = Math.min((b.a1 - b.a0) / 2, Math.PI / 4); // a chord of the middle line, at most a quarter turn
  return [[polar(rm, m - half, y), polar(rm, m + half, y)], [polar(b.r1, m, y), polar(b.r2, m, y)]];
}

/** Corner points of an item's top (or bottom, at `y`), for framing the view. */
function cornersOf(b, y = b.y + b.h) {
  if (b.tris) return cornersOf(b.bound, y);
  if (!b.sector) {
    const x = b.x - 50, z = b.z - 50;
    return [[x, y, z], [x + b.w, y, z], [x, y, z + b.d], [x + b.w, y, z + b.d]];
  }
  const pts = [];
  const n = Math.max(1, Math.ceil((b.a1 - b.a0) / (Math.PI / 12)));
  for (let k = 0; k <= n; k++) {
    const a = b.a0 + ((b.a1 - b.a0) * k) / n;
    pts.push(polar(b.r2, a, y));
    if (b.r1 > 0) pts.push(polar(b.r1, a, y));
  }
  return pts;
}

/**
 * One geometry for all ring sectors and shapes in `list` (at `idx`): flat-shaded triangles, with which
 * item each triangle belongs to and where each item's vertices are, for picking and highlighting.
 */
function sectorGeometry(list, idx) {
  const pos = [];
  const owner = []; // item per triangle
  const verts = new Map(); // item -> [first vertex, count]
  const tri = (i, ...p) => { for (const q of p) pos.push(q[0], q[1], q[2]); owner.push(i); };
  const quad = (i, a, b, c, d) => { tri(i, a, b, c); tri(i, a, c, d); };
  for (const i of idx) {
    const b = list[i];
    const first = pos.length / 3;
    if (b.tris) {
      const t = b.tris;
      for (let k = 0; k + 8 < t.length; k += 9) {
        tri(i, [t[k] - 50, t[k + 1], t[k + 2] - 50], [t[k + 3] - 50, t[k + 4], t[k + 5] - 50], [t[k + 6] - 50, t[k + 7], t[k + 8] - 50]);
      }
      verts.set(i, [first, pos.length / 3 - first]);
      continue;
    }
    const y0 = b.y, y1 = b.y + b.h;
    const whole = b.a1 - b.a0 >= TAU - 1e-6;
    const n = Math.max(1, Math.ceil((b.a1 - b.a0) / SECTOR_STEP));
    for (let k = 0; k < n; k++) {
      const a = b.a0 + ((b.a1 - b.a0) * k) / n, c = b.a0 + ((b.a1 - b.a0) * (k + 1)) / n;
      if (b.r1 > 0) quad(i, polar(b.r1, a, y1), polar(b.r1, c, y1), polar(b.r2, c, y1), polar(b.r2, a, y1));
      else tri(i, [0, y1, 0], polar(b.r2, c, y1), polar(b.r2, a, y1));
      quad(i, polar(b.r2, a, y1), polar(b.r2, c, y1), polar(b.r2, c, y0), polar(b.r2, a, y0));
      if (b.r1 > 0) quad(i, polar(b.r1, c, y1), polar(b.r1, a, y1), polar(b.r1, a, y0), polar(b.r1, c, y0));
    }
    if (!whole) {
      for (const a of [b.a0, b.a1]) quad(i, polar(b.r1, a, y1), polar(b.r2, a, y1), polar(b.r2, a, y0), polar(b.r1, a, y0));
    }
    verts.set(i, [first, pos.length / 3 - first]);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('color', new BufferAttribute(new Float32Array(pos.length), 3));
  g.computeVertexNormals(); // separate vertices per triangle: flat faces
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return { geometry: g, owner: Int32Array.from(owner), verts };
}

/** Whether `gl` draws on the CPU (SwiftShader, llvmpipe, Windows' basic renderer). */
function isSoftware(gl) {
  let name = '';
  try {
    name = gl.getParameter(gl.RENDERER) || '';
    if (!/\w+\s\w+/.test(name) || /^webkit webgl$/i.test(name)) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) name = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || name;
    }
  } catch { /* unknown: assume the graphics card */ }
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

// `?citydebug` in the address shows how the drawing is going, to find why it is slow somewhere.
const DEBUG = /[?&]citydebug\b/.test(location.search);

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * Make a city view in `host` (a positioned element). Callbacks: `onHover(box | null, event)`,
 * `onPick(box, event)` for a click or tap, `onMenu(box, event)` for a right-click that did not pan.
 * Throws if the browser has no WebGL.
 */
export function createCity(host, { onHover, onPick, onMenu }) {
  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  let pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(pixelRatio);
  const software = isSoftware(renderer.getContext());
  renderer.domElement.className = 'city-canvas';
  host.append(renderer.domElement);
  const stats = { ticks: 0, draws: 0, ms: 0, slowest: 0, changes: 0, moves: 0, shows: 0 };
  let debugEl = null;
  const totals = {};
  if (DEBUG) {
    debugEl = document.createElement('pre');
    debugEl.className = 'city-debug';
    host.append(debugEl);
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    let last = performance.now();
    setInterval(() => {
      const now = performance.now(), per = 1000 / (now - last);
      last = now;
      const c = renderer.domElement;
      debugEl.textContent = [
        `loop ${(stats.ticks * per).toFixed(0)}/s  draws ${(stats.draws * per).toFixed(0)}/s`,
        `draw ${stats.draws ? (stats.ms / stats.draws).toFixed(1) : '-'} ms, slowest ${stats.slowest.toFixed(1)} ms`,
        `camera changes ${(stats.changes * per).toFixed(0)}/s  pointer moves ${(stats.moves * per).toFixed(0)}/s`,
        `updates ${(stats.shows * per).toFixed(1)}/s  boxes ${boxes.length}`,
        `canvas ${c.width}×${c.height} at ${pixelRatio} (screen ${window.devicePixelRatio})`,
        `${gpu}${software ? ' (software)' : ''}`,
      ].join('\n');
      for (const k in stats) { totals[k] = (totals[k] || 0) + stats[k]; stats[k] = 0; }
    }, 1000);
  }
  const labelLayer = document.createElement('div');
  labelLayer.className = 'city-labels';
  host.append(labelLayer);

  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 0.5, 4000);
  const hemi = new HemisphereLight(0xffffff, 0x8a8f99, 1.7);
  const sun = new DirectionalLight(0xffffff, 1.6);
  sun.position.set(-60, 140, 90);
  scene.add(hemi, sun);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.screenSpacePanning = false; // pan along the ground
  controls.maxPolarAngle = Math.PI / 2 - 0.04; // stay above the ground
  controls.minDistance = 1.5;
  controls.maxDistance = 900;
  controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.DOLLY, RIGHT: MOUSE.PAN };
  controls.touches = { ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN };
  if (DEBUG) window.cityDebug = { controls, stats, totals }; // to look at from the console

  // Each box is the unit cube, standing on y = 0, scaled and moved into place.
  const geometry = new BoxGeometry(1, 1, 1);
  geometry.translate(0, 0.5, 0);
  const material = new MeshLambertMaterial();
  // Ring sectors and shapes: built for each list. Both sides drawn, so the winding of the faces doesn't matter.
  const sectorMaterial = new MeshLambertMaterial({ vertexColors: true, side: DoubleSide });
  let sectors = null; // { mesh, owner, verts }
  let instanceOf = new Int32Array(0); // item -> instance in `mesh`, or -1 for a sector
  let itemOf = new Int32Array(0); // instance -> item
  let mesh = null;
  let boxes = [];
  let key = null;
  let hovered = -1;
  let dirty = true;
  let raf = 0;
  let tween = null;
  const colors = []; // each box's own colour, to undo the hover highlight
  // How far the items stand up: 1 as laid out, 0 flat on the ground (to morph from and to 2D).
  let lift = 1;
  let lifting = null; // { from, to, t0, ms, done } while it changes
  function applyLift() {
    const k = Math.max(lift, 0.002); // never quite 0: flat faces would have no direction to light
    if (mesh) mesh.scale.y = k;
    if (sectors) sectors.mesh.scale.y = k;
  }
  const tmp = new Color();
  const m4 = new Matrix4();

  // ---- camera ----
  // What the camera frames: the ground's corners and the top corners of the tallest boxes.
  let fitPoints = [];
  let groundPoints = []; // the corners of the ground
  let fitCenter = new Vector3(0, 4, 0);
  let homeDir = VIEW_DIR; // where the starting view looks from
  const probe = new PerspectiveCamera(FOV, 1, 0.5, 4000);
  const pt = new Vector3();

  /** Put the probe camera at `dist` from `target` along `dir`; the bounds of `pts` on its screen. */
  function probeAt(dir, target, dist, pts = fitPoints) {
    probe.position.copy(dir).multiplyScalar(dist).add(target);
    probe.lookAt(target);
    probe.updateMatrixWorld();
    const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, behind: false };
    for (const p of pts) {
      pt.copy(p).project(probe);
      if (pt.z > 1) b.behind = true;
      b.x0 = Math.min(b.x0, pt.x); b.x1 = Math.max(b.x1, pt.x);
      b.y0 = Math.min(b.y0, pt.y); b.y1 = Math.max(b.y1, pt.y);
    }
    return b;
  }

  /**
   * The view from direction `dir` that frames the city (or `pts`): centred, as close as it fits
   * within `mx` of the width and `my` of the height.
   */
  function framed(dir, start, pts = fitPoints, mx = MARGIN, my = MARGIN) {
    // Nothing to frame yet: any view will do (the bounds below would be infinite and give NaN,
    // which the controls keep as their last position and then never see the camera move).
    if (!pts.length) return { target: start.clone(), position: dir.clone().multiplyScalar(200).add(start) };
    probe.aspect = camera.aspect;
    probe.updateProjectionMatrix();
    const target = start.clone();
    const fits = (dist) => {
      const b = probeAt(dir, target, dist, pts);
      return !b.behind && Math.max(-b.x0, b.x1) <= mx && Math.max(-b.y0, b.y1) <= my;
    };
    let dist = 200;
    for (let pass = 0; pass < 3; pass++) {
      let lo = 1, hi = 4000;
      for (let i = 0; i < 28; i++) { const mid = (lo + hi) / 2; if (fits(mid)) hi = mid; else lo = mid; }
      dist = hi;
      // Move the target so the city sits in the middle of the screen, then fit again.
      const b = probeAt(dir, target, dist, pts);
      const hh = dist * Math.tan((FOV * Math.PI) / 360), hw = hh * probe.aspect;
      const right = new Vector3().setFromMatrixColumn(probe.matrixWorld, 0);
      const up = new Vector3().setFromMatrixColumn(probe.matrixWorld, 1);
      target.addScaledVector(right, ((b.x0 + b.x1) / 2) * hw).addScaledVector(up, ((b.y0 + b.y1) / 2) * hh);
    }
    return { target, position: dir.clone().multiplyScalar(dist).add(target) };
  }
  const homeView = () => framed(homeDir, fitCenter);
  const DOWN = new Vector3(0, 1, 0.0001).normalize(); // looking straight down, the far side up
  const topView = () => framed(DOWN, new Vector3(fitCenter.x, 0, fitCenter.z));
  /** Straight down at the ground, which fills the canvas but `pad` pixels each side: as the 2D chart. */
  const flatView = (pad) => framed(DOWN, new Vector3(fitCenter.x, 0, fitCenter.z), groundPoints,
    Math.max(0.1, 1 - (2 * pad) / Math.max(1, W)), Math.max(0.1, 1 - (2 * pad) / Math.max(1, H)));

  const LEVEL = 0.045; // how far above level the side view looks (the controls keep it above 0.04)
  /**
   * From the front, all but level, as a 2D side view: the ground point `at` [x, y, z] in the
   * middle of the canvas, `scale` pixels to a unit where it is.
   */
  function sideView({ at, scale }) {
    const target = new Vector3(...world(at));
    const dist = H / Math.max(1e-6, scale) / (2 * Math.tan((FOV * Math.PI) / 360));
    return { target, position: new Vector3(0, Math.sin(LEVEL), Math.cos(LEVEL)).multiplyScalar(dist).add(target) };
  }

  /** The points to frame for boxes `list` (ground coordinates 0–100). */
  function setFit(list) {
    if (!list.length) return;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const b of list) {
      for (const [x, , z] of cornersOf(b, 0)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    }
    // Rings fill a circle round the middle, whichever parts of it have segments: frame the whole
    // circle, as the 2D chart does, so one turns into the other in place.
    if (list.some((b) => b.sector)) { x0 = z0 = -50; x1 = z1 = 50; }
    const tall = list.slice().sort((a, b) => b.y + b.h - (a.y + a.h)).slice(0, FIT_BOXES);
    groundPoints = [[x0, z0], [x1, z0], [x0, z1], [x1, z1]].map(([x, z]) => new Vector3(x, 0, z));
    fitPoints = [...groundPoints];
    for (const b of tall) for (const p of cornersOf(b)) fitPoints.push(new Vector3(...p));
    fitCenter = new Vector3((x0 + x1) / 2, 0, (z0 + z1) / 2);
    homeDir = list.some((b) => b.sector) ? lowSide(list) : list.some((b) => b.tris) ? FRONT_DIR : VIEW_DIR;
  }

  /**
   * For rings: the starting view, turned round so the lowest side of the rings is at the front
   * and the tallest segments stand behind, where they hide nothing.
   */
  function lowSide(list) {
    const segs = list.filter((b) => b.sector && b.r1 > 0)
      .map((b) => ({ a: (b.a0 + b.a1) / 2, w: (b.a1 - b.a0) * (b.r2 * b.r2 - b.r1 * b.r1), h: b.h }));
    const usual = Math.atan2(VIEW_DIR.x, -VIEW_DIR.z); // the compass angle of the usual view
    const score = (t) => {
      let sum = 0, wsum = 0;
      for (const s of segs) {
        const f = Math.cos(s.a - t); // how far round to the front it is
        if (f > 0) { sum += s.w * f * s.h; wsum += s.w * f; }
      }
      return wsum ? sum / wsum : 0;
    };
    const steps = 72, scores = [];
    for (let i = 0; i < steps; i++) scores.push(score((i / steps) * 2 * Math.PI));
    const lo = Math.min(...scores), hi = Math.max(...scores);
    // Of the sides about as low as the lowest, the one nearest the usual view.
    let best = usual, bestTurn = Infinity;
    scores.forEach((v, i) => {
      if (v > lo + (hi - lo) * 0.05) return;
      const t = (i / steps) * 2 * Math.PI;
      const turn = Math.abs(Math.atan2(Math.sin(t - usual), Math.cos(t - usual)));
      if (turn < bestTurn) { best = t; bestTurn = turn; }
    });
    const flat = Math.hypot(VIEW_DIR.x, VIEW_DIR.z);
    return new Vector3(flat * Math.sin(best), VIEW_DIR.y, -flat * Math.cos(best));
  }

  function setView(v) {
    tween = null;
    controls.target.copy(v.target);
    camera.position.copy(v.position);
    controls.update();
    dirty = true;
  }

  /** Where `pos` is around `target`: distance r, angle from straight up phi, compass angle theta. */
  function orbitOf(pos, target) {
    const x = pos.x - target.x, y = pos.y - target.y, z = pos.z - target.z;
    const r = Math.max(1e-6, Math.hypot(x, y, z));
    return { r, phi: Math.acos(Math.min(1, Math.max(-1, y / r))), theta: Math.atan2(x, z) };
  }

  /** Read the canvas size now, if it changed: the observer tells too, but only after the next layout. */
  function measureNow() {
    if (host.clientWidth !== W || host.clientHeight !== H) resize();
  }

  /** Change the lift smoothly; resolves when done. */
  function setLift(to, ms) {
    if (lifting) lifting.done();
    return new Promise((resolve) => {
      lifting = { from: lift, to, t0: performance.now(), ms, done: resolve };
      kick();
    });
  }

  /** Move the camera to `v` smoothly; resolves when it gets there. */
  function moveTo(v, ms = FLY_MS) {
    if (tween) tween.done();
    return new Promise((resolve) => {
      const t0v = controls.target.clone();
      tween = {
        t0: performance.now(), ms,
        t0v, t1v: v.target, s0: orbitOf(camera.position, t0v), s1: orbitOf(v.position, v.target), p1: v.position,
        done: resolve,
      };
      kick();
    });
  }

  // ---- drawing ----
  let W = 0, H = 0; // the canvas size in CSS pixels; 0 while the tab is hidden
  function resize() {
    W = host.clientWidth;
    H = host.clientHeight;
    if (!W || !H) return;
    const w = W, h = H;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    dirty = true;
    kick();
  }

  // Frame times while the view moves: if the browser cannot keep up, draw fewer pixels.
  let lastDrawn = 0;
  const slow = [];
  function measure(now) {
    if (lastDrawn && now - lastDrawn < 250) {
      slow.push(now - lastDrawn);
      if (slow.length >= 20) {
        const median = slow.sort((a, b) => a - b)[slow.length >> 1];
        slow.length = 0;
        if (median > SLOW_MS && pixelRatio > 0.75) {
          pixelRatio = pixelRatio > 1 ? 1 : 0.75;
          renderer.setPixelRatio(pixelRatio);
          resize();
        }
      }
    }
    lastDrawn = now;
  }

  function frame(now) {
    raf = 0;
    if (!W || !H) {
      // The tab is hidden: stop until shown again, but end any animation now, so nobody waits for it.
      if (lifting) { lift = lifting.to; applyLift(); const done = lifting.done; lifting = null; done(); }
      if (tween) {
        camera.position.copy(tween.p1);
        controls.target.copy(tween.t1v);
        const done = tween.done;
        tween = null;
        done();
      }
      return;
    }
    if (moved) hoverAt(moved);
    if (tween) {
      const t = Math.min(1, (now - tween.t0) / tween.ms);
      const k = ease(t);
      // Around the target, not in a straight line: the camera turns to face the way it will end
      // up facing as it goes, rather than swinging round at the end (as when looking straight down).
      controls.target.lerpVectors(tween.t0v, tween.t1v, k);
      const { s0, s1 } = tween;
      let dt = s1.theta - s0.theta;
      dt -= TAU * Math.round(dt / TAU); // the short way round
      const r = s0.r * (s1.r / s0.r) ** k; // zooming at an even pace
      const phi = s0.phi + (s1.phi - s0.phi) * k;
      const theta = s0.theta + dt * k;
      camera.position.set(Math.sin(phi) * Math.sin(theta), Math.cos(phi), Math.sin(phi) * Math.cos(theta))
        .multiplyScalar(r).add(controls.target);
      dirty = true;
      if (t === 1) { const done = tween.done; tween = null; done(); }
    }
    if (lifting) {
      const t = Math.min(1, (now - lifting.t0) / lifting.ms);
      lift = lifting.from + (lifting.to - lifting.from) * ease(t);
      applyLift();
      dirty = true;
      if (t === 1) { const done = lifting.done; lifting = null; done(); }
    }
    if (controls.update()) dirty = true; // still easing to a stop after a drag
    if (DEBUG) stats.ticks++;
    const busy = dirty || !!tween || !!lifting;
    if (dirty) {
      dirty = false;
      const t0 = DEBUG ? performance.now() : 0;
      renderer.render(scene, camera);
      placeLabels();
      if (DEBUG) {
        renderer.getContext().finish(); // wait for the graphics card, to time it too
        const ms = performance.now() - t0;
        stats.draws++;
        stats.ms += ms;
        stats.slowest = Math.max(stats.slowest, ms);
      }
      measure(now);
    } else {
      lastDrawn = 0;
    }
    // Go on while something moves; events start it again. A change reported during this frame
    // (the controls easing) has asked for the next one already: never ask twice, or the loops add up.
    if (busy && !raf) raf = requestAnimationFrame(frame);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(frame); }
  controls.addEventListener('change', () => { stats.changes++; dirty = true; kick(); });

  // ---- labels ----
  // Each of the biggest boxes has its own label, measured once when the boxes change: reading a
  // size while moving would make the browser lay out the page for every label, every frame.
  const v3 = new Vector3();
  const toScreen = (x, y, z) => {
    v3.set(x, y * lift, z).project(camera);
    return { x: (v3.x + 1) * W / 2, y: (1 - v3.y) * H / 2, behind: v3.z > 1 };
  };
  let labelled = []; // { box, el, w (natural width), h, shown, maxW }

  function makeLabels(list) {
    labelLayer.textContent = '';
    labelled = list.filter((b) => b.label)
      .sort((a, b) => (b.prio || 0) - (a.prio || 0))
      .slice(0, LABEL_POOL)
      .map((b) => {
        const el = document.createElement('div');
        el.className = 'city-label';
        el.textContent = b.label;
        labelLayer.append(el);
        return { top: topOf(b), across: acrossOf(b), el, shown: true, maxW: 0 };
      });
    for (const l of labelled) { l.w = l.el.offsetWidth + 1; l.h = l.el.offsetHeight; } // one layout for all
    for (const l of labelled) { l.el.hidden = true; l.shown = false; }
  }

  function placeLabels() {
    const taken = [];
    let n = 0;
    for (const l of labelled) {
      let show = false;
      if (n < MAX_LABELS) {
        const c = toScreen(...l.top);
        if (!c.behind && c.x >= 0 && c.y >= 0 && c.x <= W && c.y <= H) {
          // How wide the item's top looks: the widest of the lines across it.
          let span = 0;
          for (const [p, q] of l.across) span = Math.max(span, Math.abs(toScreen(...p).x - toScreen(...q).x));
          if (span >= MIN_LABEL_PX) {
            const maxW = Math.round(Math.min(LABEL_MAX_W, span));
            const w = Math.min(l.w, maxW);
            const r = { x: c.x - w / 2, y: c.y - l.h - 2, w, h: l.h };
            if (!taken.some((t) => r.x < t.x + t.w && t.x < r.x + r.w && r.y < t.y + t.h && t.y < r.y + r.h)) {
              taken.push(r);
              show = true;
              n++;
              const cut = w < l.w ? maxW : 0; // only narrower than its text needs a width (and an ellipsis)
              if (cut !== l.maxW) { l.maxW = cut; l.el.style.maxWidth = cut ? `${cut}px` : ''; }
              l.el.style.transform = `translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`;
            }
          }
        }
      }
      if (show !== l.shown) { l.shown = show; l.el.hidden = !show; }
    }
  }

  // ---- picking ----
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  function boxAt(e) {
    if (!boxes.length) return null;
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const targets = [];
    if (mesh && mesh.count) targets.push(mesh);
    if (sectors) targets.push(sectors.mesh);
    const hit = raycaster.intersectObjects(targets, false)[0];
    if (!hit) return -1;
    if (hit.object === mesh) return hit.instanceId != null ? itemOf[hit.instanceId] : -1;
    return sectors.owner[hit.faceIndex] ?? -1;
  }

  /** Colour item `i`, a box or a sector. */
  function paint(i, c) {
    const k = instanceOf[i];
    if (k >= 0) {
      mesh.setColorAt(k, c);
      mesh.instanceColor.needsUpdate = true;
    } else if (sectors && sectors.verts.has(i)) {
      const [first, count] = sectors.verts.get(i);
      const attr = sectors.mesh.geometry.getAttribute('color');
      for (let v = first; v < first + count; v++) attr.setXYZ(v, c.r, c.g, c.b);
      attr.needsUpdate = true;
    }
  }

  function setHover(i) {
    if (i === hovered) return;
    if (hovered >= 0 && hovered < boxes.length) paint(hovered, colors[hovered]);
    hovered = i;
    if (i >= 0) {
      const hsl = {};
      colors[i].getHSL(hsl);
      paint(i, tmp.copy(colors[i]).offsetHSL(0, 0.05, hsl.l > 0.6 ? -0.14 : 0.14));
    }
    renderer.domElement.style.cursor = i >= 0 && !boxes[i].other ? 'pointer' : '';
    dirty = true;
    kick();
  }

  let down = null; // where a press started, to tell a click from a drag
  const el = renderer.domElement;
  el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, button: e.button }; onHover(null, e); });
  el.addEventListener('pointerup', (e) => {
    const d = down;
    down = null;
    if (!d || d.button !== 0 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return;
    const i = boxAt(e);
    if (i >= 0) onPick(boxes[i], e);
  });
  // Hover: at most once a frame, however fast the pointer events come.
  let moved = null;
  function hoverAt(e) {
    moved = null;
    const i = boxAt(e);
    setHover(i);
    onHover(i >= 0 ? boxes[i] : null, e);
  }
  el.addEventListener('pointermove', (e) => {
    stats.moves++;
    if (e.buttons) return; // dragging the camera
    moved = { clientX: e.clientX, clientY: e.clientY };
    kick();
  });
  el.addEventListener('pointerleave', (e) => { moved = null; setHover(-1); onHover(null, e); });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return; // it panned
    const i = boxAt(e);
    if (i >= 0) onMenu(boxes[i], e);
  });

  new ResizeObserver(resize).observe(host);
  resize();
  setView(homeView());

  return {
    /**
     * Draw `list`: boxes {x, z, w, d (ground, 0–100), y (base), h, hsl: [h 0–360, s 0–1, l 0–1],
     * label?: text, prio?: label priority}, or ring sectors {sector: true, a0, a1 (radians,
     * clockwise from 12 o'clock), r1, r2 (from the middle; 50 reaches the ground's edge), and the
     * same y, h, hsl, label, prio}, or shapes {tris, bound, peak, across (see above), and the same
     * y, h, hsl, label, prio}. The camera stays put while `newKey` stays the same.
     */
    show(list, newKey) {
      measureNow(); // just shown: frame the view for the size it has now
      stats.shows++;
      boxes = list;
      const boxIdx = [], sectorIdx = [];
      list.forEach((b, i) => (b.sector || b.tris ? sectorIdx : boxIdx).push(i));
      instanceOf = new Int32Array(list.length).fill(-1);
      itemOf = Int32Array.from(boxIdx);
      if (!mesh || mesh.instanceMatrix.count < boxIdx.length) {
        if (mesh) { scene.remove(mesh); mesh.dispose(); }
        mesh = new InstancedMesh(geometry, material, Math.max(256, Math.ceil(boxIdx.length * 1.25)));
        scene.add(mesh);
      }
      mesh.count = boxIdx.length;
      colors.length = list.length;
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        colors[i] = (colors[i] || new Color()).setHSL(b.hsl[0] / 360, b.hsl[1], b.hsl[2], SRGBColorSpace);
      }
      boxIdx.forEach((i, k) => {
        const b = list[i];
        instanceOf[i] = k;
        m4.makeScale(b.w, b.h, b.d).setPosition(b.x + b.w / 2 - 50, b.y, b.z + b.d / 2 - 50);
        mesh.setMatrixAt(k, m4);
        mesh.setColorAt(k, colors[i]);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingBox();
      mesh.computeBoundingSphere();
      if (sectors) { scene.remove(sectors.mesh); sectors.mesh.geometry.dispose(); sectors = null; }
      if (sectorIdx.length) {
        const sg = sectorGeometry(list, sectorIdx);
        sectors = { ...sg, mesh: new Mesh(sg.geometry, sectorMaterial) };
        scene.add(sectors.mesh);
        for (const i of sectorIdx) paint(i, colors[i]);
      }
      applyLift();
      setFit(list);
      makeLabels(list);
      hovered = -1;
      if (newKey !== key) { key = newKey; setView(homeView()); }
      dirty = true;
      kick();
    },
    /** Fly towards `box` (from `show`'s list); resolves when there. */
    flyTo(b) {
      const target = new Vector3(...topOf(b));
      const dir = camera.position.clone().sub(controls.target).normalize();
      if (dir.y < 0.55) { dir.y = 0.55; dir.normalize(); } // look down on it
      const dist = Math.max(4, sizeOf(b) * 1.25);
      return moveTo({ target, position: target.clone().add(dir.multiplyScalar(dist)) });
    },
    home() { return moveTo(homeView()); },
    /** Lie flat, seen straight down, framed like the 2D chart (`pad` pixels from each edge). */
    flat(pad = 8) {
      measureNow();
      lifting = null;
      lift = 0;
      applyLift();
      setView(flatView(pad));
      dirty = true;
      kick();
    },
    /** Stand up (from flat) while the camera turns to the starting view; resolves when done. */
    rise(ms = 1100) {
      return Promise.all([setLift(1, ms), moveTo(homeView(), ms)]);
    },
    /** Lie down flat while the camera turns to look straight down, as `flat`; resolves when done. */
    sink(pad = 8, ms = 900) {
      measureNow();
      return Promise.all([setLift(0, ms), moveTo(flatView(pad), ms)]);
    },
    /** Stand up (at once), seen from the front as a 2D side view: `spec` as `sideView` takes it. */
    side(spec) {
      measureNow();
      lifting = null;
      lift = 1;
      applyLift();
      setView(sideView(spec));
      dirty = true;
      kick();
    },
    /** Turn the camera to the front, as `side`; resolves when done. */
    toSide(spec, ms = 900) {
      measureNow();
      return moveTo(sideView(spec), ms);
    },
    top() { return moveTo(topView()); },
    redraw() { dirty = true; kick(); },
    /** The browser draws without the graphics card: moving the view may be slow. */
    software,
  };
}
