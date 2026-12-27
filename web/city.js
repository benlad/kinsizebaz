// City: the folder as a 3D city, drawn with Three.js. app.js lays the boxes out (the treemap
// layout, raised a level per folder) and handles what they mean; this module draws them and
// handles the camera, picking and labels. Loaded the first time the City tab opens.
import {
  BoxGeometry, Color, DirectionalLight, HemisphereLight, InstancedMesh, MOUSE, Matrix4,
  MeshLambertMaterial, OrbitControls, PerspectiveCamera, Raycaster, SRGBColorSpace, Scene, TOUCH,
  Vector2, Vector3, WebGLRenderer,
} from './vendor/three.min.js';

const FOV = 45;
const MARGIN = 0.9; // the starting view keeps the city within this much of the canvas (1 = edge to edge)
const FIT_BOXES = 400; // the starting view frames the tallest this many boxes (and the ground)
const VIEW_DIR = new Vector3(0.42, 0.78, 0.98).normalize(); // the starting view: from the front right, above
const MAX_LABELS = 60; // shown at once
const LABEL_POOL = 160; // boxes that can have a label: the biggest
const LABEL_MAX_W = 220;
const SLOW_MS = 40; // frames slower than this while moving lower the resolution
const MIN_LABEL_PX = 46; // a block narrower than this on screen gets no label
const FLY_MS = 450;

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
  let mesh = null;
  let boxes = [];
  let key = null;
  let hovered = -1;
  let dirty = true;
  let raf = 0;
  let tween = null;
  const colors = []; // each box's own colour, to undo the hover highlight
  const tmp = new Color();
  const m4 = new Matrix4();

  // ---- camera ----
  // What the camera frames: the ground's corners and the top corners of the tallest boxes.
  let fitPoints = [];
  let fitCenter = new Vector3(0, 4, 0);
  const probe = new PerspectiveCamera(FOV, 1, 0.5, 4000);
  const pt = new Vector3();

  /** Put the probe camera at `dist` from `target` along `dir`; the bounds of `fitPoints` on its screen. */
  function probeAt(dir, target, dist) {
    probe.position.copy(dir).multiplyScalar(dist).add(target);
    probe.lookAt(target);
    probe.updateMatrixWorld();
    const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, behind: false };
    for (const p of fitPoints) {
      pt.copy(p).project(probe);
      if (pt.z > 1) b.behind = true;
      b.x0 = Math.min(b.x0, pt.x); b.x1 = Math.max(b.x1, pt.x);
      b.y0 = Math.min(b.y0, pt.y); b.y1 = Math.max(b.y1, pt.y);
    }
    return b;
  }

  /** The view from direction `dir` that frames the city: centred, as close as it fits. */
  function framed(dir, start) {
    // Nothing to frame yet: any view will do (the bounds below would be infinite and give NaN,
    // which the controls keep as their last position and then never see the camera move).
    if (!fitPoints.length) return { target: start.clone(), position: dir.clone().multiplyScalar(200).add(start) };
    probe.aspect = camera.aspect;
    probe.updateProjectionMatrix();
    const target = start.clone();
    const fits = (dist) => {
      const b = probeAt(dir, target, dist);
      return !b.behind && Math.max(-b.x0, b.x1, -b.y0, b.y1) <= MARGIN;
    };
    let dist = 200;
    for (let pass = 0; pass < 3; pass++) {
      let lo = 1, hi = 4000;
      for (let i = 0; i < 28; i++) { const mid = (lo + hi) / 2; if (fits(mid)) hi = mid; else lo = mid; }
      dist = hi;
      // Move the target so the city sits in the middle of the screen, then fit again.
      const b = probeAt(dir, target, dist);
      const hh = dist * Math.tan((FOV * Math.PI) / 360), hw = hh * probe.aspect;
      const right = new Vector3().setFromMatrixColumn(probe.matrixWorld, 0);
      const up = new Vector3().setFromMatrixColumn(probe.matrixWorld, 1);
      target.addScaledVector(right, ((b.x0 + b.x1) / 2) * hw).addScaledVector(up, ((b.y0 + b.y1) / 2) * hh);
    }
    return { target, position: dir.clone().multiplyScalar(dist).add(target) };
  }
  const homeView = () => framed(VIEW_DIR, fitCenter);
  const topView = () => framed(new Vector3(0, 1, 0.0001).normalize(), new Vector3(fitCenter.x, 0, fitCenter.z));

  /** The points to frame for boxes `list` (ground coordinates 0–100). */
  function setFit(list) {
    if (!list.length) return;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const b of list) { x0 = Math.min(x0, b.x); x1 = Math.max(x1, b.x + b.w); z0 = Math.min(z0, b.z); z1 = Math.max(z1, b.z + b.d); }
    const tall = list.slice().sort((a, b) => b.y + b.h - (a.y + a.h)).slice(0, FIT_BOXES);
    fitPoints = [];
    for (const [x, z] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1]]) fitPoints.push(new Vector3(x - 50, 0, z - 50));
    for (const b of tall) {
      const top = b.y + b.h;
      for (const [x, z] of [[b.x, b.z], [b.x + b.w, b.z], [b.x, b.z + b.d], [b.x + b.w, b.z + b.d]]) fitPoints.push(new Vector3(x - 50, top, z - 50));
    }
    fitCenter = new Vector3((x0 + x1) / 2 - 50, 0, (z0 + z1) / 2 - 50);
  }

  function setView(v) {
    tween = null;
    controls.target.copy(v.target);
    camera.position.copy(v.position);
    controls.update();
    dirty = true;
  }

  /** Move the camera to `v` smoothly; resolves when it gets there. */
  function moveTo(v, ms = FLY_MS) {
    if (tween) tween.done();
    return new Promise((resolve) => {
      tween = {
        t0: performance.now(), ms,
        p0: camera.position.clone(), t0v: controls.target.clone(), p1: v.position, t1v: v.target,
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
    if (!W || !H) return; // the tab is hidden: stop until shown again
    if (moved) hoverAt(moved);
    if (tween) {
      const t = Math.min(1, (now - tween.t0) / tween.ms);
      const k = ease(t);
      camera.position.lerpVectors(tween.p0, tween.p1, k);
      controls.target.lerpVectors(tween.t0v, tween.t1v, k);
      dirty = true;
      if (t === 1) { const done = tween.done; tween = null; done(); }
    }
    if (controls.update()) dirty = true;
    if (DEBUG) stats.ticks++;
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
    raf = requestAnimationFrame(frame);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(frame); }
  controls.addEventListener('change', () => { stats.changes++; dirty = true; kick(); });

  // ---- labels ----
  // Each of the biggest boxes has its own label, measured once when the boxes change: reading a
  // size while moving would make the browser lay out the page for every label, every frame.
  const v3 = new Vector3();
  const toScreen = (x, y, z) => {
    v3.set(x, y, z).project(camera);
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
        return { box: { ...b, x: b.x - 50, z: b.z - 50 }, el, shown: true, maxW: 0 };
      });
    for (const l of labelled) { l.w = l.el.offsetWidth + 1; l.h = l.el.offsetHeight; } // one layout for all
    for (const l of labelled) { l.el.hidden = true; l.shown = false; }
  }

  function placeLabels() {
    const taken = [];
    let n = 0;
    for (const l of labelled) {
      const b = l.box;
      let show = false;
      if (n < MAX_LABELS) {
        const top = b.y + b.h;
        const c = toScreen(b.x + b.w / 2, top, b.z + b.d / 2);
        if (!c.behind && c.x >= 0 && c.y >= 0 && c.x <= W && c.y <= H) {
          // How wide the block's top looks: the wider of its two diagonals.
          const a = toScreen(b.x, top, b.z), e = toScreen(b.x + b.w, top, b.z + b.d);
          const f = toScreen(b.x + b.w, top, b.z), g = toScreen(b.x, top, b.z + b.d);
          const span = Math.max(Math.abs(a.x - e.x), Math.abs(f.x - g.x));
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
    if (!mesh || !boxes.length) return null;
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObject(mesh, false)[0];
    return hit && hit.instanceId != null ? hit.instanceId : -1;
  }

  function setHover(i) {
    if (i === hovered || !mesh) return;
    if (hovered >= 0 && hovered < boxes.length) mesh.setColorAt(hovered, colors[hovered]);
    hovered = i;
    if (i >= 0) {
      const hsl = {};
      colors[i].getHSL(hsl);
      mesh.setColorAt(i, tmp.copy(colors[i]).offsetHSL(0, 0.05, hsl.l > 0.6 ? -0.14 : 0.14));
    }
    mesh.instanceColor.needsUpdate = true;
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
     * label?: text, prio?: label priority}. The camera stays put while `newKey` stays the same.
     */
    show(list, newKey) {
      stats.shows++;
      boxes = list;
      if (!mesh || mesh.instanceMatrix.count < list.length) {
        if (mesh) { scene.remove(mesh); mesh.dispose(); }
        mesh = new InstancedMesh(geometry, material, Math.max(256, Math.ceil(list.length * 1.25)));
        scene.add(mesh);
      }
      mesh.count = list.length;
      colors.length = list.length;
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        m4.makeScale(b.w, b.h, b.d).setPosition(b.x + b.w / 2 - 50, b.y, b.z + b.d / 2 - 50);
        mesh.setMatrixAt(i, m4);
        colors[i] = (colors[i] || new Color()).setHSL(b.hsl[0] / 360, b.hsl[1], b.hsl[2], SRGBColorSpace);
        mesh.setColorAt(i, colors[i]);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingBox();
      mesh.computeBoundingSphere();
      setFit(list);
      makeLabels(list);
      hovered = -1;
      if (newKey !== key) { key = newKey; setView(homeView()); }
      dirty = true;
      kick();
    },
    /** Fly towards `box` (from `show`'s list); resolves when there. */
    flyTo(b) {
      const target = new Vector3(b.x + b.w / 2 - 50, b.y + b.h, b.z + b.d / 2 - 50);
      const dir = camera.position.clone().sub(controls.target).normalize();
      if (dir.y < 0.55) { dir.y = 0.55; dir.normalize(); } // look down on it
      const dist = Math.max(4, Math.max(b.w, b.d) * 1.25);
      return moveTo({ target, position: target.clone().add(dir.multiplyScalar(dist)) });
    },
    home() { return moveTo(homeView()); },
    top() { return moveTo(topView()); },
    redraw() { dirty = true; kick(); },
    /** The browser draws without the graphics card: moving the view may be slow. */
    software,
  };
}
