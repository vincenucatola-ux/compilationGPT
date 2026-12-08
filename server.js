// CompilationGPT local server. No dependencies, Node 18+.
//   node server.js          -> http://localhost:3000
// Serves /public, runs the same /api handlers Vercel uses, and adds /api/upload
// (streams a local video file straight to the Gemini Files API).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

const root = path.dirname(fileURLToPath(import.meta.url));

// tiny .env loader
try {
  for (const line of fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
process.env.LOCAL_SERVER = '1';

// Local extras: Whisper subtitles and links from TikTok / Twitch / Instagram (via yt-dlp).
const venvPy = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PY = process.env.PYTHON || (fs.existsSync(venvPy) ? venvPy : process.platform === 'win32' ? 'python' : 'python3');
const has = mod => { try { return spawnSync(PY, ['-c', `import ${mod}`], { timeout: 20000 }).status === 0; } catch { return false; } };
process.env.HAS_WHISPER = has('faster_whisper') ? '1' : '';
process.env.HAS_YTDLP = has('yt_dlp') ? '1' : '';
process.env.HAS_FFMPEG = (() => { try { return spawnSync('ffmpeg', ['-version'], { timeout: 20000 }).status === 0; } catch { return false; } })() ? '1' : '';
const MEDIA = path.join(root, 'media');
fs.mkdirSync(MEDIA, { recursive: true });
const RENDERS = path.join(MEDIA, 'renders');
fs.mkdirSync(RENDERS, { recursive: true });
// finished downloads are kept for a day
for (const d of fs.readdirSync(RENDERS)) {
  const p = path.join(RENDERS, d);
  try { if (Date.now() - fs.statSync(p).mtimeMs > 24 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true }); } catch {}
}

const { default: analyze } = await import('./api/analyze.js');
const { default: config } = await import('./api/config.js');
const { default: captions } = await import('./api/captions.js');
const { default: cues } = await import('./api/cues.js');
const { default: image } = await import('./api/image.js');
const { default: layout } = await import('./api/layout.js');
const { default: reframe } = await import('./api/reframe.js');
const { resolveKey, checkAccess } = await import('./api/_gemini.js');
const { wordsToCaptionLines } = await import('./api/_whisper.js');
const { createLive } = await import('./live.js');

const PORT = Number(process.env.PORT) || 3000;
const types = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.m4v': 'video/mp4', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.json': 'application/json' };

function shim(res) {
  res.status = c => { res.statusCode = c; return res; };
  res.json = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return res; };
  return res;
}

async function readJson(req, max = 1e6) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > max) throw new Error('Body too large'); }
  return raw ? JSON.parse(raw) : {};
}

const GEMINI = 'https://generativelanguage.googleapis.com';

const safeName = n => String(n).replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '').slice(-80) || 'video';
const newId = name => `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}-${safeName(name)}`;
const mediaPath = id => { const p = path.join(MEDIA, path.basename(String(id))); return p.startsWith(MEDIA) ? p : null; };
const mimeOf = p => types[path.extname(p).toLowerCase()] || 'video/mp4';

// Send a file on disk to the Gemini Files API and wait until Gemini can watch it.
async function toGemini(file, mime, name, key) {
  const size = fs.statSync(file).size;
  const start = await fetch(`${GEMINI}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': key, 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(size), 'X-Goog-Upload-Header-Content-Type': mime, 'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: name } }),
  });
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !uploadUrl) throw new Error(`Gemini refused the upload: ${(await start.text()).slice(0, 300)}`);
  const up = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Length': String(size), 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: fs.createReadStream(file), duplex: 'half',
  });
  const info = await up.json().catch(() => ({}));
  if (!up.ok || !info.file) throw new Error(info?.error?.message || 'Upload to Gemini failed');
  let f = info.file;
  const deadline = Date.now() + 15 * 60 * 1000;
  while (f.state === 'PROCESSING' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 4000));
    f = await (await fetch(`${GEMINI}/v1beta/${f.name}`, { headers: { 'x-goog-api-key': key } })).json();
  }
  if (f.state !== 'ACTIVE') throw new Error(`Gemini could not process the file (state: ${f.state || 'unknown'})`);
  return { fileUri: f.uri, mimeType: f.mimeType || mime };
}

// The browser's file is saved in ./media (Whisper and render.py use it), then handed to Gemini if there's a key.
// send a file that's already saved here to Gemini (the first time an AI feature needs it)
async function geminiFile(req, res, body) {
  const id = path.basename(String(body.localId || '')), file = mediaPath(id);
  if (!id || !fs.existsSync(file)) return res.status(404).json({ error: 'That video is no longer on this computer. Add it again.' });
  const { key, demo } = resolveKey(req);
  if (demo) return res.status(200).json({ demo: true, fileUri: `demo://${id}` });
  try { res.status(200).json(await toGemini(file, String(body.mimeType || 'video/mp4'), String(body.name || id).slice(0, 200), key)); }
  catch (e) { res.status(502).json({ error: e.message }); }
}

async function upload(req, res) {
  if (!checkAccess(req, res)) { req.resume(); return; }
  const { key, demo } = resolveKey(req);
  const size = Number(req.headers['content-length']);
  const mime = req.headers['content-type'] || 'video/mp4';
  const name = decodeURIComponent(String(req.headers['x-file-name'] || 'video')).slice(0, 200);
  if (!size) return res.status(400).json({ error: 'Empty file' });
  const id = newId(name), file = mediaPath(id);
  await new Promise((ok, bad) => { const w = fs.createWriteStream(file); req.pipe(w); w.on('finish', ok); w.on('error', bad); req.on('error', bad); });
  const out = { localId: id, localPath: file, mimeType: mime };
  if (req.headers['x-bg'] || req.headers['x-no-ai']) return res.status(200).json(out);   // saved here; Gemini gets it later, only if the AI is used
  if (demo) return res.status(200).json({ ...out, demo: true, fileUri: `demo://${name}` });
  try { Object.assign(out, await toGemini(file, mime, name, key)); }
  catch (e) { out.geminiError = e.message; }  // Whisper and rendering still work without Gemini
  res.status(200).json(out);
}

// ---------- links from any site yt-dlp knows (TikTok, Twitch, Instagram, X, YouTube...) ----------
const jobs = new Map();
function startFetch(req, res, body) {
  if (!process.env.HAS_YTDLP) return res.status(400).json({ error: 'Links from other sites need yt-dlp. Run:  pip install yt-dlp  and restart the app.' });
  let u;
  try { u = new URL(String(body.url || '').trim()); } catch {}
  if (!u || !/^https?:$/.test(u.protocol)) return res.status(400).json({ error: 'That isn\'t a link I can read.' });
  const { key, demo } = resolveKey(req);
  const id = crypto.randomBytes(6).toString('hex');
  const job = { id, status: 'downloading', pct: 0, url: u.href, site: siteName(u.hostname) };
  jobs.set(id, job);
  const base = `${Date.now().toString(36)}-${id}`;
  const args = ['-m', 'yt_dlp', '--no-playlist', '--newline', '--progress', '--no-warnings',
    '-f', 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/b', '--merge-output-format', 'mp4',
    '-o', path.join(MEDIA, `${base}-%(id)s.%(ext)s`), '--print', 'after_move:FILE\t%(filepath)s\t%(duration)s\t%(title)s'];
  const from = Number(body.start), to = Number(body.end);
  if (isFinite(from) && isFinite(to) && to > from) { args.push('--download-sections', `*${from}-${to}`); job.offset = from; }
  else if (body.bg) { args[args.indexOf('-f') + 1] = 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b'; args.push('--download-sections', '*0-900'); }  // split-screen bottom video: 15 min is plenty, it loops
  if (process.env.YTDLP_COOKIES_BROWSER) args.push('--cookies-from-browser', process.env.YTDLP_COOKIES_BROWSER);
  args.push('--', u.href);
  const p = spawn(PY, args, { cwd: MEDIA });
  let err = '';
  const onLine = line => {
    const m = line.match(/\[download\]\s+([\d.]+)%/);
    if (m) job.pct = Math.min(99, Math.round(+m[1]));
    if (line.startsWith('FILE\t')) {
      const [, fp, d, ...t] = line.split('\t');
      job.localPath = fp.trim(); job.localId = path.basename(job.localPath);
      job.duration = parseFloat(d) || null; job.title = t.join('\t').trim() || `${job.site} video`;
    }
  };
  let buf = '';
  p.stdout.on('data', d => { buf += d; const parts = buf.split(/\r?\n/); buf = parts.pop(); parts.forEach(onLine); });
  p.stderr.on('data', d => { err = (err + d).slice(-2000); });
  p.on('close', async code => {
    if (buf) onLine(buf);
    if (code || !job.localPath || !fs.existsSync(job.localPath)) {
      job.status = 'error';
      const msg = (err.match(/ERROR: (.*)/) || [])[1] || err.trim().split('\n').pop() || 'download failed';
      job.error = /login|cookies|rate-limit|private/i.test(msg) && /instagram/i.test(job.site)
        ? 'Instagram wants a login for this one. Set YTDLP_COOKIES_BROWSER=chrome (or your browser) in .env and restart, while signed in to Instagram in that browser.'
        : `Couldn't download it: ${msg.slice(0, 300)}`;
      return;
    }
    job.pct = 100;
    if (body.bg) { job.status = 'ready'; return; }
    if (demo) { job.fileUri = `demo://${job.localId}`; job.status = 'ready'; return; }
    job.status = 'gemini';
    try { Object.assign(job, await toGemini(job.localPath, mimeOf(job.localPath), job.title, key)); }
    catch (e) { job.geminiError = e.message; }
    job.status = 'ready';
  });
  p.on('error', e => { job.status = 'error'; job.error = `Couldn't start yt-dlp: ${e.message}`; });
  res.status(200).json({ job: id });
}
const siteName = h => {
  h = h.replace(/^www\.|^m\.|^vm\./, '');
  return /tiktok/.test(h) ? 'TikTok' : /twitch/.test(h) ? 'Twitch' : /instagram/.test(h) ? 'Instagram' : /youtu/.test(h) ? 'YouTube' : /(^|\.)x\.com$|twitter/.test(h) ? 'X' : /kick/.test(h) ? 'Kick' : h;
};

// ---------- Whisper subtitles (free, on this computer) ----------
let whisperQueue = Promise.resolve();  // one at a time: Whisper already uses every CPU core
function runWhisper(args) {
  const run = () => new Promise(resolve => {
    const p = spawn(PY, [path.join(root, 'whisper_sub.py'), ...args]);
    let out = '', err = '';
    const timer = setTimeout(() => p.kill(), 15 * 60 * 1000);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err = (err + d).slice(-3000); });
    p.on('close', () => {
      clearTimeout(timer);
      let r; try { r = JSON.parse(out.trim().split('\n').pop()); } catch { r = { error: `Whisper stopped: ${err.trim().split('\n').pop() || 'no output'}` }; }
      resolve(r);
    });
    p.on('error', e => resolve({ error: `Couldn't start Python: ${e.message}` }));
  });
  const job = whisperQueue.then(run);
  whisperQueue = job.catch(() => {});
  return job;
}
async function whisper(req, res, b) {
  if (!checkAccess(req, res)) return;
  if (!process.env.HAS_WHISPER) return res.status(400).json({ error: 'Whisper isn\'t installed. Run:  pip install faster-whisper  and restart the app.' });
  const start = Number(b.start), end = Number(b.end), src = b.source || {};
  if (!isFinite(start) || !isFinite(end) || end <= start) return res.status(400).json({ error: 'Clip needs a start and an end.' });
  if (end - start > 600) return res.status(400).json({ error: 'Subtitles work on clips up to 10 minutes.' });
  const args = ['--start', String(start), '--end', String(end)];
  const local = src.localId && mediaPath(src.localId);
  if (local && fs.existsSync(local)) args.push('--src', local);
  else if (src.url && /^https?:\/\//.test(src.url)) {
    if (!process.env.HAS_YTDLP) return res.status(400).json({ error: 'Whisper on links needs yt-dlp. Run:  pip install yt-dlp' });
    args.push('--url', src.url);
  } else return res.status(400).json({ error: 'Whisper needs the video on this computer (upload it or paste its link).' });
  const r = await runWhisper(args);
  if (r.error) return res.status(502).json({ error: r.error });
  const lines = wordsToCaptionLines(r.words || [], end - start);
  res.status(200).json({ demo: false, engine: 'whisper', model: r.model, lines });
}

// ---------- Download: render the chosen clips into finished MP4s (render.py) ----------
const renders = new Map();
let renderQueue = Promise.resolve();
function startRender(req, res, b) {
  if (!process.env.HAS_FFMPEG) return res.status(400).json({ error: 'Making videos needs ffmpeg. On a Mac: brew install ffmpeg (or double-click Setup Mac), then restart the app.' });
  const project = b.project;
  if (!project || !Array.isArray(project.clips) || !project.clips.length) return res.status(400).json({ error: 'Pick at least one clip.' });
  const single = b.mode === 'single';
  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(RENDERS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify(project));
  const name = String(b.name || 'compilation').slice(0, 80);
  const job = { id, status: 'queued', mode: single ? 'single' : 'separate', done: 0, total: project.clips.length, step: 'Waiting…', files: [], checks: [] };
  renders.set(id, job);
  const args = [path.join(root, 'render.py'), path.join(dir, 'clips.json'), '--out', dir, '--media-dir', MEDIA];
  args.push(...(single ? ['--no-separate', '--name', name] : ['--no-compilation']));
  const run = () => new Promise(resolve => {
    job.status = 'rendering'; job.step = 'Starting…';
    const p = spawn(PY, args, { cwd: dir });
    let err = '', buf = '';
    const onLine = line => {
      let m2;
      if (line.startsWith('CHECK\t')) { try { job.checks.push(JSON.parse(line.slice(6))); } catch {} return; }
      if (/^\s*! Clip \d+ failed the check/.test(line)) { job.step = line.trim().replace(/^! /, '') ; return; }
      const m = line.match(/\[(\d+)\/(\d+)\]\s*(.*?)\s{2}\(/);
      if (m) { job.done = +m[1] - 1; job.total = +m[2]; job.step = `Making clip ${m[1]} of ${m[2]}: ${m[3]}`; }
      else if ((m2 = line.match(/Fetching clip (\d+) of (\d+)/))) { job.done = +m2[1] - 1; job.total = +m2[2]; job.step = `Grabbing clip ${m2[1]} of ${m2[2]} from the source…`; }
      else if (/Downloading/.test(line)) job.step = 'Downloading the whole source video (this one couldn\'t be fetched clip by clip)…';
      else if (/Joining the clips/.test(line)) { job.done = job.total; job.step = 'Joining into one video…'; }
    };
    p.stdout.on('data', d => { buf += d; const parts = buf.split(/\r?\n/); buf = parts.pop(); parts.forEach(onLine); });
    p.stderr.on('data', d => { err = (err + d).slice(-3000); });
    p.on('close', code => {
      if (buf) onLine(buf);
      const files = [];
      const add = (f, label) => { const st = fs.statSync(f); files.push({ name: path.basename(f), label, size: st.size, url: `/renders/${id}/${encodeURIComponent(path.relative(dir, f).split(path.sep).join('/'))}` }); };
      const shorts = path.join(dir, 'shorts');
      if (fs.existsSync(shorts)) fs.readdirSync(shorts).filter(f => f.endsWith('.mp4')).sort().forEach(f => add(path.join(shorts, f), 'clip'));
      fs.readdirSync(dir).filter(f => f.endsWith('.mp4')).forEach(f => add(path.join(dir, f), 'compilation'));
      if (code || !files.length) {
        job.status = 'error';
        job.error = (err.match(/Error: ([\s\S]*)/) || [])[1]?.trim().slice(0, 600) || err.trim().split('\n').slice(-3).join(' ').slice(0, 600) || 'The render stopped.';
      } else { job.status = 'done'; job.done = job.total; job.step = 'Done'; job.files = files; }
      resolve();
    });
    p.on('error', e => { job.status = 'error'; job.error = `Couldn't start Python: ${e.message}`; resolve(); });
  });
  const q = renderQueue.then(run);
  renderQueue = q.catch(() => {});
  res.status(200).json({ job: id });
}
// ---------- live clipping ----------
// render.py runs one at a time: live clips wait their turn behind downloads
const enqueue = fn => { const q = renderQueue.then(fn); renderQueue = q.catch(() => {}); return q; };
const live = createLive({ PY, MEDIA, root, toGemini, runWhisper, enqueue, has: { get whisper() { return !!process.env.HAS_WHISPER; } } });
async function liveStart(req, res, b) {
  if (!checkAccess(req, res)) return;
  if (!process.env.HAS_YTDLP || !process.env.HAS_FFMPEG) return res.status(400).json({ error: 'Live clipping needs yt-dlp and ffmpeg. Double-click Setup Mac, then restart the app.' });
  const { key, demo } = resolveKey(req);
  try {
    const sess = await live.start({ ...b, key, demo, model: typeof b.model === 'string' && /^[\w.\-]+$/.test(b.model) ? b.model : undefined });
    if (sess.status === 'error') return res.status(400).json({ error: sess.error, id: sess.id });
    res.status(200).json(live.view(sess));
  } catch (e) { res.status(400).json({ error: e.message }); }
}

function serveRender(req, res, rel) {
  const parts = rel.split('/').map(decodeURIComponent);
  const file = path.join(RENDERS, ...parts);
  if (!file.startsWith(RENDERS + path.sep) || !file.endsWith('.mp4') || !fs.existsSync(file)) return res.status(404).end('Not found');
  const size = fs.statSync(file).size;
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': size, 'Content-Disposition': `attachment; filename="${path.basename(file).replace(/"/g, '')}"` });
  fs.createReadStream(file).pipe(res);
}

// Downloaded and uploaded videos play in the browser straight from ./media (with seeking)
function serveMedia(req, res, id) {
  const file = mediaPath(id);
  if (!file || !fs.existsSync(file)) return res.status(404).end('Not found');
  const size = fs.statSync(file).size, type = mimeOf(file);
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (!m) { res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' }); return fs.createReadStream(file).pipe(res); }
  let a = m[1] ? +m[1] : size - +m[2], z = m[1] && m[2] ? +m[2] : size - 1;
  if (!m[1]) z = size - 1;
  if (a >= size || a > z) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
  res.writeHead(206, { 'Content-Type': type, 'Content-Length': z - a + 1, 'Content-Range': `bytes ${a}-${z}/${size}`, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(file, { start: a, end: z }).pipe(res);
}

const server = http.createServer(async (req, res) => {
  shim(res);
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/api/config') return config(req, res);
    if (url.pathname === '/api/analyze') { req.body = await readJson(req); return await analyze(req, res); }
    if (url.pathname === '/api/captions') { req.body = await readJson(req); return await captions(req, res); }
    if (url.pathname === '/api/cues') { req.body = await readJson(req); return await cues(req, res); }
    if (url.pathname === '/api/image') { req.body = await readJson(req); return await image(req, res); }
    if (url.pathname === '/api/layout') { req.body = await readJson(req); return await layout(req, res); }
    if (url.pathname === '/api/reframe') { req.body = await readJson(req); return await reframe(req, res); }
    if (url.pathname === '/api/upload' && req.method === 'POST') return await upload(req, res);
    if (url.pathname === '/api/gemini-file' && req.method === 'POST') { if (!checkAccess(req, res)) return; return await geminiFile(req, res, await readJson(req)); }
    if (url.pathname === '/api/fetch' && req.method === 'POST') { if (!checkAccess(req, res)) return; return startFetch(req, res, await readJson(req)); }
    if (url.pathname === '/api/fetch') { const j = jobs.get(url.searchParams.get('job')); return j ? res.status(200).json(j) : res.status(404).json({ error: 'Unknown download' }); }
    if (url.pathname === '/api/whisper' && req.method === 'POST') return await whisper(req, res, await readJson(req));
    if (url.pathname === '/api/render' && req.method === 'POST') { if (!checkAccess(req, res)) return; return startRender(req, res, await readJson(req, 200e6)); }
    if (url.pathname === '/api/render') { const j = renders.get(url.searchParams.get('job')); return j ? res.status(200).json(j) : res.status(404).json({ error: 'Unknown render' }); }
    if (url.pathname.startsWith('/renders/')) return serveRender(req, res, url.pathname.slice(9));
    if (url.pathname === '/api/live/start' && req.method === 'POST') return await liveStart(req, res, await readJson(req));
    if (url.pathname === '/api/live/stop' && req.method === 'POST') { if (!checkAccess(req, res)) return; const b = await readJson(req); const x = live.stop(b.id); return x ? res.status(200).json(live.view(x)) : res.status(404).json({ error: 'Unknown live session' }); }
    if (url.pathname === '/api/live') {
      const id = url.searchParams.get('id');
      if (!id) return res.status(200).json({ sessions: live.list().map(live.view) });
      const x = live.get(id); return x ? res.status(200).json(live.view(x)) : res.status(404).json({ error: 'Unknown live session' });
    }
    if (url.pathname.startsWith('/live/')) return live.serve(req, res, url.pathname.slice(6));
    if (url.pathname.startsWith('/media/')) return serveMedia(req, res, decodeURIComponent(url.pathname.slice(7)));

    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(root, 'public', p));
    if (!file.startsWith(path.join(root, 'public'))) return res.status(403).end();
    fs.readFile(file, (err, buf) => {
      if (err) return res.status(404).end('Not found');
      res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
      res.end(buf);
    });
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

server.listen(PORT, () => {
  const { demo } = resolveKey({ headers: {} });
  console.log(`\n  CompilationGPT running at http://localhost:${PORT}`);
  console.log(demo
    ? '  No GEMINI_API_KEY found: running in DEMO mode (sample moments). Add a key to .env or in the app settings.\n'
    : '  Gemini key loaded. Real analysis is on.');
  console.log(`  Whisper subtitles: ${process.env.HAS_WHISPER ? 'on' : 'off (pip install faster-whisper)'}`);
  console.log(`  Live clipping: ${process.env.HAS_YTDLP && process.env.HAS_FFMPEG ? 'on' : 'off (needs yt-dlp and ffmpeg)'}`);
  console.log(`  Download finished videos: ${process.env.HAS_FFMPEG ? 'on' : 'off (needs ffmpeg)'}`);
  console.log(`  TikTok / Twitch / Instagram links: ${process.env.HAS_YTDLP ? 'on' : 'off (pip install yt-dlp)'}\n`);
});
