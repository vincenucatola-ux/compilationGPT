// CompilationGPT local server. No dependencies, Node 18+.
//   node server.js          -> http://localhost:3000
// Serves /public, runs the same /api handlers Vercel uses, and adds /api/upload
// (streams a local video file straight to the Gemini Files API).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

// tiny .env loader
try {
  for (const line of fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
process.env.LOCAL_SERVER = '1';

const { default: analyze } = await import('./api/analyze.js');
const { default: config } = await import('./api/config.js');
const { default: captions } = await import('./api/captions.js');
const { default: cues } = await import('./api/cues.js');
const { default: image } = await import('./api/image.js');
const { default: layout } = await import('./api/layout.js');
const { resolveKey, checkAccess } = await import('./api/_gemini.js');

const PORT = Number(process.env.PORT) || 3000;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.json': 'application/json' };

function shim(res) {
  res.status = c => { res.statusCode = c; return res; };
  res.json = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); return res; };
  return res;
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1e6) throw new Error('Body too large'); }
  return raw ? JSON.parse(raw) : {};
}

const GEMINI = 'https://generativelanguage.googleapis.com';

async function upload(req, res) {
  if (!checkAccess(req, res)) { req.resume(); return; }
  const { key, demo } = resolveKey(req);
  const size = Number(req.headers['content-length']);
  const mime = req.headers['content-type'] || 'video/mp4';
  const name = decodeURIComponent(String(req.headers['x-file-name'] || 'video')).slice(0, 200);
  if (!size) return res.status(400).json({ error: 'Empty file' });

  if (demo) { // swallow the bytes, pretend
    for await (const _ of req) {}
    return res.status(200).json({ demo: true, fileUri: `demo://${name}`, mimeType: mime });
  }

  // 1) start a resumable upload
  const start = await fetch(`${GEMINI}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(size),
      'X-Goog-Upload-Header-Content-Type': mime,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: name } }),
  });
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !uploadUrl) {
    const t = await start.text();
    return res.status(502).json({ error: `Gemini refused the upload: ${t.slice(0, 300)}` });
  }

  // 2) stream the browser's bytes straight through
  const up = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Length': String(size), 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: req,
    duplex: 'half',
  });
  const info = await up.json().catch(() => ({}));
  if (!up.ok || !info.file) return res.status(502).json({ error: info?.error?.message || 'Upload to Gemini failed' });

  // 3) wait for Gemini to finish processing the video
  let file = info.file;
  const deadline = Date.now() + 15 * 60 * 1000;
  while (file.state === 'PROCESSING' && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 4000));
    const g = await fetch(`${GEMINI}/v1beta/${file.name}`, { headers: { 'x-goog-api-key': key } });
    file = await g.json();
  }
  if (file.state !== 'ACTIVE') return res.status(502).json({ error: `Gemini could not process the file (state: ${file.state || 'unknown'})` });
  res.status(200).json({ fileUri: file.uri, mimeType: file.mimeType || mime, expires: file.expirationTime });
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
    if (url.pathname === '/api/upload' && req.method === 'POST') return await upload(req, res);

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
    : '  Gemini key loaded. Real analysis is on.\n');
});
