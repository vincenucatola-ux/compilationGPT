{
// ================= CompilationGPT front end =================
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmt = (sec, short) => {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (short && !h) return `${m}:${String(s).padStart(2, '0')}`;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};
const parseTime = v => {
  const s = String(v ?? '').trim();
  if (!s) return NaN;
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const p = s.split(':').map(Number);
  return p.some(isNaN) ? NaN : p.reduce((a, b) => a * 60 + b, 0);
};

// ---------- persistent settings (this browser only) ----------
const DEFAULTS = { maxClips: 10, minLen: 8, maxLen: 40, detail: 'standard', order: 'chrono', titles: true, apiKey: '', model: '', aspect: '9:16', fit: 'blur', separate: true, burnTitles: true,
  subsOn: false, subStyle: 'gaming', subPos: 'lower', subSize: 'm', accessCode: '' };

// Subtitle looks. Keep in sync with STYLES in render.py and .cs-* in style.css.
const SUB_STYLES = {
  gaming: { name: 'Gaming & streams', vibe: 'Loud, cartoon-bold, pops in', sample: 'No way he *hit* that', pop: true },
  sports: { name: 'Sports', vibe: 'Broadcast italic, fast, condensed', sample: 'What a *catch* by #12', pop: true },
  doc: { name: 'Podcast & history', vibe: 'Calm serif on a soft box', sample: 'In 1863, *everything* changed', pop: false },
  horror: { name: 'Scary', vibe: 'Creepy lettering, blood-red accent', sample: 'Did you *hear* that?', pop: false },
  irl: { name: 'IRL & vlogs', vibe: 'Clean, heavy TikTok punch', sample: 'bro she actually *said* yes', pop: true },
};
const SUB_SIZE = { s: 0.8, m: 1, l: 1.25 };
const capHtml = t => esc(t).replace(/\*([^*]+)\*/g, '<em>$1</em>');
let settings = { ...DEFAULTS };
try { settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('cgpt.settings') || '{}') }; } catch {}
const save = () => { try { localStorage.setItem('cgpt.settings', JSON.stringify(settings)); } catch {} };

const state = { cfg: {}, sources: [], clips: [], prev: null, lastPrompt: '', busy: false, subBusy: false, queue: [], qi: -1, cur: null, openCaps: new Set() };
let nextSrc = 1, nextClip = 1;

// ---------- toast ----------
let toastTimer;
function toast(msg, { err = false, action = null, ms = 4200 } = {}) {
  const t = $('#toast');
  t.className = 'toast show' + (err ? ' err' : '');
  t.innerHTML = '';
  const span = document.createElement('span'); span.textContent = msg; t.append(span);
  if (action) { const b = document.createElement('button'); b.textContent = action.label; b.onclick = () => { action.fn(); t.className = 'toast'; }; t.append(b); }
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = 'toast'), ms);
}

// ---------- server config ----------
async function loadConfig() {
  try { state.cfg = await (await fetch('/api/config')).json(); } catch { state.cfg = {}; }
  updateMode();
  if (state.cfg.locked && !settings.accessCode) {
    $('#settings').showModal();
    toast('This CompilationGPT is private. Enter the access code to use it.', { ms: 7000 });
  }
}
function isDemo() {
  const k = settings.apiKey.trim().toLowerCase();
  if (state.cfg.demoMode) return true;
  if (state.cfg.serverKey) return false;
  return !k || k === 'demo';
}
function updateMode() {
  const p = $('#modePill');
  if (isDemo()) { p.className = 'pill demo'; p.textContent = 'Demo mode: sample moments'; }
  else { p.className = 'pill live'; p.textContent = `Live · ${settings.model || state.cfg.model || 'Gemini'}`; }
}
const authHeaders = () => {
  const h = {};
  if (settings.apiKey.trim()) h['x-gemini-key'] = settings.apiKey.trim();
  if (settings.accessCode.trim()) h['x-app-password'] = settings.accessCode.trim();
  return h;
};

// ---------- YouTube players ----------
let yt = null, ytReady = false, probe = null, probeReady = false;
const ytWaiters = [];
window.onYouTubeIframeAPIReady = () => {
  yt = new YT.Player('yt', {
    playerVars: { rel: 0, modestbranding: 1, playsinline: 1 },
    events: {
      onReady: () => { ytReady = true; ytWaiters.splice(0).forEach(f => f()); },
      onStateChange: e => { if (e.data === YT.PlayerState.ENDED && state.cur?.src.kind === 'youtube' && state.cur.armed) clipEnded(); },
      onError: () => toast('YouTube would not play that clip (the video may block embedding).', { err: true }),
    },
  });
  probe = new YT.Player('ytprobe', {
    width: 320, height: 180, playerVars: { mute: 1, playsinline: 1 },
    events: { onReady: () => { probeReady = true; runProbe(); }, onStateChange: onProbeState },
  });
};
const whenYT = () => new Promise(r => (ytReady ? r() : ytWaiters.push(r)));

// probe: briefly loads a video muted & off-screen to read its title and length
const probeQ = []; let probing = null;
function probeVideo(id) {
  return new Promise(res => {
    const job = { id, res, done: false };
    // give up if the YouTube player never loads (offline, blocked by an extension…)
    job.giveUp = setTimeout(() => { if (!job.done && probing !== job) { job.done = true; probeQ.splice(probeQ.indexOf(job), 1); res(null); } }, 15000);
    probeQ.push(job); runProbe();
  });
}
function runProbe() {
  if (!probeReady || probing || !probeQ.length) return;
  probing = probeQ.shift();
  clearTimeout(probing.giveUp);
  probing.timer = setTimeout(() => finishProbe(null), 12000);
  probe.mute(); probe.loadVideoById(probing.id);
}
function onProbeState(e) {
  if (!probing) return;
  if (e.data === YT.PlayerState.PLAYING || e.data === YT.PlayerState.BUFFERING) {
    const d = probe.getDuration();
    if (d > 0) finishProbe({ duration: d, title: probe.getVideoData()?.title || '' });
  }
}
function finishProbe(info) {
  if (!probing) return;
  clearTimeout(probing.timer);
  try { probe.stopVideo(); } catch {}
  const p = probing; probing = null; p.done = true; p.res(info); runProbe();
}

// ---------- sources ----------
function ytId(url) {
  try {
    const u = new URL(url.trim());
    if (u.hostname === 'youtu.be') return u.pathname.slice(1).split('/')[0];
    if (/youtube\.com$/.test(u.hostname.replace(/^www\.|^m\./, ''))) {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const m = u.pathname.match(/\/(shorts|live|embed)\/([\w-]{6,})/);
      if (m) return m[2];
    }
  } catch {}
  return null;
}

$('#addUrl').addEventListener('submit', async e => {
  e.preventDefault();
  const url = $('#urlIn').value;
  const id = ytId(url);
  if (!id) return toast('That isn\'t a YouTube link I can read. Paste the full video URL.', { err: true });
  if (state.sources.some(s => s.videoId === id)) return toast('That video is already added.');
  const src = { id: 'S' + nextSrc++, kind: 'youtube', videoId: id, url: `https://www.youtube.com/watch?v=${id}`, title: 'Loading title…', duration: null, status: 'ready' };
  state.sources.push(src); $('#urlIn').value = ''; renderSources();
  const info = await probeVideo(id);
  if (info) { src.title = info.title || `YouTube video ${id}`; src.duration = info.duration; }
  else { src.title = `YouTube video ${id}`; toast('Couldn\'t read the length automatically. Type it into the source card if it\'s long.'); }
  renderSources(); renderTimelines();
});

function addFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith('video/') && !/\.(mp4|mov|mkv|webm|m4v)$/i.test(f.name)) { toast(`${f.name} isn't a video file.`, { err: true }); continue; }
    const src = { id: 'S' + nextSrc++, kind: 'file', file: f, fileName: f.name, objectUrl: URL.createObjectURL(f), mimeType: f.type || 'video/mp4', title: f.name, duration: null, status: 'uploading', pct: 0 };
    state.sources.push(src);
    const v = document.createElement('video');
    v.preload = 'metadata'; v.src = src.objectUrl;
    v.onloadedmetadata = () => { src.duration = v.duration; renderSources(); renderTimelines(); };
    uploadFile(src);
  }
  renderSources();
}
$('#fileIn').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });
const drop = $('#drop');
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => addFiles([...e.dataTransfer.files]));

function uploadFile(src) {
  if (!state.cfg.uploads) {
    src.status = 'error';
    src.err = 'File analysis needs the local app (node server.js). You can still preview and add clips by hand.';
    renderSources(); return;
  }
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  xhr.setRequestHeader('Content-Type', src.mimeType);
  xhr.setRequestHeader('x-file-name', encodeURIComponent(src.fileName));
  for (const [k, v] of Object.entries(authHeaders())) xhr.setRequestHeader(k, v);
  xhr.upload.onprogress = e => { if (e.lengthComputable) { src.pct = Math.round((e.loaded / e.total) * 100); src.status = src.pct < 100 ? 'uploading' : 'processing'; renderSources(); } };
  xhr.onload = () => {
    let r = {}; try { r = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 200 && r.fileUri) { src.fileUri = r.fileUri; src.mimeType = r.mimeType || src.mimeType; src.status = 'ready'; }
    else { src.status = 'error'; src.err = r.error || 'Upload failed'; }
    renderSources();
  };
  xhr.onerror = () => { src.status = 'error'; src.err = 'Upload failed (connection)'; renderSources(); };
  xhr.send(src.file);
}

function renderSources() {
  const ul = $('#sources');
  ul.innerHTML = state.sources.map(s => {
    const st = s.status === 'uploading' ? `Uploading ${s.pct || 0}%` : s.status === 'processing' ? 'Gemini is processing…' : s.status === 'error' ? `<span class="st-err">${esc(s.err)}</span>` : '<span class="st-ok">Ready</span>';
    return `<li class="src" data-id="${esc(s.id)}">
      <span class="tag">${esc(s.id)}</span>
      <div><div class="t" title="${esc(s.title)}">${esc(s.title)}</div>
        <div class="meta"><span>${s.kind === 'youtube' ? 'YouTube' : 'File'}</span>
        <input class="durIn" value="${s.duration ? fmt(s.duration) : ''}" placeholder="length" aria-label="Length of ${esc(s.id)}"> ${st}</div></div>
      <button class="x ghost" type="button" aria-label="Remove ${esc(s.id)}">✕</button></li>`;
  }).join('');
  updateButtons();
}
$('#sources').addEventListener('click', e => {
  if (!e.target.closest('.x')) return;
  const id = e.target.closest('.src').dataset.id;
  const s = state.sources.find(x => x.id === id);
  if (s?.objectUrl) URL.revokeObjectURL(s.objectUrl);
  state.sources = state.sources.filter(x => x.id !== id);
  state.clips = state.clips.filter(c => c.sourceId !== id);
  renderAll();
});
$('#sources').addEventListener('change', e => {
  if (!e.target.classList.contains('durIn')) return;
  const s = state.sources.find(x => x.id === e.target.closest('.src').dataset.id);
  const v = parseTime(e.target.value);
  s.duration = isFinite(v) && v > 0 ? v : null;
  renderSources(); renderTimelines();
});

// ---------- prompt presets ----------
const PRESETS = [
  ['Funniest moments', 'The funniest moments: big laughs, absurd situations, perfect comedic timing. Each clip must be funny on its own without context.'],
  ['Viral shorts', 'The moments most likely to go viral as TikTok/Shorts clips: a strong hook in the first 2 seconds, a clear payoff, and a reaction.'],
  ['Hype & clutch', 'The most hype moments: clutch plays, big wins, comebacks, and moments where the streamer or crowd erupts.'],
  ['Rage & fails', 'Rage moments, fails, and things going hilariously wrong.'],
  ['Player highlights + lowlights', 'Every play involving #__ on [team]. Mark great plays as "highlight" and mistakes (drops, missed tackles, penalties, turnovers) as "lowlight".'],
  ['Best one-liners', 'The best quotable one-liners and hot takes, cut so each line lands cleanly.'],
];
$('#presets').innerHTML = PRESETS.map((p, i) => `<button type="button" data-i="${i}">${esc(p[0])}</button>`).join('');
$('#presets').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  $('#prompt').value = PRESETS[b.dataset.i][1]; $('#prompt').focus();
  if (PRESETS[b.dataset.i][1].includes('#__')) { const ta = $('#prompt'); const i = ta.value.indexOf('#__') + 1; ta.setSelectionRange(i, i + 2); }
});

// ---------- settings fields ----------
const bind = (id, key, num) => {
  const el = $('#' + id);
  if (el.type === 'checkbox') el.checked = !!settings[key]; else el.value = settings[key];
  el.addEventListener('change', () => {
    settings[key] = el.type === 'checkbox' ? el.checked : num ? Number(el.value) : el.value;
    save(); updateMode(); renderExport();
  });
};
bind('maxClips', 'maxClips', 1); bind('minLen', 'minLen', 1); bind('maxLen', 'maxLen', 1);
bind('detail', 'detail'); bind('order', 'order'); bind('titles', 'titles'); bind('apiKey', 'apiKey'); bind('model', 'model'); bind('accessCode', 'accessCode');
bind('aspect', 'aspect'); bind('fit', 'fit'); bind('separate', 'separate'); bind('burnTitles', 'burnTitles');
$('#order').addEventListener('change', () => { if (state.clips.length) { orderClips(); renderAll(); } });
$('#openSettings').onclick = () => $('#settings').showModal();

// ---------- analysis ----------
function windowsFor(src) {
  const chunk = settings.detail === 'high' ? 12 * 60 : 30 * 60;
  if (!src.duration) return [{ start: null, end: null }];
  const n = Math.max(1, Math.ceil(src.duration / chunk));
  const size = src.duration / n;
  return Array.from({ length: n }, (_, i) => ({ start: Math.floor(i * size), end: Math.ceil(Math.min(src.duration, (i + 1) * size)) }));
}

async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } });
  await Promise.all(workers);
}

$('#go').addEventListener('click', findMoments);
async function findMoments() {
  const prompt = $('#prompt').value.trim();
  const ready = state.sources.filter(s => s.status === 'ready');
  if (!state.sources.length) return toast('Add a YouTube link or a video file first.', { err: true });
  if (!ready.length) return toast('Wait for your footage to finish uploading.', { err: true });
  if (!prompt) { $('#prompt').focus(); return toast('Say what you want, for example "funniest moments".', { err: true }); }
  if (prompt.includes('#__')) return toast('Fill in the player\'s number and team in the request.', { err: true });
  if (settings.minLen >= settings.maxLen) return toast('Min seconds must be less than max seconds.', { err: true });

  const tasks = ready.flatMap(src => windowsFor(src).map(w => ({ src, ...w })));
  const want = Math.max(1, Math.min(40, settings.maxClips || 10));
  const per = tasks.length === 1 ? Math.min(20, want + 3) : Math.min(12, Math.max(3, Math.ceil((want * 1.6) / tasks.length)));

  state.busy = true; updateButtons();
  $('#progress').hidden = false; setProg(0, `Scanning ${tasks.length} section${tasks.length > 1 ? 's' : ''}…`);
  const found = [], errors = []; let done = 0, demo = false;

  await pool(tasks, 3, async t => {
    try {
      const r = await fetch('/api/analyze', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          source: t.src.kind === 'youtube' ? { kind: 'youtube', url: t.src.url } : { kind: 'file', fileUri: t.src.fileUri, mimeType: t.src.mimeType },
          prompt, start: t.start, end: t.end, maxClips: per, minLen: settings.minLen, maxLen: settings.maxLen,
          detail: settings.detail, model: settings.model || undefined,
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      demo = demo || data.demo;
      for (const c of data.clips) found.push({ ...c, sourceId: t.src.id });
    } catch (e) { errors.push(`${t.src.id}${t.start != null ? ' ' + fmt(t.start) : ''}: ${e.message}`); }
    done++;
    setProg(done / tasks.length, `Scanned ${done} of ${tasks.length} section${tasks.length > 1 ? 's' : ''} · ${found.length} candidate moments`);
  });

  state.busy = false;
  if (!found.length) {
    setProg(1, errors.length ? 'Analysis failed.' : 'No matching moments found. Try a broader request.');
    updateButtons();
    if (errors.length) toast(errors[0], { err: true, ms: 9000 });
    return;
  }

  // de-duplicate overlapping picks (keep the higher score), then keep the best N
  found.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const c of found) {
    const clash = kept.some(k => k.sourceId === c.sourceId && Math.min(k.end, c.end) - Math.max(k.start, c.start) > 0.4 * Math.min(k.end - k.start, c.end - c.start));
    if (!clash) kept.push(c);
  }
  state.prev = state.clips.length ? state.clips : null;
  state.clips = kept.slice(0, want).map(c => ({ ...c, id: nextClip++, on: true }));
  state.lastPrompt = prompt;
  orderClips();
  setProg(1, `Found ${state.clips.length} clips${demo ? ' (demo samples)' : ''}${errors.length ? ` · ${errors.length} section${errors.length > 1 ? 's' : ''} failed` : ''}.`);
  if (errors.length) toast(`Some sections failed: ${errors[0]}`, { err: true, ms: 8000 });
  else if (demo) toast('Demo mode: these are sample timestamps. Add a Gemini key in Settings for real analysis.', { ms: 7000 });
  renderAll();
}
function setProg(f, text) { $('#progBar').style.width = `${Math.round(f * 100)}%`; $('#progText').textContent = text; }

function orderClips() {
  const c = state.clips, idx = id => state.sources.findIndex(s => s.id === id);
  if (settings.order === 'best') c.sort((a, b) => b.score - a.score);
  else if (settings.order === 'build') c.sort((a, b) => a.score - b.score);
  else c.sort((a, b) => idx(a.sourceId) - idx(b.sourceId) || a.start - b.start);
}

$('#undo').onclick = () => { if (!state.prev) return; state.clips = state.prev; state.prev = null; renderAll(); };

// ---------- clip list ----------
function renderClips() {
  const ol = $('#clips');
  ol.innerHTML = state.clips.map((c, i) => `
    <li class="clip${c.on ? '' : ' off'}${state.cur?.clip === c ? ' cur' : ''}" data-id="${c.id}">
      <div class="num">${i + 1}</div>
      <div>
        <input class="ttl" value="${esc(c.title)}" aria-label="Clip title">
        <p class="why">${esc(c.reason)}</p>
        <div class="line">
          <span class="tag">${esc(c.sourceId)}</span>
          <input class="tc st" value="${fmt(c.start)}" aria-label="Start time">
          <span class="muted">to</span>
          <input class="tc en" value="${fmt(c.end)}" aria-label="End time">
          <span class="dur">${Math.round(c.end - c.start)}s</span>
          <span class="cat ${esc(c.category)}">${esc(c.category)}</span>
          <span class="score">${Number(c.score).toFixed(1)}/10</span>
        </div>
        ${settings.subsOn ? capEditor(c) : ''}
      </div>
      <div class="acts">
        <button class="play" data-a="play" aria-label="Preview clip ${i + 1}">Play</button>
        <button data-a="up" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button data-a="down" aria-label="Move down" ${i === state.clips.length - 1 ? 'disabled' : ''}>↓</button>
        <button data-a="toggle" class="${c.on ? 'on' : ''}" aria-label="${c.on ? 'Leave out of' : 'Put back in'} compilation" title="${c.on ? 'In the compilation' : 'Left out'}">${c.on ? '✓' : '○'}</button>
        <button data-a="del" aria-label="Delete clip">✕</button>
      </div>
    </li>`).join('');
  $('#noClips').hidden = state.clips.length > 0;
}
function capEditor(c) {
  const lines = c.captions || [];
  const label = c.capBusy ? 'Transcribing…' : lines.length ? `Subtitles · ${lines.length} line${lines.length > 1 ? 's' : ''}` : 'No subtitles yet';
  const rows = lines.map((l, i) => `<div class="cl" data-i="${i}">
      <input class="c-st" value="${l.start.toFixed(1)}" inputmode="decimal" aria-label="Line ${i + 1} start (seconds into clip)">
      <input class="c-en" value="${l.end.toFixed(1)}" inputmode="decimal" aria-label="Line ${i + 1} end (seconds into clip)">
      <input class="c-tx" value="${esc(l.text)}" aria-label="Line ${i + 1} text">
      <button type="button" class="ghost" data-c="del" aria-label="Delete line ${i + 1}">✕</button></div>`).join('');
  return `<details class="capedit"${state.openCaps.has(c.id) ? ' open' : ''}>
    <summary>${label}</summary>
    ${lines.length ? '<p class="muted small" style="margin:6px 0 0">Seconds into the clip · text (*word* = highlight)</p>' : ''}
    ${rows}
    <div class="capbtns">
      <button type="button" class="ghost sm" data-c="add">Add line</button>
      <button type="button" class="ghost sm" data-c="redo" ${c.capBusy || state.subBusy ? 'disabled' : ''}>${lines.length ? 'Redo subtitles' : 'Transcribe this clip'}</button>
    </div></details>`;
}

$('#clips').addEventListener('toggle', e => {
  const d = e.target; if (!d.classList?.contains('capedit')) return;
  const id = Number(d.closest('.clip').dataset.id);
  d.open ? state.openCaps.add(id) : state.openCaps.delete(id);
}, true);

$('#clips').addEventListener('click', e => {
  const cb = e.target.closest('button[data-c]');
  if (cb) {
    const c = state.clips.find(x => x.id === Number(cb.closest('.clip').dataset.id));
    state.openCaps.add(c.id);
    if (cb.dataset.c === 'del') c.captions.splice(Number(cb.closest('.cl').dataset.i), 1);
    if (cb.dataset.c === 'add') {
      c.captions = c.captions || [];
      const last = c.captions[c.captions.length - 1];
      const s = last ? Math.min(last.end + 0.1, c.end - c.start - 0.5) : 0.2;
      c.captions.push({ start: Math.max(0, s), end: Math.min(c.end - c.start, s + 1.5), text: 'new line' });
    }
    if (cb.dataset.c === 'redo') return transcribe([c], true);
    return renderAll();
  }
  const b = e.target.closest('button[data-a]'); if (!b) return;
  const id = Number(b.closest('.clip').dataset.id), i = state.clips.findIndex(c => c.id === id), c = state.clips[i];
  const a = b.dataset.a;
  if (a === 'play') return playSingle(c);
  if (a === 'up' && i > 0) [state.clips[i - 1], state.clips[i]] = [state.clips[i], state.clips[i - 1]];
  if (a === 'down' && i < state.clips.length - 1) [state.clips[i + 1], state.clips[i]] = [state.clips[i], state.clips[i + 1]];
  if (a === 'toggle') c.on = !c.on;
  if (a === 'del') { state.prev = state.clips.slice(); state.clips.splice(i, 1); toast('Clip deleted.', { action: { label: 'Undo', fn: () => { state.clips = state.prev; state.prev = null; renderAll(); } } }); }
  renderAll();
});
$('#clips').addEventListener('change', e => {
  const li = e.target.closest('.clip'); if (!li) return;
  const c = state.clips.find(x => x.id === Number(li.dataset.id));
  if (e.target.classList.contains('ttl')) { c.title = e.target.value.trim() || c.title; return renderExport(); }
  const cl = e.target.closest('.cl');
  if (cl) { // subtitle line edit
    const l = c.captions[Number(cl.dataset.i)];
    if (e.target.classList.contains('c-tx')) l.text = e.target.value.replace(/[{}\\]/g, '').trim() || l.text;
    else {
      const n = parseFloat(e.target.value);
      if (!isFinite(n)) { toast('Use seconds into the clip, like 2.5', { err: true }); return renderClips(); }
      e.target.classList.contains('c-st') ? (l.start = Math.max(0, n)) : (l.end = n);
      if (l.end <= l.start) l.end = l.start + 0.5;
      c.captions.sort((a, b) => a.start - b.start);
    }
    return renderClips();
  }
  const v = parseTime(e.target.value);
  if (!isFinite(v)) { toast('Use a time like 1:02:15 or 3:40.', { err: true }); return renderClips(); }
  if (e.target.classList.contains('st')) {
    const shift = Math.max(0, v) - c.start;
    c.start = Math.max(0, v);
    // keep subtitles glued to the words: they are timed from the clip start
    if (c.captions) c.captions = c.captions.map(l => ({ ...l, start: l.start - shift, end: l.end - shift })).filter(l => l.end > 0).map(l => ({ ...l, start: Math.max(0, l.start) }));
  } else c.end = v;
  if (c.end <= c.start) c.end = c.start + 1;
  if (c.captions) c.captions = c.captions.filter(l => l.start < c.end - c.start);
  renderAll();
});

$('#addManual').onclick = () => {
  const cur = currentPos();
  if (!cur) return toast('Play or preview a source first, pause where you want the clip, then press this.', { err: true });
  const c = { id: nextClip++, sourceId: cur.src.id, start: Math.max(0, Math.round(cur.t - 5)), end: Math.round(cur.t + 10), title: 'New clip', reason: 'Added by hand', category: 'other', score: 5, on: true };
  state.clips.push(c); renderAll(); toast('Clip added at the end of the list. Adjust its times as needed.');
};

// ---------- timelines ----------
function renderTimelines() {
  const box = $('#timelines');
  box.innerHTML = state.sources.map(s => {
    const mine = state.clips.filter(c => c.sourceId === s.id);
    const len = s.duration || Math.max(60, ...mine.map(c => c.end)) * 1.08;
    const segs = mine.map(c => `<button class="seg${c.on ? '' : ' off'}${state.cur?.clip === c ? ' cur' : ''}" data-id="${c.id}" style="left:${(c.start / len) * 100}%;width:${Math.max(0.6, ((c.end - c.start) / len) * 100)}%" title="${esc(c.title)} (${fmt(c.start)})" aria-label="Preview ${esc(c.title)}"></button>`).join('');
    return `<div class="tl"><span class="tag">${esc(s.id)}</span><div class="track" data-src="${esc(s.id)}" data-len="${len}">${segs}<i class="head"></i></div><span class="len">${s.duration ? fmt(s.duration) : '?'}</span></div>`;
  }).join('');
}
$('#timelines').addEventListener('click', e => {
  const seg = e.target.closest('.seg');
  if (seg) { const c = state.clips.find(x => x.id === Number(seg.dataset.id)); if (c) playSingle(c); return; }
  const tr = e.target.closest('.track'); if (!tr) return;
  // click empty track: jump there
  const src = state.sources.find(s => s.id === tr.dataset.src);
  const r = tr.getBoundingClientRect();
  const t = ((e.clientX - r.left) / r.width) * Number(tr.dataset.len);
  state.queue = []; state.qi = -1;
  playRange(src, t, null, null);
});

// ---------- playback ----------
const vid = $('#vid');
let tick = null, capTimer = null, endedGuard = 0;

function showStage(kind) {
  $('#empty').hidden = true;
  $('#yt').style.visibility = kind === 'youtube' ? 'visible' : 'hidden';
  vid.hidden = kind !== 'file';
  if (kind === 'youtube' && !vid.paused) vid.pause();
  if (kind === 'file' && ytReady) try { yt.pauseVideo(); } catch {}
}

async function playRange(src, start, end, clip) {
  // "armed" stays false until the player actually reports a time inside this clip,
  // so a stale position from the previous clip can't end this one early.
  state.cur = { src, clip, start, end, armed: false };
  const guard = ++endedGuard;
  showStage(src.kind);
  if (src.kind === 'youtube') {
    await whenYT();
    const o = { videoId: src.videoId, startSeconds: start };
    if (end) o.endSeconds = end;
    yt.loadVideoById(o);
  } else {
    if (vid.src !== src.objectUrl) vid.src = src.objectUrl;
    const go = () => { vid.currentTime = start; vid.play().catch(() => {}); };
    vid.readyState >= 1 ? go() : (vid.onloadedmetadata = go);
  }
  if (clip && settings.titles) showCap(clip.title);
  clearInterval(tick);
  tick = setInterval(() => {
    const p = currentPos(); if (!p) return;
    moveHead(p);
    updateSub(p);
    const cur = state.cur;
    if (!cur || guard !== endedGuard) return;
    if (!cur.armed && p.t >= cur.start - 1.5 && (!cur.end || p.t < cur.end)) cur.armed = true;
    if (cur.armed && cur.end && p.t >= cur.end - 0.08) clipEnded();
  }, 150);
  renderClips(); renderTimelines(); updateNow(); updateButtons();
}

function currentPos() {
  if (!state.cur) return null;
  const src = state.cur.src;
  if (src.kind === 'youtube') { if (!ytReady) return null; try { return { src, t: yt.getCurrentTime() || 0 }; } catch { return null; } }
  return { src, t: vid.currentTime };
}
function moveHead(p) {
  document.querySelectorAll('.track').forEach(tr => {
    const h = tr.querySelector('.head');
    if (tr.dataset.src !== p.src.id) { h.style.display = 'none'; return; }
    h.style.display = 'block'; h.style.left = `${Math.min(100, (p.t / Number(tr.dataset.len)) * 100)}%`;
  });
}
function showCap(text) {
  const cap = $('#cap'); cap.hidden = true; void cap.offsetWidth; cap.textContent = text; cap.hidden = false;
  clearTimeout(capTimer); capTimer = setTimeout(() => (cap.hidden = true), 2600);
}

function clipEnded() {
  endedGuard++;
  if (state.qi >= 0 && state.qi < state.queue.length - 1) { state.qi++; return playQueued(); }
  pauseAll();
  if (state.qi >= 0) { state.qi = -1; state.queue = []; toast('Compilation finished.'); }
  state.cur = state.cur ? { ...state.cur, end: null } : null;
  updateNow(); updateButtons();
}
function pauseAll() { clearInterval(tick); try { yt?.pauseVideo(); } catch {} vid.pause(); }
function playSingle(c) { state.queue = []; state.qi = -1; playRange(srcOf(c), c.start, c.end, c); }
function playQueued() { const c = state.queue[state.qi]; playRange(srcOf(c), c.start, c.end, c); }
const srcOf = c => state.sources.find(s => s.id === c.sourceId);

$('#playAll').onclick = () => {
  state.queue = state.clips.filter(c => c.on && srcOf(c));
  if (!state.queue.length) return toast('Turn at least one clip on.', { err: true });
  state.qi = 0; playQueued();
};
$('#next').onclick = () => { if (state.qi >= 0 && state.qi < state.queue.length - 1) { state.qi++; playQueued(); } };
$('#prev').onclick = () => { if (state.qi > 0) { state.qi--; playQueued(); } };
$('#stop').onclick = () => { endedGuard++; pauseAll(); state.queue = []; state.qi = -1; state.cur = null; $('#cap').hidden = true; $('#sub').hidden = true; subKey = ''; renderAll(); };
vid.addEventListener('ended', () => { if (state.cur?.src.kind === 'file' && state.cur.armed) clipEnded(); });

function updateNow() {
  const n = $('#now');
  if (state.qi >= 0 && state.cur?.clip) n.textContent = `Clip ${state.qi + 1} of ${state.queue.length} · ${state.cur.clip.title}`;
  else if (state.cur?.clip) n.textContent = `Preview · ${state.cur.clip.title}`;
  else n.textContent = '';
}

// ---------- subtitles ----------
$('#styles').innerHTML = Object.entries(SUB_STYLES).map(([k, s]) => `
  <button type="button" class="style" role="radio" data-k="${k}" aria-checked="false">
    <span class="sample ${k}"><span class="cs cs-${k}">${capHtml(s.sample)}</span></span>
    <span class="nm">${esc(s.name)}</span><span class="vb">${esc(s.vibe)}</span>
  </button>`).join('');
$('#styles').addEventListener('click', e => {
  const b = e.target.closest('.style'); if (!b) return;
  settings.subStyle = b.dataset.k; save(); renderSubsPanel(); refreshSub();
});
$('#styles').addEventListener('keydown', e => {
  if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
  e.preventDefault();
  const keys = Object.keys(SUB_STYLES), i = keys.indexOf(settings.subStyle);
  settings.subStyle = keys[(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : keys.length - 1)) % keys.length];
  save(); renderSubsPanel(); refreshSub();
  $(`.style[data-k="${settings.subStyle}"]`).focus();
});
bind('subsOn', 'subsOn'); bind('subPos', 'subPos'); bind('subSize', 'subSize');
$('#subsOn').addEventListener('change', () => { renderAll(); refreshSub(); });
['subPos', 'subSize'].forEach(id => $('#' + id).addEventListener('change', refreshSub));

function renderSubsPanel() {
  $('#subsPanel').hidden = !state.clips.length;
  $('#subsOn').checked = settings.subsOn;
  $('#subsOnLabel').textContent = settings.subsOn ? 'On' : 'Off';
  $('#subsOffNote').hidden = settings.subsOn;
  $('#subsBody').hidden = !settings.subsOn;
  document.querySelectorAll('.style').forEach(b => {
    const on = b.dataset.k === settings.subStyle;
    b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1;
  });
  const on = state.clips.filter(c => c.on);
  const missing = on.filter(c => !c.captions?.length);
  const g = $('#genSubs');
  g.disabled = state.subBusy || !missing.length;
  g.textContent = state.subBusy ? 'Transcribing…' : missing.length ? `Generate subtitles (${missing.length} clip${missing.length > 1 ? 's' : ''})` : 'All clips have subtitles';
  $('#redoSubs').hidden = state.subBusy || on.length === missing.length;
}

$('#genSubs').onclick = () => transcribe(state.clips.filter(c => c.on && !c.captions?.length));
$('#redoSubs').onclick = () => transcribe(state.clips.filter(c => c.on), true);

async function transcribe(list, redo = false) {
  if (!list.length || state.subBusy) return;
  state.subBusy = true; let done = 0, fails = [], demo = false;
  const status = () => { $('#subsStatus').textContent = `${done} of ${list.length} transcribed`; };
  list.forEach(c => (c.capBusy = true)); renderAll(); status();
  await pool(list, 3, async c => {
    const src = srcOf(c);
    try {
      if (!src || src.status !== 'ready') throw new Error('source not ready');
      const r = await fetch('/api/captions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          source: src.kind === 'youtube' ? { kind: 'youtube', url: src.url } : { kind: 'file', fileUri: src.fileUri, mimeType: src.mimeType },
          start: c.start, end: c.end, title: c.title, model: settings.model || undefined,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      demo = demo || d.demo;
      c.captions = d.lines;
    } catch (e) { fails.push(`${c.title}: ${e.message}`); }
    c.capBusy = false; done++; status(); renderClips(); renderSubsPanel();
  });
  state.subBusy = false;
  $('#subsStatus').textContent = fails.length ? `${fails.length} failed` : demo ? 'Done (demo text)' : 'Done';
  if (fails.length) toast(fails[0], { err: true, ms: 8000 });
  else if (demo) toast('Demo mode: placeholder subtitles. Add a Gemini key for real transcripts.', { ms: 6000 });
  renderAll(); refreshSub();
}

// live overlay in the player
let subKey = '';
function updateSub(p) {
  const el = $('#sub'), c = state.cur?.clip;
  const lines = settings.subsOn && c && p ? c.captions : null;
  const rel = p ? p.t - (c?.start || 0) : 0;
  const line = lines?.find(l => rel >= l.start && rel < l.end);
  const key = line ? `${c.id}|${line.start}|${line.text}|${settings.subStyle}|${settings.subPos}|${settings.subSize}` : '';
  if (key === subKey) return;
  subKey = key;
  if (!line) { el.hidden = true; return; }
  const st = SUB_STYLES[settings.subStyle] || SUB_STYLES.gaming;
  el.className = `sub ${settings.subPos}${st.pop ? ' pop' : ''}`;
  el.style.setProperty('--k', SUB_SIZE[settings.subSize] || 1);
  el.innerHTML = `<span class="cs cs-${settings.subStyle}">${capHtml(line.text)}</span>`;
  el.hidden = false;
}
function refreshSub() { subKey = ''; updateSub(currentPos()); $('#cap').classList.toggle('top', settings.subsOn); }

// ---------- export ----------
function exportData() {
  const on = state.clips.filter(c => c.on);
  return {
    app: 'CompilationGPT', version: 1, created: new Date().toISOString(), prompt: state.lastPrompt,
    render: {
      aspect: settings.aspect, fit: settings.fit, separate: settings.separate, titles: settings.burnTitles,
      subtitles: { enabled: !!settings.subsOn && on.some(c => c.captions?.length), style: settings.subStyle, position: settings.subPos, size: settings.subSize },
    },
    sources: state.sources.filter(s => on.some(c => c.sourceId === s.id)).map(s => ({ id: s.id, kind: s.kind, title: s.title, url: s.url || null, fileName: s.fileName || null, duration: s.duration ? Math.round(s.duration) : null })),
    clips: on.map((c, i) => ({ n: i + 1, sourceId: c.sourceId, start: c.start, end: c.end, title: c.title, reason: c.reason, category: c.category, score: c.score, captions: c.captions || [] })),
  };
}
function chapters() {
  let t = 0;
  return state.clips.filter(c => c.on).map(c => { const line = `${fmt(t, true)} ${c.title}`; t += c.end - c.start; return line; }).join('\n');
}
function renderExport() {
  const on = state.clips.filter(c => c.on);
  $('#exportPanel').hidden = !on.length;
  const total = on.reduce((a, c) => a + (c.end - c.start), 0);
  $('#runtime').textContent = on.length ? `${on.length} clip${on.length > 1 ? 's' : ''} · ${fmt(total, true)} total` : '';
  if (!on.length) return;
  const yts = [...new Set(on.map(c => c.sourceId))].map(srcOf).filter(s => s && s.kind === 'youtube');
  const maps = yts.map(s => ` --map ${s.id}="path/to/${s.id}.mp4"`).join('');
  $('#cmd').textContent = `python3 render.py clips.json${maps}`;
  $('#mapNote').textContent = yts.length
    ? `--map points each YouTube source (${yts.map(s => s.id).join(', ')}) at your local copy of that video: your own upload from YouTube Studio, or a file the creator gave you. Uploaded files are found automatically if they sit in the same folder.`
    : 'Your uploaded files are found automatically if they sit in the same folder as clips.json (or pass --media-dir).';
}
async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied.`); }
  catch { toast('Copy was blocked by the browser. Select the text and copy it manually.', { err: true }); }
}
$('#dl').onclick = () => {
  const blob = new Blob([JSON.stringify(exportData(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'clips.json';
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
$('#copyJson').onclick = () => copy(JSON.stringify(exportData(), null, 2), 'clips.json');
$('#copyChapters').onclick = () => copy(chapters(), 'Chapters');
$('#copyCmd').onclick = () => copy($('#cmd').textContent, 'Command');

// ---------- buttons & render ----------
function updateButtons() {
  const has = state.clips.some(c => c.on);
  $('#playAll').disabled = !has;
  $('#stop').disabled = !state.cur;
  $('#prev').disabled = !(state.qi > 0);
  $('#next').disabled = !(state.qi >= 0 && state.qi < state.queue.length - 1);
  $('#addManual').disabled = !state.cur;
  $('#undo').hidden = !state.prev;
  const go = $('#go');
  go.disabled = state.busy;
  go.textContent = state.busy ? 'Finding moments…' : state.clips.length ? 'Find moments again' : 'Find moments';
}
function renderAll() { renderSources(); renderClips(); renderTimelines(); renderSubsPanel(); renderExport(); updateNow(); updateButtons(); }

loadConfig();
renderAll();
refreshSub();
}
