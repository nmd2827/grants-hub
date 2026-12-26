const $ = id => document.getElementById(id);
const base = location.pathname.replace(/\/*$/, '/') + 'api';
const v = $('v'), b = $('b');
const NEED = 24;
let st = null, page = '', id = null, track = null, taker = null, busy = false, armed = 0, held = false, note = '';
let viewer = null, prep = {}, bed = [220, 220, 220];
const nap = ms => new Promise(r => setTimeout(r, ms));

async function api(path, method = 'GET', body) {
  let r;
  try {
    r = await fetch(base + path, body instanceof Blob ? { method, body } : { method, body: body && JSON.stringify(body), headers: body && { 'Content-Type': 'application/json' } });
  } catch { throw new Error('Lost the computer. Check that the scanner program is running and that both are on the same Wi-Fi.'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'The link has expired. Scan the QR code on the computer again.');
  return d;
}
const act = fn => async e => {
  const t = e?.currentTarget; if (t) t.disabled = true;
  try { await fn(e); } catch (x) { alert(x.message); } finally { if (t) t.disabled = false; }
};
function go(p) {
  page = p;
  for (const n of ['home', 'shoot', 'build', 'result']) $(n).hidden = n !== p;
  if (p !== 'result') { viewer?.close(); viewer = null; }
  if (p !== 'shoot' && track) { const t = track; track = null; t.onended = null; t.stop(); v.srcObject = null; }
  scrollTo(0, 0);
}
const scan = () => st?.scans.find(s => s.id === id);

// ---- home ----
async function home() {
  go('home'); await load(); if (page !== 'home') return;
  $('oldH').hidden = !st.scans.length;
  $('old').replaceChildren(...st.scans.map(s => {
    const n = document.createElement('button'), t = document.createElement('b'), d = document.createElement('span');
    n.className = 'plain'; t.textContent = s.name; d.textContent = s.has_model ? 'Ready' : `${s.photos} photos`; n.append(t, d);
    n.onclick = act(async () => { id = s.id; const j = await api(`/scans/${id}/build`); j.state === 'running' ? building() : s.has_model ? result() : shootPage('free'); });
    return n;
  }));
}
async function load() { st = await api('/state'); bed = st.bed; }
for (const n of document.querySelectorAll('[data-mode]')) n.onclick = act(async () => {
  const name = prompt('What are you scanning?', ''); if (name === null) return;
  id = (await api('/scans', 'POST', { name, mode: n.dataset.mode })).id;
  await shootPage('free');
});

// ---- camera ----
async function camera() {
  if (!navigator.mediaDevices) throw new Error('Open this page with the QR code, so the camera is allowed.');
  let s;
  try { s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } } }); }
  catch (e) { throw new Error(e.name === 'NotAllowedError' ? 'Camera access was refused. Allow it for this page in the browser’s settings, then reload.' : 'The camera could not be started. Close other apps that use it.'); }
  v.srcObject = s; track = s.getVideoTracks()[0];
  track.onended = () => { track = null; held = true; note = 'The camera stopped. Close this and open the scan again.'; };
  await v.play();
  taker = 'ImageCapture' in window ? new ImageCapture(track) : null;
}
async function awake() { try { await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (!document.hidden && page === 'shoot') awake(); });

async function shootPage(startKind) {
  await load();
  const c = st.capture, live = ['shoot', 'moving'].includes(c.phase);
  if (startKind && !(live && c.scan === id)) {
    if (live) throw new Error('Another scan is being taken. Stop it on the computer first.');
    await api('/capture/start', 'POST', { scan: id, kind: startKind });
  }
  held = false; note = ''; $('auto').checked = false;
  go('shoot');
  try { if (!track) await camera(); } catch (e) { go('home'); throw e; }
  awake(); await load(); draw();
}
async function grab() {
  // Hands-free shots come from the video, which is quicker and never refocuses midway.
  if (taker?.takePhoto && !$('auto').checked) { try { return await taker.takePhoto(); } catch { taker = null; } }
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  return new Promise((ok, no) => c.toBlob(x => x ? ok(x) : no(new Error('The camera gave no picture.')), 'image/jpeg', .95));
}
async function shoot() {
  const c = st?.capture;
  if (busy || !track || c?.phase !== 'shoot') return;
  busy = true; b.disabled = true; note = ''; held = false;
  try {
    const blob = await grab();
    $('flash').style.opacity = .6; setTimeout(() => $('flash').style.opacity = 0, 80); navigator.vibrate?.(30);
    const d = await api(`/photo?run=${c.run}&shot=${c.shot}`, 'POST', blob);
    st.capture = d; const s = scan(); if (s) s.photos++;
  } catch (e) { held = true; note = e.message; }
  busy = false; draw();
}
function draw() {
  if (page !== 'shoot' || busy) return;
  const c = st.capture, s = scan(), n = s?.photos || 0, mine = c.scan === id, on = mine && ['shoot', 'moving'].includes(c.phase);
  const motor = c.kind === 'motor', free = c.kind === 'free', disc = s?.mode === 'turntable';
  $('autoL').hidden = !free || !on; $('make').disabled = n < 12; $('make').textContent = n < NEED ? `Make it 3D (${Math.max(0, NEED - n)} more photos advised)` : `Make it 3D from ${n} photos`;
  b.disabled = on && (c.phase !== 'shoot' || motor && armed === c.run && !held);
  b.textContent = !on ? 'Take more photos' : motor ? (held ? 'Try again' : armed === c.run ? 'Scanning' : 'Start turning') : 'Take photo';
  const how = !on ? 'This turn is finished. Raise the phone and take another turn, or make the model.'
    : c.phase === 'moving' ? 'Turning'
    : motor ? `Photo ${c.shot} of ${c.total}. Get the whole disc in frame.`
    : c.kind === 'hand' ? `Photo ${c.shot} of ${c.total}. ${c.shot > 1 ? `Turn the platter ${360 / c.total}° first.` : 'Get the whole disc in frame.'}`
    : n < 18 ? (disc ? 'Keep the whole disc in frame. Circle slowly, looking slightly down.' : 'Circle it slowly, with it in the middle of every photo.')
    : n < 36 ? 'Now raise the phone and circle again, looking further down.' : 'That’s plenty. Add more of any tricky side, or make the model.';
  const bad = (held && note) || (mine && c.message);
  $('msg').textContent = bad || how; $('msg').className = bad ? 'bad' : '';
}
b.onclick = act(async () => {
  awake(); const c = st.capture;
  if (c.scan !== id || !['shoot', 'moving'].includes(c.phase)) return shootPage('free');
  armed = c.run; await shoot();
});
const stop = async () => { if (st?.capture.scan === id && ['shoot', 'moving'].includes(st.capture.phase)) await api('/capture/stop', 'POST'); };
$('quit').onclick = act(async () => { await stop(); await home(); });
$('make').onclick = act(async () => { await stop(); await api(`/scans/${id}/build`, 'POST', { quality: 'normal' }); building(); });
$('auto').onchange = () => { held = false; note = ''; awake(); };

// ---- build ----
async function building() {
  go('build'); const mine = id;
  $('bT').textContent = 'Making the model'; $('bMore').hidden = true; $('bP').hidden = $('bN').hidden = false; $('bS').className = '';
  while (page === 'build' && id === mine) {
    let j; try { j = await api(`/scans/${mine}/build`); } catch (e) { $('bS').textContent = e.message; await nap(2000); continue; }
    if (page !== 'build' || id !== mine) return;
    if (j.state === 'done') return result().catch(e => alert(e.message));
    if (j.state !== 'running') {
      $('bT').textContent = 'That didn’t work'; $('bS').textContent = j.error || 'It was cancelled.'; $('bS').className = 'bad';
      $('bP').hidden = $('bN').hidden = true; $('bMore').hidden = false; return;
    }
    $('bS').textContent = j.step; $('bP').value = j.progress; await nap(1000);
  }
}
$('bMore').onclick = $('rMore').onclick = act(() => shootPage('free'));
$('bHome').onclick = $('rHome').onclick = act(home);

// ---- result ----
async function result() {
  await load(); go('result'); prep = { rotate: [0, 0, 0], max_faces: 300000, smooth: 1 }; $('rH').value = ''; $('rT').textContent = scan().name;
  const { makeViewer } = await import('./viewer.js');
  if (page !== 'result') return;
  viewer = makeViewer($('view'), bed); await apply();
}
async function apply() {
  $('rS').textContent = 'Preparing'; $('rD').disabled = true;
  let f; try { f = await api(`/scans/${id}/prepare`, 'POST', prep); } catch (e) { $('rS').textContent = 'That size did not work'; throw e; }
  $('rS').textContent = f.size_mm.map(x => x.toFixed(0)).join(' × ') + ' mm';
  const guess = scan().model?.scale_known === false && !prep.height;
  $('rF').textContent = (guess ? 'This size is a guess, because no scale card was found. Enter the real height below. ' : '') + (f.fits ? 'It fits your printer.' : 'It’s too big for your printer in this position.');
  $('rF').className = f.fits && !guess ? '' : 'bad'; $('rA').hidden = f.fits; prep.fit = +(f.size_mm[2] * f.fit_scale).toFixed(2); $('rD').disabled = false;
  await viewer?.load(`${base}/scans/${id}/print.stl?view&t=${Date.now()}`);
}
$('rH').onchange = act(() => { prep.height = +$('rH').value || null; return apply(); });
$('rX').onclick = act(() => { prep.rotate[0] = (prep.rotate[0] + 90) % 360; return apply(); });
$('rA').onclick = act(() => { prep.height = prep.fit; $('rH').value = prep.fit; return apply(); });
$('rD').onclick = act(async () => {
  const r = await fetch(`${base}/scans/${id}/print.stl`); if (!r.ok) throw new Error('The file could not be made.');
  const f = new File([await r.blob()], `${id}.stl`, { type: 'model/stl' });
  if (navigator.canShare?.({ files: [f] })) { try { return await navigator.share({ files: [f] }); } catch (e) { if (e.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
});

// ---- keep in step with the computer ----
(async function loop() {
  try { await home(); } catch (e) { alert(e.message); }
  for (;;) {
    await nap(300);
    if (page === 'home' && st) {
      // A turn started on the computer opens the camera here.
      try { await load(); const c = st.capture; if (['shoot', 'moving'].includes(c.phase) && page === 'home') { id = c.scan; await shootPage(); } } catch {}
      await nap(1200);
    } else if (page === 'shoot' && !busy && track) {
      try {
        const n = await api('/state'); if (busy || page !== 'shoot') continue;
        if (n.capture.run !== st.capture.run) { held = false; note = ''; }
        st = n; draw(); const c = st.capture;
        if (c.scan !== id || c.phase !== 'shoot' || held && c.kind === 'motor') continue;
        if (c.kind === 'motor' && armed === c.run) { await nap(350); await shoot(); }
        else if (c.kind === 'free' && $('auto').checked) { await nap(700); if ($('auto').checked) await shoot(); }
      } catch (e) { $('msg').textContent = e.message; $('msg').className = 'bad'; await nap(1500); }
    }
  }
})();
