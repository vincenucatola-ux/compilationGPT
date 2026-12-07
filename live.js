// Live clipping (local app only): record a live stream in 60-second pieces, look at each new stretch
// with the AI, and turn the moments it finds into finished clips while the stream is still going.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { analyzeWindow, demoWindow, reframeClip, demoReframe, shortLabel } from './api/_gemini.js';
import { wordsToCaptionLines } from './api/_whisper.js';

const SEG = Number(process.env.CGPT_LIVE_SEG) || 60;   // seconds per recorded piece (shorter only for testing)
const MAX_HOURS = 8;                 // safety stop

const run = (cmd, args, opts = {}) => new Promise(resolve => {
  const p = spawn(cmd, args, opts);
  let out = '', err = '';
  p.stdout?.on('data', d => { out += d; });
  p.stderr?.on('data', d => { err = (err + d).slice(-4000); });
  p.on('close', code => resolve({ code, out, err }));
  p.on('error', e => resolve({ code: -1, out, err: e.message }));
});
const slug = t => String(t || 'clip').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'clip';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// AI points every second -> a few smooth pan points (same idea as the app's Frame editor)
export function pointsToFrame(points, dur, wide) {
  if (wide) return { mode: 'fit', zoom: 1, keys: [{ t: 0, x: 0.5, y: 0.5 }], auto: true };
  let pts = (points || []).filter(p => isFinite(p.t) && isFinite(p.x));
  if (!pts.length) return null;
  const med = (a, b, c) => [a, b, c].sort((p, q) => p - q)[1];
  pts = pts.map((p, i) => ({ t: p.t, x: med(pts[Math.max(0, i - 1)].x, p.x, pts[Math.min(pts.length - 1, i + 1)].x), y: med(pts[Math.max(0, i - 1)].y ?? 0.5, p.y ?? 0.5, pts[Math.min(pts.length - 1, i + 1)].y ?? 0.5) }));
  if (pts[0].t > 0.3) pts.unshift({ ...pts[0], t: 0 });
  if (pts[pts.length - 1].t < dur - 0.3) pts.push({ ...pts[pts.length - 1], t: dur });
  const keep = new Set([0, pts.length - 1]);
  const rdp = (a, b) => {
    let far = -1, fd = 0.04;
    for (let i = a + 1; i < b; i++) {
      const f = (pts[i].t - pts[a].t) / Math.max(0.001, pts[b].t - pts[a].t), dx = Math.abs(pts[i].x - (pts[a].x + (pts[b].x - pts[a].x) * f));
      if (dx > fd) { fd = dx; far = i; }
    }
    if (far > 0) { keep.add(far); rdp(a, far); rdp(far, b); }
  };
  rdp(0, pts.length - 1);
  let keys = [...keep].sort((a, b) => a - b).map(i => ({ t: Math.round(pts[i].t * 10) / 10, x: Math.round(pts[i].x * 1000) / 1000, y: Math.round(pts[i].y * 1000) / 1000 }));
  if (keys.every(k => Math.abs(k.x - keys[0].x) < 0.03)) keys = [{ ...keys[0], t: 0 }];
  return { mode: 'crop', zoom: 1, keys, auto: true };
}

export function createLive({ PY, MEDIA, root, toGemini, runWhisper, enqueue, has }) {
  const LIVE = path.join(MEDIA, 'live');
  fs.mkdirSync(LIVE, { recursive: true });
  const sessions = new Map();

  const say = (s, msg) => { s.step = msg; s.log.push(`${new Date().toLocaleTimeString()} ${msg}`); if (s.log.length > 60) s.log.shift(); };

  // the stream's direct address (HLS for YouTube and Twitch live) from yt-dlp
  async function resolveStream(url) {
    const args = ['-m', 'yt_dlp', '-J', '--no-playlist', '--no-warnings', '-f', 'best[protocol^=m3u8][height<=1080]/best[protocol^=m3u8]/best[height<=1080]/best'];
    if (process.env.YTDLP_COOKIES_BROWSER) args.push('--cookies-from-browser', process.env.YTDLP_COOKIES_BROWSER);
    args.push('--', url);
    const r = await run(PY, args, { cwd: LIVE });
    let info;
    try { info = JSON.parse(r.out); } catch {
      const msg = (r.err.match(/ERROR: (.*)/) || [])[1] || r.err.trim().split('\n').pop() || 'yt-dlp could not open it';
      throw new Error(/not currently live|has ended|scheduled|will begin|premieres/i.test(msg) ? 'That stream isn\'t live right now. Paste the link while it\'s live (or use the VOD link with normal clipping).' : `Couldn't open the stream: ${msg.slice(0, 240)}`);
    }
    const f = info.requested_formats?.[0] || info;
    if (!f.url) throw new Error('Couldn\'t find the stream\'s video.');
    const hdr = { ...(info.http_headers || {}), ...(f.http_headers || {}) };
    return { url: f.url, headers: Object.entries(hdr).map(([k, v]) => `${k}: ${v}\r\n`).join(''), title: info.title || info.uploader || 'Live stream', live: info.is_live !== false, channel: info.uploader || info.channel || '' };
  }

  function startRecorder(s) {
    const net = ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10', '-rw_timeout', '20000000'];
    const args = ['-hide_banner', '-loglevel', 'error', '-y', ...net, ...(s.stream.headers ? ['-headers', s.stream.headers] : []),
      '-i', s.stream.url, '-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy',
      '-f', 'segment', '-segment_time', String(SEG), '-reset_timestamps', '1',
      '-segment_list', path.join(s.dir, 'segments.csv'), '-segment_list_type', 'csv', path.join(s.dir, 'seg_%05d.ts')];
    const p = spawn('ffmpeg', args, { cwd: s.dir });
    s.rec = p; s.recErr = '';
    p.stderr.on('data', d => { s.recErr = (s.recErr + d).slice(-2000); });
    p.on('close', code => {
      s.rec = null;
      if (s.status === 'recording') {
        // the stream ended (or the connection broke for good): clip what's left, then finish
        s.status = 'finishing';
        say(s, code ? `Recording stopped (${(s.recErr.trim().split('\n').pop() || 'stream ended').slice(0, 120)}). Clipping the rest…` : 'The stream ended. Clipping the rest…');
      }
    });
  }

  // finished pieces from ffmpeg's list (it writes a line when a piece closes)
  function finishedSegments(s) {
    const f = path.join(s.dir, 'segments.csv');
    if (!fs.existsSync(f)) return [];
    let t = 0;
    return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(line => {
      const [name, a, b] = line.split(',');
      const dur = Math.max(0, (parseFloat(b) - parseFloat(a)) || SEG);
      const seg = { file: path.join(s.dir, name), at: t, dur };
      t += dur;
      return seg;
    });
  }

  async function makeChunk(s, segs, k) {
    const list = path.join(s.dir, `chunk_${k}.txt`), out = path.join(s.dir, `chunk_${k}.mp4`), proxy = path.join(s.dir, `chunk_${k}_ai.mp4`);
    fs.writeFileSync(list, segs.map(x => `file '${x.file.replace(/'/g, "'\\''")}'`).join('\n'));
    let r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', out]);
    if (r.code) r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac', out]);
    if (r.code) throw new Error(`Couldn't join the recording: ${r.err.slice(-200)}`);
    // small copy for the AI (fast to upload)
    r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', out, '-vf', 'scale=-2:360', '-r', '15', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-c:a', 'aac', '-b:a', '64k', '-ac', '1', proxy]);
    if (r.code) throw new Error(`Couldn't make the AI copy: ${r.err.slice(-200)}`);
    return { file: out, proxy };
  }

  async function checkChunk(s, final = false) {
    const segs = finishedSegments(s);
    const fresh = segs.filter(x => x.at + x.dur > s.analyzedTo + 0.5);
    const needed = Math.max(1, Math.round(s.every / SEG));
    if (!fresh.length || (!final && fresh.length < needed)) return;
    // one piece of overlap so a moment across the seam isn't missed
    const prev = segs.filter(x => x.at < fresh[0].at).slice(-1);
    const use = [...prev, ...fresh];
    const k = ++s.checks;
    const offset = use[0].at, dur = use.reduce((a, x) => a + x.dur, 0);
    s.analyzing = true;
    say(s, `Checking ${fmt(fresh[0].at)}–${fmt(fresh[fresh.length - 1].at + fresh[fresh.length - 1].dur)} of the stream…`);
    try {
      const chunk = await makeChunk(s, use, k);
      let moments;
      let fileUri = null;
      if (s.demo) moments = demoWindow({ prompt: s.prompt, start: 0, end: dur, maxClips: 2, minLen: s.minLen, maxLen: s.maxLen, seed: `${s.id}${k}` });
      else {
        const up = await toGemini(chunk.proxy, 'video/mp4', `${s.title} part ${k}`, s.key);
        fileUri = up.fileUri;
        moments = await analyzeWindow({ key: s.key, model: s.model, source: { kind: 'file', fileUri, mimeType: up.mimeType }, prompt: s.prompt, start: 0, end: dur, maxClips: 4, minLen: s.minLen, maxLen: s.maxLen, mode: s.rank ? 'rank' : 'moments' });
      }
      s.analyzedTo = offset + dur;
      moments = (moments || []).map(m => ({ ...m, start: Math.max(0, m.start), end: Math.min(dur, m.end) })).filter(m => m.end - m.start >= 2);
      const keep = moments.filter(m => m.score >= s.minScore).filter(m => {
        const a = offset + m.start, b = offset + m.end;
        return !s.clips.some(c => Math.min(b, c.at + c.dur) - Math.max(a, c.at) > 0.4 * Math.min(b - a, c.dur));
      });
      if (!keep.length) say(s, `Nothing worth clipping in that stretch${moments?.length ? ` (best was ${Math.max(...moments.map(m => m.score)).toFixed(1)}/10)` : ''}.`);
      for (const m of keep) await makeClip(s, m, chunk, offset, fileUri);
      for (const f of [chunk.file, chunk.proxy, path.join(s.dir, `chunk_${k}.txt`)]) fs.rmSync(f, { force: true });
      // pieces already looked at (except the overlap piece) aren't needed any more
      segs.filter(x => x.at + x.dur <= s.analyzedTo - (segs[segs.length - 1]?.dur || SEG) - 1).forEach(x => fs.rmSync(x.file, { force: true }));
    } catch (e) {
      s.errors++;
      say(s, `That check failed: ${e.message.slice(0, 200)}`);
      s.analyzedTo = offset + dur;   // move on rather than retrying the same stretch forever
    }
    s.analyzing = false;
  }

  async function makeClip(s, m, chunk, offset, fileUri) {
    const n = s.clips.length + s.pending + 1;
    s.pending++;
    say(s, `Found "${m.title}" (${m.score.toFixed(1)}/10) at ${fmt(offset + m.start)}. Making the clip…`);
    try {
      const clip = { sourceId: 'S1', start: m.start, end: m.end, title: m.title, reason: m.reason, category: m.category, score: m.score, label: m.label || shortLabel(m.title), captions: [] };
      const r = s.render;
      if (r.subtitles?.enabled && has.whisper) {
        const w = await runWhisper(['--src', chunk.file, '--start', String(m.start), '--end', String(m.end)]);
        if (!w.error) clip.captions = wordsToCaptionLines(w.words || [], m.end - m.start);
      }
      const vertical = (r.layout?.enabled ? '9:16' : r.aspect) !== '16:9';
      if (r.fit === 'smart' && vertical) {
        try {
          const f = s.demo ? demoReframe({ start: m.start, end: m.end }) : await reframeClip({ key: s.key, source: { kind: 'file', fileUri, mimeType: 'video/mp4' }, start: m.start, end: m.end });
          clip.frame = pointsToFrame(f.points, m.end - m.start, f.wide) || undefined;
        } catch { /* center crop then */ }
      }
      const jobDir = path.join(s.dir, `job_${n}`);
      fs.mkdirSync(jobDir, { recursive: true });
      const project = { app: 'CompilationGPT', render: { ...r, separate: true }, sources: [{ id: 'S1', kind: 'file', title: s.title, localPath: chunk.file }], clips: [clip] };
      fs.writeFileSync(path.join(jobDir, 'clips.json'), JSON.stringify(project));
      const res = await enqueue(() => run(PY, [path.join(root, 'render.py'), path.join(jobDir, 'clips.json'), '--out', jobDir, '--no-compilation', '--no-download'], { cwd: jobDir }));
      const shorts = path.join(jobDir, 'shorts');
      const made = fs.existsSync(shorts) ? fs.readdirSync(shorts).find(f => f.endsWith('.mp4')) : null;
      if (!made) throw new Error((res.err.match(/Error: ([\s\S]*)/) || [])[1]?.trim().slice(0, 200) || 'render failed');
      const name = `${String(n).padStart(2, '0')}_${slug(m.title)}.mp4`;
      fs.renameSync(path.join(shorts, made), path.join(s.dir, name));
      fs.rmSync(jobDir, { recursive: true, force: true });
      s.clips.push({ n, title: m.title, label: clip.label, reason: m.reason, score: m.score, at: offset + m.start, dur: m.end - m.start, file: name, url: `/live/${s.id}/${encodeURIComponent(name)}`, made: Date.now(), framed: clip.frame ? (clip.frame.mode === 'fit' ? 'whole frame' : 'AI framed') : null, subs: clip.captions.length > 0 });
      say(s, `Clip ready: "${m.title}".`);
    } catch (e) {
      s.errors++;
      say(s, `Couldn't make "${m.title}": ${e.message.slice(0, 160)}`);
    }
    s.pending--;
  }

  async function loop(s) {
    while (s.status === 'recording' || s.status === 'finishing') {
      const final = s.status === 'finishing';
      if (!s.analyzing) await checkChunk(s, final);
      if (final && !s.rec) {
        // everything left has been looked at once the recorder is gone
        const segs = finishedSegments(s);
        const last = segs[segs.length - 1];
        if (!last || s.analyzedTo >= last.at + last.dur - 0.5) break;
      }
      const recorded = finishedSegments(s).reduce((a, x) => a + x.dur, 0);
      if (recorded > MAX_HOURS * 3600 && s.rec) { say(s, `Stopped after ${MAX_HOURS} hours.`); stop(s.id); }
      await sleep(final ? 500 : 3000);
    }
    s.status = s.errors && !s.clips.length ? 'error' : 'done';
    if (s.status === 'error' && !s.error) s.error = s.log[s.log.length - 1];
    say(s, s.status === 'done' ? `Finished: ${s.clips.length} clip${s.clips.length === 1 ? '' : 's'}.` : 'Stopped with errors.');
    fs.readdirSync(s.dir).filter(f => f.startsWith('seg_') || f.startsWith('chunk_')).forEach(f => fs.rmSync(path.join(s.dir, f), { force: true }));
  }

  async function start({ url, prompt, every = 120, minScore = 6, render, minLen = 8, maxLen = 40, rank = false, key, demo, model }) {
    let u;
    try { u = new URL(String(url || '').trim()); } catch {}
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error('Paste the stream\'s full link.');
    if ([...sessions.values()].some(x => x.status === 'recording' && x.url === u.href)) throw new Error('That stream is already being clipped.');
    const id = crypto.randomBytes(5).toString('hex');
    const dir = path.join(LIVE, id);
    fs.mkdirSync(dir, { recursive: true });
    const s = {
      id, url: u.href, dir, status: 'starting', started: Date.now(), title: u.hostname, prompt: String(prompt || 'The funniest and most hype moments.').slice(0, 1500),
      every: Math.max(SEG, Math.min(600, Number(every) || 120)), minScore: Math.max(1, Math.min(10, Number(minScore) || 6)),
      minLen: Math.max(3, Number(minLen) || 8), maxLen: Math.max(6, Math.min(90, Number(maxLen) || 40)), rank: !!rank,
      render: render && typeof render === 'object' ? render : { aspect: '9:16', fit: 'smart', titles: true, subtitles: { enabled: true, style: 'gaming', position: 'lower', size: 'm' } },
      key, demo, model, clips: [], pending: 0, checks: 0, analyzedTo: 0, analyzing: false, errors: 0, log: [], step: '',
    };
    sessions.set(id, s);
    say(s, 'Opening the stream…');
    try {
      s.stream = await resolveStream(u.href);
      s.title = s.stream.title;
      if (!s.stream.live) say(s, 'Heads up: this doesn\'t look live, so it will clip what plays and stop at the end.');
      startRecorder(s);
      s.status = 'recording';
      say(s, `Recording "${s.title}". First check in about ${Math.round(s.every / 60)} min.`);
      loop(s);
    } catch (e) {
      s.status = 'error'; s.error = e.message; say(s, e.message);
    }
    return s;
  }

  function stop(id) {
    const s = sessions.get(id);
    if (!s) return null;
    if (s.status === 'recording') {
      s.status = 'finishing';
      say(s, 'Stopping. Clipping what was recorded so far…');
      try { s.rec?.stdin?.write('q'); } catch {}
      setTimeout(() => { try { s.rec?.kill('SIGINT'); } catch {} }, 500);
      setTimeout(() => { try { s.rec?.kill('SIGKILL'); } catch {} }, 8000);
    }
    return s;
  }

  function view(s) {
    const recorded = finishedSegments(s).reduce((a, x) => a + x.dur, 0) + (s.rec ? Math.min(SEG, ((Date.now() - s.started) / 1000) % SEG) : 0);
    const nextCheck = s.status === 'recording' ? Math.max(0, s.analyzedTo + s.every + 2 - recorded) : null;
    return { id: s.id, url: s.url, title: s.title, status: s.status, error: s.error || null, step: s.step, recorded: Math.round(recorded), nextCheck: nextCheck == null ? null : Math.round(nextCheck),
      analyzing: s.analyzing, pending: s.pending, checks: s.checks, clips: s.clips, log: s.log.slice(-12), every: s.every, minScore: s.minScore, demo: !!s.demo };
  }

  function serve(req, res, rel) {
    const [id, ...rest] = rel.split('/');
    const s = sessions.get(id);
    const file = s && path.join(s.dir, path.basename(decodeURIComponent(rest.join('/'))));
    if (!file || !file.startsWith(s.dir + path.sep) || !file.endsWith('.mp4') || !fs.existsSync(file)) return res.status(404).end('Not found');
    const size = fs.statSync(file).size;
    const dl = new URL(req.url, 'http://x').searchParams.has('dl');
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    const head = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', ...(dl ? { 'Content-Disposition': `attachment; filename="${path.basename(file)}"` } : {}) };
    if (!m || dl) { res.writeHead(200, { ...head, 'Content-Length': size }); return fs.createReadStream(file).pipe(res); }
    const a = m[1] ? +m[1] : Math.max(0, size - +m[2]), z = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    if (a >= size || a > z) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...head, 'Content-Length': z - a + 1, 'Content-Range': `bytes ${a}-${z}/${size}` });
    fs.createReadStream(file, { start: a, end: z }).pipe(res);
  }

  return { start, stop, get: id => sessions.get(id), view, serve, list: () => [...sessions.values()] };
}

function fmt(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
