import { makeViewer } from './viewer.js';

const $ = (s, r = document) => r.querySelector(s);
/** el('p.dim', 'text', child, {onclick}) — text is always set as text, never as markup. */
function el(spec, ...kids) {
  const [tag, ...cls] = spec.split('.');
  const n = document.createElement(tag);
  if (cls.length) n.className = cls.join(' ');
  for (const k of kids.flat()) {
    if (k == null || k === false) continue;
    if (k instanceof Node || typeof k !== 'object') n.append(k);
    else for (const [a, v] of Object.entries(k)) {
      if (a.startsWith('on') || a in n && a !== 'list' && a !== 'style') n[a] = v; else n.setAttribute(a, v);
    }
  }
  return n;
}
async function api(url, method = 'GET', body) {
  const o = { method };
  if (body instanceof FormData) o.body = body;
  else if (body) { o.body = JSON.stringify(body); o.headers = { 'Content-Type': 'application/json' }; }
  let r;
  try { r = await fetch(url, o); } catch { throw new Error('The scanner program is not running. Start it again, then reload this page.'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'That did not work.');
  return d;
}
let toastTimer;
function toast(msg) {
  $('#toast').textContent = msg; $('#toast').classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').classList.remove('on'), 7000);
}
/** Runs an action from a button: disabled while busy, errors shown. */
const act = fn => async e => {
  const b = e?.currentTarget; if (b) b.disabled = true;
  try { await fn(e); } catch (x) { toast(x.message); } finally { if (b) b.disabled = false; }
};

let S = null, current = null, tab = 'photos', viewer = null, prep = {};
const scan = () => S.scans.find(s => s.id === current);
const inches = mm => (mm / 25.4).toFixed(1);

async function refresh() { S = await api('/api/state'); }
async function show(id, t) {
  if (id !== current) prep = {};
  current = id; tab = t || tab;
  await refresh(); draw();
}

function drawList() {
  $('#list').replaceChildren(...S.scans.map(s => el('button', s.name,
    el('small', s.has_model ? 'Model ready' : `${s.photos.length} photos`),
    { 'aria-current': String(s.id === current), onclick: act(() => show(s.id, s.has_model ? 'print' : 'photos')) })));
}

function draw() {
  drawList();
  viewer?.close(); viewer = null;
  const s = scan();
  if (!s) return drawSetup();
  const names = { photos: 'Photos', model: 'Model', print: 'Print' };
  $('#main').replaceChildren(
    el('div.row.spread', el('h2', s.name), el('button.link.danger', 'Delete scan', {
      onclick: act(async () => {
        if (!confirm(`Delete "${s.name}", its ${s.photos.length} photos and its model? This cannot be undone.`)) return;
        await api(`/api/scans/${s.id}`, 'DELETE'); await show(null);
      }) })),
    el('div.steps', { role: 'tablist' }, Object.entries(names).map(([k, n]) => el('button', n,
      { role: 'tab', 'aria-selected': String(k === tab), disabled: k === 'print' && !s.has_model, onclick: act(() => show(s.id, k)) }))),
    ...({ photos: photosTab, model: modelTab, print: printTab }[tab](s)));
  if (tab === 'print') openViewer(s);
}

// ---- setup ----
function drawSetup() {
  const c = S.settings;
  const paper = el('select', { id: 'paper', onchange: act(e => save({ paper: e.target.value })) },
    el('option', 'Letter', { value: 'letter' }), el('option', 'A4', { value: 'a4' }));
  paper.value = c.paper;
  const save = async d => { S.settings = await api('/api/settings', 'POST', d); toast('Saved.'); };
  const bar = el('input', { id: 'bar', type: 'number', step: '0.1', value: c.check_bar_mm, onchange: act(e => save({ check_bar_mm: +e.target.value })) });
  const bed = ['Width', 'Depth', 'Height'].map((n, i) => el('label', `${n} (mm)`, el('input', {
    type: 'number', value: c.bed[i], onchange: act(() => save({ bed: [...document.querySelectorAll('#bed input')].map(x => +x.value) })) })));
  $('#main').replaceChildren(
    el('h2', S.scans.length ? 'Scan and setup' : 'Scan something'),
    el('div.two', connectBox(),
      el('section', el('h3', 'Print the markers'),
        el('p', 'The markers tell the scanner where the phone was and how big things are. Use matte paper and print at 100%, not “fit to page”.'),
        el('label', 'Paper size', paper),
        el('div.row', el('a.btn.primary', 'Marker disc', { href: '/print/disc.pdf', target: '_blank' }), el('a.btn', 'Scale card', { href: '/print/card.pdf', target: '_blank' })),
        el('label', 'Length of the printed 100 mm bar, measured with a ruler (mm)', bar)),
      el('section', el('h3', 'Turntable motor (optional)'),
        el('p', 'Plug the turntable into this computer and check that it turns. Without one, just walk around the object with the phone.'),
        portPicker(), el('button', 'Turn it 30°', { onclick: act(async () => { await api('/api/turntable/test', 'POST', { port: $('#port').value }); toast('It answered. The platter should have turned 30°.'); }) })),
      el('section', el('h3', 'Printer bed'),
        el('p', 'Set for a 220 mm Ender-3. Check the height against your printer’s manual.'), el('div.fields', { id: 'bed' }, bed))));
}
function portPicker() {
  const sel = el('select', { id: 'port' });
  const fill = async () => {
    const p = await api('/api/ports');
    const guess = p.find(x => /ch340|arduino|usb.?serial|ftdi|cp210/i.test(x.name));
    sel.replaceChildren(...(p.length ? p.map(x => el('option', x.name, { value: x.port })) : [el('option', 'No turntable found', { value: '' })]));
    if (guess) sel.value = guess.port;
  };
  fill().catch(x => toast(x.message));
  return el('label', 'Connected to', el('div.row', sel, el('button', 'Look again', { onclick: act(fill) })));
}

// ---- photos ----
function connectBox() {
  return el('section', el('h3', 'Scan with your phone'),
    el('div.row', el('img.qr', { src: '/api/qr.svg', alt: 'QR code that opens the scanner on the phone' }),
      el('ol', { style: 'flex:1 1 200px' }, el('li', 'Join the same Wi-Fi as this computer.'), el('li', 'Point the phone’s camera at this code. You can do the whole scan from there.'),
        el('li', 'The phone will warn that the connection is not private, because the page comes from your own computer. Choose Advanced or Show details, then continue.'),
        el('li', 'Allow the camera.'))));
}
function photosTab(s) {
  const live = S.capture.scan === s.id && ['shoot', 'moving'].includes(S.capture.phase);
  const file = el('input', { type: 'file', multiple: true, accept: 'image/*,.heic', hidden: true, onchange: act(async e => {
    const files = [...e.target.files]; let added = 0; const refused = [];
    for (let i = 0; i < files.length; i += 4) {
      toast(`Adding photos: ${i} of ${files.length}`);
      const f = new FormData(); files.slice(i, i + 4).forEach(x => f.append('photos', x));
      const r = await api(`/api/scans/${s.id}/photos`, 'POST', f); added += r.added; refused.push(...r.refused);
    }
    await show(s.id);
    toast(`Added ${added} photos.` + (refused.length ? ` ${refused.length} were left out. ${refused[0].name}: ${refused[0].why}` : ''));
  }) });
  return [
    el('div.two',
      live ? liveBox() : startBox(s),
      connectBox()),
    el('section',
      el('div.row.spread', el('h3', `${s.photos.length} photos`),
        el('div.row', file, el('button', 'Add photos from files', { onclick: () => file.click() }),
          el('button.primary', 'Next: build the model', { disabled: s.photos.length < 12 || live, onclick: act(() => show(s.id, 'model')) }))),
      s.photos.length ? null : el('p.dim', s.mode === 'turntable' ? 'Take one full turn from about 30° above the object, then a second from about 50°.' : 'Walk slowly around the subject at chest height, then again from higher up, taking a photo every step.'),
      el('div.shots', s.photos.map(p => el('figure', el('img', { src: `/api/scans/${s.id}/photos/${p}`, alt: `Photo ${parseInt(p)}`, loading: 'lazy' }),
        el('button', '×', { 'aria-label': `Remove photo ${parseInt(p)}`, onclick: act(async () => { await api(`/api/scans/${s.id}/photos/${p}`, 'DELETE'); await show(s.id); }) })))))
  ];
}
function startBox(s) {
  const go = body => act(async () => { await api('/api/capture/start', 'POST', { scan: s.id, ...body() }); await show(s.id); });
  if (s.mode === 'handheld') return el('section', el('h3', 'Take the photos'),
    el('p', 'Lay the scale card flat on the floor beside the subject and leave it there. Fill most of the frame, and overlap each photo with the last by two-thirds. People need to hold still, so sit them down.'),
    el('div', el('button.primary', 'Start', { onclick: go(() => ({ kind: 'free' })) })));
  const total = el('select', { id: 'total' }, [24, 36, 48, 72].map(n => el('option', `${n} photos, every ${360 / n}°`, { value: n, selected: n === 36 })));
  const kind = el('select', { id: 'kind', onchange: () => { ports.hidden = kind.value !== 'motor'; total.disabled = kind.value === 'free'; } },
    el('option', 'The motor turns it', { value: 'motor' }), el('option', 'I turn it by hand', { value: 'hand' }), el('option', 'I walk around it with the phone', { value: 'free' }));
  const ports = el('div', portPicker());
  return el('section', el('h3', S.capture.phase === 'done' && S.capture.scan === s.id ? 'Turn finished. Add another height?' : 'Take one full turn'),
    S.capture.scan === s.id && S.capture.phase === 'stopped' && S.capture.message ? el('p.warn', S.capture.message) : null,
    el('p', 'Put the object in the middle, inside the ring of markers, with the phone on a tripod and the whole disc in frame. For a good model do two turns, one at about 30° and one at about 50°. Don’t move the object between them.'),
    el('div.fields', el('label', 'Turning', kind), el('label', 'Photos per turn', total)), ports,
    el('div', el('button.primary', 'Start this turn', { onclick: go(() => ({ kind: kind.value, total: +total.value, port: $('#port')?.value })) })));
}
function liveBox() {
  return el('section', el('h3', 'Scanning'), el('p.big', { id: 'liveN' }), el('progress', { id: 'liveP', max: 1, value: 0 }), el('p', { id: 'liveM' }),
    el('div', el('button', S.capture.kind === 'free' ? 'Finish' : 'Stop', { onclick: act(async () => { await api('/api/capture/stop', 'POST'); await show(current); }) })));
}
function drawLive(c) {
  if (!$('#liveN')) return;
  $('#liveN').textContent = c.total ? `Photo ${c.shot} of ${c.total}` : `${c.shot - 1} photos taken`;
  $('#liveP').hidden = !c.total; if (c.total) $('#liveP').value = (c.shot - 1) / c.total;
  $('#liveM').textContent = c.message || (c.phase === 'moving' ? 'Turning the platter' : 'Waiting for the phone. Press Start there.');
}

// ---- model ----
function modelTab(s) {
  const q = el('select', { id: 'q' }, [['draft', 'Draft, to check coverage'], ['normal', 'Normal'], ['fine', 'Fine, slowest']].map(([v, n]) => el('option', n, { value: v, selected: v === 'normal' })));
  const h = el('input', { id: 'maxh', type: 'number', min: 10, max: 400, value: 200 });
  return [el('div.two', el('section', el('h3', s.has_model ? 'Build it again' : 'Build the model'),
      el('p', `${s.photos.length} photos will be combined into one solid model. Start with a draft to see whether any side is missing.`),
      el('div.fields', el('label', 'Quality', q), s.mode === 'turntable' ? el('label', 'Tallest it could be (mm)', h) : null),
      el('div.row', el('button.primary', 'Build the model', { id: 'go', disabled: s.photos.length < 12, onclick: act(async () => {
        await api(`/api/scans/${s.id}/build`, 'POST', { quality: q.value, max_height: +h.value }); watchBuild(s.id); }) }))),
    el('section', { id: 'job' }, s.model ? facts(s) : null))];
}
function facts(s) {
  const m = s.model, skipped = Array.isArray(m.photos_skipped) ? m.photos_skipped.length : m.photos_skipped;
  return [el('h3', 'Last result'), el('p.big', m.size_mm.map(x => x.toFixed(0)).join(' × ') + ' mm'),
    el('p', `${m.photos_used} photos used` + (skipped ? `, ${skipped} skipped` : '') + '.'),
    m.scale_known === false ? el('p.warn', 'The scale card was not found, so this size is a guess. Set the real height on the Print tab.') : null,
    el('div', el('button.primary', 'Next: prepare for printing', { onclick: act(() => show(s.id, 'print')) }))];
}
let watching = null;
async function watchBuild(id) {
  if (watching === id) return; watching = id;
  try {
    for (;;) {
      const j = await api(`/api/scans/${id}/build`);
      if (j.state !== 'running') {
        if (j.state === 'done') { toast('The model is ready.'); if (current === id) await show(id, 'print'); }
        else if (j.state === 'failed' && current === id && $('#job')) $('#job').replaceChildren(el('h3', 'The model could not be built'), el('p.warn', j.error));
        else if (j.state === 'cancelled' && current === id) await show(id);
        break;
      }
      if (current === id && tab === 'model' && $('#job')) {
        if (!$('#jobP')) $('#job').replaceChildren(el('h3', { id: 'jobS' }), el('progress', { id: 'jobP', max: 1 }),
          el('p.dim', 'You can leave this running.'), el('div', el('button', 'Cancel', { onclick: act(() => api(`/api/scans/${id}/build`, 'DELETE')) })));
        $('#jobS').textContent = j.step; $('#jobP').value = j.progress; $('#go').disabled = true;
      }
      await new Promise(r => setTimeout(r, 800));
    }
  } catch (x) { toast(x.message); } finally { watching = null; if ($('#go')) $('#go').disabled = false; }
}

// ---- print ----
function printTab(s) {
  const p = Object.assign({ rotate: [0, 0, 0], height: '', smooth: 1, cut_base: 0, max_faces: 300000 }, prep); prep = p;
  const num = (k, label, a) => el('label', label, el('input', { type: 'number', value: p[k], ...a, onchange: act(e => { p[k] = e.target.value === '' ? '' : +e.target.value; return apply(s); }) }));
  const turn = i => act(() => { p.rotate[i] = (p.rotate[i] + 90) % 360; return apply(s); });
  const detail = el('select', { onchange: act(e => { p.max_faces = +e.target.value; return apply(s); }) }, [[100000, 'Low'], [300000, 'Medium'], [0, 'Everything']].map(([v, n]) => el('option', n, { value: v, selected: v === p.max_faces })));
  return [el('div', { id: 'view' }), el('div.two',
    el('section', el('h3', { id: 'size' }, 'Preparing'), el('p', { id: 'fit' }),
      el('div.row', { id: 'dl' })),
    el('section', el('h3', 'Adjust'),
      el('div.row', el('button', 'Tip forward', { onclick: turn(0) }), el('button', 'Tip sideways', { onclick: turn(1) }), el('button', 'Turn', { onclick: turn(2) })),
      el('div.fields', num('height', 'Exact height (mm)', { min: 1, step: 0.1, placeholder: 'As scanned' }), num('cut_base', 'Slice off the bottom (mm)', { min: 0, step: 0.5 }),
        num('smooth', 'Smoothing (0–5)', { min: 0, max: 5 }), el('label', 'Detail', detail))))];
}
async function apply(s) {
  $('#size').textContent = 'Preparing';
  let f;
  try { f = await api(`/api/scans/${s.id}/prepare`, 'POST', prep); } catch (x) { $('#size').textContent = 'That setting did not work'; throw x; }
  if (current !== s.id || tab !== 'print') return;
  $('#size').textContent = f.size_mm.map(x => x.toFixed(1)).join(' × ') + ' mm';
  const fit = $('#fit'); fit.className = f.fits ? '' : 'warn';
  fit.textContent = (f.fits ? 'Fits your printer. ' : 'Too big for your printer in this position. ') + `${f.size_mm.map(inches).join(' × ')} in, ${f.volume_cm3} cm³.`;
  const u = `/api/scans/${s.id}/print.`;
  $('#dl').replaceChildren(el('a.btn.primary', 'Download STL', { href: u + 'stl' }), el('a.btn', 'Download 3MF', { href: u + '3mf' }),
    ...(f.fits ? [] : [el('button', 'Shrink to fit', { onclick: act(() => { prep.height = +(f.size_mm[2] * f.fit_scale).toFixed(2); $('#view').scrollIntoView(); return show(s.id, 'print'); }) }), el('a.btn', 'Download in pieces', { href: u + 'zip' })]),
    el('p.dim', 'Open the file in Creality Print, choose your printer and filament, then slice and send it.'));
  await viewer?.load(u + 'stl?view&t=' + Date.now());
}
function openViewer(s) { viewer = makeViewer($('#view'), S.settings.bed); apply(s).catch(x => toast(x.message)); }

// ---- start ----
$('#new').onclick = () => { $('#nName').value = ''; $('#newDlg').showModal(); };
$('#newDlg').onclose = act(async () => {
  if ($('#newDlg').returnValue !== 'ok') return;
  $('#newDlg').returnValue = '';
  const s = await api('/api/scans', 'POST', { name: $('#nName').value, mode: $('[name=mode]:checked').value }); await show(s.id, 'photos');
});
$('#setup').onclick = act(() => show(null));
(async function poll() {
  try {
    const before = S && JSON.stringify([S.capture.phase, S.capture.run]), count = S && scan()?.photos.length;
    await refresh();
    drawList();
    const c = S.capture;
    if (current && tab === 'photos' && before && (JSON.stringify([c.phase, c.run]) !== before && !(c.phase === 'moving' || before.includes('moving') && c.phase === 'shoot') || scan()?.photos.length !== count)) draw();
    drawLive(c);
    if (current && tab === 'model' && !watching && (await api(`/api/scans/${current}/build`)).state === 'running') watchBuild(current);
  } catch (x) { if (S) toast(x.message); }
  setTimeout(poll, 1000);
})();
refresh().then(() => { if (!current) draw(); }).catch(x => toast(x.message));
