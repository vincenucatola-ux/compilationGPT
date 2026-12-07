// POST /api/reframe  { source, start, end, model } -> { wide, points: [{ t, x, y }], demo }
// Where to point a vertical crop over time: t is seconds into the clip, x/y are 0-1 of the frame.
import { checkAccess, demoReframe, reframeClip, resolveKey, toSeconds } from './_gemini.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAccess(req, res)) return;
  const b = req.body || {};
  if (!b.source || !b.source.kind) return res.status(400).json({ error: 'Missing video source.' });
  if (b.source.kind === 'youtube' && !/^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(b.source.url || '')) return res.status(400).json({ error: 'That doesn\'t look like a YouTube link.' });
  if (b.source.kind === 'file' && !b.source.fileUri) return res.status(400).json({ error: 'This video never reached Gemini.' });
  const start = toSeconds(b.start), end = toSeconds(b.end);
  if (!isFinite(start) || !isFinite(end) || end <= start) return res.status(400).json({ error: 'Clip needs a start and an end.' });
  if (end - start > 180) return res.status(400).json({ error: 'Auto-framing works on clips up to 3 minutes.' });
  const model = typeof b.model === 'string' && /^[\w.\-]+$/.test(b.model) ? b.model : undefined;
  const { key, demo } = resolveKey(req);
  try {
    if (demo) return res.status(200).json(demoReframe({ start, end }));
    return res.status(200).json({ demo: false, ...(await reframeClip({ key, model, source: b.source, start, end })) });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message || 'Auto-framing failed' });
  }
}
