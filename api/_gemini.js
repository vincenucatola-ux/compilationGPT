// Shared Gemini logic for CompilationGPT.
// Used by the Vercel functions in /api and by the local server (server.js).

const API = 'https://generativelanguage.googleapis.com';
export const DEFAULT_MODEL = (Object.entries(process.env).find(([k]) => k.toUpperCase() === 'GEMINI_MODEL')?.[1] || 'gemini-3.8-flash').trim();

// ---------- time helpers ----------
export function toSeconds(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (v == null) return NaN;
  const s = String(v).trim().replace(/s$/i, '');
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const parts = s.split(':').map(Number);
  if (parts.some(isNaN)) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

export function fmt(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// Env lookups ignore capitalisation (GEMINI_API_KEY, Gemini_API_KEY… all work).
export function env(name) {
  if (process.env[name]) return process.env[name].trim();
  const k = Object.keys(process.env).find(x => x.toUpperCase() === name);
  return k ? String(process.env[k]).trim() : '';
}

// ---------- optional access code (set APP_PASSWORD to lock the API) ----------
export function checkAccess(req, res) {
  const need = env('APP_PASSWORD');
  if (!need) return true;
  const got = String(req.headers['x-app-password'] || '');
  if (got.length === need.length) {
    let diff = 0;
    for (let i = 0; i < need.length; i++) diff |= need.charCodeAt(i) ^ got.charCodeAt(i);
    if (!diff) return true;
  }
  res.status(401).json({ error: 'This CompilationGPT is locked. Enter the access code in Settings.', locked: true });
  return false;
}

// ---------- key resolution ----------
export function resolveKey(req) {
  const header = req.headers['x-gemini-key'];
  const key = env('GEMINI_API_KEY') || (typeof header === 'string' ? header.trim() : '');
  const demo = !key || key.toLowerCase() === 'demo' || process.env.DEMO_MODE === '1';
  return { key, demo };
}


// ---------- one Gemini call with retry + model fallback ----------
// Google sometimes answers "high demand" (503) or rate-limits (429). We retry once,
// then fall back to the next model so the user still gets a result.
const FALLBACKS = ['gemini-3.6-flash', 'gemini-3.5-flash-lite'];
const transient = (status, msg) => [429, 500, 503, 504].includes(status) || /high demand|overloaded|unavailable|try again/i.test(msg || '');

async function gemini(model, body, key) {
  const chain = [...new Set([model || DEFAULT_MODEL, ...FALLBACKS])];
  let last;
  for (const m of chain) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(`${API}/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) return { data, model: m };
      const msg = data?.error?.message || `Gemini returned HTTP ${r.status}`;
      last = Object.assign(new Error(msg), { status: r.status });
      if (r.status === 404) break;                       // model name not available: next model
      if (!transient(r.status, msg)) throw last;           // real error (bad key, bad request): stop
      if (attempt === 0) await new Promise(res => setTimeout(res, 1500));
    }
  }
  throw last;
}

// ---------- the analysis call ----------
const schema = {
  type: 'OBJECT',
  properties: {
    clips: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          start: { type: 'STRING', description: 'Absolute start time in the full video, H:MM:SS' },
          end: { type: 'STRING', description: 'Absolute end time in the full video, H:MM:SS' },
          title: { type: 'STRING' },
          reason: { type: 'STRING' },
          category: { type: 'STRING' },
          score: { type: 'NUMBER' },
        },
        required: ['start', 'end', 'title', 'reason', 'score'],
      },
    },
  },
  required: ['clips'],
};

function buildPrompt({ prompt, start, end, maxClips, minLen, maxLen, hasWindow }) {
  return [
    'You are a professional video editor building a compilation for a client.',
    `CLIENT REQUEST: "${prompt}"`,
    hasWindow
      ? `You are looking at the part of the video from ${fmt(start)} to ${fmt(end)}. Timestamps you report must be ABSOLUTE positions in the full video (so they fall between ${fmt(start)} and ${fmt(end)}).`
      : 'You are looking at the whole video.',
    `Find up to ${maxClips} moments that best match the request.`,
    `Each clip should run ${minLen}-${maxLen} seconds: start a beat before the action (so the viewer has context) and end after the payoff or reaction. Do not cut someone off mid-sentence.`,
    'Report timestamps in H:MM:SS format.',
    'Score each clip 1-10 for how well it matches the request AND how strong it is as a standalone clip.',
    'title: a short, punchy clip title (like a viral clip caption). reason: one sentence on what happens. category: one word such as highlight, lowlight, funny, hype, fail, clutch, rage, wholesome, info, other.',
    'Only report moments you actually saw or heard. If nothing matches, return an empty list.',
  ].join('\n');
}

export async function analyzeWindow({ key, model, source, prompt, start, end, maxClips = 6, minLen = 8, maxLen = 45, detail = 'standard' }) {
  const hasWindow = isFinite(start) && isFinite(end) && end > start;
  const part = source.kind === 'youtube'
    ? { fileData: { fileUri: source.url } }
    : { fileData: { fileUri: source.fileUri, mimeType: source.mimeType || 'video/mp4' } };
  if (hasWindow) {
    part.videoMetadata = { startOffset: `${Math.floor(start)}s`, endOffset: `${Math.ceil(end)}s` };
  }

  const body = {
    contents: [{ role: 'user', parts: [part, { text: buildPrompt({ prompt, start, end, maxClips, minLen, maxLen, hasWindow }) }] }],
    generationConfig: {
      temperature: 0.4,
      responseMimeType: 'application/json',
      responseSchema: schema,
      mediaResolution: detail === 'high' ? 'MEDIA_RESOLUTION_MEDIUM' : 'MEDIA_RESOLUTION_LOW',
    },
  };

  const { data } = await gemini(model, body, key);
  const cand = data.candidates?.[0];
  if (!cand) throw new Error(data.promptFeedback?.blockReason ? `Blocked by Gemini: ${data.promptFeedback.blockReason}` : 'Gemini returned no answer');
  const text = (cand.content?.parts || []).map(p => p.text || '').join('');
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('Could not read Gemini\'s answer as JSON'); }

  return normalize(parsed.clips || [], { start, end, hasWindow, minLen, maxLen });
}

function normalize(clips, { start, end, hasWindow, minLen, maxLen }) {
  const out = [];
  for (const c of clips) {
    let s = toSeconds(c.start), e = toSeconds(c.end);
    if (!isFinite(s)) continue;
    if (!isFinite(e) || e <= s) e = s + minLen;
    // Some answers come back relative to the window instead of absolute: shift them.
    if (hasWindow && start > 0 && s < start - 5 && e <= (end - start) + 5) { s += start; e += start; }
    if (e - s > maxLen * 1.5) e = s + maxLen;
    out.push({
      start: Math.max(0, Math.round(s * 10) / 10),
      end: Math.round(e * 10) / 10,
      title: String(c.title || 'Untitled moment').slice(0, 120),
      reason: String(c.reason || '').slice(0, 400),
      category: String(c.category || 'other').toLowerCase().slice(0, 20),
      score: Math.max(1, Math.min(10, Number(c.score) || 5)),
    });
  }
  return out;
}

// ---------- subtitles: transcribe one clip into short caption lines ----------
const captionSchema = {
  type: 'OBJECT',
  properties: {
    lines: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          start: { type: 'NUMBER', description: 'seconds from the start of the clip' },
          end: { type: 'NUMBER', description: 'seconds from the start of the clip' },
          text: { type: 'STRING' },
        },
        required: ['start', 'end', 'text'],
      },
    },
  },
  required: ['lines'],
};

// Subtitles are transcribed in short windows (about 20 s each, in parallel) and stitched
// together. One call for a whole 40 s clip tends to stop early or squeeze its timestamps,
// so captions ran out halfway through the clip.
const CAP_WINDOW = 20;

export async function captionClip({ key, model, source, start, end }) {
  const dur = end - start;
  const n = Math.max(1, Math.ceil(dur / CAP_WINDOW - 0.25)); // a 22 s clip stays one window
  const size = dur / n;
  const wins = Array.from({ length: n }, (_, i) => ({ s: start + i * size, e: start + (i + 1) * size }));
  const parts = await Promise.all(wins.map(w => captionWindow({ key, model, source, start: w.s, end: w.e })));

  const merged = [];
  parts.forEach((lines, i) => {
    const shift = wins[i].s - start;
    for (const l of lines) {
      const line = { start: l.start + shift, end: l.end + shift, text: l.text };
      const prev = merged[merged.length - 1];
      // a word cut at the window edge can show up on both sides: keep it once
      if (prev && norm(prev.text) === norm(line.text) && line.start - prev.end < 1.5) { prev.end = Math.max(prev.end, line.end); continue; }
      merged.push(line);
    }
  });
  return cleanLines(merged, { dur });
}

const norm = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '');

async function captionWindow({ key, model, source, start, end }) {
  let lines = await transcribe({ key, model, source, start, end });
  // If speech stops being covered well before the window ends, ask for the rest once.
  const last = lines[lines.length - 1];
  const D = end - start;
  if (last && last.end < D - 3) {
    const from = start + last.end;
    const more = await transcribe({ key, model, source, start: from, end, continuing: true }).catch(() => []);
    const seen = new Set(lines.slice(-3).map(l => norm(l.text)));
    for (const l of more) {
      if (seen.has(norm(l.text))) continue;
      lines.push({ start: l.start + last.end, end: l.end + last.end, text: l.text });
    }
  }
  return cleanLines(lines, { dur: D });
}

async function transcribe({ key, model, source, start, end, continuing = false }) {
  const dur = end - start;
  const part = source.kind === 'youtube'
    ? { fileData: { fileUri: source.url } }
    : { fileData: { fileUri: source.fileUri, mimeType: source.mimeType || 'video/mp4' } };
  const s0 = Math.max(0, Math.floor(start));
  part.videoMetadata = { startOffset: `${s0}s`, endOffset: `${Math.ceil(end)}s` };
  const lead = start - s0; // fraction of a second the video part starts before our window

  const text = [
    `Transcribe EVERY word spoken in this ${dur.toFixed(1)}-second piece of video, as burned-in subtitles like TikTok and YouTube Shorts captions.`,
    continuing ? 'This piece continues a clip that was already partly transcribed: start from the first words spoken here.' : '',
    'Keep the speaker\'s exact wording and slang. Drop only filler like "um" and "uh". Never summarize, skip or shorten what is said.',
    'Split into short lines of 1 to 5 words (at most about 26 characters).',
    `Each line's start and end are in SECONDS from the start of THIS piece, as decimal numbers between 0 and ${dur.toFixed(1)} (for example 7.5, never "0:07"). Time each line to when it is actually spoken.`,
    'Keep going until the end of the piece: if someone is still talking near the end, the last line must end near the end.',
    'In each line, wrap the single most important or emotional word in *asterisks*, e.g. "he actually *hit* that".',
    'If a moment has no speech but a key sound matters (screaming, laughing, an explosion), you may add a short tag like [screams]. If nobody speaks at all, return an empty list.',
  ].filter(Boolean).join('\n');

  const { data } = await gemini(model, {
    contents: [{ role: 'user', parts: [part, { text }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: captionSchema, mediaResolution: 'MEDIA_RESOLUTION_LOW', maxOutputTokens: 4096 },
  }, key);
  const out = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  let lines;
  try { lines = JSON.parse(out).lines || []; } catch { throw new Error('Could not read Gemini\'s subtitles as JSON'); }
  return cleanLines(lines, { dur: dur + lead, start: s0, lead }).map(l => ({ ...l, end: Math.min(l.end, dur) }));
}

// Lines over 5 words (or ~28 characters) are too long for vertical video: split them,
// sharing the line's time by word count. An *emphasis* pair is never cut in half.
function splitLong(l) {
  const words = l.text.split(' ');
  if (words.length <= 5 && l.text.length <= 28) return [l];
  let cut = Math.ceil(words.length / 2);
  const open = words.slice(0, cut).join(' ').split('*').length % 2 === 0; // an unclosed * before the cut
  if (open) { const close = words.findIndex((w, i) => i >= cut && w.includes('*')); if (close >= 0 && close < words.length - 1) cut = close + 1; else return [l]; }
  const a = words.slice(0, cut).join(' '), b = words.slice(cut).join(' ');
  const end = isFinite(l.end) && l.end > l.start ? l.end : l.start + 0.4 * words.length;
  const mid = l.start + (end - l.start) * (cut / words.length);
  return [...splitLong({ start: l.start, end: mid, text: a }), ...splitLong({ start: mid, end, text: b })];
}

export function cleanLines(lines, { dur, start = 0, lead = 0 }) {
  let L = lines
    .map(l => ({ start: Number(l.start), end: Number(l.end), text: String(l.text || '').replace(/[{}\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) }))
    .filter(l => isFinite(l.start) && l.text);
  // answers that came back in absolute video time: shift into clip time
  if (L.length && start > dur && L.every(l => l.start >= start - 2)) L.forEach(l => { l.start -= start; l.end -= start; });
  L.forEach(l => { l.start -= lead; l.end -= lead; });
  L.sort((a, b) => a.start - b.start);
  L = L.flatMap(splitLong);
  L.forEach((l, i) => {
    const next = L[i + 1];
    // a short line should never sit on screen through a long silence
    const longest = Math.max(1.5, l.text.split(/\s+/).length * 0.6 + 1);
    if (!isFinite(l.end) || l.end <= l.start) l.end = l.start + Math.min(longest, 1.2 + 0.3 * l.text.split(/\s+/).length);
    if (l.end - l.start > longest) l.end = l.start + longest;
    if (next && l.end > next.start) l.end = next.start;
    l.start = Math.round(Math.max(0, l.start) * 10) / 10;
    l.end = Math.round(Math.min(dur, Math.max(l.start + 0.3, l.end)) * 10) / 10;
  });
  return L.filter(l => l.start < dur);
}

export function demoCaptions({ start, end, title = '' }) {
  const dur = end - start;
  const words = `${title} demo subtitles add a gemini key for the real transcript`.replace(/[^\w\s'#!?]/g, '').split(/\s+/).filter(Boolean);
  const lines = [];
  let t = 0.3, i = 0;
  while (t < dur - 0.5 && i < words.length) {
    const n = 2 + (i % 3), chunk = words.slice(i, i + n);
    const k = Math.floor(chunk.length / 2); chunk[k] = `*${chunk[k]}*`;
    const len = Math.min(1.8, 0.45 * chunk.length + 0.3);
    lines.push({ start: Math.round(t * 10) / 10, end: Math.round(Math.min(dur, t + len) * 10) / 10, text: chunk.join(' ') });
    t += len + 0.15; i += n;
  }
  return lines;
}

// ---------- demo mode (no API key): clearly-labelled sample moments ----------
export function demoWindow({ prompt, start = 0, end = 600, maxClips = 6, minLen = 8, maxLen = 45, seed = '' }) {
  let h = 2166136261;
  for (const ch of `${seed}|${prompt}|${start}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const rand = () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0) % 10000) / 10000;
  const span = Math.max(60, (isFinite(end) ? end : start + 600) - start);
  const n = Math.max(2, Math.min(maxClips, Math.round(span / 90) + 1));
  const titles = ['Chat goes absolutely feral', 'He did NOT see that coming', 'The clutch nobody expected', 'Instant regret', 'Laughing so hard he can\'t talk', 'Worst timing ever', 'The comeback starts here', 'Pure disbelief', 'Calling it before it happens', 'That reaction though'];
  const cats = ['funny', 'hype', 'clutch', 'fail', 'rage', 'highlight'];
  const out = [];
  for (let i = 0; i < n; i++) {
    const len = minLen + rand() * (Math.min(maxLen, 30) - minLen);
    const s = start + ((i + rand() * 0.8) / n) * Math.max(1, span - len);
    out.push({
      start: Math.round(s), end: Math.round(s + len),
      title: titles[Math.floor(rand() * titles.length)],
      reason: 'Demo mode sample. Add a Gemini API key to get real moments.',
      category: cats[Math.floor(rand() * cats.length)],
      score: Math.round((5 + rand() * 5) * 10) / 10,
      demo: true,
    });
  }
  return out;
}
