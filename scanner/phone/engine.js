// Runs off the main thread: reads the markers, places every photo, and turns depth maps into a solid.
// World frame: millimetres, origin at the disc centre, +Z up. Cameras: x = K (R X + t).
/* global importScripts, cv, Disc */
importScripts('disc.js');
const CV_URLS = ['https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js',
  'https://unpkg.com/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js'];
let detector, frames = new Map(), cams = [], T = 0;

class ScanError extends Error {}

const ready = (async () => {
  let ok = false;
  for (const u of CV_URLS) { try { importScripts(u); ok = true; break; } catch (e) { console.warn(e); } }
  if (!ok) throw new ScanError('The scanner needs the internet the first time it opens. Connect, then reload.');
  let c = self.cv;
  if (c instanceof Promise) c = await c;
  else if (!c.Mat) await new Promise(r => { c.onRuntimeInitialized = r; });
  self.cv = c;
  const p = new c.aruco_DetectorParameters();
  p.cornerRefinementMethod = 1; p.cornerRefinementWinSize = 4; p.adaptiveThreshWinSizeMax = 43; p.minMarkerPerimeterRate = .015;
  detector = new c.aruco_ArucoDetector(c.getPredefinedDictionary(c.DICT_4X4_50), p, new c.aruco_RefineParameters(10, 3, true));
})();

// ---- markers and camera positions ----------------------------------------------------------
function detect(gray, w, h) {
  const m = new cv.Mat(h, w, cv.CV_8UC1), corners = new cv.MatVector(), ids = new cv.Mat();
  m.data.set(gray);
  detector.detectMarkers(m, corners, ids);
  const out = {}, seen = {};
  for (let i = 0; i < corners.size(); i++) {
    const id = ids.data32S[i], c = corners.get(i);
    seen[id] = (seen[id] || 0) + 1;
    if (id < Disc.N) out[id] = Array.from(c.data32F);
    c.delete();
  }
  for (const id in seen) if (seen[id] > 1) delete out[id];
  m.delete(); corners.delete(); ids.delete();
  return out;
}
function points(marks) {
  const o = [], q = [];
  for (const id in marks) { for (const [x, y] of Disc.corners(+id)) o.push(x, y, 0); q.push(...marks[id]); }
  return [cv.matFromArray(o.length / 3, 1, cv.CV_32FC3, o), cv.matFromArray(q.length / 2, 1, cv.CV_32FC2, q)];
}
function rot(rvec) {
  const R = new cv.Mat(); cv.Rodrigues(rvec, R); const a = Array.from(R.data64F); R.delete(); return a;
}
/** Rough direction the photo was taken from: degrees around the disc and above it. */
function where(marks, w, h) {
  const f = .8 * Math.max(w, h), [o, q] = points(marks);
  const K = cv.matFromArray(3, 3, cv.CV_64F, [f, 0, w / 2, 0, f, h / 2, 0, 0, 1]), d = cv.Mat.zeros(1, 5, cv.CV_64F), r = new cv.Mat(), t = new cv.Mat();
  let out = null;
  if (cv.solvePnP(o, q, K, d, r, t)) {
    const R = rot(r), v = t.data64F, C = [0, 1, 2].map(k => -(R[k] * v[0] + R[k + 3] * v[1] + R[k + 6] * v[2])), n = Math.hypot(...C);
    out = { az: (Math.atan2(C[1], C[0]) * 180 / Math.PI + 360) % 360, el: Math.asin(C[2] / n) * 180 / Math.PI };
  }
  for (const m of [o, q, K, d, r, t]) m.delete();
  return out && out.el > 3 ? out : null;
}
/** Contrast across the marker edges; falls when the phone moves too fast. */
function sharpness(g, w, h, marks) {
  let best = [];
  for (const id in marks) {
    const c = marks[id];
    for (let e = 0; e < 4; e++) {
      const a = e * 2, b = (e * 2 + 2) % 8, mx = (c[a] + c[b]) / 2, my = (c[a + 1] + c[b + 1]) / 2, L = Math.hypot(c[b] - c[a], c[b + 1] - c[a + 1]) || 1;
      const nx = (c[b + 1] - c[a + 1]) / L, ny = -(c[b] - c[a]) / L, at = s => g[Math.min(h - 1, Math.max(0, Math.round(my + ny * s))) * w + Math.min(w - 1, Math.max(0, Math.round(mx + nx * s)))];
      const near = Math.abs(at(1.2) - at(-1.2)), far = Math.abs(at(4) - at(-3)); if (far > 30) best.push(Math.min(1.2, near / far));
    }
  }
  best.sort((x, y) => x - y); return best.length ? best[best.length >> 2] : 0; // the weakest quarter shows blur in any direction
}

/** Lens and exact camera position for every photo, from all the markers at once. */
function solve(scale) {
  const groups = {};
  for (const [id, f] of frames) (groups[f.w + 'x' + f.h] ||= []).push({ id, ...f });
  cams = []; let worst = 0;
  for (const list0 of Object.values(groups)) {
    let list = list0;
    if (list.length < 8) continue;
    const { w, h } = list[0];
    for (let pass = 0; pass < 2; pass++) {
      const O = new cv.MatVector(), Q = new cv.MatVector(), tmp = [];
      for (const f of list) { const [o, q] = points(f.marks); O.push_back(o); Q.push_back(q); tmp.push(o, q); }
      const f0 = .8 * Math.max(w, h), K = cv.matFromArray(3, 3, cv.CV_64F, [f0, 0, (w - 1) / 2, 0, f0, (h - 1) / 2, 0, 0, 1]), D = cv.Mat.zeros(1, 5, cv.CV_64F);
      const rv = new cv.MatVector(), tv = new cv.MatVector(), s1 = new cv.Mat(), s2 = new cv.Mat(), pe = new cv.Mat();
// Written as numbers because the browser build's CALIB_ names carry the fisheye module's values:
      // start from our guess, square pixels, centred lens, no tangential, k2 or k3 distortion.
      const flags = 1 | 2 | 4 | 8 | 64 | 128;
      cv.calibrateCameraExtended(O, Q, new cv.Size(w, h), K, D, rv, tv, s1, s2, pe, flags);
      const f = K.data64F[0], k1 = D.data64F[0], err = Array.from(pe.data64F), med = [...err].sort((a, b) => a - b)[err.length >> 1], lim = Math.max(3 * med, 1);
      const got = list.map((fr, i) => { const r = rv.get(i), t = tv.get(i), o = { id: fr.id, w, h, f, k1, cx: (w - 1) / 2, cy: (h - 1) / 2, R: rot(r), t: Array.from(t.data64F).map(x => x * scale) }; r.delete(); t.delete(); return o; }).filter((_, i) => err[i] <= lim);
      for (const m of [...tmp, O, Q, K, D, rv, tv, s1, s2, pe]) m.delete();
      if (!(f > .4 * Math.max(w, h) && f < 5 * Math.max(w, h))) throw new ScanError('The phone’s lens could not be worked out. Scan again, looking down at the disc more.');
      const drop = list.length - got.length;
      if (!pass && drop && got.length >= 8) { const ids = new Set(got.map(g => g.id)); list = list.filter(x => ids.has(x.id)); continue; }
      cams.push(...got); worst = Math.max(worst, med); break;
    }
  }
  if (cams.length < 12) throw new ScanError(`Only ${cams.length} photos could be placed, and at least 12 are needed. Keep the whole disc in view, well lit, and use one zoom setting throughout.`);
  for (const c of cams) c.C = [0, 1, 2].map(k => -(c.R[k] * c.t[0] + c.R[k + 3] * c.t[1] + c.R[k + 6] * c.t[2]));
  return { used: cams.length, error: worst };
}

// ---- square crops around the object, with lens distortion removed ---------------------------
function crops(region, size, limit) {
  T = size;
  const use = cams.length <= limit ? cams : [...Array(limit)].map((_, i) => cams[Math.floor(i * cams.length / limit)]);
  const data = new Uint8Array(use.length * T * T), out = [];
  use.forEach((c, n) => {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, z0 = 1e9, z1 = 0;
    for (let i = 0; i < 48; i++) {
      const a = i * Math.PI / 12, X = [region.r * Math.cos(a), region.r * Math.sin(a), i < 24 ? region.z0 : region.z1];
      const p = [0, 3, 6].map((k, j) => c.R[k] * X[0] + c.R[k + 1] * X[1] + c.R[k + 2] * X[2] + c.t[j]), z = Math.max(p[2], 1);
      const u = c.f * p[0] / z + c.cx, v = c.f * p[1] / z + c.cy;
      x0 = Math.min(x0, u); x1 = Math.max(x1, u); y0 = Math.min(y0, v); y1 = Math.max(y1, v); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    }
    x0 = Math.max(x0, 0); y0 = Math.max(y0, 0); x1 = Math.min(x1, c.w - 1); y1 = Math.min(y1, c.h - 1);
    const side = Math.max(x1 - x0, y1 - y0, 32) + 12, s = side / T, ox = (x0 + x1 - side) / 2, oy = (y0 + y1 - side) / 2;
    const g = frames.get(c.id).gray, taps = Math.max(1, Math.round(s)), at = n * T * T;
    for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
      let sum = 0;
      for (let b = 0; b < taps; b++) for (let a = 0; a < taps; a++) {
        const u = ox + (x + (a + .5) / taps - .5) * s, v = oy + (y + (b + .5) / taps - .5) * s;
        const px = (u - c.cx) / c.f, py = (v - c.cy) / c.f, k = 1 + c.k1 * (px * px + py * py);
        const sx = px * k * c.f + c.cx, sy = py * k * c.f + c.cy;
        if (sx < 0 || sy < 0 || sx >= c.w - 1 || sy >= c.h - 1) continue;
        const ix = sx | 0, iy = sy | 0, fx = sx - ix, fy = sy - iy, i = iy * c.w + ix;
        sum += (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + c.w] * (1 - fx) + g[i + c.w + 1] * fx) * fy;
      }
      data[at + y * T + x] = sum / (taps * taps) + .5;
    }
    out.push({ id: c.id, size: c.w + 'x' + c.h, f: c.f / s, cx: (c.cx - ox) / s, cy: (c.cy - oy) / s, R: c.R, t: c.t, C: c.C, ox, oy, s, near: z0, far: z1 });
  });
  return { views: out, data };
}

// ---- points: keep only depths that several photos agree on -----------------------------------
function cloud(views, depths, region, minZ) {
  const mid = [0, 0, (region.z0 + region.z1) / 2], dir = views.map(v => { const d = v.C.map((c, i) => c - mid[i]), n = Math.hypot(...d); return d.map(x => x / n); });
  const P = [], N = [];
  const back = (v, x, y, z) => { const a = (x - v.cx) / v.f * z - v.t[0], b = (y - v.cy) / v.f * z - v.t[1], c = z - v.t[2], R = v.R; return [R[0] * a + R[3] * b + R[6] * c, R[1] * a + R[4] * b + R[7] * c, R[2] * a + R[5] * b + R[8] * c]; };
  views.forEach((v, i) => {
    const D = depths[i], near = views.map((_, j) => [Math.acos(Math.min(1, dir[i][0] * dir[j][0] + dir[i][1] * dir[j][1] + dir[i][2] * dir[j][2])) * 57.3, j]).filter(a => a[0] > 3 && a[0] < 38).sort((a, b) => a[0] - b[0]).slice(0, 8).map(a => a[1]);
    for (let y = 3; y < T - 3; y++) for (let x = 3; x < T - 3; x++) {
      const z = D[y * T + x]; if (!z) continue;
      const X = back(v, x, y, z); if (X[2] < minZ) continue;
      let n = 1, sx = X[0], sy = X[1], sz = X[2]; const tol = .006 * z;
      for (const j of near) {
        const w = views[j], R = w.R, c = R[6] * X[0] + R[7] * X[1] + R[8] * X[2] + w.t[2];
        const px = Math.round(w.f * (R[0] * X[0] + R[1] * X[1] + R[2] * X[2] + w.t[0]) / c + w.cx), py = Math.round(w.f * (R[3] * X[0] + R[4] * X[1] + R[5] * X[2] + w.t[1]) / c + w.cy);
        if (px < 0 || py < 0 || px >= T || py >= T) continue;
        const dj = depths[j][py * T + px];
        if (dj && Math.abs(dj - c) < tol) { const Y = back(w, px, py, dj); sx += Y[0]; sy += Y[1]; sz += Y[2]; n++; }
      }
      if (n < 3 || sz / n < minZ) continue;
      // Normal from the depths around this pixel.
      const lim = .02 * z, d = (dx, dy) => { const q = D[(y + dy) * T + x + dx]; return q && Math.abs(q - z) < lim ? back(v, x + dx, y + dy, q) : null; };
      let ax = null, ay = null;
      for (const s of [3, 2, 1]) { ax ||= pair(d(s, 0), d(-s, 0)); ay ||= pair(d(0, s), d(0, -s)); }
      if (!ax || !ay) continue;
      let nx = ax[1] * ay[2] - ax[2] * ay[1], ny = ax[2] * ay[0] - ax[0] * ay[2], nz = ax[0] * ay[1] - ax[1] * ay[0]; const L = Math.hypot(nx, ny, nz); if (!L) continue;
      const s = (nx * (v.C[0] - X[0]) + ny * (v.C[1] - X[1]) + nz * (v.C[2] - X[2])) < 0 ? -1 / L : 1 / L;
      if (sz / n < SKIRT + 1 && nz * s > .7) continue;                  // disc paper seen past the object's edge
      P.push(sx / n, sy / n, sz / n); N.push(nx * s, ny * s, nz * s);
    }
  });
  return { P: Float32Array.from(P), N: Float32Array.from(N) };
}
const pair = (a, b) => a && b ? [a[0] - b[0], a[1] - b[1], a[2] - b[2]] : null;

// Closer to the disc than this (mm), paper and object blur together. The walls are carried straight down instead.
const SKIRT = 2.5;

/** Drop stray clumps. Returns the cleaned cloud and its bounds. */
function clean(c, cell) {
  const { P, N } = c, map = new Map(), n = P.length / 3, key = new Float64Array(n), k = (x, y, z) => (x + 500) * 1e6 + (y + 500) * 1e3 + z + 500;
  for (let i = 0; i < n; i++) { key[i] = k(Math.floor(P[3 * i] / cell), Math.floor(P[3 * i + 1] / cell), Math.floor(P[3 * i + 2] / cell)); map.set(key[i], (map.get(key[i]) || 0) + 1); }
  for (const [q, m] of map) if (m < 3) map.delete(q);
  const lab = new Map(), size = [];
  for (const q0 of map.keys()) {
    if (lab.has(q0)) continue;
    const id = size.length, st = [q0]; size.push(0); lab.set(q0, id);
    while (st.length) { const q = st.pop(); size[id] += map.get(q); for (let a = -1; a < 2; a++) for (let b = -1; b < 2; b++) for (let e = -1; e < 2; e++) { const r = q + a * 1e6 + b * 1e3 + e; if (map.has(r) && !lab.has(r)) { lab.set(r, id); st.push(r); } } }
  }
  const min = .03 * Math.max(0, ...size), A = [], B = [], lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9]; let r = 0;
  for (let i = 0; i < n; i++) {
    const l = lab.get(key[i]); if (l === undefined || size[l] < min) continue;
    for (let j = 0; j < 3; j++) { const v = P[3 * i + j]; A.push(v); B.push(N[3 * i + j]); lo[j] = Math.min(lo[j], v); hi[j] = Math.max(hi[j], v); }
    r = Math.max(r, Math.hypot(P[3 * i], P[3 * i + 1]));
  }
  return { P: Float32Array.from(A), N: Float32Array.from(B), lo, hi, r };
}

// ---- solid: Poisson surface on a regular grid ------------------------------------------------
function solid(c, cells, report) {
  const { P, N, lo, hi } = c, ext = [hi[0] - lo[0], hi[1] - lo[1], hi[2]];
  let h = Math.max(.3, Math.cbrt((ext[0] * 1.15) * (ext[1] * 1.15) * (ext[2] * 1.1) / cells));
  const pad = 6, up = v => Math.ceil(v / 8) * 8, nx = up(ext[0] / h + 2 * pad), ny = up(ext[1] / h + 2 * pad), nz = up(ext[2] / h + 2 * pad);
  // Cell centres. The bed, z = 0, falls exactly between two layers.
  const o = [(lo[0] + hi[0]) / 2 - (nx - 1) / 2 * h, (lo[1] + hi[1]) / 2 - (ny - 1) / 2 * h, (.5 - pad) * h], n = nx * ny * nz, sy = nx, sz = nx * ny;
  const W = new Float32Array(n), V = [0, 1, 2].map(() => new Float32Array(n));
  const splat = (p, q, w) => {
    const x = (p[0] - o[0]) / h, y = (p[1] - o[1]) / h, z = (p[2] - o[2]) / h, i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
    if (i < 0 || j < 0 || k < 0 || i > nx - 2 || j > ny - 2 || k > nz - 2) return;
    const fx = x - i, fy = y - j, fz = z - k;
    for (let m = 0; m < 8; m++) { const g = w * (m & 1 ? fx : 1 - fx) * (m & 2 ? fy : 1 - fy) * (m & 4 ? fz : 1 - fz), at = i + (m & 1) + (j + (m >> 1 & 1)) * sy + (k + (m >> 2)) * sz; W[at] += g; V[0][at] += g * q[0]; V[1][at] += g * q[1]; V[2][at] += g * q[2]; }
  };
  for (let i = 0; i < P.length; i += 3) splat([P[i], P[i + 1], P[i + 2]], [N[i], N[i + 1], N[i + 2]], 1);
  let sum = 0, cnt = 0; for (let i = 0; i < n; i++) if (W[i] > .2) { sum += W[i]; cnt++; }
  const typical = Math.max(.3, sum / Math.max(1, cnt));
  footprint(P, h, o, nx, ny).forEach((on, i) => { if (on) splat([o[0] + (i % nx) * h, o[1] + Math.floor(i / nx) * h, 0], [0, 0, -1], typical * 2); });
  for (let i = 0; i < n; i++) { const w = W[i]; if (w < .05 * typical) { W[i] = V[0][i] = V[1][i] = V[2][i] = 0; continue; } const s = w / (w + .25 * typical); for (const a of V) a[i] *= s / w; W[i] = s; }
  // laplacian(x) - a W x = -div V, so that x is positive inside and zero on the measured surface
  const f = new Float32Array(n);
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) { const q = i + j * sy + k * sz; f[q] = -.5 * (V[0][q + 1] - V[0][q - 1] + V[1][q + sy] - V[1][q - sy] + V[2][q + sz] - V[2][q - sz]); }
  V.length = 0;
  for (let i = 0; i < n; i++) W[i] *= .5;
  const levels = [{ nx, ny, nz, f, w: W, x: new Float32Array(n) }];
  for (let l = levels[0]; l.nx % 2 === 0 && l.ny % 2 === 0 && l.nz % 2 === 0 && Math.min(l.nx, l.ny, l.nz) > 4;) { const m = { nx: l.nx / 2, ny: l.ny / 2, nz: l.nz / 2 }, s = m.nx * m.ny * m.nz; m.x = new Float32Array(s); m.f = new Float32Array(s); m.w = new Float32Array(s); shrink(l, l.w, m, m.w, .5); levels.push(m); l = m; }
  const cycle = i => {
    const l = levels[i]; if (i === levels.length - 1) return relax(l, 40);
    relax(l, 2); const m = levels[i + 1]; shrink(l, residual(l), m, m.f, .5); m.x.fill(0); cycle(i + 1); if (i > 0) cycle(i + 1); grow(m, l); relax(l, 2);
  };
  for (let i = 0; i < 9; i++) { cycle(0); report(i / 9); }
  const x = levels[0].x;
  for (let q = 0; q < pad * sz; q++) x[q] = -1;                       // nothing below the bed
  tidy(x, nx, ny, nz);
  return nets(x, nx, ny, nz, o, h);
}
function relax(l, times) {
  const { nx, ny, nz, f, w, x } = l, sy = nx, sz = nx * ny;
  for (let s = 0; s < times * 2; s++) for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = (j + k + s) & 1; i < nx; i += 2) {
    const q = i + j * sy + k * sz; let a = 0, c = 0;
    if (i) { a += x[q - 1]; c++; } if (i < nx - 1) { a += x[q + 1]; c++; } if (j) { a += x[q - sy]; c++; } if (j < ny - 1) { a += x[q + sy]; c++; } if (k) { a += x[q - sz]; c++; } if (k < nz - 1) { a += x[q + sz]; c++; }
    x[q] = (a - f[q]) / (c + w[q]);
  }
}
function residual(l) {
  const { nx, ny, nz, f, w, x } = l, sy = nx, sz = nx * ny, r = new Float32Array(x.length);
  for (let k = 0, q = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, q++) {
    let a = 0, c = 0;
    if (i) { a += x[q - 1]; c++; } if (i < nx - 1) { a += x[q + 1]; c++; } if (j) { a += x[q - sy]; c++; } if (j < ny - 1) { a += x[q + sy]; c++; } if (k) { a += x[q - sz]; c++; } if (k < nz - 1) { a += x[q + sz]; c++; }
    r[q] = f[q] - a + (c + w[q]) * x[q];
  }
  return r;
}
/** Sum of the 8 children times g. With g = 1/2 this is their mean times 4, for a grid twice as coarse. */
function shrink(l, a, m, b, g) {
  b.fill(0);
  for (let k = 0, q = 0; k < l.nz; k++) for (let j = 0; j < l.ny; j++) for (let i = 0; i < l.nx; i++, q++) b[(i >> 1) + ((j >> 1) + (k >> 1) * m.ny) * m.nx] += a[q] * g;
}
function grow(m, l) {
  const cl = (v, n) => v < 0 ? 0 : v >= n ? n - 1 : v;
  for (let k = 0, q = 0; k < l.nz; k++) { const k0 = k >> 1, k1 = cl(k & 1 ? k0 + 1 : k0 - 1, m.nz); for (let j = 0; j < l.ny; j++) { const j0 = j >> 1, j1 = cl(j & 1 ? j0 + 1 : j0 - 1, m.ny), a = (j0 + k0 * m.ny) * m.nx, b = (j1 + k0 * m.ny) * m.nx, c = (j0 + k1 * m.ny) * m.nx, d = (j1 + k1 * m.ny) * m.nx; for (let i = 0; i < l.nx; i++, q++) { const i0 = i >> 1, i1 = cl(i & 1 ? i0 + 1 : i0 - 1, m.nx), x = m.x; l.x[q] += (27 * x[a + i0] + 9 * (x[a + i1] + x[b + i0] + x[c + i0]) + 3 * (x[b + i1] + x[c + i1] + x[d + i0]) + x[d + i1]) / 64; } } }
}
/** Cells under the object. No photo sees there, so it is closed with a flat base. */
function footprint(P, h, o, nx, ny) {
  let g = new Uint8Array(nx * ny); const low = Math.max(5, 6 * h), pts = [];
  for (let i = 0; i < P.length; i += 3) if (P[i + 2] < low) { const a = Math.round((P[i] - o[0]) / h), b = Math.round((P[i + 1] - o[1]) / h); if (!g[a + b * nx]) { g[a + b * nx] = 1; pts.push([a, b]); } }
  if (pts.length < 6) return g;
  const R = Math.max(1, Math.min(5, Math.round(4 / h))), morph = (src, on) => { const out = new Uint8Array(src.length).fill(on ? 0 : 1); for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) if (src[x + y * nx] === (on ? 1 : 0)) for (let b = -R; b <= R; b++) for (let a = -R; a <= R; a++) if (a * a + b * b <= R * R && x + a >= 0 && y + b >= 0 && x + a < nx && y + b < ny) out[x + a + (y + b) * nx] = on ? 1 : 0; return out; };
  g = morph(morph(g, true), false);
  const out = new Uint8Array(g.length), st = [0]; out[0] = 1;       // flood from outside; what it cannot reach is filled
  while (st.length) { const q = st.pop(), x = q % nx, y = (q - x) / nx; for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const u = x + a, v = y + b, r = u + v * nx; if (u >= 0 && v >= 0 && u < nx && v < ny && !g[r] && !out[r]) { out[r] = 1; st.push(r); } } }
  let area = 0; const fill = g.map((_, i) => { const on = out[i] ? 0 : 1; area += on; return on; });
  // If the outline never closed, fall back to the convex shape around it.
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = list => { const s = []; for (const p of list) { while (s.length > 1 && (s.at(-1)[0] - s.at(-2)[0]) * (p[1] - s.at(-2)[1]) - (s.at(-1)[1] - s.at(-2)[1]) * (p[0] - s.at(-2)[0]) <= 0) s.pop(); s.push(p); } s.pop(); return s; };
  const H = [...half(pts), ...half([...pts].reverse())]; let ha = 0; H.forEach((p, i) => { const q = H[(i + 1) % H.length]; ha += (p[0] * q[1] - q[0] * p[1]) / 2; });
  if (area >= .4 * ha) return fill;
  return g.map((_, i) => H.every((p, j) => { const q = H[(j + 1) % H.length]; return (q[0] - p[0]) * (Math.floor(i / nx) - p[1]) - (q[1] - p[1]) * (i % nx - p[0]) >= 0; }) ? 1 : 0);
}
/** Keep the main solid, drop specks, and fill hidden hollows. */
function tidy(x, nx, ny, nz) {
  const n = x.length, lab = new Int32Array(n), sy = nx, sz = nx * ny, st = new Int32Array(n), size = [0], edge = [false];
  for (let s = 0; s < n; s++) {
    if (lab[s]) continue;
    const id = size.length, inside = x[s] > 0; let top = 0; st[top++] = s; lab[s] = id; size.push(0); edge.push(false);
    while (top) {
      const q = st[--top], i = q % nx, j = Math.floor(q / nx) % ny, k = Math.floor(q / sz); size[id]++;
      const go = r => { if (!lab[r] && x[r] > 0 === inside) { lab[r] = id; st[top++] = r; } };
      if (i) go(q - 1); else edge[id] = true; if (i < nx - 1) go(q + 1); else edge[id] = true; if (j) go(q - sy); else edge[id] = true; if (j < ny - 1) go(q + sy); else edge[id] = true; if (k) go(q - sz); else edge[id] = true; if (k < nz - 1) go(q + sz); else edge[id] = true;
    }
    size[id] *= inside ? 1 : -1;
  }
  const big = Math.max(...size);
  if (big < 50) throw new ScanError('No solid shape came out of the scan. Add photos, use softer light, or add some pattern to the object.');
  for (let q = 0; q < n; q++) { const s = size[lab[q]]; if (s > 0 && s < .02 * big) x[q] = -.01; else if (s < 0 && !edge[lab[q]]) x[q] = .01; else if (edge[lab[q]] && s > 0) { const i = q % nx, j = Math.floor(q / nx) % ny, k = Math.floor(q / sz); if (!i || !j || !k || i === nx - 1 || j === ny - 1 || k === nz - 1) x[q] = -.01; } }
}
/** Surface nets: one vertex per cell the surface crosses. Repeats until every edge has two faces. */
function nets(x, nx, ny, nz, o, h) {
  const sy = nx, sz = nx * ny;
  for (let round = 0; ; round++) {
    const id = new Int32Array(x.length).fill(-1), v = [], tri = [], cell = [];
    for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
      const q = i + j * sy + k * sz; let m = 0;
      for (let c = 0; c < 8; c++) if (x[q + (c & 1) + (c >> 1 & 1) * sy + (c >> 2) * sz] > 0) m |= 1 << c;
      if (!m || m === 255) continue;
      let a = 0, b = 0, d = 0, n = 0;
      for (let c = 0; c < 8; c++) for (const e of [1, 2, 4]) if (!(c & e) && (m >> c & 1) !== (m >> (c | e) & 1)) {
        const p = x[q + (c & 1) + (c >> 1 & 1) * sy + (c >> 2) * sz], c2 = c | e, r = x[q + (c2 & 1) + (c2 >> 1 & 1) * sy + (c2 >> 2) * sz], t = p / (p - r);
        a += (c & 1) + (e === 1 ? t : 0); b += (c >> 1 & 1) + (e === 2 ? t : 0); d += (c >> 2) + (e === 4 ? t : 0); n++;
      }
      let Z = o[2] + (k + d / n) * h; if (k === 5) Z = 0;           // the layer that straddles the bed
      id[q] = v.length / 3; cell.push(q); v.push(o[0] + (i + a / n) * h, o[1] + (j + b / n) * h, Z);
    }
    for (const q of cell) {
      const i = q % nx, j = Math.floor(q / nx) % ny, k = Math.floor(q / sz), s = x[q] > 0;
      const quad = (a, b, c, d) => s ? tri.push(a, b, c, a, c, d) : tri.push(a, c, b, a, d, c);
      if (j && k && x[q + 1] > 0 !== s) quad(id[q], id[q - sy], id[q - sy - sz], id[q - sz]);
      if (i && k && x[q + sy] > 0 !== s) quad(id[q], id[q - sz], id[q - 1 - sz], id[q - 1]);
      if (i && j && x[q + sz] > 0 !== s) quad(id[q], id[q - 1], id[q - 1 - sy], id[q - sy]);
    }
    const nv = v.length / 3, E = new Map(); let bad = [];
    for (let t = 0; t < tri.length; t += 3) for (let e = 0; e < 3; e++) { const a = tri[t + e], b = tri[t + (e + 1) % 3], key = Math.min(a, b) * nv + Math.max(a, b); E.set(key, (E.get(key) || 0) + 1); }
    for (const [key, c] of E) if (c !== 2) bad.push(Math.floor(key / nv), key % nv);
    if (!bad.length || round > 12) return { v: Float32Array.from(v), f: Uint32Array.from(tri), h, closed: !bad.length };
    for (const b of new Set(bad)) { const q = cell[b]; for (let c = 0; c < 8; c++) { const r = q + (c & 1) + (c >> 1 & 1) * sy + (c >> 2) * sz; if (r >= 6 * sz && x[r] <= 0) x[r] = .02; } } // fill the pinch, but never below the bed
  }
}
/** Taubin smoothing: evens out noise without shrinking. The base stays flat. */
function smooth(m, times) {
  const { v, f } = m, n = v.length / 3, d = new Float32Array(v.length), c = new Uint16Array(n), base = new Uint8Array(n);
  for (let i = 0; i < n; i++) base[i] = Math.abs(v[3 * i + 2]) < 1e-4 ? 1 : 0;
  for (let s = 0; s < times * 2; s++) {
    d.fill(0); c.fill(0); const g = s & 1 ? -.53 : .5;
    for (let t = 0; t < f.length; t += 3) for (let e = 0; e < 3; e++) { const a = f[t + e], b = f[t + (e + 1) % 3]; c[a]++; for (let k = 0; k < 3; k++) d[3 * a + k] += v[3 * b + k]; }
    for (let i = 0; i < n; i++) if (c[i]) for (let k = 0; k < (base[i] ? 0 : 3); k++) v[3 * i + k] += g * (d[3 * i + k] / c[i] - v[3 * i + k]);
  }
}

// ---- messages ------------------------------------------------------------------------------
let raw = null;
const jobs = {
  async ready() { await ready; return true; },
  async look({ gray, w, h, id, keep }) {
    await ready;
    const marks = detect(gray, w, h), count = Object.keys(marks).length, at = count >= 5 ? where(marks, w, h) : null;
    const sharp = count ? sharpness(gray, w, h, marks) : 0;
    if (keep && at) frames.set(id, { gray, w, h, marks });
    return { count, at, sharp, corners: marks };
  },
  drop({ id }) { frames.delete(id); },
  clear() { frames.clear(); cams = []; raw = null; },
  async solve({ scale }) { await ready; return solve(scale); },
  crops({ region, size, limit }) { const r = crops(region, size, limit); return [r, [r.data.buffer]]; },
  bounds({ views, depths, region }) {
    const c = clean(cloud(views, depths, region, 2), 3);
    return { n: c.P.length / 3, lo: c.lo, hi: c.hi, r: c.r };
  },
  build({ views, depths, region, cells }, report) {
    const c = clean(cloud(views, depths, region, SKIRT), 1.5), n = c.P.length / 3;
    if (n < 1500) throw new ScanError('Too little of the object could be measured. It may be shiny, clear or one plain colour. Dust it with dry shampoo, or stick on some patterned tape, and scan again.');
    raw = solid(c, cells, report); smooth(raw, 4);
    return { v: raw.v, f: raw.f, closed: raw.closed, points: n, cell: raw.h };
  }
};
self.onmessage = async e => {
  const { n, job, args } = e.data;
  try {
    let r = await jobs[job](args || {}, p => postMessage({ n, progress: p })), move = [];
    if (Array.isArray(r)) [r, move] = r;
    postMessage({ n, r }, move);
  } catch (x) { console.error(x); postMessage({ n, error: x instanceof ScanError ? x.message : `The scan could not be worked out (${x.message || x}).` }); }
};
