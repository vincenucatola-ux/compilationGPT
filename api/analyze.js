// POST /api/analyze
// body: { source: {kind:'youtube', url} | {kind:'file', fileUri, mimeType},
//         prompt, start, end, maxClips, minLen, maxLen, detail, model }
// returns: { clips: [...], demo: boolean }
import { analyzeWindow, checkAccess, demoCondense, demoWindow, resolveKey, toSeconds } from './_gemini.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAccess(req, res)) return;
  const b = req.body || {};
  const prompt = String(b.prompt || '').trim();
  if (!prompt && b.mode !== 'condense') return res.status(400).json({ error: 'Tell me what to look for.' });
  if (!b.source || !b.source.kind) return res.status(400).json({ error: 'Missing video source.' });
  if (b.source.kind === 'youtube' && !/^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(b.source.url || '')) {
    return res.status(400).json({ error: 'That doesn\'t look like a YouTube link.' });
  }
  if (b.source.kind === 'file' && !b.source.fileUri) return res.status(400).json({ error: 'File has not finished uploading.' });

  const args = {
    source: b.source,
    prompt: prompt.slice(0, 1000),
    start: toSeconds(b.start),
    end: toSeconds(b.end),
    maxClips: Math.max(1, Math.min(20, Number(b.maxClips) || 6)),
    minLen: Math.max(2, Math.min(120, Number(b.minLen) || 8)),
    maxLen: Math.max(4, Math.min(300, Number(b.maxLen) || 45)),
    detail: b.detail === 'high' ? 'high' : 'standard',
    model: typeof b.model === 'string' && /^[\w.\-]+$/.test(b.model) ? b.model : undefined,
    mode: b.mode === 'condense' ? 'condense' : b.mode === 'rank' ? 'rank' : 'moments',
    budget: Math.max(10, Math.min(3600, Number(b.budget) || 60)),
  };

  const { key, demo } = resolveKey(req);
  try {
    if (demo) {
      return res.status(200).json({ demo: true, clips: args.mode === 'condense' ? demoCondense(args) : demoWindow({ ...args, seed: b.source.url || b.source.fileUri }) });
    }
    const clips = await analyzeWindow({ key, ...args });
    return res.status(200).json({ demo: false, clips });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message || 'Analysis failed' });
  }
}
