{
// ================= CompilationGPT front end =================
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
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
const DEFAULTS = { maxClips: 10, minLen: 8, maxLen: 40, detail: 'standard', order: 'chrono', titles: true, apiKey: '', model: '', aspect: '9:16', fit: 'smart', phoneView: true, separate: true, burnTitles: true,
  subsOn: false, subEngine: 'auto', dlMode: 'separate', rankTitle: '', rankN: 6, rankLen: 'short', rankOrder: 'countdown', liveEvery: 120, liveMin: 6, template: '', subStyle: 'gaming', subPos: 'lower', subSize: 'm', accessCode: '',
  mode: 'moments', target: 180, picsOn: false, picStyle: 'cartoon', picMax: 3, layoutOn: false, faceShare: 0.35, vertPreview: true, splitOn: false, splitShare: 0.5, splitVol: 0, bg: null };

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

const state = { cfg: {}, sources: [], clips: [], prev: null, lastPrompt: '', busy: false, subBusy: false, queue: [], qi: -1, cur: null, openCaps: new Set(), openPics: new Set(), picBusy: false, editBoxes: false, layoutSrcId: null, selecting: false, sel: new Set(), dl: null };
// handle for debugging and automated tests (functions are hoisted; settings via getter since it's reassigned)
window.cgpt = { state, get settings() { return settings; }, renderAll: (...a) => renderAll(...a), playSingle: (...a) => playSingle(...a), renumber: () => renumber() };
let nextSrc = 1, nextClip = 1, nextPic = 1, picTarget = null;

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
  if (state.cfg.links) $('#urlIn').placeholder = 'YouTube, TikTok, Twitch or Instagram link';
  listenForHandoff();
  resumeLive();
  renderSubsPanel?.();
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
  if (!id) return addLink(url.trim());
  if (state.sources.some(s => s.videoId === id)) return toast('That video is already added.');
  const src = { id: 'S' + nextSrc++, kind: 'youtube', videoId: id, url: `https://www.youtube.com/watch?v=${id}`, title: 'Loading title…', duration: null, status: 'ready' };
  state.sources.push(src); $('#urlIn').value = ''; renderSources();
  const info = await probeVideo(id);
  if (info) { src.title = info.title || `YouTube video ${id}`; src.duration = info.duration; }
  else { src.title = `YouTube video ${id}`; toast('Couldn\'t read the length automatically. Type it into the source card if it\'s long.'); }
  renderSources(); renderTimelines();
});

// ---------- open a saved project (clips.json from Download / Export) ----------
$('#openProj').onclick = () => $('#projFile').click();
$('#projFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  let p;
  try { p = JSON.parse(await f.text()); } catch { return toast('That file isn\'t a CompilationGPT project.', { err: true }); }
  if (state.clips.length && !confirm('Replace your current clips with this project?')) return;
  await importProject(p);
};
async function importProject(p) {
  if (!p || !Array.isArray(p.clips) || !Array.isArray(p.sources)) { toast('That file isn\'t a CompilationGPT project.', { err: true }); return false; }
  const map = {}, later = [];
  for (const s of p.sources) {
    const yt = s.url && ytId(s.url);
    let src = yt && state.sources.find(x => x.videoId === yt);
    if (!src && yt) {
      src = { id: 'S' + nextSrc++, kind: 'youtube', videoId: yt, url: `https://www.youtube.com/watch?v=${yt}`, title: s.title || `YouTube video ${yt}`, duration: s.duration || null, status: 'ready' };
      state.sources.push(src);
    } else if (!src) {
      src = { id: 'S' + nextSrc++, kind: 'file', url: s.url || null, title: s.title || s.fileName || 'Video', duration: s.duration || null, status: 'error', err: 'Add this video again', mimeType: 'video/mp4' };
      const id = s.localPath ? s.localPath.split(/[\\/]/).pop() : null;
      const there = id && state.cfg.uploads && (await fetch(`/media/${encodeURIComponent(id)}`, { method: 'HEAD' }).catch(() => null))?.ok;
      if (there) Object.assign(src, { localId: id, localPath: s.localPath, fileName: id, objectUrl: `/media/${encodeURIComponent(id)}`, status: 'ready', err: null });
      else if (s.url && state.cfg.links) later.push(src);
      state.sources.push(src);
    }
    if (s.layout?.face) src.layout = s.layout;
    map[s.id] = src.id;
  }
  state.prev = state.clips.length ? state.clips : null;
  state.clips = p.clips.filter(c => map[c.sourceId]).map(c => ({
    id: nextClip++, sourceId: map[c.sourceId], start: +c.start, end: +c.end, title: c.title || 'Clip', reason: c.reason || '', category: c.category || 'funny', score: c.score ?? 5, on: true,
    captions: c.captions || [], pics: (c.pics || []).map(x => ({ at: x.at, dur: x.dur, idea: x.idea || '', img: x.data })),
    ...(c.rank ? { rank: Number(c.rank), label: c.label || shortLabel(c.title) } : {}),
    ...(c.frame ? { frame: c.frame } : {}),
  }));
  const rk = p.render?.ranking;
  state.ranking = !!rk?.enabled;
  if (state.ranking) {
    state.clips.sort((a, b) => (a.rank || 99) - (b.rank || 99));
    Object.assign(settings, { rankTitle: rk.title || '', rankOrder: rk.order === 'top' ? 'top' : 'countdown', rankN: state.clips.length, mode: 'rank' });
  }
  state.selecting = false;
  state.lastPrompt = p.prompt || '';
  const r = p.render || {};
  Object.assign(settings, {
    aspect: r.aspect || settings.aspect, fit: r.fit || settings.fit, burnTitles: r.titles ?? settings.burnTitles,
    subsOn: !!r.subtitles?.enabled, subStyle: r.subtitles?.style || settings.subStyle, subPos: ['lower', 'center', 'bottom'].includes(r.subtitles?.position) ? r.subtitles.position : settings.subPos, subSize: r.subtitles?.size || settings.subSize,
    layoutOn: !!r.layout?.enabled, faceShare: Number(r.layout?.faceShare || settings.faceShare), picsOn: state.clips.some(c => c.pics.length) || settings.picsOn,
    splitOn: !!r.split?.enabled, splitShare: Number(r.split?.share) || settings.splitShare, splitVol: Number(r.split?.volume) || 0,
  });
  if (r.split?.bg) { settings.bg = { ...r.split.bg }; delete settings.bg.status; state.bgFile = null; }
  save(); syncInputs(); updateMode(); renderMode();
  renderAll(); refreshSub();
  toast(`Opened ${state.clips.length} clip${state.clips.length === 1 ? '' : 's'}.${later.length ? ' Downloading the linked videos again…' : ''}`);
  for (const src of later) downloadInto(src);
  return true;
}

// ---------- website -> app on this computer: hand the picked clips over and make the videos there ----------
const APP_URL = 'http://localhost:3000';
function handoff(build, mode) {
  const step = $('#dlStep');
  $('#dlProg').hidden = false; $('#dlBar').style.width = '0';
  const w = window.open(`${APP_URL}/?handoff=1`, 'cgpt-app');
  let project = null, ready = false;
  const fallback = msg => {
    if (mode === 'live') { $('#lvStatus').innerHTML = msg; return; }
    step.innerHTML = `${msg} <button type="button" class="ghost sm" id="saveProj">Save the project file instead</button>`;
    $('#saveProj').onclick = () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(project || {}, null, 2)], { type: 'application/json' }));
      saveFile(url, 'clips.json'); setTimeout(() => URL.revokeObjectURL(url), 3000);
    };
  };
  if (!w) return fallback('Your browser blocked the app window. Allow pop-ups for this site, then press Download again.');
  step.textContent = 'Opening CompilationGPT on your computer…';
  let sent = false;
  const send = () => {
    if (sent || !ready || !project) return;
    sent = true;
    const bgFile = splitOn() && state.bgFile ? state.bgFile : null;   // an uploaded bottom video goes along with the clips
    w.postMessage(mode === 'live' ? { cgpt: 'live', live: project, bgFile } : { cgpt: 'project', project, mode, name: slugName(state.lastPrompt), bgFile }, APP_URL);
    $('#dlBar').style.width = '100%';
    step.textContent = 'Sent to the app. Your videos are being made in the CompilationGPT tab and will land in your Downloads.';
    if (mode === 'live') { $('#lvStatus').textContent = 'Sent. The CompilationGPT tab is recording the stream and clipping it.'; $('#lvStep').textContent = 'Watch the clips come in there. Keep that tab and the app open while the stream runs.'; }
    window.removeEventListener('message', onMsg);
  };
  const onMsg = e => {
    if (e.origin !== APP_URL || e.source !== w || e.data?.cgpt !== 'ready') return;
    ready = true; send();
  };
  window.addEventListener('message', onMsg);
  Promise.resolve(typeof build === 'function' ? build() : build).then(p => { project = p; send(); })
    .catch(e => { fallback(`Couldn't get the clips ready: ${esc(e.message)}`); });
  setTimeout(() => {
    if (sent || !project) return;
    window.removeEventListener('message', onMsg);
    fallback('Couldn\'t reach the app on this computer. Double-click <b>Start CompilationGPT</b> on your Mac, then press Download again.');
  }, 12000);
}
// In the local app: take a project from the website tab that opened us, then make the videos
function listenForHandoff() {
  if (!new URLSearchParams(location.search).has('handoff') || !window.opener) return;
  const allowed = state.cfg.handoffOrigins || [];
  window.addEventListener('message', async e => {
    if (!allowed.includes(e.origin)) return;
    if (e.data?.bgFile instanceof Blob) {   // the bottom video for a split screen, uploaded on the website
      const sp = (e.data.live || e.data.project)?.render?.split;
      try { const r = await uploadBg(e.data.bgFile); if (sp?.bg) Object.assign(sp.bg, r); } catch (err) { toast(`Couldn't take the bottom video: ${err.message}`, { err: true }); }
    }
    if (e.data?.cgpt === 'live') {   // the website asked this app to clip a live stream
      history.replaceState(null, '', location.pathname);
      settings.mode = 'live'; save(); renderMode(); updateButtons();
      return beginLive(e.data.live);
    }
    if (e.data?.cgpt !== 'project') return;
    history.replaceState(null, '', location.pathname);
    if (!(await importProject(e.data.project))) return;
    settings.dlMode = e.data.mode === 'single' ? 'single' : 'separate'; save();
    state.lastPrompt = e.data.project.prompt || state.lastPrompt;
    openSelect(true);
    if (!state.cfg.render) return;
    $('#dlGo').click();
  });
  window.opener.postMessage({ cgpt: 'ready' }, '*');
}

// TikTok, Twitch, Instagram, X... : the local app downloads them with yt-dlp, then they work like uploads
async function addLink(url) {
  let u; try { u = new URL(url); } catch {}
  if (!u || !/^https?:$/.test(u.protocol)) return toast('That isn\'t a link I can read. Paste the full video URL.', { err: true });
  if (!state.cfg.links) {
    return toast(state.cfg.uploads
      ? 'TikTok, Twitch and Instagram links need yt-dlp. Run  pip install yt-dlp  and restart the app.'
      : 'Only YouTube links work on the website. TikTok, Twitch and Instagram links work in the local app (node server.js).', { err: true, ms: 9000 });
  }
  if (state.sources.some(s => s.url === u.href)) return toast('That video is already added.');
  const src = { id: 'S' + nextSrc++, kind: 'file', url: u.href, title: u.hostname.replace(/^www\./, ''), site: '', duration: null, status: 'downloading', pct: 0, mimeType: 'video/mp4' };
  state.sources.push(src); $('#urlIn').value = ''; renderSources();
  await downloadInto(src);
}
async function downloadInto(src) {
  src.status = 'downloading'; src.pct = 0;
  try {
    const { job } = await api('/api/fetch', { url: src.url });
    for (;;) {
      await new Promise(r => setTimeout(r, 1000));
      const r = await fetch(`/api/fetch?job=${encodeURIComponent(job)}`, { headers: authHeaders() });
      const j = await r.json().catch(() => ({}));
      if (!state.sources.includes(src)) return;            // removed while downloading
      src.site = j.site || src.site; src.pct = j.pct || 0;
      if (j.title) src.title = j.title;
      if (j.status === 'error') throw new Error(j.error || 'Download failed');
      if (j.status === 'gemini') src.status = 'processing';
      if (j.status === 'ready') {
        Object.assign(src, { localId: j.localId, localPath: j.localPath, fileName: j.localId, fileUri: j.fileUri, mimeType: j.mimeType || 'video/mp4', objectUrl: `/media/${encodeURIComponent(j.localId)}`, duration: j.duration || null, geminiError: j.geminiError || null, status: 'ready' });
        if (!src.duration) { const v = document.createElement('video'); v.preload = 'metadata'; v.src = src.objectUrl; v.onloadedmetadata = () => { src.duration = v.duration; renderSources(); renderTimelines(); }; }
        if (j.geminiError) toast(`Downloaded, but Gemini couldn't take it (${j.geminiError}). Whisper subtitles and rendering still work.`, { ms: 9000 });
        break;
      }
      renderSources();
    }
  } catch (e) { src.status = 'error'; src.err = e.message; }
  renderSources(); renderTimelines();
}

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
  xhr.setRequestHeader('x-no-ai', '1');   // just save it; it goes to Gemini only if you use an AI feature on it
  for (const [k, v] of Object.entries(authHeaders())) xhr.setRequestHeader(k, v);
  xhr.upload.onprogress = e => { if (e.lengthComputable) { src.pct = Math.round((e.loaded / e.total) * 100); src.status = 'uploading'; renderSources(); } };
  xhr.onload = () => {
    let r = {}; try { r = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 200 && (r.fileUri || r.localId)) {
      Object.assign(src, { fileUri: r.fileUri || null, localId: r.localId || null, localPath: r.localPath || null, mimeType: r.mimeType || src.mimeType, geminiError: r.geminiError || null, status: 'ready' });
      if (r.geminiError) toast(`Saved, but Gemini couldn't take it (${r.geminiError}). Whisper subtitles and rendering still work.`, { ms: 9000 });
    }
    else { src.status = 'error'; src.err = r.error || 'Upload failed'; }
    renderSources();
  };
  xhr.onerror = () => { src.status = 'error'; src.err = 'Upload failed (connection)'; renderSources(); };
  xhr.send(src.file);
}

function renderSources() {
  const ul = $('#sources');
  ul.innerHTML = state.sources.map(s => {
    const st = s.status === 'uploading' ? (s.pct >= 100 ? 'Saving…' : `Uploading ${s.pct || 0}%`) : s.status === 'downloading' ? `Downloading ${s.pct || 0}%` : s.status === 'processing' ? 'Sending to Gemini…' : s.status === 'error' ? `<span class="st-err">${esc(s.err)}</span>` : '<span class="st-ok">Ready</span>';
    const whole = (s.status === 'ready' || s.objectUrl) ? `<button class="ghost sm addwhole" type="button" title="Add this whole video to your clips, then trim it, caption it and frame it yourself">+ Use as a clip</button>` : '';
    return `<li class="src" data-id="${esc(s.id)}">
      <span class="tag">${esc(s.id)}</span>
      <div><div class="t" title="${esc(s.title)}">${esc(s.title)}</div>
        <div class="meta"><span>${s.kind === 'youtube' ? 'YouTube' : s.site || (s.url ? 'Link' : 'File')}</span>
        <input class="durIn" value="${s.duration ? fmt(s.duration) : ''}" placeholder="length" aria-label="Length of ${esc(s.id)}"> ${st} ${whole}</div></div>
      <button class="x ghost" type="button" aria-label="Remove ${esc(s.id)}">✕</button></li>`;
  }).join('');
  updateButtons();
}
$('#sources').addEventListener('click', e => {
  if (e.target.closest('.addwhole')) {   // no AI: the whole video becomes a clip you edit yourself
    const s = state.sources.find(x => x.id === e.target.closest('.src').dataset.id);
    if (!s.duration) return toast('Type the video\'s length first (the box next to it), or wait a second for it to load.', { err: true });
    const n = state.clips.filter(c => c.sourceId === s.id).length;
    const c = { id: nextClip++, sourceId: s.id, start: 0, end: Math.round(s.duration * 10) / 10, title: s.title.replace(/\.[a-z0-9]{2,4}$/i, '').slice(0, 80) + (n ? ` (${n + 1})` : ''), reason: 'Added by hand', category: 'other', score: 5, on: true, captions: [], pics: [] };
    state.clips.push(c); if (state.selecting) state.sel.add(c.id);
    renderAll(); playSingle(c);
    return toast('Added. Trim it with the start/end times (or ⇤ ⇥ at the playhead), then caption, frame and download it.', { ms: 7000 });
  }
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
const CONDENSE_PRESETS = [
  ['Best lines of a speech', 'Keep the most powerful and quotable lines, with just enough setup that the message still flows.'],
  ['The story only', 'Keep the main story from beginning to end. Cut side comments, crowd reactions and tangents.'],
  ['Key arguments', 'Keep each main argument and its single strongest supporting line.'],
  ['Emotional peaks', 'Keep the most emotional and inspiring moments, in order.'],
];
const RANK_PRESETS = [
  ['Funniest moments', 'The funniest moments: big laughs, absurd situations, perfect comedic timing.'],
  ['Biggest fails', 'The biggest fails: falls, wipeouts and plans going horribly wrong.'],
  ['Best reactions', 'The funniest reactions: shock, laughing fits, disbelief.'],
  ['Most unhinged', 'The most unhinged, chaotic moments that make no sense out of context.'],
];
const LIVE_PRESETS = [
  ['Funny + hype', 'The funniest and most hype moments: big laughs, wild reactions, chat going crazy, insane plays.'],
  ['Funniest only', 'Only the genuinely funny moments: big laughs, absurd situations, perfect comedic timing.'],
  ['Clutch plays', 'Clutch plays, insane skill moments and big wins.'],
  ['Rage + fails', 'Rage moments, fails, and things going horribly wrong.'],
];
const presetList = () => (settings.mode === 'condense' ? CONDENSE_PRESETS : settings.mode === 'rank' ? RANK_PRESETS : settings.mode === 'live' ? LIVE_PRESETS : PRESETS);
function renderPresets() { $('#presets').innerHTML = presetList().map((p, i) => `<button type="button" data-i="${i}">${esc(p[0])}</button>`).join(''); }
$('#presets').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const text = presetList()[b.dataset.i][1];
  $('#prompt').value = text; $('#prompt').focus();
  if (text.includes('#__')) { const ta = $('#prompt'); const i = ta.value.indexOf('#__') + 1; ta.setSelectionRange(i, i + 2); }
});

// ---------- mode: find moments, or condense a long video ----------
function renderMode() {
  const c = settings.mode === 'condense', rk = settings.mode === 'rank', lv = settings.mode === 'live';
  document.querySelectorAll('.modes button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === settings.mode)));
  $('#momentOpts').hidden = c || rk || lv; $('#orderWrap').hidden = c || rk || lv; $('#targetWrap').hidden = !c; $('#rankOpts').hidden = !rk; $('#liveOpts').hidden = !lv;
  $('#prompt').placeholder = c
    ? 'Optional: what to keep. e.g. His most famous lines and the story about the stolen bike.'
    : rk ? 'e.g. Funniest fails. I\'ll rank them by how funny they are and label each one.'
    : lv ? 'What to clip while they\'re live, e.g. The funniest and most hype moments.'
    : 'e.g. Every catch and every drop by #12. Label which are highlights and which are lowlights.';
  renderPresets(); updateButtons();
}
$('.modes').addEventListener('click', e => {
  const b = e.target.closest('button[data-mode]'); if (!b) return;
  settings.mode = b.dataset.mode; save(); renderMode();
});
$('#target').value = fmt(settings.target, true);
$('#target').addEventListener('change', e => {
  const v = parseTime(e.target.value);
  if (!isFinite(v) || v < 15) { toast('Use a length like 3:00 (at least 0:15).', { err: true }); e.target.value = fmt(settings.target, true); return; }
  settings.target = Math.round(v); save(); e.target.value = fmt(settings.target, true);
});

// ---------- settings fields ----------
const bound = [];
// put every bound control back in step with settings (after opening a project)
const syncInputs = () => bound.forEach(([id, key]) => { const el = $('#' + id); if (el.type === 'checkbox') el.checked = !!settings[key]; else el.value = settings[key]; });
const bind = (id, key, num) => {
  bound.push([id, key]);
  const el = $('#' + id);
  if (el.type === 'checkbox') el.checked = !!settings[key]; else el.value = settings[key];
  el.addEventListener('change', () => {
    settings[key] = el.type === 'checkbox' ? el.checked : num ? Number(el.value) : el.value;
    save(); updateMode(); renderExport();
  });
};
bind('maxClips', 'maxClips', 1); bind('minLen', 'minLen', 1); bind('maxLen', 'maxLen', 1);
bind('detail', 'detail'); bind('order', 'order'); bind('titles', 'titles'); bind('apiKey', 'apiKey'); bind('model', 'model'); bind('accessCode', 'accessCode');
bind('subEngine', 'subEngine'); bind('rankTitle', 'rankTitle'); bind('liveEvery', 'liveEvery', 1); bind('liveMin', 'liveMin', 1); bind('rankN', 'rankN', 1); bind('rankLen', 'rankLen'); bind('rankOrder', 'rankOrder'); bind('aspect', 'aspect'); bind('fit', 'fit'); bind('separate', 'separate'); bind('burnTitles', 'burnTitles');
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
  if (settings.mode === 'live') return startLive();
  const prompt = $('#prompt').value.trim();
  const ready = state.sources.filter(s => s.status === 'ready');
  if (!state.sources.length) return toast('Add a YouTube link or a video file first.', { err: true });
  if (!ready.length) return toast('Wait for your footage to finish uploading.', { err: true });
  const condense = settings.mode === 'condense';
  if (!prompt && !condense) { $('#prompt').focus(); return toast('Say what you want, for example "funniest moments".', { err: true }); }
  if (prompt.includes('#__')) return toast('Fill in the player\'s number and team in the request.', { err: true });
  if (!condense && settings.mode !== 'rank' && settings.minLen >= settings.maxLen) return toast('Min seconds must be less than max seconds.', { err: true });

  const toSend = ready.filter(s => s.kind === 'file' && !s.fileUri && s.localId && state.cfg.uploads);
  if (toSend.length) {   // first AI use of these files: send them to Gemini now
    state.busy = true; updateButtons(); $('#progress').hidden = false; setProg(0, `Sending ${toSend.length} video${toSend.length > 1 ? 's' : ''} to Gemini (first time only)…`);
    await Promise.all(toSend.map(ensureGemini));
    state.busy = false; updateButtons();
    const bad = toSend.filter(s => !s.fileUri);
    if (bad.length) toast(`Gemini couldn't take ${bad.map(s => s.title).join(', ')} (${bad[0].geminiError}). You can still add clips by hand.`, { err: true, ms: 9000 });
  }
  const scannable = ready.filter(s => s.kind === 'youtube' || s.fileUri);
  if (!scannable.length) return toast('Finding moments needs Gemini, and none of this footage reached Gemini. You can still add clips by hand and use Whisper subtitles.', { err: true, ms: 9000 });
  const tasks = scannable.flatMap(src => windowsFor(src).map(w => ({ src, ...w })));
  // condense: share the target length across sections by how long each section is
  const known = tasks.every(t => t.start != null);
  const totalLen = known ? tasks.reduce((a, t) => a + (t.end - t.start), 0) : 0;
  tasks.forEach(t => { t.budget = known && totalLen ? settings.target * (t.end - t.start) / totalLen : settings.target / tasks.length; });
  if (condense && known && totalLen && settings.target >= totalLen * 0.9) return toast(`The video is only ${fmt(totalLen, true)} long. Pick a shorter target length.`, { err: true });
  const rank = settings.mode === 'rank';
  const RANK_LEN = { short: [3, 8], mid: [4, 12], long: [6, 20] }[settings.rankLen] || [3, 8];
  const want = rank ? Math.max(3, Math.min(10, settings.rankN || 6)) : Math.max(1, Math.min(40, settings.maxClips || 10));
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
          prompt, start: t.start, end: t.end, maxClips: condense ? 20 : per,
          minLen: rank ? RANK_LEN[0] : settings.minLen, maxLen: rank ? RANK_LEN[1] : settings.maxLen,
          detail: settings.detail, model: settings.model || undefined,
          mode: condense ? 'condense' : rank ? 'rank' : 'moments', budget: Math.round(t.budget),
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      demo = demo || data.demo;
      for (const c of data.clips) found.push({ ...c, sourceId: t.src.id });
    } catch (e) { errors.push(`${t.src.id}${t.start != null ? ' ' + fmt(t.start) : ''}: ${e.message}`); }
    done++;
    setProg(done / tasks.length, `Scanned ${done} of ${tasks.length} section${tasks.length > 1 ? 's' : ''} · ${found.length} ${condense ? 'segments kept' : 'candidate moments'}`);
  });

  state.busy = false;
  if (!found.length) {
    setProg(1, errors.length ? 'Analysis failed.' : 'No matching moments found. Try a broader request.');
    updateButtons();
    if (errors.length) toast(errors[0], { err: true, ms: 9000 });
    return;
  }

  if (condense) return finishCondense(found, prompt, errors, demo);

  // de-duplicate overlapping picks (keep the higher score), then keep the best N
  found.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const c of found) {
    const clash = kept.some(k => k.sourceId === c.sourceId && Math.min(k.end, c.end) - Math.max(k.start, c.start) > 0.4 * Math.min(k.end - k.start, c.end - c.start));
    if (!clash) kept.push(c);
  }
  state.prev = state.clips.length ? state.clips : null;
  const mine = state.clips.filter(c => c.reason === 'Added by hand');   // clips you made yourself stay
  state.clips = [...kept.slice(0, want).map(c => ({ ...c, id: nextClip++, on: true })), ...mine];
  state.selecting = false;
  state.lastPrompt = prompt;
  if (rank) { state.clips.forEach(c => { c.label = c.label || shortLabel(c.title); }); state.ranking = true; renumber(); }
  else { state.ranking = false; orderClips(); }
  setProg(1, `Found ${state.clips.length} clips${demo ? ' (demo samples)' : ''}${errors.length ? ` · ${errors.length} section${errors.length > 1 ? 's' : ''} failed` : ''}.`);
  if (errors.length) toast(`Some sections failed: ${errors[0]}`, { err: true, ms: 8000 });
  else if (demo) toast('Demo mode: these are sample timestamps. Add a Gemini key in Settings for real analysis.', { ms: 7000 });
  renderAll();
}
function finishCondense(found, prompt, errors, demo) {
  const idx = id => state.sources.findIndex(s => s.id === id);
  found.sort((a, b) => idx(a.sourceId) - idx(b.sourceId) || a.start - b.start);
  const segs = [];
  for (const c of found) { // join segments that overlap or touch
    const p = segs[segs.length - 1];
    if (p && p.sourceId === c.sourceId && c.start <= p.end + 0.5) { p.end = Math.max(p.end, c.end); p.score = Math.max(p.score, c.score); continue; }
    segs.push({ ...c });
  }
  const total = () => segs.reduce((a, c) => a + (c.end - c.start), 0);
  while (segs.length > 1 && total() > settings.target * 1.15) { // over budget: drop the least essential
    let k = 0; segs.forEach((c, i) => { if (c.score < segs[k].score) k = i; }); segs.splice(k, 1);
  }
  state.prev = state.clips.length ? state.clips : null;
  state.clips = [...segs.map(c => ({ ...c, id: nextClip++, on: true })), ...state.clips.filter(c => c.reason === 'Added by hand')];
  state.selecting = false; state.ranking = false;
  state.lastPrompt = prompt || 'Condensed cut';
  // a condensed cut plays as one continuous video: no title cards between segments
  settings.titles = false; settings.burnTitles = false; save();
  $('#titles').checked = false; $('#burnTitles').checked = false;
  setProg(1, `Condensed to ${segs.length} segments · ${fmt(total(), true)} (target ${fmt(settings.target, true)})${demo ? ' (demo samples)' : ''}${errors.length ? ` · ${errors.length} section${errors.length > 1 ? 's' : ''} failed` : ''}.`);
  if (errors.length) toast(`Some sections failed: ${errors[0]}`, { err: true, ms: 8000 });
  else toast('Condensed in order. Title cards are off so it plays as one video. Hit Play compilation to watch it.', { ms: 7000 });
  renderAll();
}
function setProg(f, text) { $('#progBar').style.width = `${Math.round(f * 100)}%`; $('#progText').textContent = text; }

// ---------- templates: one tap sets the format, crop, subtitles and clip length ----------
const TPL_KEYS = ['aspect', 'fit', 'subsOn', 'subStyle', 'subPos', 'subSize', 'burnTitles', 'minLen', 'maxLen', 'layoutOn', 'splitOn'];
const BUILT_IN_TEMPLATES = [
  { id: 'tiktok', name: 'TikTok Gaming', s: { aspect: '9:16', fit: 'smart', subsOn: true, subStyle: 'gaming', subPos: 'lower', subSize: 'm', burnTitles: true, minLen: 8, maxLen: 30, layoutOn: false, splitOn: false } },
  { id: 'podcast', name: 'Podcast', s: { aspect: '9:16', fit: 'smart', subsOn: true, subStyle: 'doc', subPos: 'lower', subSize: 'm', burnTitles: false, minLen: 20, maxLen: 60, layoutOn: false, splitOn: false } },
  { id: 'sports', name: 'Sports', s: { aspect: '9:16', fit: 'smart', subsOn: false, subStyle: 'sports', subPos: 'lower', subSize: 'm', burnTitles: true, minLen: 6, maxLen: 25, layoutOn: false, splitOn: false } },
  { id: 'irl', name: 'IRL Stream', s: { aspect: '9:16', fit: 'smart', subsOn: true, subStyle: 'irl', subPos: 'lower', subSize: 'm', burnTitles: true, minLen: 8, maxLen: 35, layoutOn: false, splitOn: false } },
  { id: 'streamer', name: 'Streamer facecam', s: { aspect: '9:16', fit: 'smart', subsOn: true, subStyle: 'gaming', subPos: 'center', subSize: 'm', burnTitles: true, minLen: 8, maxLen: 30, layoutOn: true, splitOn: false } },
  { id: 'scary', name: 'Scary', s: { aspect: '9:16', fit: 'smart', subsOn: true, subStyle: 'horror', subPos: 'center', subSize: 'l', burnTitles: true, minLen: 8, maxLen: 30, layoutOn: false, splitOn: false } },
  { id: 'split', name: 'Split screen', s: { aspect: '9:16', fit: 'smart', subsOn: true, subStyle: 'gaming', subPos: 'center', subSize: 'm', burnTitles: false, minLen: 8, maxLen: 30, layoutOn: false, splitOn: true } },
  { id: 'youtube', name: 'YouTube 16:9', s: { aspect: '16:9', fit: 'blur', subsOn: false, subStyle: 'doc', subPos: 'bottom', subSize: 'm', burnTitles: true, minLen: 10, maxLen: 60, layoutOn: false, splitOn: false } },
];
const loadCustomTpl = () => { try { return JSON.parse(localStorage.getItem('cgpt.templates') || '[]'); } catch { return []; } };
const saveCustomTpl = list => { try { localStorage.setItem('cgpt.templates', JSON.stringify(list)); } catch {} };
function renderTemplates() {
  const all = [...BUILT_IN_TEMPLATES, ...loadCustomTpl()];
  $('#tplList').innerHTML = all.map(t => `<button type="button" data-tpl="${esc(t.id)}" class="${settings.template === t.id ? 'on' : ''}">${esc(t.name)}${t.custom ? '<span class="x" data-del="' + esc(t.id) + '" title="Delete this template">×</span>' : ''}</button>`).join('')
    + '<button type="button" data-tpl="__save" title="Save the current format, subtitle and length settings">+ Save mine</button>';
}
function applyTemplate(t) {
  Object.assign(settings, t.s, { template: t.id }); save(); syncInputs(); updateMode(); renderMode(); renderAll(); refreshSub?.();
  toast(`Template "${t.name}": ${t.s.aspect}${t.s.fit === 'smart' ? ', smart crop' : ''}${t.s.subsOn ? `, ${t.s.subStyle} subtitles` : ''}${t.s.layoutOn ? ', facecam on top' : ''}${t.s.splitOn ? ', split screen' + (settings.bg ? '' : ' (add a bottom video under Split screen)') : ''}.`);
  renderTemplates();
}
$('#tplList').addEventListener('click', e => {
  const del = e.target.closest('[data-del]');
  if (del) { e.stopPropagation(); saveCustomTpl(loadCustomTpl().filter(t => t.id !== del.dataset.del)); if (settings.template === del.dataset.del) { settings.template = ''; save(); } return renderTemplates(); }
  const b = e.target.closest('[data-tpl]'); if (!b) return;
  if (b.dataset.tpl === '__save') {
    const name = (prompt('Name this template (it saves your format, crop, subtitle style and clip length):', 'My template') || '').trim().slice(0, 30);
    if (!name) return;
    const t = { id: 'c' + Date.now().toString(36), name, custom: true, s: Object.fromEntries(TPL_KEYS.map(k => [k, settings[k]])) };
    saveCustomTpl([...loadCustomTpl(), t]); settings.template = t.id; save(); renderTemplates();
    return toast(`Saved "${name}".`);
  }
  const t = [...BUILT_IN_TEMPLATES, ...loadCustomTpl()].find(x => x.id === b.dataset.tpl);
  if (t) applyTemplate(t);
});
renderTemplates();

// ---------- live clipping ----------
let livePoll = 0;
function liveRequest() {
  const url = $('#liveUrl').value.trim();
  const prompt = $('#prompt').value.trim() || LIVE_PRESETS[0][1];
  const render = exportData([]).render;
  return { url, prompt, every: Number(settings.liveEvery) || 120, minScore: Number(settings.liveMin) || 6, render, minLen: settings.minLen, maxLen: settings.maxLen, model: settings.model || undefined };
}
async function startLive() {
  const req = liveRequest();
  if (!/^https?:\/\/\S+/.test(req.url)) { $('#liveUrl').focus(); return toast('Paste the live stream\'s link (YouTube or Twitch).', { err: true }); }
  if (settings.splitOn && !settings.bg) return toast('Add the bottom video for the split screen first, or turn Split screen off.', { err: true, ms: 8000 });
  if (!state.cfg.live) {
    if (state.cfg.uploads) return toast('Live clipping needs yt-dlp and ffmpeg on this computer. Double-click Setup Mac, then restart the app.', { err: true, ms: 9000 });
    // the website can't record streams: the app on this computer does it
    $('#livePanel').hidden = false; $('#lvTitle').textContent = 'Live clipping'; $('#lvStatus').textContent = 'Handing the stream to the CompilationGPT app on your computer…';
    $('#lvStep').textContent = 'A CompilationGPT tab will open and start clipping. Keep it (and the app) open while the stream runs.';
    $('#lvClips').innerHTML = ''; ['#lvStop', '#lvAll'].forEach(x => { $(x).hidden = true; }); $('#lvClose').hidden = false;
    return handoff(async () => req, 'live');
  }
  await beginLive(req);
}
async function beginLive(req) {
  $('#livePanel').hidden = false; $('#lvClose').hidden = true; $('#lvStop').hidden = false;
  $('#lvTitle').textContent = 'Live clipping'; $('#lvStatus').textContent = 'Opening the stream…'; $('#lvStep').textContent = ''; $('#lvClips').innerHTML = '';
  $('#livePanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    const s = await api('/api/live/start', req);
    showLive(s); pollLive(s.id);
  } catch (e) { $('#lvStatus').textContent = `Couldn't start: ${e.message}`; $('#lvStop').hidden = true; $('#lvClose').hidden = false; state.live = null; }
  updateButtons();
}
function pollLive(id) {
  clearTimeout(livePoll);
  const tick = async () => {
    try {
      const r = await fetch(`/api/live?id=${encodeURIComponent(id)}`, { headers: authHeaders() });
      if (r.ok) showLive(await r.json());
    } catch {}
    if (state.live && ['starting', 'recording', 'finishing'].includes(state.live.status)) livePoll = setTimeout(tick, 2500);
  };
  livePoll = setTimeout(tick, 1500);
}
function showLive(s) {
  const prev = state.live;
  state.live = s;
  const on = ['starting', 'recording', 'finishing'].includes(s.status);
  $('#livePanel').hidden = false;
  $('#lvTitle').textContent = s.title || 'Live clipping';
  document.querySelector('#livePanel .livedot').classList.toggle('on', s.status === 'recording');
  const mmss = x => `${Math.floor(x / 60)}:${String(Math.round(x % 60)).padStart(2, '0')}`;
  $('#lvStatus').textContent = s.status === 'recording'
    ? `● Recording · ${mmss(s.recorded)} so far · ${s.clips.length} clip${s.clips.length === 1 ? '' : 's'}${s.analyzing ? ' · checking now…' : s.nextCheck != null ? ` · next check in ${mmss(s.nextCheck)}` : ''}${s.demo ? ' · demo mode (sample moments)' : ''}`
    : s.status === 'finishing' ? `Stopping · clipping the last stretch… (${s.clips.length} clips so far)`
    : s.status === 'done' ? `Done · ${s.clips.length} clip${s.clips.length === 1 ? '' : 's'} from ${mmss(s.recorded)} of stream`
    : s.status === 'error' ? `Stopped: ${s.error || 'something went wrong'}` : 'Opening the stream…';
  $('#lvStep').textContent = s.status === 'recording' || s.status === 'finishing' ? s.step : '';
  $('#lvStop').hidden = !on; $('#lvClose').hidden = on; $('#lvAll').hidden = !s.clips.length;
  const box = $('#lvClips');
  if (!s.clips.length) {
    box.innerHTML = on ? `<div class="lv-empty">Clips show up here as moments happen (the AI checks every ${Math.round(s.every / 60)} min).</div>` : '';
  } else if (!prev || prev.id !== s.id || prev.clips.length !== s.clips.length || !box.querySelector('.lv-clip')) {
    box.innerHTML = s.clips.slice().reverse().map(c => `<div class="lv-clip">
      <video src="${c.url}" controls preload="metadata" playsinline></video>
      <div class="meta"><b>${esc(c.title)}</b><span class="muted">${mmss(c.at)} into the stream · ${Number(c.score).toFixed(1)}/10${c.framed ? ` · ${esc(c.framed)}` : ''}</span><a href="${c.url}?dl=1" download="${esc(c.file)}">Download</a></div>
    </div>`).join('');
  }
  updateButtons();
}
$('#lvStop').onclick = async () => {
  if (!state.live) return;
  $('#lvStop').disabled = true;
  try { showLive(await api('/api/live/stop', { id: state.live.id })); pollLive(state.live.id); } catch (e) { toast(e.message, { err: true }); }
  $('#lvStop').disabled = false;
};
$('#lvClose').onclick = () => { $('#livePanel').hidden = true; if (state.live && !['starting', 'recording', 'finishing'].includes(state.live.status)) state.live = null; updateButtons(); };
$('#lvAll').onclick = () => (state.live?.clips || []).forEach((c, k) => setTimeout(() => saveFile(`${c.url}?dl=1`, c.file), k * 700));
// reopen a running session after a page reload
async function resumeLive() {
  if (!state.cfg.live) return;
  try {
    const d = await (await fetch('/api/live', { headers: authHeaders() })).json();
    const s = (d.sessions || []).filter(x => ['starting', 'recording', 'finishing'].includes(x.status)).pop();
    if (s) { showLive(s); pollLive(s.id); }
  } catch {}
}

// ---------- ranking: list order = rank (1 = funniest, top of the list) ----------
const FILLER = /^(of|the|a|an|and|to|in|on|for|with|at|by|from|my|his|her|their)$/i;
// 1-3 word label: no punctuation at the end, never ending on a filler word ("Chair betrayal", not "Chair betrayal of")
const shortLabel = t => {
  const w = String(t || '').replace(/[#*_"“”]/g, '').split(/\s+/).filter(Boolean).slice(0, 3).map(x => x.replace(/[.!?,;:]+$/g, ''));
  while (w.length > 1 && FILLER.test(w[w.length - 1])) w.pop();
  return w.join(' ').slice(0, 22);
};
// "The biggest fails: falls, wipeouts..." -> "the biggest fails"
const promptTopic = t => String(t || '').split(/[:.,;!?\n(]/)[0].split(/\s+/).filter(Boolean).slice(0, 5).join(' ');
function renumber() {
  // first time: best score first; afterwards the list order you set is the ranking
  if (!state.clips.some(c => c.rank)) state.clips.sort((a, b) => b.score - a.score);
  let r = 0;
  state.clips.forEach(c => { c.rank = c.on ? ++r : null; });
}
const rankedOn = () => state.clips.filter(c => c.on && c.rank).sort((a, b) => a.rank - b.rank);
// play / export order: countdown plays #N first and #1 last
const rankPlayOrder = () => { const r = rankedOn(); return settings.rankOrder === 'top' ? r : r.slice().reverse(); };
const rankTitle = () => settings.rankTitle.trim() || `Ranking the ${promptTopic(state.lastPrompt).toLowerCase().replace(/^the /, '') || 'funniest moments'}`;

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
    <li class="clip${c.on || state.selecting ? '' : ' off'}${state.cur?.clip === c ? ' cur' : ''}${state.selecting ? (state.sel.has(c.id) ? ' picked' : ' unpicked') : ''}" data-id="${c.id}">
      ${state.selecting
        ? `<label class="pick" title="Save this clip"><input type="checkbox" class="pickbox" ${state.sel.has(c.id) ? 'checked' : ''} aria-label="Save clip ${i + 1}: ${esc(c.title)}"></label>`
        : state.ranking && c.on ? `<div class="rk g${c.rank}" title="Rank">#${c.rank}</div>` : `<div class="num">${i + 1}</div>`}
      <div>
        <input class="ttl" value="${esc(c.title)}" aria-label="Clip title">
        ${state.ranking ? `<div class="lblrow"><input class="lbl" value="${esc(c.label || '')}" maxlength="22" aria-label="Ranking label (1 to 3 words)" placeholder="1–3 word label"><small>label on the ranking</small></div>` : ''}
        <p class="why">${esc(c.reason)}</p>
        <div class="line">
          <span class="tag">${esc(c.sourceId)}</span>
          <button class="mini" data-a="in" title="Start the clip at the playhead" aria-label="Start clip ${i + 1} at the playhead">⇤</button>
          <input class="tc st" value="${fmt(c.start)}" aria-label="Start time">
          <span class="muted">to</span>
          <input class="tc en" value="${fmt(c.end)}" aria-label="End time">
          <button class="mini" data-a="out" title="End the clip at the playhead" aria-label="End clip ${i + 1} at the playhead">⇥</button>
          <span class="dur">${Math.round(c.end - c.start)}s</span>
          <span class="cat ${esc(c.category)}">${esc(c.category)}</span>
          <span class="score">${Number(c.score).toFixed(1)}/10</span>
          ${c.frame ? `<span class="frametag">${c.frame.mode === 'fit' ? 'whole frame' : c.frame.auto ? 'AI framed' : 'custom frame'}</span>` : ''}
        </div>
        ${settings.subsOn ? capEditor(c) : ''}
        ${settings.picsOn ? picEditor(c) : ''}
      </div>
      <div class="acts">
        <button class="play" data-a="play" aria-label="Preview clip ${i + 1}">Play</button>
        <button data-a="frame" aria-label="Reframe clip ${i + 1}" title="Move the vertical frame onto the action">Frame</button>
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

function picEditor(c) {
  const pics = c.pics || [];
  const made = pics.filter(p => p.img).length;
  const label = c.picBusy ? 'Finding picture spots…' : pics.length ? `Pictures · ${pics.length} (${made} ready)` : 'No pictures yet';
  const rows = pics.map((p, i) => `<div class="pe" data-i="${i}">
      <div class="th" ${p.img ? `style="background-image:url('${p.img}')"` : ''}>${p.img ? '' : p.busy ? 'Making…' : 'No image'}</div>
      <input class="p-at" value="${p.at.toFixed(1)}" inputmode="decimal" aria-label="Picture ${i + 1} appears at (seconds into clip)" title="Appears at (s)">
      <input class="p-dur" value="${p.dur.toFixed(1)}" inputmode="decimal" aria-label="Picture ${i + 1} stays for (seconds)" title="Stays for (s)">
      <input class="p-idea" value="${esc(p.idea)}" aria-label="Picture ${i + 1} idea">
      <div class="pacts">
        <button type="button" class="ghost" data-p="gen" ${p.busy ? 'disabled' : ''}>${p.img ? 'Remake with AI' : 'Make with AI'}</button>
        <button type="button" class="ghost" data-p="upload">Upload</button>
        <button type="button" class="ghost" data-p="del" aria-label="Delete picture ${i + 1}">Delete</button>
      </div></div>`).join('');
  return `<details class="picedit"${state.openPics.has(c.id) ? ' open' : ''}>
    <summary>${label}</summary>
    ${pics.length ? '<p class="muted small" style="margin:6px 0 0">Appears at (s) · stays for (s) · what it shows</p>' : ''}
    ${rows}
    <div class="capbtns">
      <button type="button" class="ghost sm" data-p="add">Add picture</button>
      <button type="button" class="ghost sm" data-p="suggest" ${c.picBusy || state.picBusy ? 'disabled' : ''}>${pics.length ? 'Suggest again' : 'Suggest for this clip'}</button>
    </div></details>`;
}

$('#clips').addEventListener('toggle', e => {
  const d = e.target, li = d.closest?.('.clip'); if (!li) return;
  const id = Number(li.dataset.id);
  const set = d.classList.contains('capedit') ? state.openCaps : d.classList.contains('picedit') ? state.openPics : null;
  if (set) d.open ? set.add(id) : set.delete(id);
}, true);

$('#clips').addEventListener('click', e => {
  const pb = e.target.closest('button[data-p]');
  if (pb) {
    const c = state.clips.find(x => x.id === Number(pb.closest('.clip').dataset.id));
    state.openPics.add(c.id);
    const i = Number(pb.closest('.pe')?.dataset.i), act = pb.dataset.p;
    if (act === 'del') c.pics.splice(i, 1);
    if (act === 'add') {
      c.pics = c.pics || [];
      const cur = currentPos(), here = state.cur?.clip === c && cur ? cur.t - c.start : 1;
      c.pics.push({ id: nextPic++, at: Math.max(0, Math.min(c.end - c.start - 1, Math.round(here * 10) / 10)), dur: 2, idea: 'Describe the picture', prompt: '', img: null });
    }
    if (act === 'upload') { picTarget = { clip: c, i }; $('#picFile').click(); return; }
    if (act === 'gen') return makePictures([[c, c.pics[i]]]);
    if (act === 'suggest') return suggestPictures([c]);
    return renderAll();
  }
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
  if (a === 'frame') return openFrame(c);
  if (a === 'up' && i > 0) [state.clips[i - 1], state.clips[i]] = [state.clips[i], state.clips[i - 1]];
  if (a === 'down' && i < state.clips.length - 1) [state.clips[i + 1], state.clips[i]] = [state.clips[i], state.clips[i + 1]];
  if (a === 'in' || a === 'out') {   // trim to where the player is
    const cur = currentPos();
    if (!cur || cur.src.id !== c.sourceId) return toast('Play this clip (or its video) first, pause where you want it to start or end, then press this.', { err: true });
    const t = Math.round(cur.t * 10) / 10;
    c.exact = true;
    if (a === 'in') {
      if (t >= c.end - 0.5) return toast('That\'s after the clip\'s end. Move the end first.', { err: true });
      const shift = t - c.start; c.start = t;   // subtitles and pictures are timed from the clip start: keep them on the words
      if (c.captions) c.captions = c.captions.map(l => ({ ...l, start: l.start - shift, end: l.end - shift })).filter(l => l.end > 0).map(l => ({ ...l, start: Math.max(0, l.start) }));
      if (c.pics) c.pics = c.pics.map(p => ({ ...p, at: p.at - shift })).filter(p => p.at + p.dur > 0).map(p => ({ ...p, at: Math.max(0, p.at) }));
    } else { if (t <= c.start + 0.5) return toast('That\'s before the clip\'s start.', { err: true }); c.end = t; }
    if (c.captions) c.captions = c.captions.filter(l => l.start < c.end - c.start);
    if (c.pics) c.pics = c.pics.filter(p => p.at < c.end - c.start);
  }
  if (a === 'toggle') c.on = !c.on;
  if (a === 'del') { state.prev = state.clips.slice(); state.clips.splice(i, 1); toast('Clip deleted.', { action: { label: 'Undo', fn: () => { state.clips = state.prev; state.prev = null; if (state.ranking) renumber(); renderAll(); } } }); }
  if (state.ranking) renumber();   // list order is the ranking: moving a clip up ranks it higher
  renderAll();
});
$('#clips').addEventListener('change', e => {
  const li = e.target.closest('.clip'); if (!li || e.target.classList.contains('pickbox')) return;
  const c = state.clips.find(x => x.id === Number(li.dataset.id));
  if (e.target.classList.contains('ttl')) { c.title = e.target.value.trim() || c.title; return renderExport(); }
  if (e.target.classList.contains('lbl')) { c.label = shortLabel(e.target.value) || c.label; e.target.value = c.label; rankKey = ''; return; }
  const pe = e.target.closest('.pe');
  if (pe) { // picture edit
    const p = c.pics[Number(pe.dataset.i)];
    if (e.target.classList.contains('p-idea')) { const v = e.target.value.trim(); if (v && v !== p.idea) { p.idea = v; p.prompt = ''; } return renderClips(); }
    const n = parseFloat(e.target.value);
    if (!isFinite(n)) { toast('Use seconds, like 2.5', { err: true }); return renderClips(); }
    if (e.target.classList.contains('p-at')) p.at = Math.max(0, Math.min(c.end - c.start - 0.5, n)); else p.dur = Math.max(0.5, Math.min(8, n));
    c.pics.sort((a, b) => a.at - b.at);
    return renderClips();
  }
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
  c.exact = true;   // you set this time yourself: the render keeps it exactly
  if (e.target.classList.contains('st')) {
    const shift = Math.max(0, v) - c.start;
    c.start = Math.max(0, v);
    // keep subtitles glued to the words: they are timed from the clip start
    if (c.captions) c.captions = c.captions.map(l => ({ ...l, start: l.start - shift, end: l.end - shift })).filter(l => l.end > 0).map(l => ({ ...l, start: Math.max(0, l.start) }));
    if (c.pics) c.pics = c.pics.map(p => ({ ...p, at: p.at - shift })).filter(p => p.at + p.dur > 0).map(p => ({ ...p, at: Math.max(0, p.at) }));
  } else c.end = v;
  if (c.end <= c.start) c.end = c.start + 1;
  if (c.captions) c.captions = c.captions.filter(l => l.start < c.end - c.start);
  if (c.pics) c.pics = c.pics.filter(p => p.at < c.end - c.start);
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
  if (clip && settings.titles && !(state.ranking && state.qi >= 0)) showCap(clip.title);
  clearInterval(tick);
  tick = setInterval(() => {
    const p = currentPos(); if (!p) return;
    moveHead(p);
    updateSub(p);
    updatePic(p);
    updateRankOv();
    syncMirror(p);
    const cur = state.cur;
    if (!cur || guard !== endedGuard) return;
    if (!cur.armed && p.t >= cur.start - 1.5 && (!cur.end || p.t < cur.end)) cur.armed = true;
    if (cur.armed && cur.end && p.t >= cur.end - 0.08) clipEnded();
  }, 150);
  renderClips(); renderTimelines(); updateNow(); updateButtons(); applyVert(); placeBoxes(); picKey = '';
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
// the on-screen ranking list while the whole ranking plays: title, 1..N, labels revealed as they play
let rankKey = '';
function updateRankOv() {
  const ov = $('#rankOv');
  const on = state.ranking && state.qi >= 0 && state.cur?.clip?.rank;
  if (!on) { if (!ov.hidden) { ov.hidden = true; rankKey = ''; } return; }
  const shown = new Set(state.queue.slice(0, state.qi + 1).map(c => c.id));
  const list = rankedOn();
  const key = `${state.qi}|${list.map(c => c.id + c.label).join(',')}|${rankTitle()}`;
  if (key === rankKey) return;
  rankKey = key;
  ov.innerHTML = `<h3>${esc(rankTitle())}</h3><ol>${list.map(c => `<li class="r${c.rank}${c === state.cur.clip ? ' now' : ''}"><b>${c.rank}.</b> <span>${shown.has(c.id) ? esc(c.label || '') : ''}</span></li>`).join('')}</ol>`;
  ov.hidden = false;
}
function showCap(text) {
  const cap = $('#cap'); cap.hidden = true; void cap.offsetWidth; cap.textContent = text; cap.hidden = false;
  clearTimeout(capTimer); capTimer = setTimeout(() => (cap.hidden = true), 2600);
}

function clipEnded() {
  endedGuard++;
  if (state.framing && state.cur?.clip === state.framing && state.qi < 0) { pauseClip(); return; }
  if (state.qi >= 0 && state.qi < state.queue.length - 1) { state.qi++; return playQueued(); }
  pauseAll();
  if (state.qi >= 0) { state.qi = -1; state.queue = []; toast('Compilation finished.'); }
  state.cur = state.cur ? { ...state.cur, end: null } : null;
  updateNow(); updateButtons();
}
function pauseAll() { clearInterval(tick); try { yt?.pauseVideo(); } catch {} try { ytm?.pauseVideo(); } catch {} vid.pause(); }
function playSingle(c) { state.queue = []; state.qi = -1; playRange(srcOf(c), c.start, c.end, c); }
function playQueued() { const c = state.queue[state.qi]; playRange(srcOf(c), c.start, c.end, c); }
const srcOf = c => state.sources.find(s => s.id === c.sourceId);

$('#playAll').onclick = () => {
  state.queue = (state.ranking ? rankPlayOrder() : state.clips.filter(c => c.on)).filter(c => srcOf(c));
  if (!state.queue.length) return toast('Turn at least one clip on.', { err: true });
  state.qi = 0; playQueued();
};
$('#next').onclick = () => { if (state.qi >= 0 && state.qi < state.queue.length - 1) { state.qi++; playQueued(); } };
$('#prev').onclick = () => { if (state.qi > 0) { state.qi--; playQueued(); } };
$('#stop').onclick = () => { endedGuard++; pauseAll(); state.queue = []; state.qi = -1; state.cur = null; $('#cap').hidden = true; $('#rankOv').hidden = true; rankKey = ''; $('#sub').hidden = true; $('#pic').hidden = true; subKey = ''; picKey = ''; renderAll(); };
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
  $('#engineWrap').hidden = !state.cfg.whisper;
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

// Which subtitle engines to try, in order. Auto puts free local Whisper first (saves Gemini's free quota
// for finding moments) and falls back to the other engine if one fails.
function enginesFor(src) {
  const w = state.cfg.whisper && (src.localId || src.url) ? ['whisper'] : [];
  const g = canGemini(src) ? ['gemini'] : [];
  if (settings.subEngine === 'whisper') return w.length ? w : g;
  if (settings.subEngine === 'gemini') return g.length ? [...g, ...w] : w;
  return [...w, ...g];
}

async function transcribe(list, redo = false) {
  if (!list.length || state.subBusy) return;
  state.subBusy = true; let done = 0, fails = [], demo = false;
  const status = () => { $('#subsStatus').textContent = `${done} of ${list.length} transcribed`; };
  list.forEach(c => (c.capBusy = true)); renderAll(); status();
  const used = new Set();
  await pool(list, 3, async c => {
    const src = srcOf(c);
    try {
      if (!src || src.status !== 'ready') throw new Error('source not ready');
      let lastErr;
      for (const engine of enginesFor(src)) {
        try {
          const d = engine === 'whisper'
            ? await api('/api/whisper', { source: src.localId ? { localId: src.localId } : { url: src.url }, start: c.start, end: c.end })
            : await api('/api/captions', { source: await srcBody(src), start: c.start, end: c.end, title: c.title, model: settings.model || undefined });
          demo = demo || d.demo; c.captions = d.lines; c.capEngine = engine; used.add(engine); lastErr = null;
          break;
        } catch (e) { lastErr = e; }
      }
      if (lastErr) throw lastErr;
    } catch (e) { fails.push(`${c.title}: ${e.message}`); }
    c.capBusy = false; done++; status(); renderClips(); renderSubsPanel();
  });
  state.subBusy = false;
  const by = [...used].map(e => e === 'whisper' ? 'Whisper' : 'Gemini').join(' + ');
  $('#subsStatus').textContent = fails.length ? `${fails.length} failed` : demo ? 'Done (demo text)' : `Done${by ? ` with ${by}` : ''}`;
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
  el.className = `sub ${splitOn() ? 'seam' : settings.subPos}${st.pop ? ' pop' : ''}`;
  el.style.top = splitOn() ? `${(Number(settings.splitShare) || 0.5) * 100}%` : '';
  el.style.setProperty('--k', SUB_SIZE[settings.subSize] || 1);
  el.innerHTML = `<span class="cs cs-${settings.subStyle}">${capHtml(line.text)}</span>`;
  el.hidden = false;
}
function refreshSub() { subKey = ''; updateSub(currentPos()); $('#cap').classList.toggle('top', settings.subsOn); }

// ---------- pictures ----------
const PIC_STYLES = {
  cartoon: 'bold cartoon illustration, thick outlines, bright flat colors',
  sticker: 'meme sticker with a thick white outline, exaggerated expression, glossy',
  comic: 'comic book panel, halftone dots, dramatic action lines',
  photo: 'realistic photo, dramatic lighting, shallow depth of field',
  vintage: 'vintage engraving, like an old newspaper or history book illustration',
  emoji: '3D emoji-style render, glossy, simple shapes',
};
bind('picsOn', 'picsOn'); bind('picStyle', 'picStyle'); bind('picMax', 'picMax', 1);
$('#picsOn').addEventListener('change', () => { renderAll(); subKey = ''; picKey = ''; });

function renderPicsPanel() {
  $('#picsPanel').hidden = !state.clips.length;
  $('#picsOn').checked = settings.picsOn;
  $('#picsOnLabel').textContent = settings.picsOn ? 'On' : 'Off';
  $('#picsOffNote').hidden = settings.picsOn;
  $('#picsBody').hidden = !settings.picsOn;
  const on = state.clips.filter(c => c.on);
  const noSpots = on.filter(c => !c.pics?.length);
  const waiting = on.flatMap(c => (c.pics || []).filter(p => !p.img));
  const sb = $('#suggestPics');
  sb.disabled = state.picBusy || !noSpots.length;
  sb.textContent = state.picBusy ? 'Working…' : noSpots.length ? `Suggest pictures (${noSpots.length} clip${noSpots.length > 1 ? 's' : ''})` : 'Every clip has picture spots';
  const gb = $('#genPics');
  gb.disabled = state.picBusy || !waiting.length;
  gb.textContent = waiting.length ? `Make ${waiting.length} with AI` : 'Make all with AI';
}
$('#suggestPics').onclick = () => suggestPictures(state.clips.filter(c => c.on && !c.pics?.length));
$('#genPics').onclick = () => makePictures(state.clips.filter(c => c.on).flatMap(c => (c.pics || []).filter(p => !p.img).map(p => [c, p])));

// Files are only saved on this computer when you add them. The first time an AI feature needs one, it goes to Gemini.
const canGemini = src => src.kind === 'youtube' || !!src.fileUri || (!!src.localId && !!state.cfg.uploads);
function ensureGemini(src) {
  if (src.kind === 'youtube' || src.fileUri || !src.localId || !state.cfg.uploads) return Promise.resolve();
  if (!src._gem) {
    src.status = 'processing'; renderSources();
    src._gem = api('/api/gemini-file', { localId: src.localId, mimeType: src.mimeType, name: src.title })
      .then(r => { src.fileUri = r.fileUri; src.geminiError = null; })
      .catch(e => { src.geminiError = e.message; })
      .finally(() => { src.status = 'ready'; src._gem = null; renderSources(); });
  }
  return src._gem;
}
const srcBody = async src => {
  if (src.kind === 'youtube') return { kind: 'youtube', url: src.url };
  await ensureGemini(src);
  if (!src.fileUri) throw new Error('this video never reached Gemini' + (src.geminiError ? ` (${src.geminiError})` : ''));
  return { kind: 'file', fileUri: src.fileUri, mimeType: src.mimeType };
};
async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

async function suggestPictures(list) {
  if (!list.length || state.picBusy) return;
  state.picBusy = true; let done = 0, demo = false; const fails = [];
  list.forEach(c => { c.picBusy = true; state.openPics.add(c.id); }); renderAll();
  await pool(list, 3, async c => {
    try {
      const src = srcOf(c);
      if (!src || src.status !== 'ready') throw new Error('source not ready');
      const d = await api('/api/cues', { source: await srcBody(src), start: c.start, end: c.end, max: settings.picMax, style: PIC_STYLES[settings.picStyle], model: settings.model || undefined });
      demo = demo || d.demo;
      const keep = (c.pics || []).filter(p => p.img); // pictures already made stay
      c.pics = keep.concat(d.cues.filter(q => !keep.some(k => Math.abs(k.at - q.at) < 1)).map(q => ({ id: nextPic++, ...q, img: null }))).sort((a, b) => a.at - b.at);
    } catch (e) { fails.push(`${c.title}: ${e.message}`); }
    c.picBusy = false; done++;
    $('#picsStatus').textContent = `${done} of ${list.length} clips checked`;
    renderClips(); renderPicsPanel();
  });
  state.picBusy = false;
  const n = list.reduce((a, c) => a + (c.pics?.length || 0), 0);
  $('#picsStatus').textContent = fails.length ? `${fails.length} failed` : `${n} picture spot${n === 1 ? '' : 's'} found${demo ? ' (demo)' : ''}`;
  if (fails.length) toast(fails[0], { err: true, ms: 8000 });
  else if (n) toast('Picture spots added under each clip. Make them with AI, or upload your own.', { ms: 6000 });
  renderAll();
}

async function makePictures(pairs) {
  pairs = pairs.filter(([, p]) => p && !p.busy);
  if (!pairs.length) return;
  state.picBusy = true; let done = 0; const fails = [];
  pairs.forEach(([c, p]) => { p.busy = true; state.openPics.add(c.id); }); renderAll();
  await pool(pairs, 2, async ([c, p]) => {
    try {
      const d = await api('/api/image', { prompt: `${p.prompt || p.idea}. Style: ${PIC_STYLES[settings.picStyle]}.`, aspect: '1:1' });
      p.img = await rasterize(`data:${d.mime};base64,${d.data}`);
    } catch (e) { fails.push(e.message); }
    p.busy = false; done++;
    $('#picsStatus').textContent = `${done} of ${pairs.length} pictures made`;
    renderClips(); renderPicsPanel();
  });
  state.picBusy = false;
  if (fails.length) toast(fails[0], { err: true, ms: 9000 });
  renderAll(); picKey = '';
}

// every picture becomes a PNG at most 720 px on its long side (keeps clips.json small)
function rasterize(url, max = 720) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => {
      const k = Math.min(1, max / Math.max(im.naturalWidth || max, im.naturalHeight || max));
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round((im.naturalWidth || max) * k)); cv.height = Math.max(1, Math.round((im.naturalHeight || max) * k));
      cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
      res(cv.toDataURL('image/png'));
    };
    im.onerror = () => rej(new Error('That image could not be read.'));
    im.src = url;
  });
}
$('#picFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || !picTarget) return;
  if (!f.type.startsWith('image/')) return toast('Pick an image file (PNG, JPG, GIF, WebP).', { err: true });
  try {
    const url = URL.createObjectURL(f);
    const p = picTarget.clip.pics[picTarget.i];
    p.img = await rasterize(url); URL.revokeObjectURL(url);
    if (p.idea === 'Describe the picture') p.idea = f.name.replace(/\.[^.]+$/, '');
    renderAll(); picKey = '';
  } catch (err) { toast(err.message, { err: true }); }
});

// live overlay in the player
let picKey = '';
function updatePic(p) {
  const el = $('#pic'), c = state.cur?.clip;
  const rel = p && c ? p.t - c.start : -1;
  const pic = settings.picsOn && c ? (c.pics || []).find(x => x.img && rel >= x.at && rel < x.at + x.dur) : null;
  const key = pic ? `${c.id}|${pic.id}` : '';
  if (key === picKey) return;
  picKey = key;
  if (!pic) { el.hidden = true; return; }
  el.src = pic.img; el.hidden = false;
  el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
  positionPic();
}
function positionPic() {
  const el = $('#pic');
  if (!$('#stage').classList.contains('vert')) { el.style.top = '40%'; return; }
  if (splitOn()) { el.style.top = `${(Number(settings.splitShare) || 0.5) * 45}%`; return; }
  const share = Number(settings.faceShare) || 0.35;
  el.style.top = `${(share + (1 - share) * 0.27) * 100}%`; // upper gameplay area, clear of the subtitles
}

// ---------- streamer layout: facecam on top, gameplay below ----------
bind('layoutOn', 'layoutOn'); bind('faceShare', 'faceShare', 1); bind('vertPreview', 'vertPreview');
$('#layoutOn').addEventListener('change', () => { if (!settings.layoutOn) state.editBoxes = false; renderAll(); });
['faceShare', 'vertPreview'].forEach(id => $('#' + id).addEventListener('change', () => { applyVert(); positionPic(); }));
const layoutSrc = () => state.sources.find(s => s.id === state.layoutSrcId) || state.sources.find(s => state.clips.some(c => c.sourceId === s.id)) || state.sources[0];
const DEFAULT_LAYOUT = () => ({ face: { x: 0.02, y: 0.02, w: 0.26, h: 0.3 }, game: { x: 0, y: 0, w: 1, h: 1 } });

function renderLayoutPanel() {
  $('#layoutPanel').hidden = !state.clips.length;
  $('#layoutOn').checked = settings.layoutOn;
  $('#layoutOnLabel').textContent = settings.layoutOn ? 'On' : 'Off';
  $('#layoutOffNote').hidden = settings.layoutOn;
  $('#layoutBody').hidden = !settings.layoutOn;
  const src = layoutSrc();
  $('#layoutSrc').innerHTML = state.sources.map(s => `<option value="${esc(s.id)}"${s === src ? ' selected' : ''}>${esc(s.id)} · ${esc(s.title.slice(0, 40))}</option>`).join('');
  $('#editBoxes').textContent = state.editBoxes ? 'Done adjusting' : 'Adjust boxes';
  $('#findFace').disabled = !src || src.status !== 'ready' || state.layoutBusy;
  $('#findFace').textContent = state.layoutBusy ? 'Looking…' : 'Find facecam with AI';
  $('#layoutStatus').textContent = !src ? '' : src.layout?.face ? `${src.id}: facecam set${src.layout.auto ? ' by AI' : ''}` : `${src.id}: no facecam yet`;
}
$('#layoutSrc').addEventListener('change', e => { state.layoutSrcId = e.target.value; renderLayoutPanel(); placeBoxes(); });

$('#findFace').onclick = async () => {
  const src = layoutSrc(); if (!src) return;
  const first = state.clips.find(c => c.sourceId === src.id);
  const t = first ? first.start : Math.min(60, (src.duration || 60) / 3);
  state.layoutBusy = true; renderLayoutPanel();
  try {
    const d = await api('/api/layout', { source: await srcBody(src), start: t, end: t + 12, model: settings.model || undefined });
    if (d.found) { src.layout = { face: d.face, game: d.game, auto: true }; toast(`Facecam found${d.demo ? ' (demo position)' : ''}. Check it with Adjust boxes or the vertical preview.`); }
    else { src.layout = { ...DEFAULT_LAYOUT() }; state.editBoxes = true; toast('No separate facecam found. Drag the blue box over the streamer\'s face.', { ms: 7000 }); }
  } catch (e) { toast(e.message, { err: true }); }
  state.layoutBusy = false;
  renderAll();
};
$('#editBoxes').onclick = () => {
  const src = layoutSrc(); if (!src) return;
  src.layout = src.layout || DEFAULT_LAYOUT();
  state.editBoxes = !state.editBoxes;
  if (state.editBoxes && state.cur?.src !== src) { // show a frame from this source to line the boxes up on
    const first = state.clips.find(c => c.sourceId === src.id);
    playRange(src, first ? first.start : 0, null, null).then(() => setTimeout(pauseAll, 900));
  }
  renderAll();
  if (state.editBoxes) $('#stage').scrollIntoView({ block: 'center', behavior: 'smooth' });
};

// where the video picture sits inside the stage (YouTube fills it; a file is letterboxed)
function frameRect(src) {
  const st = $('#stage'), W = st.clientWidth, H = st.clientHeight;
  if (!src || src.kind === 'youtube' || !vid.videoWidth) return { left: 0, top: 0, width: W, height: H };
  const k = Math.min(W / vid.videoWidth, H / vid.videoHeight), w = vid.videoWidth * k, h = vid.videoHeight * k;
  return { left: (W - w) / 2, top: (H - h) / 2, width: w, height: h };
}
function placeBoxes() {
  const show = settings.layoutOn && state.editBoxes;
  const bx = $('#boxes'); bx.hidden = !show;
  if (!show) return;
  const src = layoutSrc(); src.layout = src.layout || DEFAULT_LAYOUT();
  const r = frameRect(src);
  Object.assign(bx.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  for (const k of ['face', 'game']) {
    const b = src.layout[k], el = bx.querySelector(`.bx.${k}`);
    Object.assign(el.style, { left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` });
  }
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
$('#boxes').addEventListener('pointerdown', e => {
  const el = e.target.closest('.bx'); if (!el) return;
  e.preventDefault();
  const src = layoutSrc(), k = el.dataset.k, b0 = { ...src.layout[k] }, rect = $('#boxes').getBoundingClientRect();
  const resize = e.target.classList.contains('rz'), sx = e.clientX, sy = e.clientY;
  el.setPointerCapture(e.pointerId);
  const move = ev => {
    const dx = (ev.clientX - sx) / rect.width, dy = (ev.clientY - sy) / rect.height, b = { ...b0 };
    if (resize) { b.w = clamp(b0.w + dx, 0.05, 1 - b0.x); b.h = clamp(b0.h + dy, 0.05, 1 - b0.y); }
    else { b.x = clamp(b0.x + dx, 0, 1 - b0.w); b.y = clamp(b0.y + dy, 0, 1 - b0.h); }
    src.layout[k] = b; src.layout.auto = false; placeBoxes();
  };
  const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); renderLayoutPanel(); };
  el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
});

// ---------- split screen: the clip on top, a looping video underneath (Minecraft parkour, Subway Surfers...) ----------
// settings.bg = { title, url?, videoId?, localPath?, fileName?, status? }   state.bgFile = a File picked on the website (not saved)
function splitOn() { return !!settings.splitOn; }
function bgExport() {
  const b = settings.bg; if (!b) return null;
  return { title: b.title || '', url: b.url || null, localPath: b.localPath || null, fileName: b.fileName || null };
}
bind('splitOn', 'splitOn'); bind('splitShare', 'splitShare', 1); bind('splitVol', 'splitVol', 1);
$('#splitOn').addEventListener('change', () => {
  if (settings.splitOn && settings.layoutOn) { settings.layoutOn = false; state.editBoxes = false; save(); syncInputs(); toast('Split screen is on, so the streamer layout is off (one or the other).'); }
  if (settings.splitOn && !settings.bg) setTimeout(() => $('#bgUrl').focus(), 50);
  subKey = ''; picKey = ''; renderAll(); refreshSub();
});
$('#layoutOn').addEventListener('change', () => { if (settings.layoutOn && settings.splitOn) { settings.splitOn = false; save(); syncInputs(); renderAll(); } });
$('#splitShare').addEventListener('change', () => { subKey = ''; applyVert(); refreshSub(); positionPic(); });
function renderSplitPanel() {
  $('#splitPanel').hidden = !state.clips.length && !settings.splitOn;
  $('#splitOn').checked = settings.splitOn;
  $('#splitOnLabel').textContent = settings.splitOn ? 'On' : 'Off';
  $('#splitOffNote').hidden = settings.splitOn;
  $('#splitBody').hidden = !settings.splitOn;
  $('#subPos').disabled = settings.splitOn;
  $('#subPos').title = settings.splitOn ? 'In a split screen the subtitles sit between the two videos' : '';
  const b = settings.bg, el = $('#bgNow');
  if (!b) { el.innerHTML = '<span class="muted small">No bottom video yet. Paste a link or upload one.</span>'; return; }
  const st = b.status === 'downloading' ? ` · downloading ${b.pct || 0}%` : b.status === 'uploading' ? ` · uploading ${b.pct || 0}%` : b.status === 'error' ? ` · <span class="err">${esc(b.err || 'failed')}</span>` : '';
  const note = !b.localPath && !state.bgFile && b.url && !state.cfg.uploads ? '<span class="muted small"> · the app on your computer fetches it when it makes the videos</span>' : '';
  el.innerHTML = `<span class="bgname">Bottom: <b>${esc(b.title || b.url || 'video')}</b>${st}${note}</span> <button type="button" class="ghost sm" id="bgClear">Remove</button>`;
  $('#bgClear').onclick = () => { settings.bg = null; state.bgFile = null; save(); renderSplitPanel(); applyVert(); };
}
const ytIdOf = u => { try { return ytId(u); } catch { return null; } };
$('#bgLink').addEventListener('submit', async e => {
  e.preventDefault();
  let u; try { u = new URL($('#bgUrl').value.trim()); } catch {}
  if (!u || !/^https?:$/.test(u.protocol)) return toast('Paste the full link to the bottom video.', { err: true });
  $('#bgUrl').value = ''; state.bgFile = null;
  const vidId = ytIdOf(u.href);
  settings.bg = { url: u.href, title: vidId ? 'YouTube video' : u.hostname.replace(/^www\./, ''), videoId: vidId || null };
  if (!settings.splitOn) { settings.splitOn = true; syncInputs(); }
  save(); renderAll();
  if (!state.cfg.links) return;   // the website: the app on your computer fetches it when it makes the videos
  // the app: download it once (15 minutes is plenty, it loops) so previews and every export use the same file
  const b = settings.bg; b.status = 'downloading'; b.pct = 0; renderSplitPanel();
  try {
    const { job } = await api('/api/fetch', { url: b.url, bg: true });
    for (;;) {
      await new Promise(r => setTimeout(r, 1000));
      const j = await (await fetch(`/api/fetch?job=${encodeURIComponent(job)}`, { headers: authHeaders() })).json().catch(() => ({}));
      if (settings.bg !== b) return;
      b.pct = j.pct || 0; if (j.title) b.title = j.title;
      if (j.status === 'error') throw new Error(j.error || 'Download failed');
      if (j.status === 'ready') { Object.assign(b, { localPath: j.localPath, fileName: j.localId }); delete b.status; break; }
      renderSplitPanel();
    }
    toast('Bottom video ready.');
  } catch (err) { b.status = 'error'; b.err = err.message; }
  save(); renderSplitPanel(); applyVert();
});
async function uploadBg(file, onPct) {
  return new Promise((ok, bad) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');
    xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name || 'bottom.mp4'));
    xhr.setRequestHeader('x-bg', '1');
    for (const [k, v] of Object.entries(authHeaders())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = e => { if (e.lengthComputable && onPct) onPct(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => { let r = {}; try { r = JSON.parse(xhr.responseText); } catch {} xhr.status === 200 && r.localPath ? ok({ localPath: r.localPath, fileName: r.localId }) : bad(new Error(r.error || 'Upload failed')); };
    xhr.onerror = () => bad(new Error('Upload failed (connection)'));
    xhr.send(file);
  });
}
$('#bgFileIn').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (!f.type.startsWith('video/') && !/\.(mp4|mov|mkv|webm|m4v)$/i.test(f.name)) return toast(`${f.name} isn't a video file.`, { err: true });
  if (state.bgObj) URL.revokeObjectURL(state.bgObj);
  state.bgFile = f; state.bgObj = URL.createObjectURL(f);
  settings.bg = { title: f.name, fileName: f.name };
  if (!settings.splitOn) { settings.splitOn = true; syncInputs(); }
  save(); renderAll();
  if (!state.cfg.uploads) return;   // the website keeps the file and hands it to the app with the clips
  const b = settings.bg; b.status = 'uploading'; b.pct = 0; renderSplitPanel();
  try { Object.assign(b, await uploadBg(f, pct => { b.pct = pct; renderSplitPanel(); })); delete b.status; state.bgFile = null; }
  catch (err) { b.status = 'error'; b.err = err.message; }
  save(); renderSplitPanel(); applyVert();
});
// the bottom half of the phone preview
function bgUrl() {
  const b = settings.bg; if (!b) return null;
  if (state.bgFile && state.bgObj) return state.bgObj;
  if (b.localPath && state.cfg.uploads) return `/media/${encodeURIComponent(b.localPath.split(/[\\/]/).pop())}`;
  return null;
}
function placeBg(ph) {
  const win = $('#bgWin'), v = $('#bgVid'), fr = $('#bgYt');
  const on = ph && splitOn() && !!settings.bg;
  win.hidden = !on;
  if (!on) { try { v.pause(); } catch {} if (fr.dataset.src) { fr.dataset.src = ''; fr.src = 'about:blank'; } return; }
  const st = $('#stage'), W = st.clientWidth, H = st.clientHeight, top = Math.round(H * (Number(settings.splitShare) || 0.5));
  Object.assign(win.style, { top: `${top}px`, height: `${H - top}px` });
  const url = bgUrl(), vidId = !url && (settings.bg.videoId || ytIdOf(settings.bg.url || ''));
  v.hidden = !url; fr.hidden = !vidId;
  $('#bgNone').hidden = !!(url || vidId);
  if (url) {
    if (v.dataset.src !== url) { v.dataset.src = url; v.src = url; v.addEventListener('loadedmetadata', () => { try { v.currentTime = Math.random() * Math.max(0, v.duration - 30); } catch {} }, { once: true }); }
    v.play().catch(() => {});
  } else if (vidId) {
    const src = `https://www.youtube-nocookie.com/embed/${vidId}?autoplay=1&mute=1&controls=0&loop=1&playlist=${vidId}&playsinline=1&modestbranding=1&rel=0`;
    if (fr.dataset.src !== src) { fr.dataset.src = src; fr.src = src; }
    cover(fr, { x: 0, y: 0, w: 1, h: 1 }, W, H - top, 16 / 9);
  }
}

// the live 9:16 preview: gameplay crop at the bottom (the real player), facecam crop on top
let ytm = null, ytmReady = false, ytmVid = '', faceLoop = 0;
// ---------- reframing: where the vertical window sits in each clip ----------
// clip.frame = { mode: 'crop' | 'fit', zoom: 1-2.5, keys: [{ t: seconds into clip, x: 0-1, y: 0-1 }], auto: true if the AI placed it }
let frameLoop = 0;
const outAspect = () => { const a = settings.layoutOn || splitOn() ? '9:16' : settings.aspect; return a === '9:16' ? 9 / 16 : a === '1:1' ? 1 : 16 / 9; };
// the shape of the clip's own window: the whole screen, or just the top part in a split screen
const cropAspect = () => splitOn() ? (9 / 16) / (Number(settings.splitShare) || 0.5) : outAspect();
const srcAspect = src => (src?.kind === 'file' && vid.videoWidth && state.cur?.src === src ? vid.videoWidth / vid.videoHeight : src?.aspect || 16 / 9);
function phoneOn() {
  return !!(settings.phoneView && outAspect() < 1 && state.cur?.clip && !(settings.layoutOn && state.cur.src?.layout?.face));
}
function frameAt(c, t) {
  const k = (c.frame?.keys || []).slice().sort((a, b) => a.t - b.t);
  if (!k.length) return { x: 0.5, y: 0.5 };
  if (t <= k[0].t) return { x: k[0].x, y: k[0].y ?? 0.5 };
  for (let i = 1; i < k.length; i++) {
    if (t <= k[i].t) { const f = (t - k[i - 1].t) / Math.max(0.001, k[i].t - k[i - 1].t); return { x: k[i - 1].x + (k[i].x - k[i - 1].x) * f, y: (k[i - 1].y ?? 0.5) + ((k[i].y ?? 0.5) - (k[i - 1].y ?? 0.5)) * f }; }
  }
  const l = k[k.length - 1]; return { x: l.x, y: l.y ?? 0.5 };
}
// the window as fractions of the full shot (same maths as render.py)
function frameBox(c, t, sa) {
  const z = Math.max(1, Math.min(2.5, c.frame?.zoom || 1)), oa = cropAspect();
  let h = 1 / z, w = (h * oa) / sa;
  if (w > 1) { w = 1 / z; h = (w * sa) / oa; }
  const p = frameAt(c, t);
  return { x: Math.max(0, Math.min(1 - w, p.x - w / 2)), y: Math.max(0, Math.min(1 - h, p.y - h / 2)), w, h };
}
function applyFrameView() {
  const cur = state.cur; if (!cur?.clip || !phoneOn()) return;
  const st = $('#stage'), W = st.clientWidth, main = cur.src.kind === 'file' ? vid : $('#yt'), sa = srcAspect(cur.src);
  const H = splitOn() ? Math.round(st.clientHeight * (Number(settings.splitShare) || 0.5)) : st.clientHeight;
  const p = currentPos(), tc = p ? Math.max(0, p.t - cur.clip.start) : 0;
  if (cur.clip.frame?.mode === 'fit') { // whole shot, centred (the export adds a blurred background)
    const h = W / sa; Object.assign(main.style, { width: `${W}px`, height: `${h}px`, left: '0px', top: `${(H - h) / 2}px` });
  } else cover(main, frameBox(cur.clip, tc, sa), W, H, sa);
  if (state.framing === cur.clip) updateFramePanel(tc);
}
$('#phoneView').checked = !!settings.phoneView;
$('#phoneView').addEventListener('change', e => { settings.phoneView = e.target.checked; save(); applyVert(); positionPic(); });

// --- the Reframe editor (works with a mouse or a finger) ---
function openFrame(c) {
  if (outAspect() >= 1) return toast('Reframing is for vertical (9:16) or square videos. Change the format under Export.', { err: true });
  state.framing = c;
  if (!settings.phoneView) { settings.phoneView = true; $('#phoneView').checked = true; save(); }
  $('#framePanel').hidden = false; $('#frameDrag').hidden = false;
  $('#fpTitle').textContent = `· ${c.title}`;
  const src = srcOf(c);
  $('#fpMap').style.backgroundImage = src?.kind === 'youtube' ? `url(https://i.ytimg.com/vi/${src.videoId}/hqdefault.jpg)` : 'none';
  playSingle(c);
  // the video (where you drag) at the top of the screen, the controls right under it
  $('#stage').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function closeFrame() {
  state.framing = null; $('#framePanel').hidden = true; $('#frameDrag').hidden = true; renderClips();
}
function ensureFrame(c) { c.frame = c.frame || { mode: 'crop', zoom: 1, keys: [{ t: 0, x: 0.5, y: 0.5 }] }; if (!c.frame.keys?.length) c.frame.keys = [{ t: 0, x: 0.5, y: 0.5 }]; return c.frame; }
function clipTime() { const p = currentPos(), c = state.framing; return c && p ? Math.max(0, Math.min(c.end - c.start, p.t - c.start)) : 0; }
// the point being edited: the one within 0.6 s of the playhead, else a new one there
function keyAt(c, t, create) {
  const f = ensureFrame(c);
  if (f.keys.length === 1 && !create) return f.keys[0];
  let best = null; f.keys.forEach(k => { if (!best || Math.abs(k.t - t) < Math.abs(best.t - t)) best = k; });
  if (best && Math.abs(best.t - t) < 0.6 && !create) return best;
  const p = frameAt(c, t), k = { t: Math.round(t * 10) / 10, x: p.x, y: p.y };
  f.keys.push(k); f.keys.sort((a, b) => a.t - b.t); return k;
}
function updateFramePanel(tc) {
  const c = state.framing; if (!c) return;
  const dur = c.end - c.start, f = c.frame || {};
  $('#fpHead').style.left = `${Math.min(100, (tc / dur) * 100)}%`;
  $('#fpT').textContent = `${tc.toFixed(1)}s`;
  const marks = (f.keys || []).map(k => `<span class="k" style="left:${(k.t / dur) * 100}%"></span>`).join('');
  const bar = $('#fpBar');
  if (bar.dataset.marks !== marks) { bar.querySelectorAll('.k').forEach(e => e.remove()); bar.insertAdjacentHTML('beforeend', marks); bar.dataset.marks = marks; }
  const n = (f.keys || []).length;
  $('#fpInfo').textContent = f.mode === 'fit' ? 'Whole frame' : n > 1 ? `Pans through ${n} points${f.auto ? ' (AI)' : ''}` : 'Stays in one place';
  $('#fpWhole').checked = f.mode === 'fit';
  $('#fpZoom').value = f.zoom || 1; $('#fpZoomV').textContent = `${Number(f.zoom || 1).toFixed(1)}×`;
  const b = f.mode === 'fit' ? { x: 0, y: 0, w: 1, h: 1 } : frameBox(c, tc, srcAspect(srcOf(c)));
  Object.assign($('#fpWin').style, { left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` });
  const mp = $('#fpMap');
  if (srcOf(c)?.kind === 'file' && vid.videoWidth) { // live thumbnail of the full shot for uploads
    let cv = mp.querySelector('canvas');
    if (!cv) { cv = document.createElement('canvas'); cv.width = 320; cv.height = 180; Object.assign(cv.style, { width: '100%', height: '100%', display: 'block' }); mp.prepend(cv); }
    cv.getContext('2d').drawImage(vid, 0, 0, cv.width, cv.height);
  }
}
function moveFrame(c, dxN, dyN) {
  const f = ensureFrame(c); f.mode = 'crop'; f.auto = false;
  const k = keyAt(c, clipTime(), false);
  k.x = Math.max(0, Math.min(1, k.x + dxN)); k.y = Math.max(0, Math.min(1, k.y + dyN));
}
// drag on the video: the picture follows your finger
(() => {
  const el = $('#frameDrag'); let last = null;
  el.addEventListener('pointerdown', e => { if (!state.framing) return; el.setPointerCapture(e.pointerId); last = { x: e.clientX, y: e.clientY }; pauseClip(); });
  el.addEventListener('pointermove', e => {
    if (!last || !state.framing) return;
    const main = state.cur?.src?.kind === 'file' ? vid : $('#yt');
    const fw = main.getBoundingClientRect().width || 1, fh = main.getBoundingClientRect().height || 1;
    moveFrame(state.framing, -(e.clientX - last.x) / fw, -(e.clientY - last.y) / fh);
    last = { x: e.clientX, y: e.clientY };
    applyFrameView();
  });
  const up = () => { if (last) { last = null; renderClips(); } };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  // the mini map: tap or drag to put the frame there
  const mp = $('#fpMap'); let mapDown = false;
  const mapSet = e => { const r = mp.getBoundingClientRect(), c = state.framing; if (!c) return; const f = ensureFrame(c); f.mode = 'crop'; f.auto = false; const k = keyAt(c, clipTime(), false); k.x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); k.y = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)); applyFrameView(); };
  mp.addEventListener('pointerdown', e => { mapDown = true; mp.setPointerCapture(e.pointerId); pauseClip(); mapSet(e); });
  mp.addEventListener('pointermove', e => { if (mapDown) mapSet(e); });
  mp.addEventListener('pointerup', () => { mapDown = false; renderClips(); });
  // scrub the clip
  const bar = $('#fpBar'); let barDown = false;
  const seek = e => { const c = state.framing; if (!c) return; const r = bar.getBoundingClientRect(); seekClip(c.start + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (c.end - c.start)); };
  bar.addEventListener('pointerdown', e => { barDown = true; bar.setPointerCapture(e.pointerId); pauseClip(); seek(e); });
  bar.addEventListener('pointermove', e => { if (barDown) seek(e); });
  bar.addEventListener('pointerup', () => { barDown = false; });
})();
function pauseClip() { try { state.cur?.src.kind === 'youtube' ? yt.pauseVideo() : vid.pause(); } catch {} }
function seekClip(t) { try { state.cur?.src.kind === 'youtube' ? yt.seekTo(t, true) : (vid.currentTime = t); } catch {} setTimeout(applyFrameView, 60); }
$('#fpPlay').onclick = () => {
  const c = state.framing; if (!c) return;
  const playing = state.cur?.src.kind === 'youtube' ? yt?.getPlayerState?.() === 1 : !vid.paused;
  if (playing) return pauseClip();
  const p = currentPos();
  if (!p || p.t >= c.end - 0.15 || p.t < c.start) return playSingle(c);
  try { state.cur.src.kind === 'youtube' ? yt.playVideo() : vid.play(); } catch {}
};
$('#fpDone').onclick = closeFrame;
$('#fpCenter').onclick = () => { const c = state.framing; if (!c) return; c.frame = { mode: 'crop', zoom: c.frame?.zoom || 1, keys: [{ t: 0, x: 0.5, y: 0.5 }] }; applyFrameView(); renderClips(); };
$('#fpWhole').onchange = e => { const c = state.framing; if (!c) return; const f = ensureFrame(c); f.mode = e.target.checked ? 'fit' : 'crop'; applyFrameView(); renderClips(); };
$('#fpZoom').oninput = e => { const c = state.framing; if (!c) return; const f = ensureFrame(c); f.zoom = Number(e.target.value); f.mode = 'crop'; applyFrameView(); };
$('#fpZoom').onchange = () => renderClips();
$('#fpAdd').onclick = () => { const c = state.framing; if (!c) return; ensureFrame(c).mode = 'crop'; keyAt(c, clipTime(), true); c.frame.auto = false; applyFrameView(); renderClips(); toast('Pan point added. Drag the video to set where the frame is at this moment.'); };
$('#fpDel').onclick = () => {
  const c = state.framing; if (!c?.frame?.keys?.length) return;
  const t = clipTime(); let i = 0; c.frame.keys.forEach((k, j) => { if (Math.abs(k.t - t) < Math.abs(c.frame.keys[i].t - t)) i = j; });
  if (c.frame.keys.length === 1) return toast('That\'s the only point. Use Center to reset it.');
  c.frame.keys.splice(i, 1); applyFrameView(); renderClips();
};
$('#fpAI').onclick = async () => {
  const c = state.framing; if (!c) return;
  const b = $('#fpAI'); b.disabled = true; b.textContent = 'Watching the clip…';
  try { await aiFrame(c); toast(c.frame.mode === 'fit' ? 'The action is too wide for a vertical crop, so this clip shows the whole frame.' : 'Framed to follow the action. Drag to fine-tune.'); }
  catch (e) { toast(`Auto-framing failed: ${e.message}`, { err: true, ms: 8000 }); }
  b.disabled = false; b.textContent = 'Follow the action (AI)'; applyFrameView(); renderClips();
};

// AI framing: points every second -> a few smooth pan points
async function aiFrame(c) {
  const src = srcOf(c);
  const d = await api('/api/reframe', { source: await srcBody(src), start: c.start, end: c.end, model: settings.model || undefined });
  const dur = c.end - c.start;
  if (d.wide && !splitOn()) { c.frame = { mode: 'fit', zoom: 1, keys: [{ t: 0, x: 0.5, y: 0.5 }], auto: true }; return; }
  let pts = (d.points || []).filter(p => isFinite(p.t) && isFinite(p.x));
  if (!pts.length) { c.frame = { mode: 'crop', zoom: 1, keys: [{ t: 0, x: 0.5, y: 0.5 }], auto: true }; return; }
  // smooth out jitter (median of 3), then keep only the points where the movement changes
  const med = (a, b, x) => [a, b, x].sort((p, q) => p - q)[1];
  pts = pts.map((p, i) => ({ t: p.t, x: med(pts[Math.max(0, i - 1)].x, p.x, pts[Math.min(pts.length - 1, i + 1)].x), y: med(pts[Math.max(0, i - 1)].y ?? 0.5, p.y ?? 0.5, pts[Math.min(pts.length - 1, i + 1)].y ?? 0.5) }));
  if (pts[0].t > 0.3) pts.unshift({ ...pts[0], t: 0 });
  if (pts[pts.length - 1].t < dur - 0.3) pts.push({ ...pts[pts.length - 1], t: dur });
  const keep = new Set([0, pts.length - 1]);
  const rdp = (a, b) => { // Douglas-Peucker on x over time
    let far = -1, fd = 0.04;
    for (let i = a + 1; i < b; i++) {
      const f = (pts[i].t - pts[a].t) / Math.max(0.001, pts[b].t - pts[a].t), dx = Math.abs(pts[i].x - (pts[a].x + (pts[b].x - pts[a].x) * f));
      if (dx > fd) { fd = dx; far = i; }
    }
    if (far > 0) { keep.add(far); rdp(a, far); rdp(far, b); }
  };
  rdp(0, pts.length - 1);
  let keys = [...keep].sort((a, b) => a - b).map(i => ({ t: Math.round(pts[i].t * 10) / 10, x: Math.round(pts[i].x * 1000) / 1000, y: Math.round(pts[i].y * 1000) / 1000 }));
  if (keys.length > 10) keys = keys.filter((_, i) => i % Math.ceil(keys.length / 10) === 0 || i === keys.length - 1);
  if (keys.every(k => Math.abs(k.x - keys[0].x) < 0.03)) keys = [{ ...keys[0], t: 0 }];
  c.frame = { mode: 'crop', zoom: 1, keys, auto: true };
}
// frame every clip that hasn't been framed yet (used by Smart crop before downloading)
async function autoFrameAll(list, onStep) {
  const todo = list.filter(c => !c.frame && srcOf(c) && canGemini(srcOf(c)));
  let done = 0, failed = 0;
  await pool(todo, 2, async c => {
    try { await aiFrame(c); } catch { failed++; }
    done++; onStep?.(done, todo.length);
  });
  renderClips();
  return { done, failed, total: todo.length };
}

function vertOn() {
  const src = state.cur?.src;
  return !!(settings.layoutOn && settings.vertPreview && !state.editBoxes && src?.layout?.face);
}
// size and place a 16:9 (or the file's own shape) frame so that `box` covers a region, like render.py's crop
function cover(el, box, rw, rh, aspect) {
  const fw = Math.max(rw / box.w, (rh * aspect) / box.h), fh = fw / aspect;
  Object.assign(el.style, { width: `${fw}px`, height: `${fh}px`, left: `${rw / 2 - (box.x + box.w / 2) * fw}px`, top: `${rh / 2 - (box.y + box.h / 2) * fh}px` });
}
function applyVert() {
  const st = $('#stage'), gw = $('#gameWin'), fw = $('#faceWin'), on = vertOn(), ph = !on && phoneOn();
  st.classList.toggle('vert', on || ph);
  st.style.aspectRatio = ph ? String(outAspect()) : '';
  fw.hidden = !on;
  const main = state.cur?.src?.kind === 'file' ? vid : $('#yt');
  placeBg(ph);
  if (ph) {
    Object.assign(gw.style, { top: '0px', height: splitOn() ? `${Math.round(st.clientHeight * (Number(settings.splitShare) || 0.5))}px` : '100%' });
    [$('#yt'), vid].forEach(el => el && el !== main && el.removeAttribute('style'));
    applyFrameView();
    if (!frameLoop) { const loop = () => { applyFrameView(); frameLoop = requestAnimationFrame(loop); }; frameLoop = requestAnimationFrame(loop); }
    positionPic();
    return;
  }
  cancelAnimationFrame(frameLoop); frameLoop = 0;
  if (!on) {
    gw.removeAttribute('style');
    [$('#yt'), vid].forEach(el => el && el.removeAttribute('style'));
    cancelAnimationFrame(faceLoop); faceLoop = 0;
    try { ytm?.pauseVideo(); } catch {}
    positionPic(); placeBoxes();
    return;
  }
  const src = state.cur.src, W = st.clientWidth, H = st.clientHeight, share = Number(settings.faceShare) || 0.35;
  const top = Math.round(H * share);
  Object.assign(fw.style, { top: '0px', height: `${top}px` });
  Object.assign(gw.style, { top: `${top}px`, height: `${H - top}px` });
  const aspect = src.kind === 'file' && vid.videoWidth ? vid.videoWidth / vid.videoHeight : 16 / 9;
  [$('#yt'), vid].forEach(el => el && el !== main && el.removeAttribute('style'));
  cover(main, src.layout.game || { x: 0, y: 0, w: 1, h: 1 }, W, H - top, aspect);
  if (src.kind === 'youtube') {
    $('#faceCanvas').hidden = true;
    cancelAnimationFrame(faceLoop); faceLoop = 0;
    if (!ytm && window.YT?.Player) {
      ytm = new YT.Player('ytm', { playerVars: { controls: 0, mute: 1, playsinline: 1, rel: 0, disablekb: 1, modestbranding: 1 }, events: { onReady: () => { ytmReady = true; ytm.mute(); } } });
    }
    const mf = document.getElementById('ytm');
    if (mf) cover(mf, src.layout.face, W, top, 16 / 9);
  } else {
    const cv = $('#faceCanvas'); cv.hidden = false;
    const mf = document.getElementById('ytm'); if (mf) mf.style.width = '0px';
    try { ytm?.pauseVideo(); } catch {}
    cv.width = Math.round(W * devicePixelRatio); cv.height = Math.round(top * devicePixelRatio);
    const draw = () => {
      const b = state.cur?.src?.layout?.face;
      if (b && vid.videoWidth) {
        const sw = b.w * vid.videoWidth, sh = b.h * vid.videoHeight, k = Math.max(cv.width / sw, cv.height / sh);
        const cw = cv.width / k, ch = cv.height / k;
        cv.getContext('2d').drawImage(vid, b.x * vid.videoWidth + (sw - cw) / 2, b.y * vid.videoHeight + (sh - ch) / 2, cw, ch, 0, 0, cv.width, cv.height);
      }
      faceLoop = requestAnimationFrame(draw);
    };
    cancelAnimationFrame(faceLoop); faceLoop = requestAnimationFrame(draw);
  }
  positionPic();
}
function syncMirror(p) {
  if (!vertOn() || !p || p.src.kind !== 'youtube' || !ytmReady) return;
  try {
    if (ytmVid !== p.src.videoId) { ytm.loadVideoById({ videoId: p.src.videoId, startSeconds: p.t }); ytm.mute(); ytmVid = p.src.videoId; return; }
    if (Math.abs(ytm.getCurrentTime() - p.t) > 0.4) ytm.seekTo(p.t, true);
    const playing = yt.getPlayerState() === YT.PlayerState.PLAYING, ms = ytm.getPlayerState();
    if (playing && ms !== YT.PlayerState.PLAYING) ytm.playVideo();
    if (!playing && ms === YT.PlayerState.PLAYING) ytm.pauseVideo();
  } catch {}
}
new ResizeObserver(() => { applyVert(); placeBoxes(); }).observe($('#stage'));
vid.addEventListener('loadedmetadata', () => { if (state.cur?.src?.kind === 'file' && vid.videoWidth) state.cur.src.aspect = vid.videoWidth / vid.videoHeight; applyVert(); placeBoxes(); });

// ---------- export ----------
function exportData(list) {
  let on = list || state.clips.filter(c => c.on);
  let ranking = null;
  if (state.ranking) {
    // ranks among the clips being exported (1 = funniest), in the order they play
    const ranked = on.filter(c => c.rank).sort((a, b) => a.rank - b.rank).map((c, k) => ({ ...c, rank: k + 1 }));
    on = settings.rankOrder === 'top' ? ranked : ranked.slice().reverse();
    ranking = { enabled: true, title: rankTitle(), count: ranked.length, order: settings.rankOrder };
  }
  return {
    app: 'CompilationGPT', version: 1, created: new Date().toISOString(), prompt: state.lastPrompt,
    render: {
      aspect: settings.layoutOn || splitOn() ? '9:16' : settings.aspect, fit: settings.fit, separate: settings.separate, titles: settings.burnTitles,
      subtitles: { enabled: !!settings.subsOn && on.some(c => c.captions?.length), style: settings.subStyle, position: splitOn() ? 'seam' : settings.subPos, size: settings.subSize },
      layout: { enabled: !!settings.layoutOn && !splitOn(), faceShare: Number(settings.faceShare) || 0.35 },
      split: { enabled: splitOn(), share: Number(settings.splitShare) || 0.5, volume: Number(settings.splitVol) || 0, bg: bgExport() },
      ...(ranking ? { ranking } : {}),
    },
    sources: state.sources.filter(s => on.some(c => c.sourceId === s.id)).map(s => ({ id: s.id, kind: s.kind, title: s.title, url: s.url || null, fileName: s.fileName || null, localPath: s.localPath || null, duration: s.duration ? Math.round(s.duration) : null, layout: s.layout?.face ? { face: s.layout.face, game: s.layout.game || { x: 0, y: 0, w: 1, h: 1 } } : null })),
    clips: on.map((c, i) => ({ n: i + 1, sourceId: c.sourceId, start: c.start, end: c.end, title: c.title, reason: c.reason, category: c.category, score: c.score, ...(ranking ? { rank: c.rank, label: c.label || shortLabel(c.title) } : {}), ...(c.frame ? { frame: c.frame } : {}), ...(c.exact ? { exact: true } : {}), captions: c.captions || [], pics: settings.picsOn ? (c.pics || []).filter(p => p.img).map(p => ({ at: p.at, dur: p.dur, idea: p.idea, data: p.img })) : [] })),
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
  $('#aspect').disabled = !!settings.layoutOn || splitOn();
  if (settings.layoutOn || splitOn()) $('#aspect').value = '9:16'; else $('#aspect').value = settings.aspect;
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
// ---------- select + download finished videos ----------
const slugName = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50) || 'compilation';
function openSelect(preselectAll) {
  if (!state.clips.length) return;
  if (!state.selecting) {
    state.selecting = true;
    state.sel = new Set(state.clips.filter(c => preselectAll || c.on).map(c => c.id));
  }
  renderClips(); renderDl();
  $('#dlbar').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function closeSelect() { state.selecting = false; renderClips(); renderDl(); }
function renderDl() {
  const bar = $('#dlbar');
  bar.hidden = !state.selecting;
  $('#selectBtn').disabled = !state.clips.length;
  $('#dlBtn').disabled = !state.clips.length;
  $('#selectBtn').textContent = state.selecting ? 'Done selecting' : 'Select clips';
  if (!state.selecting) return;
  state.sel = new Set([...state.sel].filter(id => state.clips.some(c => c.id === id)));
  const n = state.sel.size, single = settings.dlMode === 'single' || state.ranking;
  $('.dl-mode').hidden = !!state.ranking;
  $$('input[name=dlMode]').forEach(r => { r.checked = r.value === (single ? 'single' : 'separate'); });
  const picked = state.clips.filter(c => state.sel.has(c.id));
  const secs = picked.reduce((a, c) => a + (c.end - c.start), 0);
  $('#selCount').textContent = `${n} of ${state.clips.length} selected${n ? ` · ${fmt(secs, true)}` : ''}`;
  const busy = state.dl && ['queued', 'rendering'].includes(state.dl.status);
  $('#dlGo').disabled = !n || busy;
  $('#dlGo').textContent = busy ? 'Making your videos…' : !n ? 'Pick clips to download' : state.ranking ? `Download the ranking (top ${n})` : single ? `Download as 1 video (${n} clip${n > 1 ? 's' : ''})` : `Download ${n} video${n > 1 ? 's' : ''}`;
  renderReview(picked);
  $('#dlNote').textContent = state.cfg.render ? '' : state.cfg.uploads ? 'Needs ffmpeg on this computer.' : 'Opens the CompilationGPT app on your computer to make the videos (keep it running).';
}
// "Before you download": anything about the picked clips worth fixing first. Nothing here blocks the download.
function reviewNotes(picked) {
  const notes = [], num = c => `#${state.clips.indexOf(c) + 1}`, list = a => a.slice(0, 6).map(num).join(', ') + (a.length > 6 ? '…' : '');
  const vert = outAspect() < 1;
  const long = picked.filter(c => c.end - c.start > 180);
  if (vert && long.length) notes.push(`${list(long)} ${long.length > 1 ? 'are' : 'is'} over 3:00. Shorts and Reels stop at 3 minutes (TikTok allows 10).`);
  const short = picked.filter(c => c.end - c.start < 3);
  if (short.length) notes.push(`${list(short)} ${short.length > 1 ? 'are' : 'is'} under 3 seconds.`);
  const ov = [];
  picked.forEach((a, i) => picked.slice(i + 1).forEach(b => { if (a.sourceId === b.sourceId && Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0.5 * Math.min(a.end - a.start, b.end - b.start)) ov.push(`${num(a)} and ${num(b)}`); }));
  if (ov.length) notes.push(`${ov.slice(0, 3).join(', ')} show mostly the same moment.`);
  if (settings.subsOn) {
    const noSub = picked.filter(c => !c.captions?.length);
    if (noSub.length) notes.push(`${list(noSub)} ${noSub.length > 1 ? "don't" : "doesn't"} have subtitles yet. They'll be written automatically before the video is made.`);
  }
  if (settings.burnTitles) {
    const lt = picked.filter(c => (c.title || '').length > 55);
    if (lt.length) notes.push(`${list(lt)} ${lt.length > 1 ? 'have' : 'has'} a long title (it wraps onto several lines on screen).`);
  }
  if (state.ranking) {
    const nl = picked.filter(c => !(c.label || '').trim());
    if (nl.length) notes.push(`${list(nl)} ${nl.length > 1 ? 'have' : 'has'} no ranking label yet; a short one is made from the title.`);
  }
  return notes;
}
function renderReview(picked) {
  const el = $('#dlReview'), notes = picked.length ? reviewNotes(picked) : [];
  el.hidden = !notes.length;
  el.innerHTML = notes.length ? `<b>Before you download</b><ul>${notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : '';
}
$('#selectBtn').onclick = () => state.selecting ? closeSelect() : openSelect(false);
$('#dlBtn').onclick = () => openSelect(false);
$('#dlVideos').onclick = () => openSelect(false);
$('#selDone').onclick = closeSelect;
$('#selAll').onclick = () => { state.sel = new Set(state.clips.map(c => c.id)); renderClips(); renderDl(); };
$('#selNone').onclick = () => { state.sel.clear(); renderClips(); renderDl(); };
$$('input[name=dlMode]').forEach(r => r.addEventListener('change', () => { settings.dlMode = r.value; save(); renderDl(); }));
$('#clips').addEventListener('change', e => {
  const box = e.target.closest('.pickbox'); if (!box) return;
  const id = Number(box.closest('.clip').dataset.id);
  box.checked ? state.sel.add(id) : state.sel.delete(id);
  box.closest('.clip').classList.toggle('picked', box.checked);
  box.closest('.clip').classList.toggle('unpicked', !box.checked);
  renderDl();
});

const saveFile = (href, name) => { const a = document.createElement('a'); a.href = href; a.download = name; document.body.append(a); a.click(); a.remove(); };
const mb = b => `${(b / 1048576).toFixed(b > 104857600 ? 0 : 1)} MB`;
$('#dlGo').onclick = async () => {
  const picked = state.clips.filter(c => state.sel.has(c.id));
  if (!picked.length) return;
  if (settings.splitOn && !settings.bg) { $('#splitPanel').scrollIntoView({ behavior: 'smooth', block: 'center' }); return toast('Add the bottom video for the split screen first (paste a link or upload one), or turn Split screen off.', { err: true, ms: 8000 }); }
  if (settings.bg?.status === 'downloading' || settings.bg?.status === 'uploading') return toast('The bottom video is still loading. Try again in a moment.', { err: true });
  const single = settings.dlMode === 'single' || state.ranking;
  const files = $('#dlFiles'), prog = $('#dlProg');
  files.hidden = true; files.innerHTML = '';
  // Smart crop: the AI frames any clip you haven't framed yourself, before the video is made
  const smart = settings.fit === 'smart' && outAspect() < 1 && !settings.layoutOn && picked.some(c => !c.frame);
  const frameFirst = async () => {
    if (!smart) return;
    $('#dlProg').hidden = false;
    const r = await autoFrameAll(picked, (k, n) => { $('#dlStep').textContent = `Framing clip ${k} of ${n} so the action stays in the shot…`; $('#dlBar').style.width = `${Math.round(30 * k / n)}%`; });
    if (r.failed) toast(`${r.failed} clip${r.failed > 1 ? 's' : ''} couldn't be auto-framed and will use the center.`, { ms: 7000 });
  };
  // Subtitles on: every clip gets them, written now if they're missing
  const subsFirst = async () => {
    const need = settings.subsOn ? picked.filter(c => !c.captions?.length && srcOf(c)) : [];
    if (!need.length || state.subBusy) return;
    $('#dlProg').hidden = false; $('#dlStep').textContent = `Writing subtitles for ${need.length} clip${need.length > 1 ? 's' : ''}…`;
    await transcribe(need);
  };
  if (!state.cfg.render && !state.cfg.uploads) return handoff(async () => { await subsFirst(); await frameFirst(); return exportData(picked); }, single ? 'single' : 'separate');
  if (state.cfg.render) { state.dl = { status: 'queued' }; renderDl(); try { await subsFirst(); } catch {} try { await frameFirst(); } catch {} }
  const project = exportData(picked);
  if (!state.cfg.render) {
    prog.hidden = false; $('#dlBar').style.width = '0';
    $('#dlStep').innerHTML = state.cfg.uploads
      ? 'This computer needs ffmpeg to make videos. Double-click <b>Setup Mac</b> (or run <code>brew install ffmpeg</code>), then restart the app.'
      : 'Finished MP4s are made by the CompilationGPT app on your computer: double-click <b>Start CompilationGPT</b> and do this there. I saved the project file (clips.json) so nothing is lost.';
    if (!state.cfg.uploads) {
      const blob = new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob); saveFile(url, 'clips.json'); setTimeout(() => URL.revokeObjectURL(url), 3000);
    }
    return;
  }
  state.dl = { status: 'queued' }; renderDl();
  prog.hidden = false; $('#dlBar').style.width = '2%'; $('#dlStep').textContent = 'Starting…';
  try {
    const { job } = await api('/api/render', { project, mode: single ? 'single' : 'separate', name: slugName(state.ranking ? rankTitle() : state.lastPrompt) });
    for (;;) {
      await new Promise(r => setTimeout(r, 1000));
      const r = await fetch(`/api/render?job=${encodeURIComponent(job)}`, { headers: authHeaders() });
      const j = await r.json().catch(() => ({}));
      state.dl = j;
      const pct = j.total ? Math.max(3, Math.round(100 * (j.done + (j.status === 'done' ? 0 : 0.5)) / (j.total + (single ? 0.3 : 0)))) : 3;
      $('#dlBar').style.width = `${Math.min(100, j.status === 'done' ? 100 : pct)}%`;
      $('#dlStep').textContent = j.status === 'queued' ? 'Waiting for the last download to finish…'
        : single && /^(Making|Grabbing) clip/.test(j.step || '') ? `${j.step} · all ${j.total} get joined into ONE video at the end` : j.step || '';
      if (j.status === 'error') throw new Error(j.error || 'The render stopped.');
      if (j.status === 'done') break;
    }
    const list = state.dl.files || [];
    $('#dlStep').textContent = single
      ? `Done: one video (${list[0]?.name || 'compilation.mp4'}) saved to your Downloads.`
      : `Done: ${list.length} file${list.length > 1 ? 's' : ''} saved to your Downloads.${list.length > 1 ? ' If your browser asks, allow multiple downloads.' : ''}`;
    files.innerHTML = list.map(f => `<li><span>${esc(f.name)} <span class="muted">· ${mb(f.size)}</span></span><a href="${f.url}" download="${esc(f.name)}">Download again</a></li>`).join('');
    // every video was looked at before you got it: say so, and say exactly what's wrong if anything is
    const ck = state.dl.checks || [], bad = ck.filter(x => !x.ok), notes = ck.filter(x => x.ok && x.problems.length), redo = ck.filter(x => x.retried && x.ok);
    if (ck.length) {
      const nm = x => x.clip ? `Clip ${x.clip} (${x.title})` : 'The joined video';
      const qc = !bad.length
        ? `<li class="qc ok">✓ Checked every video: right length, sound, picture, size, and even loudness.${redo.length ? ` ${redo.length} had a problem the first time and ${redo.length > 1 ? 'were' : 'was'} made again automatically.` : ''}</li>`
        : bad.map(x => `<li class="qc bad">⚠ ${esc(nm(x))}: ${esc(x.problems.join('; '))}. It was made twice and still has this, so check the source video.</li>`).join('');
      files.innerHTML = qc + notes.map(x => `<li class="qc note">${esc(nm(x))}: ${esc(x.problems.join('; '))}</li>`).join('') + files.innerHTML;
    }
    files.hidden = !list.length;
    for (const [k, f] of list.entries()) { setTimeout(() => saveFile(f.url, f.name), k * 700); }
  } catch (e) {
    $('#dlStep').textContent = `Couldn't make the videos: ${e.message}`;
    toast(`Download failed: ${e.message}`, { err: true, ms: 9000 });
    state.dl = { status: 'error' };
  }
  renderDl();
};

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
  const cd = settings.mode === 'condense';
  const rkm = settings.mode === 'rank';
  const lvm = settings.mode === 'live', lvOn = state.live && ['starting', 'recording', 'finishing'].includes(state.live.status);
  go.textContent = lvm ? (lvOn ? 'Live clipping is running' : 'Start live clipping') : state.busy ? (cd ? 'Condensing…' : rkm ? 'Ranking…' : 'Finding moments…') : cd ? 'Condense video' : rkm ? (state.clips.length ? 'Rank again' : 'Find & rank the funniest') : state.clips.length ? 'Find moments again' : 'Find moments';
  if (lvm) go.disabled = !!lvOn;
}
function renderAll() { renderSources(); renderClips(); renderDl(); renderTimelines(); renderSubsPanel(); renderPicsPanel(); renderLayoutPanel(); renderSplitPanel(); renderExport(); updateNow(); updateButtons(); applyVert(); placeBoxes(); }

loadConfig();
renderMode();
renderAll();
refreshSub();
}

