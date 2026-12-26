import { DepthEngine } from './depth.js';
import { Viewer } from './viewer.js';
/* global Disc */

const $ = id => document.getElementById(id), nap = ms => new Promise(r => setTimeout(r, ms));
const SEG = 30, RINGS = [[12, 45], [45, 80]], ENOUGH = 20, MAX = 1600;   // 12-degree steps, two heights
let page = 'home', shots = new Map(), stream = null, run = 0, model = null, viewer = null, toastT;

// ---- the engine, in its own thread ----
const worker = new Worker('engine.js'), waiting = new Map(); let count = 0;
worker.onmessage = ({ data: d }) => { const w = waiting.get(d.n); if (!w) return; if ('progress' in d) return w.report?.(d.progress); waiting.delete(d.n); d.error ? w.no(new Error(d.error)) : w.ok(d.r); };
worker.onerror = e => { const x = new Error('The scanner could not start. Reload the page' + (e.message ? ` (${e.message}).` : '.')); for (const w of waiting.values()) w.no(x); waiting.clear(); };
const ask = (job, args, move = [], report) => new Promise((ok, no) => { const n = ++count; waiting.set(n, { ok, no, report }); worker.postMessage({ n, job, args }, move); });
const engine = ask('ready'); engine.catch(() => {});

function toast(t) { $('toast').textContent = t; $('toast').classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => $('toast').classList.remove('on'), 7000); }
function go(p) { page = p; for (const n of ['home', 'live', 'work', 'result']) $(n).hidden = n !== p; if (p !== 'live') { stream?.getTracks().forEach(t => t.stop()); stream = null; $('v').srcObject = null; } scrollTo(0, 0); }
const awake = async () => { try { await navigator.wakeLock.request('screen'); } catch { /* not offered here */ } };

// ---- settings and saved models, kept on this phone ----
const fields = ['bar', 'bedx', 'bedy', 'bedz'];
try { const s = JSON.parse(localStorage.getItem('scanner') || '{}'); for (const f of fields) if (s[f]) $(f).value = s[f]; } catch { /* private mode */ }
for (const f of fields) $(f).onchange = () => { try { localStorage.setItem('scanner', JSON.stringify(Object.fromEntries(fields.map(f => [f, $(f).value])))); } catch { /* private mode */ } };
const num = (id, a, b, d) => { const v = +$(id).value; return v >= a && v <= b ? v : d; };
const bed = () => [num('bedx', 50, 1000, 220), num('bedy', 50, 1000, 220), num('bedz', 50, 1000, 220)];
const db = new Promise(ok => { try { const r = indexedDB.open('scanner', 1); r.onupgradeneeded = () => r.result.createObjectStore('models', { keyPath: 'id' }); r.onsuccess = () => ok(r.result); r.onerror = () => ok(null); } catch { ok(null); } });
async function store(mode, fn) { const d = await db; if (!d) return null; return new Promise(ok => { try { const t = d.transaction('models', mode), r = fn(t.objectStore('models')); t.oncomplete = () => ok(r.result); t.onerror = t.onabort = () => ok(null); } catch { ok(null); } }); }
async function keep() { if (model) { const r = await store('readwrite', s => s.put(model)); if (r == null) toast('This phone would not store the model. Save the STL before you leave.'); } }
async function home() {
  go('home'); const all = (await store('readonly', s => s.getAll())) || []; if (page !== 'home') return;
  $('saved').hidden = !all.length;
  $('models').replaceChildren(...all.sort((a, b) => b.id - a.id).map(m => { const b = document.createElement('button'), d = document.createElement('span'); b.textContent = m.name; d.textContent = new Date(m.id).toLocaleDateString(); b.append(d); b.onclick = () => { shots.clear(); ask('clear'); result(m); }; return b; }));
}

// ---- taking pictures ----
const pad = document.createElement('canvas'), ctx = pad.getContext('2d', { willReadFrequently: true });
function gray(src, sw, sh) {
  const k = Math.min(1, MAX / Math.max(sw, sh)), w = pad.width = Math.round(sw * k), h = pad.height = Math.round(sh * k); ctx.drawImage(src, 0, 0, w, h);
  const p = ctx.getImageData(0, 0, w, h).data, g = new Uint8Array(w * h); for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (p[i] * 77 + p[i + 1] * 150 + p[i + 2] * 29) >> 8; return { gray: g, w, h };
}
/** Look at one frame; keep it if it is the sharpest yet from its direction. */
let looking = Promise.resolve();                       // the frame being checked; wait for it before using or clearing the photos
function offer(f, freeId) { const p = check(f, freeId); looking = p.catch(() => {}); return p; }
async function check(f, freeId) {
  const id = 'f' + (++count), r = await ask('look', { ...f, id, keep: true }, [f.gray.buffer]); let took = false, slot = null;
  if (r.at) {
    const ring = RINGS.findIndex(([a, b]) => r.at.el >= a && r.at.el < b);
    slot = freeId || (ring < 0 ? null : `${ring}-${Math.floor(r.at.az / 360 * SEG)}`);
    const old = shots.get(slot); if (slot && r.count >= 6 && r.sharp >= .4 && (!old || r.sharp > old.sharp + .08)) { if (old) ask('drop', { id: old.id }); shots.set(slot, { id, sharp: r.sharp }); took = !old; }
    if (shots.get(slot)?.id !== id) ask('drop', { id });
  }
  return { ...r, took, slot };
}
const filled = ring => [...shots.keys()].filter(k => k.startsWith(ring + '-')).length;
function dial(at) {
  const c = $('dial').getContext('2d'), R = 220, turn = at ? -at.az : 0; c.clearRect(0, 0, 440, 440); c.fillStyle = '#0009'; c.beginPath(); c.arc(R, R, 218, 0, 7); c.fill();
  RINGS.forEach((_, ring) => { const r = ring ? 108 : 176; for (let i = 0; i < SEG; i++) { const a = (i * 12 + turn + 90) * Math.PI / 180; c.strokeStyle = shots.has(`${ring}-${i}`) ? '#ff9a5c' : '#ffffff40'; c.lineWidth = 46; c.beginPath(); c.arc(R, R, r, -a - .19, -a + .0); c.stroke(); } });
  if (at) { c.fillStyle = '#fff'; c.beginPath(); c.arc(R, R + (at.el < 45 ? 176 : 108), 15, 0, 7); c.fill(); }
}
function advise(r) {
  const low = filled(0), high = filled(1), n = shots.size; $('make').disabled = n < ENOUGH; $('make').textContent = n < ENOUGH ? `Make it 3D (${n} of ${ENOUGH} photos)` : `Make it 3D from ${n} photos`; let t, bad = false;
  if (r && r.count < 6) { t = r.count ? 'Get the whole disc in the picture.' : 'Point the camera at the marker disc.'; bad = n > 0; }
  else if (r && r.sharp < .4) { t = 'Slow down, or wait for the camera to focus.'; bad = true; }
  else if (r?.at && r.at.el < 12) t = 'Raise the phone a little.'; else if (r?.at && r.at.el >= 80) t = 'Lower the phone a little.';
  else if (low < SEG - 2) t = r?.at && r.at.el >= 45 && low < 6 ? 'Start lower, about a hand above the object.' : 'Circle slowly to fill the outer ring. Photos take themselves.';
  else if (high < SEG - 2) t = r?.at && r.at.el < 45 ? 'Good. Now raise the phone and look further down.' : 'Circle again to fill the inner ring.'; else t = 'That’s everything. Make it 3D.';
  $('msg').textContent = t; $('msg').className = bad ? 'bad' : '';
}
async function live(fresh) {
  if (fresh) { await looking; shots.clear(); await ask('clear').catch(() => {}); model = null; }
  let s;
  try { if (!navigator.mediaDevices?.getUserMedia) throw 0; s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } }); }
  catch { go('home'); return toast('The camera isn’t available yet. If you just allowed it, tap Scan again. Inside the Claude app, open this page in Safari or Chrome, or film the object and tap “Use a video”.'); }
  go('live'); stream = s; const v = $('v'); v.srcObject = s; await v.play().catch(() => {}); awake(); dial(); advise();
  $('msg').textContent = 'Getting the scanner ready';
  try { await engine; } catch (e) { await home(); return toast(e.message); }
  while (page === 'live' && stream === s) {
    if (v.videoWidth) { try { const r = await offer(gray(v, v.videoWidth, v.videoHeight)); if (page !== 'live') break; if (r.took) navigator.vibrate?.(20); dial(r.at); advise(r); } catch (e) { $('msg').textContent = e.message; await nap(1000); } }
    await nap(30);
  }
}
/** Pick the best frames out of a film. */
async function film(file) {
  const v = document.createElement('video'); v.muted = v.playsInline = true; v.preload = 'auto'; v.src = URL.createObjectURL(file);
  await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error('This phone can’t read that video.')); v.load(); setTimeout(() => no(new Error('That video took too long to open.')), 30000); });
  const n = Math.min(300, Math.max(60, Math.round(v.duration * 5))), me = run;
  for (let i = 0; i < n; i++) { if (me !== run) return; await new Promise(ok => { v.onseeked = ok; v.currentTime = (i + .5) / n * v.duration; setTimeout(ok, 3000); }); if (me !== run) return; await offer(gray(v, v.videoWidth, v.videoHeight)); step(`Looking through the video: ${shots.size} good photos`, i / n * .25); }
  URL.revokeObjectURL(v.src);
}
async function album(files) {
  const me = run; let i = 0;
  for (const f of files) { if (me !== run) return; try { const b = await createImageBitmap(f, { imageOrientation: 'from-image' }); if (me !== run) return; await offer(gray(b, b.width, b.height), 'p' + f.name + f.size + f.lastModified); b.close(); } catch (e) { console.warn(f.name, e); } step(`Reading photo ${++i} of ${files.length}`, i / files.length * .25); }
}

// ---- building the model ----
function step(t, p) { $('wS').textContent = t; $('wP').value = p; }
async function work(collect) {
  const me = ++run, alive = () => me === run; go('work'); $('wT').textContent = 'Working on it'; $('wS').className = ''; $('wMore').hidden = true; $('wP').hidden = $('wN').hidden = false; $('wStop').textContent = 'Cancel'; step('Getting the scanner ready', 0); awake();
  let depth;
  try {
    await engine; await looking; if (collect) await collect(); if (!alive()) return;
    if (shots.size < 12) throw new Error(`The marker disc could be read in only ${shots.size} pictures, and at least 12 are needed. Keep the whole disc in view, in focus and evenly lit.`);
    const scale = num('bar', 80, 120, 100) / 100, quick = $('fast').checked, T = quick ? 320 : 512;
    step('Working out where each photo was taken', .27); const cams = await ask('solve', { scale }); if (!alive()) return;
    depth = new DepthEngine(); let region = { r: 72 * scale, z0: -2, z1: 170 };
    step('Finding the object', .3); const a = await ask('crops', { region, size: 256, limit: 24 });
    const d0 = await depth.run(a.views, a.data, 256, region, { step: .8, alive, onProgress: p => step('Finding the object', .3 + p * .1) }); if (!d0) return;
    const b = await ask('bounds', { views: a.views, depths: d0, region }); if (b.n > 300) region = { r: Math.min(region.r, b.r + 6), z0: -2, z1: Math.min(region.z1, b.hi[2] + 7) };
    const c = await ask('crops', { region, size: T, limit: quick ? 36 : 64 });
    const d1 = await depth.run(c.views, c.data, T, region, { alive, onProgress: p => step('Measuring the shape', .42 + p * .4) }); if (!d1) return;
    depth.close(); depth = null; step('Building the surface', .84);
    const m = await ask('build', { views: c.views, depths: d1, region, cells: quick ? 1.2e6 : 3.5e6 }, d1.map(d => d.buffer), p => step('Building the surface', .86 + p * .13)); if (!alive()) return;
    console.log('scan', JSON.stringify({ photos: cams.used, error: cams.error, points: m.points, closed: m.closed, cell: m.cell, tris: m.f.length / 3 }));
    model = { id: Date.now(), name: 'Scan ' + new Date().toLocaleDateString(), v: m.v, f: m.f, height: null }; await keep(); result(model);
  } catch (e) {
    if (!alive()) return; console.warn(e); $('wT').textContent = 'That didn’t work'; $('wS').textContent = e.message; $('wS').className = 'bad'; $('wP').hidden = $('wN').hidden = true; $('wMore').hidden = false; $('wStop').textContent = 'Home';
  } finally { depth?.close(); }
}

// ---- the model ----
function result(m) { model = m; go('result'); $('name').value = m.name; $('tall').value = m.height ?? ''; $('more').hidden = !shots.size; viewer ||= new Viewer($('view')); fitted(); }
function fitted() {
  const v = Float32Array.from(model.v), lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9], span = () => { lo.fill(1e9); hi.fill(-1e9); for (let i = 0; i < v.length; i++) { const k = i % 3; if (v[i] < lo[k]) lo[k] = v[i]; if (v[i] > hi[k]) hi[k] = v[i]; } };
  span(); const s = model.height ? model.height / (hi[2] - lo[2]) : 1, c = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]]; for (let i = 0; i < v.length; i++) v[i] = (v[i] - c[i % 3]) * s;
  const e = [0, 1, 2].map(k => (hi[k] - lo[k]) * s), b = bed(), ok = e[2] <= b[2] && (e[0] <= b[0] && e[1] <= b[1] || e[1] <= b[0] && e[0] <= b[1]); model.shrink = +(e[2] * .98 * Math.min(b[0] / e[0], b[1] / e[1], b[2] / e[2])).toFixed(1);
  $('size').textContent = e.map(x => x.toFixed(x < 10 ? 1 : 0)).join(' × ') + ' mm'; $('fit').textContent = `${e.map(x => (x / 25.4).toFixed(1)).join(' × ')} in. ` + (ok ? 'Fits your printer.' : 'Too big for your printer this way up.'); $('fit').className = ok ? '' : 'bad'; $('shrink').hidden = ok;
  viewer.set(v, model.f, b); return v;
}
function stl(v, f) {
  const n = f.length / 3, b = new ArrayBuffer(84 + n * 50), d = new DataView(b); d.setUint32(80, n, true);
  for (let t = 0, o = 84; t < n; t++, o += 50) {
    const p = [0, 1, 2].map(k => f[3 * t + k] * 3), u = [0, 1, 2].map(k => v[p[1] + k] - v[p[0] + k]), w = [0, 1, 2].map(k => v[p[2] + k] - v[p[0] + k]), q = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], L = Math.hypot(...q) || 1;
    for (let k = 0; k < 3; k++) { d.setFloat32(o + 4 * k, q[k] / L, true); for (let j = 0; j < 3; j++) d.setFloat32(o + 12 + 12 * j + 4 * k, v[p[j] + k], true); }
  }
  return b;
}
const downloads = Promise.resolve(window.claude?.use?.('downloads')).catch(() => null); let saver; downloads.then(d => { saver = d; });
async function save(filename, data, type) {
  const blob = new Blob([data], { type });
  if (window.claude?.use) {
    const d = saver === undefined ? await downloads : saver;
    if (!d) throw new Error('Files can’t be saved in this view. Open this page in Safari or Chrome.');
    try { await d.save({ filename, data: blob }); toast('Saved.'); } catch (e) { if (e.code === 'declined') return; throw new Error(e.code === 'rate_limited' ? 'Wait a few seconds, then try again.' : 'This view can’t save files. Open this page in Safari or Chrome.'); }
    return;
  }
  const f = new File([blob], filename, { type });
  if (matchMedia('(pointer:coarse)').matches && navigator.canShare?.({ files: [f] })) { try { return await navigator.share({ files: [f] }); } catch (e) { if (e.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const act = fn => async e => { const b = e.currentTarget; b.disabled = true; try { await fn(e); } catch (x) { toast(x.message); } finally { b.disabled = false; } };

$('scan').onclick = act(() => { live(true); return nap(800); });
const picked = fn => async e => { const f = [...e.target.files]; e.target.value = ''; if (!f.length) return; model = null; work(async () => { shots.clear(); await ask('clear'); await fn(f); }); };
$('video').onchange = picked(f => film(f[0])); $('photos').onchange = picked(album);
$('letter').onclick = act(() => save('marker-disc-letter.pdf', Disc.pdf('letter'), 'application/pdf')); $('a4').onclick = act(() => save('marker-disc-a4.pdf', Disc.pdf('a4'), 'application/pdf'));
$('quit').onclick = home; $('make').onclick = () => work(); $('wStop').onclick = () => { run++; home(); };
$('wMore').onclick = $('more').onclick = () => live(false); $('back').onclick = home;
$('save').onclick = act(() => save((model.name.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'scan') + '.stl', stl(fitted(), model.f), 'model/stl'));
$('tip').onclick = () => { const v = model.v; for (let i = 0; i < v.length; i += 3) { const y = v[i + 1]; v[i + 1] = -v[i + 2]; v[i + 2] = y; } model.height = null; $('tall').value = ''; fitted(); keep(); };
$('shrink').onclick = () => { model.height = model.shrink; $('tall').value = model.shrink; fitted(); keep(); };
$('tall').onchange = () => { const h = +$('tall').value; model.height = h > 0 && h <= 2000 ? h : null; fitted(); keep(); };
$('name').onchange = () => { model.name = $('name').value.trim() || 'Scan'; keep(); };
let sure = 0; $('del').onclick = async () => { if (Date.now() - sure > 4000) { sure = Date.now(); return toast('Tap Delete again to remove this model from the phone.'); } await store('readwrite', s => s.delete(model.id)); model = null; home(); };

// ---- picture on the first screen: a phone circling a figure on the real disc ----
{
  const k = .62, sq = .42, X = (x, y) => `${(180 + x * k * 1.5).toFixed(1)},${(158 - y * k * sq * 1.5).toFixed(1)}`; let s = `<ellipse cx="180" cy="158" rx="93" ry="39" fill="#f4faf8"/>`;
  for (let i = 0; i < Disc.N; i++) { const [a, b, , d] = Disc.corners(i), at = (u, v) => X(a[0] + (b[0] - a[0]) * u / 6 + (d[0] - a[0]) * v / 6, a[1] + (b[1] - a[1]) * u / 6 + (d[1] - a[1]) * v / 6), cell = (u, v, n) => `${at(u, v)} ${at(u + n, v)} ${at(u + n, v + n)} ${at(u, v + n)}`; s += `<polygon points="${cell(0, 0, 6)}" fill="#0b1718"/>`; for (let q = 0; q < 16; q++) if (Disc.BITS[i] >> (15 - q) & 1) s += `<polygon points="${cell(q % 4 + 1, (q >> 2) + 1, 1)}" fill="#f4faf8"/>`; }
  s += `<path d="M60 150a120 50 0 0 0 240 0" fill="none" stroke="#ff9a5c" stroke-width="3" stroke-dasharray="2 9" stroke-linecap="round"/><ellipse cx="184" cy="160" rx="34" ry="12" fill="#0b17182e"/>
  <path d="M152 156c0-26 8-34 12-46-10-10-10-34 2-42l4-22 12 14 12-14 5 24c10 10 8 30-2 40 6 12 13 22 13 46 0 12-58 12-58 0z" fill="#ff9a5c"/><path d="M188 60l6-14 5 24c10 10 8 30-2 40 6 12 13 22 13 46 0 7-20 10-36 9 24-20 28-70 14-105z" fill="#d86f35"/><circle cx="173" cy="84" r="3.6" fill="#2b1204"/><circle cx="189" cy="84" r="3.6" fill="#2b1204"/><path d="M177 92h8l-4 5z" fill="#2b1204"/>
  <g transform="translate(284 112) rotate(14)"><rect width="38" height="74" rx="7" fill="#e9f3f0"/><rect x="3" y="5" width="32" height="64" rx="4" fill="#1b4c4c"/><ellipse cx="19" cy="44" rx="12" ry="5" fill="#f4faf8"/><path d="M13 43c0-8 3-10 4-16h5c1 6 4 8 4 16z" fill="#ff9a5c"/></g>`;
  $('art').innerHTML = s;
}
home();
