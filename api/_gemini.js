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

async function gemini(model, body, key, { timeoutMs, deadlineMs } = {}) {
  const chain = [...new Set([model || DEFAULT_MODEL, ...FALLBACKS])];
  const until = deadlineMs ? Date.now() + deadlineMs : Infinity;
  let last;
  for (const m of chain) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (Date.now() > until) throw last || Object.assign(new Error('Gemini took too long. Try again in a minute.'), { status: 504 });
      let r;
      try {
        r = await fetch(`${API}/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify(body),
          ...(timeoutMs ? { signal: AbortSignal.timeout(Math.min(timeoutMs, Math.max(1000, until - Date.now()))) } : {}),
        });
      } catch (e) { // timed out: try the next attempt / model
        last = Object.assign(new Error('Gemini took too long to answer.'), { status: 504 });
        continue;
      }
      const data = await r.json().catch(() => ({}));
      if (r.ok) return { data, model: m };
      let msg = data?.error?.message || `Gemini returned HTTP ${r.status}`;
      // Gemini says "The caller does not have permission" when it isn't allowed to watch a YouTube video
      const yt = JSON.stringify(body.contents || '').match(/youtube\.com|youtu\.be/);
      if (r.status === 403 && yt && /caller does not have permission/i.test(msg)) {
        msg = 'Gemini can\'t open this YouTube video. It only works with public videos: private, unlisted, members-only, age-restricted, region-blocked or deleted videos (and streams that are still live) are off limits. Try a public link instead.';
      }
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
          label: { type: 'STRING', description: '1 to 3 word funny caption naming the moment' },
        },
        required: ['start', 'end', 'title', 'reason', 'score'],
      },
    },
  },
  required: ['clips'],
};

function buildPrompt({ prompt, start, end, maxClips, minLen, maxLen, hasWindow, mode, budget }) {
  const where = hasWindow
    ? `You are looking at the part of the video from ${fmt(start)} to ${fmt(end)}. Timestamps you report must be ABSOLUTE positions in the full video (so they fall between ${fmt(start)} and ${fmt(end)}).`
    : 'You are looking at the whole video.';
  if (mode === 'condense') {
    const b = Math.max(10, Math.round(budget || 60));
    return [
      'You are a professional editor cutting a long video (a speech, interview, lecture, sermon or story) down to a tight condensed version that keeps its message and its best lines.',
      prompt ? `EDITOR NOTES: "${prompt}"` : '',
      where,
      `Choose the segments from this part that should stay. Together they should run about ${b} seconds (between ${Math.round(b * 0.8)} and ${Math.round(b * 1.2)}).`,
      'Rules: keep the original order. Each segment is a complete thought: start at the beginning of a sentence and end right after a sentence finishes, never mid-word. Cut filler, repetition, long pauses, stumbles, crowd noise and tangents. Keep the most powerful, quotable and essential lines, and enough setup that the condensed version still makes sense.',
      'Segments can be 4 to 60 seconds. Report timestamps in H:MM:SS format.',
      'title: a 3 to 8 word summary of what is said. reason: why it must stay. category: story. score 1-10: how essential it is.',
      'Only report what is actually said in the video.',
    ].filter(Boolean).join('\n');
  }
  const LABEL = 'label: a 1 to 3 word funny caption that names the moment, the way ranking videos label each clip (e.g. "Belly flop", "Chair betrayal", "Zero rizz", "Bro tripped"). No emojis, no hashtags, no ending punctuation.';
  if (mode === 'rank') {
    return [
      'You are editing a viral "Ranking the funniest ..." short: several quick clips counted down from least to most funny, each labelled with a 1 to 3 word caption.',
      `CLIENT REQUEST: "${prompt}"`,
      where,
      `Find up to ${maxClips} of the FUNNIEST moments that match the request.`,
      `Ranking shorts move fast: each clip runs ${minLen}-${maxLen} seconds. Start right before the setup, end right after the punchline or the reaction. Do not cut someone off mid-sentence.`,
      'Report timestamps in H:MM:SS format.',
      'score 1-10 is ONLY how funny it is to a general audience (10 = laugh-out-loud, the one everybody shares; 5 = a smirk). Spread the scores out so the clips can be ranked; avoid ties.',
      'title: a short, punchy clip title. reason: one sentence on what happens and why it is funny. category: funny, fail, reaction, rage, wholesome or other.',
      LABEL,
      'Only report moments you actually saw or heard. If nothing is funny, return an empty list.',
    ].join('\n');
  }
  return [
    'You are a professional video editor building a compilation for a client.',
    `CLIENT REQUEST: "${prompt}"`,
    where,
    `Find up to ${maxClips} moments that best match the request.`,
    `Each clip should run ${minLen}-${maxLen} seconds: start a beat before the action (so the viewer has context) and end after the payoff or reaction. Do not cut someone off mid-sentence.`,
    'Report timestamps in H:MM:SS format.',
    'Score each clip 1-10 for how well it matches the request AND how strong it is as a standalone clip.',
    'title: a short, punchy clip title (like a viral clip caption). reason: one sentence on what happens. category: one word such as highlight, lowlight, funny, hype, fail, clutch, rage, wholesome, info, other.',
    LABEL,
    'Only report moments you actually saw or heard. If nothing matches, return an empty list.',
  ].join('\n');
}

export async function analyzeWindow({ key, model, source, prompt, start, end, maxClips = 6, minLen = 8, maxLen = 45, detail = 'standard', mode = 'moments', budget }) {
  if (mode === 'condense') { minLen = 3; maxLen = 60; }
  const hasWindow = isFinite(start) && isFinite(end) && end > start;
  const part = source.kind === 'youtube'
    ? { fileData: { fileUri: source.url } }
    : { fileData: { fileUri: source.fileUri, mimeType: source.mimeType || 'video/mp4' } };
  if (hasWindow) {
    part.videoMetadata = { startOffset: `${Math.floor(start)}s`, endOffset: `${Math.ceil(end)}s` };
  }

  const body = {
    contents: [{ role: 'user', parts: [part, { text: buildPrompt({ prompt, start, end, maxClips, minLen, maxLen, hasWindow, mode, budget }) }] }],
    generationConfig: {
      temperature: mode === 'condense' ? 0.2 : 0.4,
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
      label: shortLabel(c.label || c.title),
    });
  }
  return out;
}

// 1-3 word caption for ranking videos ("Belly flop"): from the AI's label, or the title's first words
export function shortLabel(text) {
  const words = String(text || '').replace(/[#*_"“”]/g, '').split(/\s+/).filter(Boolean).slice(0, 3).map(x => x.replace(/[.!?,;:]+$/g, ''));
  while (words.length > 1 && /^(of|the|a|an|and|to|in|on|for|with|at|by|from|my|his|her|their)$/i.test(words[words.length - 1])) words.pop();
  let out = words.join(' ');
  while (out.length > 22 && words.length > 1) { words.pop(); out = words.join(' '); }
  return out.slice(0, 22);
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

// Subtitles are transcribed in short windows (in parallel) and stitched together.
// Ways of asking for timing (picked by measured sync against human-timed captions):
//   time 'rel' = seconds from the start of the window, 'abs' = the video's own clock (M:SS.s)
//   words      = a timestamp for every word; lines are then built here, in code
export const CAP_VARIANTS = {
  base: { time: 'rel', words: false, win: 20, fps: 0 },
  abs: { time: 'abs', words: false, win: 20, fps: 0 },
  words: { time: 'abs', words: true, win: 20, fps: 0 },
  short: { time: 'rel', words: false, win: 10, fps: 0 },
  absShort: { time: 'abs', words: false, win: 10, fps: 0 },
  wordsShort: { time: 'abs', words: true, win: 10, fps: 0 },
  wordsFps2: { time: 'abs', words: true, win: 20, fps: 2 },
};
export let CAP_BEST = 'absShort'; // measured: sync median 0.18 s vs 1.3-2.2 s for 'base'

// How far each window reaches past its edges, so a word cut by a window edge is heard whole by
// at least one window. Lines are then kept by the window that owns their start time.
const CAP_OVERLAP = 1.5;

export async function captionClip({ key, model, source, start, end, variant, debug = false }) {
  const opt = CAP_VARIANTS[variant] || CAP_VARIANTS[CAP_BEST];
  const dur = end - start;
  const n = Math.max(1, Math.ceil(dur / opt.win - 0.25)); // a window a little over the size stays one window
  const size = dur / n;
  const wins = Array.from({ length: n }, (_, i) => ({
    s: start + i * size, e: start + (i + 1) * size,                                  // the part this window owns
    fs: Math.max(start, start + i * size - (i ? CAP_OVERLAP : 0)),                     // what it actually listens to
    fe: Math.min(end, start + (i + 1) * size + (i < n - 1 ? CAP_OVERLAP : 0)),
  }));
  const used = new Set();
  const parts = await Promise.all(wins.map((w, i) => captionWindow({ key, model, source, start: w.fs, end: w.fe, opt, used, last: i === n - 1 })));

  // Stitch the windows word by word. Where two windows overlap, both heard the same words:
  // find the longest run of words they agree on near the seam and splice exactly there.
  // That drops a word cut off at a window's edge, never doubles a word, and keeps
  // real repeats ("really, really, really") intact.
  let acc = [];
  parts.forEach((lines, i) => {
    const words = lineWords(lines, wins[i].fs - start, i);
    if (!i) { acc = words; return; }
    const seam = wins[i].s - start, reach = CAP_OVERLAP + 1;
    const A0 = acc.findIndex(x => x.t >= seam - reach), aFrom = A0 < 0 ? acc.length : A0;
    const B = words.filter(x => x.t <= seam + reach).length;
    let best = { len: 0 };
    for (let ai = aFrom; ai < acc.length; ai++) {
      for (let bj = 0; bj < B; bj++) {
        let len = 0;
        while (ai + len < acc.length && bj + len < words.length && acc[ai + len].n && acc[ai + len].n === words[bj + len].n) len++;
        // same words at a clearly different moment = a repeated phrase, not the seam. Longer runs get more
        // slack, because one window's clock can drift a second or more while the words still line up.
        const slack = len >= 3 ? 2.5 : len === 2 ? 1.6 : 1.2;
        if (len && Math.abs(acc[ai].t - words[bj].t) > slack) continue;
        const score = len - 0.01 * Math.abs(acc[ai].t - seam); // longest run, then the one closest to the seam
        // two words in a row, or one distinctive word heard at about the same moment
        const ok = len >= 2 || (len === 1 && acc[ai].n.length >= 4 && Math.abs(acc[ai].t - words[bj].t) < 1.2);
        if (ok && (!best.len || score > best.score)) best = { ai, bj, len, score };
      }
    }
    if (best.len) acc = acc.slice(0, best.ai + best.len).concat(words.slice(best.bj + best.len));
    else {
      // no agreement: keep the earlier window up to where the next window's speech actually begins
      const cut = words.length ? Math.min(Math.max(words[0].t, seam - reach), seam + reach) : seam;
      // words the earlier window timed a touch late still count, unless the next window starts with them
      // (clocks drift, so allow up to the earlier window's own reach); a word is only dropped if the
      // next window says it too
      const head = new Set(words.slice(0, 6).map(x => x.n));
      let keep = acc.filter(x => x.t < cut || (x.t < seam + CAP_OVERLAP + 0.5 && !head.has(x.n)));
      // a tail the next window repeats with different word breaks ("working class" / "working-class"):
      // compare letters only, and drop the earlier copy
      const headStr = words.slice(0, 8).map(x => x.n).join('');
      for (let k = Math.min(6, keep.length); k >= 1; k--) {
        const tail = keep.slice(-k);
        if (tail[0].t < seam - reach) continue;
        const ts = tail.map(x => x.n).join('');
        if (ts.length >= 4 && headStr.startsWith(ts)) { keep = keep.slice(0, -k); break; }
      }
      acc = keep.concat(words.filter(x => x.t >= cut - 0.01));
    }
  });

  // back into lines: consecutive words from the same original line stay together
  const merged = [];
  acc.forEach((x, k) => {
    const prev = merged[merged.length - 1];
    if (prev && prev.key === x.key) { prev.words.push(x); return; }
    merged.push({ key: x.key, words: [x] });
  });
  const linesOut = merged.map((g, k) => {
    const first = g.words[0], last = g.words[g.words.length - 1], next = merged[k + 1]?.words[0];
    const end = last.lastOfLine ? last.lineEnd : next ? next.t : last.t + 0.4;
    return { start: first.t, end: Math.max(first.t + 0.2, end), text: g.words.map(x => x.w).join(' ') };
  });
  const out = cleanLines(linesOut, { dur });
  out.models = [...used];
  if (debug) out.raw = parts.map((lines, i) => ({ fs: wins[i].fs - start, fe: wins[i].fe - start, lines: lines.map(l => [l.start, l.end, l.text, l.pass || 0]), trace: lines.trace }));
  return out;
}

// Words of each line, with times spread evenly over the line, in clip time.
function lineWords(lines, shift, win) {
  const out = [];
  lines.forEach((l, li) => {
    const ws = l.text.split(/\s+/).filter(Boolean), a0 = l.start + shift, a1 = l.end + shift;
    ws.forEach((w, k) => out.push({ w, n: norm(w), t: a0 + (a1 - a0) * (k / ws.length), key: `${win}:${li}`, lastOfLine: k === ws.length - 1, lineEnd: a1 }));
  });
  return out;
}

const norm = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '');

async function captionWindow({ key, model, source, start, end, opt, used, last: isLast = false }) {
  let lines = await transcribe({ key, model, source, start, end, opt, used });
  const trace = [{ from: 0, raw: lines.rawText }];
  // If speech stops being covered well before the window ends, ask for the rest once.
  const last = lines[lines.length - 1];
  const D = end - start;
  // Inner windows are backed up by the next window's overlap; the clip's last window is not,
  // so there even a short unheard tail is asked for again.
  if (last && last.end < D - (isLast ? 1.2 : 3)) {
    const from = start + last.end;
    const more = await transcribe({ key, model, source, start: from, end, opt, used, continuing: true }).catch(() => []);
    trace.push({ from: last.end, raw: more.rawText });
    const seen = new Set(lines.slice(-3).map(l => norm(l.text)));
    for (const l of more) {
      if (seen.has(norm(l.text))) continue;
      lines.push({ start: l.start + last.end, end: l.end + last.end, text: l.text, pass: 1 });
    }
  }
  const res = cleanLines(lines, { dur: D }).map((l, i) => l);
  res.trace = trace;
  return res;
}

const wordSchema = (abs) => ({
  type: 'OBJECT',
  properties: {
    words: {
      type: 'ARRAY',
      items: { type: 'OBJECT', properties: { t: abs ? { type: 'STRING' } : { type: 'NUMBER' }, w: { type: 'STRING' } }, required: ['t', 'w'] },
    },
  },
  required: ['words'],
});
const lineSchemaAbs = {
  type: 'OBJECT',
  properties: { lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: { start: { type: 'STRING' }, end: { type: 'STRING' }, text: { type: 'STRING' } }, required: ['start', 'end', 'text'] } } },
  required: ['lines'],
};
const clock = sec => { sec = Math.max(0, sec); const m = Math.floor(sec / 60), s = sec - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };

// Turn a model time into seconds from the start of our window.
function relTime(v, { abs, start, s0, dur, lead }) {
  const x = toSeconds(v);
  if (!isFinite(x)) return NaN;
  if (!abs) return x - lead;
  // asked for the video's own clock; if it answered from the start of the piece instead, use that
  if (s0 > dur + 2 && x < s0 - 2) return x - lead;
  return x - start;
}

// Build subtitle lines from timed words: up to 5 words, break at punctuation and at pauses.
function wordsToLines(words, dur) {
  // keep the spoken order (never sort: a time given out of order would scramble the sentence),
  // and only let time move forward
  const W = [];
  for (const w of words) {
    if (!w.w || !isFinite(w.t) || w.t < -0.5 || w.t > dur + 0.5) continue;
    const prev = W[W.length - 1];
    W.push({ ...w, t: prev ? Math.max(w.t, prev.t + 0.04) : w.t });
  }
  const lines = []; let cur = [];
  W.forEach((w, i) => {
    const next = W[i + 1];
    cur.push(w);
    const text = cur.map(x => x.w).join(' ');
    const gap = next ? next.t - w.t : 99;
    const punct = /[.!?,;:]["')\]]?\*?$/.test(w.w);
    if (!next || cur.length >= 5 || text.replace(/\*/g, '').length >= 24 || gap > 0.75 || (punct && cur.length >= 2)) {
      const tail = Math.min(0.7, 0.28 + 0.055 * w.w.replace(/\*/g, '').length);
      lines.push({ start: cur[0].t, end: next && gap <= 1.0 ? next.t : w.t + tail, text });
      cur = [];
    }
  });
  return lines;
}

async function transcribe({ key, model, source, start, end, opt = CAP_VARIANTS.base, used, continuing = false }) {
  const dur = end - start;
  const part = source.kind === 'youtube'
    ? { fileData: { fileUri: source.url } }
    : { fileData: { fileUri: source.fileUri, mimeType: source.mimeType || 'video/mp4' } };
  const s0 = Math.max(0, Math.floor(start));
  part.videoMetadata = { startOffset: `${s0}s`, endOffset: `${Math.ceil(end)}s` };
  if (opt.fps) part.videoMetadata.fps = opt.fps;
  const lead = start - s0; // fraction of a second the video part starts before our window
  const abs = opt.time === 'abs';

  const timing = abs
    ? `Use the video's own timestamps (its clock, in M:SS.s with tenths of a second). This piece runs from ${clock(start)} to ${clock(end)}, so every time you give falls between those two.`
    : `Times are in SECONDS from the start of THIS piece, as decimal numbers between 0 and ${dur.toFixed(1)} (for example 7.5, never "0:07").`;
  const common = [
    `Transcribe EVERY word spoken in this ${dur.toFixed(1)}-second piece of video${continuing ? ' (it continues a clip that was already partly transcribed: start from the first words spoken here)' : ''}.`,
    'Keep the speaker\'s exact wording and slang. Drop only filler like "um" and "uh". Never summarize, skip or shorten what is said: when the speaker repeats a phrase or a sentence pattern ("no idea what... and no idea how..."), write every repetition. Write numbers the way they are spoken as digits (6, 18).',
    timing,
    'Keep going until the end of the piece: if someone is still talking near the end, include those words.',
  ];
  const text = opt.words
    ? [...common,
        'Return every spoken word in order, each with t = the exact moment that word starts being spoken (after a pause, the moment speech resumes). Keep punctuation attached to the word (for example "college," or "out?").',
        'Mark the single most important or emotional word of each sentence by wrapping it in *asterisks*, like *hit*.',
        'If nobody speaks at all, return an empty list.'].join('\n')
    : [...common,
        'Write them as burned-in subtitles like TikTok and YouTube Shorts captions: short lines of 1 to 5 words (at most about 26 characters).',
        'Timing must follow the voice exactly: a line starts at the instant its FIRST word begins and ends when its LAST word finishes. When the speaker pauses, leave a gap; never stretch a line to fill a pause or start it before the words are heard.',
        'In each line, wrap the single most important or emotional word in *asterisks*, e.g. "he actually *hit* that".',
        'If a moment has no speech but a key sound matters (screaming, laughing, an explosion), you may add a short tag like [screams]. If nobody speaks at all, return an empty list.'].join('\n');
  const schema = opt.words ? wordSchema(abs) : abs ? lineSchemaAbs : captionSchema;

  const { data, model: answered } = await gemini(model, {
    contents: [{ role: 'user', parts: [part, { text }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: schema, mediaResolution: 'MEDIA_RESOLUTION_LOW', maxOutputTokens: 8192 },
  }, key);
  used?.add(answered);
  const out = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  let parsed;
  try { parsed = JSON.parse(out); } catch { throw new Error('Could not read Gemini\'s subtitles as JSON'); }
  const ctx = { abs, start, s0, dur, lead };
  let lines;
  if (opt.words) {
    const words = (parsed.words || []).map(x => ({ t: relTime(x.t, ctx), w: String(x.w || '').replace(/[{}\\]/g, '').trim() }));
    lines = wordsToLines(words, dur);
  } else {
    lines = (parsed.lines || []).map(l => ({ start: relTime(l.start, ctx), end: relTime(l.end, ctx), text: l.text }));
  }
  const res = cleanLines(lines, { dur }).map(l => ({ ...l, end: Math.min(l.end, dur) }));
  res.rawText = out;
  return res;
}

// Lines over 5 words (or ~28 characters) are too long for vertical video: split them,
// sharing the line's time by word count. An *emphasis* pair is never cut in half.
function splitLong(l) {
  const words = l.text.split(' ');
  if (words.length <= 5 && l.text.length <= 28) return [l];
  // break near the middle, preferring a spot right after punctuation ("popped out, | they decided")
  const half = words.length / 2;
  let cut = Math.ceil(half), bestCost = Infinity;
  for (let c = 1; c < words.length; c++) {
    const cost = Math.abs(c - half) - (/[,.!?;:]\*?$/.test(words[c - 1]) ? 1.6 : 0) + (/^(a|an|the|to|of|and|my|his|her|at|in|on|for|by|with|i|that|their|your)$/i.test(words[c - 1]) ? 1 : 0);
    if (cost < bestCost) { bestCost = cost; cut = c; }
  }
  const open = words.slice(0, cut).join(' ').split('*').length % 2 === 0; // an unclosed * before the cut
  if (open) { const close = words.findIndex((w, i) => i >= cut && w.includes('*')); if (close >= 0 && close < words.length - 1) cut = close + 1; else return [l]; }
  const a = words.slice(0, cut).join(' '), b = words.slice(cut).join(' ');
  const end = isFinite(l.end) && l.end > l.start ? l.end : l.start + 0.4 * words.length;
  const mid = l.start + (end - l.start) * (cut / words.length);
  return [...splitLong({ start: l.start, end: mid, text: a }), ...splitLong({ start: mid, end, text: b })];
}

const nWords = t => t.split(/\s+/).filter(Boolean).length;

// Several lines stamped at (almost) the same instant: spread them by word count up to the next line
// instead of flashing them all at once.
function unpack(L) {
  for (let i = 0; i < L.length; ) {
    let j = i;
    while (j + 1 < L.length && L[j + 1].start - L[j].start < 0.2) j++;
    if (j > i) {
      const words = k => L.slice(i, k + 1).reduce((n, l) => n + nWords(l.text), 0);
      // too little room before the next line? take the following line or two in too so nobody flashes
      for (let g = 0; g < 2 && L[j + 1] && L[j + 1].start - L[i].start < 0.12 * words(j); g++) j++;
      const run = L.slice(i, j + 1), w = words(j), from = run[0].start;
      const natural = from + 0.36 * w, longest = Math.max(...run.map(l => (isFinite(l.end) ? l.end : 0)));
      const to = L[j + 1] ? Math.min(L[j + 1].start, Math.max(natural, longest)) : Math.max(natural, longest);
      const per = (to - from) / w;
      let t = from;
      run.forEach(l => { const k = nWords(l.text); l.start = t; t += per * k; l.end = t; });
    }
    i = j + 1;
  }
  return L;
}

// One or two words per line back to back reads as flicker: join them into short lines again.
function mergeTiny(L) {
  const out = [];
  for (const l of L) {
    const p = out[out.length - 1];
    const plain = x => x.replace(/\*/g, '');
    if (p && nWords(p.text) <= 2 && nWords(l.text) <= 2 && l.start - (isFinite(p.end) ? p.end : p.start) <= 0.25
        && nWords(p.text) + nWords(l.text) <= 4 && plain(p.text + ' ' + l.text).length <= 24 && !/[.!?]$/.test(plain(p.text))) {
      p.text = `${p.text} ${l.text}`; p.end = l.end; p.merged = (p.merged || 1) + 1;
    } else out.push({ ...l });
  }
  // a merged line can still be followed by a lone word: let it join if room is left
  return out;
}

export function cleanLines(lines, { dur, start = 0, lead = 0 }) {
  let L = lines
    .map(l => ({ start: Number(l.start), end: Number(l.end), text: String(l.text || '').replace(/[{}\\]/g, '').replace(/(^|\s)\*?(um+|uh+|erm)\*?[,.]?(?=\s|$)/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 600) })) // long lines are split below, never cut mid-word
    .filter(l => isFinite(l.start) && l.text);
  // answers that came back in absolute video time: shift into clip time
  if (L.length && start > dur && L.every(l => l.start >= start - 2)) L.forEach(l => { l.start -= start; l.end -= start; });
  L.forEach(l => { l.start -= lead; l.end -= lead; });
  // keep the spoken order (sorting by time would scramble a sentence when one time is off);
  // a start that goes backwards is moved forward instead
  L.forEach((l, i) => { if (i && l.start < L[i - 1].start) l.start = L[i - 1].start + 0.05; });
  L = unpack(L);
  L = mergeTiny(L);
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
      label: ['Instant regret', 'Zero chill', 'Bro tripped', 'Chair betrayal', 'Pure panic', 'Not the face', 'Caught lacking', 'Plot twist'][Math.floor(rand() * 8)],
      demo: true,
    });
  }
  return out;
}

// ================= pictures: where a pop-up image would land a joke or a point =================
const videoPart = (source, start, end, fps) => {
  const part = source.kind === 'youtube'
    ? { fileData: { fileUri: source.url } }
    : { fileData: { fileUri: source.fileUri, mimeType: source.mimeType || 'video/mp4' } };
  if (isFinite(start) && isFinite(end) && end > start) {
    part.videoMetadata = { startOffset: `${Math.max(0, Math.floor(start))}s`, endOffset: `${Math.ceil(end)}s` };
    if (fps) part.videoMetadata.fps = fps;
  }
  return part;
};
const answerText = data => (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');

const cueSchema = {
  type: 'OBJECT',
  properties: {
    cues: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          at: { type: 'NUMBER', description: 'seconds from the start of the clip' },
          dur: { type: 'NUMBER' },
          idea: { type: 'STRING' },
          prompt: { type: 'STRING' },
        },
        required: ['at', 'dur', 'idea', 'prompt'],
      },
    },
  },
  required: ['cues'],
};

export async function cueClip({ key, model, source, start, end, max = 3, style = '' }) {
  const dur = end - start;
  const lead = start - Math.max(0, Math.floor(start));
  const text = [
    `This clip runs ${dur.toFixed(1)} seconds. Like a meme editor or video essayist, find up to ${max} moments where a picture popping up on screen would make a joke land harder or a point clearer.`,
    'Pick only moments that truly benefit (a punchline, a comparison, a named thing, an exaggeration). Fewer is better than weak picks.',
    `For each: at = seconds from the start of the clip (0 to ${dur.toFixed(1)}) when the picture should appear, right on the punchline or key word; dur = 1.5 to 3 seconds; idea = what the picture shows, in at most 12 words; prompt = a detailed prompt to generate that picture.`,
    'Image prompt rules: one clear subject, bold and readable on a phone, simple background, no words or letters in the image, no logos. Never ask for a real person\'s likeness: if a person is needed, describe a generic cartoon character instead.',
    style ? `Visual style for every prompt: ${style}.` : '',
  ].filter(Boolean).join('\n');
  const { data } = await gemini(model, {
    contents: [{ role: 'user', parts: [videoPart(source, start, end), { text }] }],
    generationConfig: { temperature: 0.5, responseMimeType: 'application/json', responseSchema: cueSchema, mediaResolution: 'MEDIA_RESOLUTION_LOW' },
  }, key);
  let cues;
  try { cues = JSON.parse(answerText(data)).cues || []; } catch { throw new Error('Could not read Gemini\'s picture ideas'); }
  return cues
    .map(c => ({ at: Number(c.at) - lead, dur: Number(c.dur), idea: String(c.idea || '').slice(0, 120), prompt: String(c.prompt || c.idea || '').slice(0, 1200) }))
    .filter(c => isFinite(c.at) && c.idea)
    .map(c => {
      const at = Math.max(0, Math.min(dur - 1, c.at > dur && c.at >= start ? c.at - start : c.at));
      const d = Math.min(Math.max(1.2, Math.min(4, isFinite(c.dur) ? c.dur : 2)), Math.max(0.8, dur - at));
      return { ...c, at: Math.round(at * 10) / 10, dur: Math.round(d * 10) / 10 };
    })
    .sort((a, b) => a.at - b.at)
    .slice(0, max);
}

// ================= image generation (Nano Banana family) =================
const IMAGE_MODELS = (env('GEMINI_IMAGE_MODEL') ? [env('GEMINI_IMAGE_MODEL')] : [])
  .concat(['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-image', 'gemini-2.5-flash-image']);

export async function generateImage({ key, prompt, aspect = '1:1' }) {
  const full = `${prompt}\n\nMake it a bold, clean picture that reads instantly on a phone screen: one centered subject, simple background, strong contrast. No text, letters, captions or logos anywhere in the image.`;
  const configs = [
    { responseModalities: ['IMAGE'], responseFormat: { image: { aspectRatio: aspect, imageSize: '1K' } } },
    { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: aspect } },
    { responseModalities: ['TEXT', 'IMAGE'] },
  ];
  let last, quota = false;
  for (const m of [...new Set(IMAGE_MODELS)]) {
    for (const generationConfig of configs) {
      const r = await fetch(`${API}/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: full }] }], generationConfig }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        const img = (data.candidates?.[0]?.content?.parts || []).map(p => p.inlineData || p.inline_data).find(Boolean);
        if (img?.data) return { mime: img.mimeType || img.mime_type || 'image/png', data: img.data, model: m };
        last = new Error(data.promptFeedback?.blockReason ? `Image blocked by Gemini (${data.promptFeedback.blockReason}). Try a different idea.` : 'Gemini returned no image for that idea. Try rewording it.');
        break; // the model answered without an image: try the next model
      }
      const msg = data?.error?.message || `HTTP ${r.status}`;
      last = Object.assign(new Error(msg), { status: r.status });
      if (r.status === 404) break;                                   // model not offered: next model
      if (r.status === 400 && /field|unknown|invalid|not supported|modalit/i.test(msg)) continue; // try the next config shape
      if (r.status === 403 || /billing|quota|plan|permission|free tier/i.test(msg)) {     // checked before "busy": a 429 can mean no image quota at all
        quota = true; break;
      }
      if (transient(r.status, msg)) break;                            // busy: next model
      throw last;
    }
  }
  if (quota) throw Object.assign(new Error('AI pictures need billing turned on for your Gemini key (image models aren\'t in the free tier). Upload your own pictures, or turn on billing at aistudio.google.com.'), { status: 402 });
  throw last || new Error('Image generation failed');
}

// ================= streamer layout: find the facecam =================
const layoutSchema = {
  type: 'OBJECT',
  properties: {
    found: { type: 'BOOLEAN' },
    face: { type: 'ARRAY', items: { type: 'NUMBER' }, description: '[ymin, xmin, ymax, xmax], 0-1000' },
    game: { type: 'ARRAY', items: { type: 'NUMBER' }, description: '[ymin, xmin, ymax, xmax], 0-1000' },
  },
  required: ['found'],
};

const toBox = a => {
  if (!Array.isArray(a) || a.length !== 4 || a.some(v => !isFinite(Number(v)))) return null;
  let [y0, x0, y1, x1] = a.map(Number);
  const k = Math.max(y0, x0, y1, x1) <= 1.001 ? 1 : 1000;
  [y0, x0, y1, x1] = [y0 / k, x0 / k, y1 / k, x1 / k].map(v => Math.max(0, Math.min(1, v)));
  if (y1 - y0 < 0.04 || x1 - x0 < 0.04) return null;
  return { x: +x0.toFixed(4), y: +y0.toFixed(4), w: +(x1 - x0).toFixed(4), h: +(y1 - y0).toFixed(4) };
};

export async function detectLayout({ key, model, source, start = 0, end = 12 }) {
  const text = [
    'This is a gaming or streaming video. Find the streamer\'s webcam (facecam): the rectangle showing a real person\'s face or upper body, usually laid over a corner of the game.',
    'Return face as its bounding box [ymin, xmin, ymax, xmax] in 0-1000 coordinates of the full video frame. Cover the whole webcam rectangle including any frame or border around it.',
    'Also return game: the box of the main gameplay area, usually the whole frame [0, 0, 1000, 1000].',
    'If there is no separate webcam overlay (for example the whole video is the camera, or there is no person), set found to false.',
  ].join('\n');
  const { data } = await gemini(model, {
    contents: [{ role: 'user', parts: [videoPart(source, start, end, 0.5), { text }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: layoutSchema, mediaResolution: 'MEDIA_RESOLUTION_MEDIUM' },
  }, key);
  let r;
  try { r = JSON.parse(answerText(data)); } catch { throw new Error('Could not read Gemini\'s layout answer'); }
  const face = r.found ? toBox(r.face) : null;
  return { found: !!face, face, game: toBox(r.game) || { x: 0, y: 0, w: 1, h: 1 } };
}

// ---------- smart reframing: where the action is, second by second, for a vertical crop ----------
const reframeSchema = {
  type: 'OBJECT',
  properties: {
    wide: { type: 'BOOLEAN', description: 'true if the important action is too spread out to fit a narrow vertical window' },
    points: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          time: { type: 'STRING', description: 'M:SS.s on the video clock' },
          x: { type: 'NUMBER', description: 'horizontal centre of the focus, 0 (left edge) to 1000 (right edge)' },
          y: { type: 'NUMBER', description: 'vertical centre of the focus, 0 (top) to 1000 (bottom)' },
        },
        required: ['time', 'x'],
      },
    },
  },
  required: ['points'],
};

export async function reframeClip({ key, model, source, start, end }) {
  const dur = end - start;
  const text = [
    `This clip (${clock(start)} to ${clock(end)} on the video clock) will be cropped to a narrow vertical 9:16 phone video.`,
    'Track where the viewer should be looking: the person talking or reacting, the player with the ball, the thing that falls, breaks or gets hit, the punchline.',
    `Give exactly ${Math.min(40, Math.ceil(dur) + 1)} points, one per second from ${clock(start)} to ${clock(end)}, then stop: time (M:SS.s on the video clock), x = horizontal centre of that focus (0 = left edge, 1000 = right edge), y = vertical centre (0 = top, 1000 = bottom).`,
    'Follow the action smoothly: move the point only when the focus really moves. When two people interact, centre between them if they are close, otherwise on whoever is talking or acting.',
    'Set wide to true only if the key action is so spread out that a narrow vertical slice would miss it (for example a long-range pass, or two people at opposite edges of the frame).',
  ].join('\n');
  const n = Math.min(40, Math.ceil(dur) + 1);
  const schema = JSON.parse(JSON.stringify(reframeSchema));
  schema.properties.points.maxItems = n + 2;
  // following the action is a simple job: the fast model answers in seconds (the big ones can take minutes on video)
  const { data } = await gemini(model || 'gemini-3.5-flash-lite', {
    contents: [{ role: 'user', parts: [videoPart(source, start, end), { text }] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: schema, mediaResolution: 'MEDIA_RESOLUTION_LOW', maxOutputTokens: 120 + n * 60 },
  }, key, { timeoutMs: 45000, deadlineMs: 100000 });
  let r;
  const raw = answerText(data);
  try { r = JSON.parse(raw); } catch { // answer cut off at the length cap: keep the points that did arrive
    const got = [...raw.matchAll(/\{[^{}]*"time"\s*:\s*"([^"]+)"[^{}]*"x"\s*:\s*([\d.]+)(?:[^{}]*"y"\s*:\s*([\d.]+))?[^{}]*\}/g)].map(m => ({ time: m[1], x: +m[2], y: m[3] ? +m[3] : 500 }));
    if (!got.length) throw new Error('Could not read Gemini\'s framing answer');
    r = { wide: /"wide"\s*:\s*true/.test(raw), points: got };
  }
  const pts = [];
  for (const p of r.points || []) {
    let t = toSeconds(p.time);
    if (!isFinite(t)) continue;
    t = t >= start - 2 ? t - start : t;           // video clock, or (sometimes) seconds into the clip
    const x = Number(p.x), y = Number(p.y);
    if (!isFinite(x) || t < -1 || t > dur + 1) continue;
    pts.push({ t: Math.max(0, Math.min(dur, t)), x: Math.max(0, Math.min(1, x / 1000)), y: isFinite(y) ? Math.max(0, Math.min(1, y / 1000)) : 0.5 });
  }
  pts.sort((a, b) => a.t - b.t);
  return { wide: !!r.wide, points: pts };
}

export function demoReframe({ start, end }) {
  const dur = end - start;
  return { demo: true, wide: false, points: [{ t: 0, x: 0.42, y: 0.5 }, { t: dur / 2, x: 0.5, y: 0.5 }, { t: dur, x: 0.6, y: 0.5 }] };
}

// ================= demo versions (no API key) =================
export function demoCues({ start, end, max = 3 }) {
  const dur = end - start, ideas = ['A cartoon jaw hitting the floor', 'A tiny violin playing sadly', 'A rocket blasting off into space'];
  return Array.from({ length: Math.min(max, Math.max(1, Math.floor(dur / 8))) }, (_, i) => ({
    at: Math.round(((i + 0.6) * dur / (max + 0.4)) * 10) / 10, dur: 2, idea: `${ideas[i % 3]} (demo)`, prompt: ideas[i % 3],
  }));
}

export function demoImage({ prompt }) {
  const words = String(prompt).replace(/[<>&"']/g, '').split(/\s+/).slice(0, 9);
  const lines = [words.slice(0, 3), words.slice(3, 6), words.slice(6, 9)].filter(l => l.length).map(l => l.join(' '));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800"><rect width="800" height="800" rx="48" fill="#ffe14d"/><circle cx="400" cy="300" r="150" fill="#ff5a4e"/><text x="400" y="330" font-family="Arial Black,Arial" font-size="110" text-anchor="middle" fill="#fff">!</text>${lines.map((l, i) => `<text x="400" y="${560 + i * 64}" font-family="Arial" font-weight="700" font-size="52" text-anchor="middle" fill="#1a1a1a">${l}</text>`).join('')}<text x="400" y="760" font-family="Arial" font-size="30" text-anchor="middle" fill="#6a5a00">demo picture</text></svg>`;
  return { mime: 'image/svg+xml', data: Buffer.from(svg).toString('base64'), demo: true };
}

export function demoLayout() {
  return { found: true, face: { x: 0.02, y: 0.62, w: 0.26, h: 0.34 }, game: { x: 0, y: 0, w: 1, h: 1 }, demo: true };
}

export function demoCondense({ start = 0, end = 600, budget = 60 }) {
  const span = Math.max(30, end - start), n = Math.max(2, Math.min(12, Math.round(budget / 15))), len = budget / n;
  return Array.from({ length: n }, (_, i) => {
    const s = start + (i + 0.15) * (span / n);
    return { start: Math.round(s), end: Math.round(s + len), title: `Key point ${i + 1} (demo)`, reason: 'Demo mode sample. Add a Gemini API key for the real condensed cut.', category: 'story', score: 6 + (i % 4), demo: true };
  });
}
