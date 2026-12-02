// POST /api/cues  { source, start, end, max, style, model } -> { cues: [{at, dur, idea, prompt}], demo }
// Times are seconds from the start of the clip.
import { checkAccess, cueClip, demoCues, resolveKey, toSeconds } from './_gemini.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAccess(req, res)) return;
  const b = req.body || {};
  const start = toSeconds(b.start), end = toSeconds(b.end);
  if (!b.source || !b.source.kind) return res.status(400).json({ error: 'Missing video source.' });
  if (!isFinite(start) || !isFinite(end) || end <= start || end - start > 600) return res.status(400).json({ error: 'Clip needs a start and an end (up to 10 minutes).' });
  if (b.source.kind === 'youtube' && !/^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(b.source.url || '')) return res.status(400).json({ error: 'That doesn\'t look like a YouTube link.' });
  const max = Math.max(1, Math.min(6, Number(b.max) || 3));
  const model = typeof b.model === 'string' && /^[\w.\-]+$/.test(b.model) ? b.model : undefined;
  const { key, demo } = resolveKey(req);
  try {
    if (demo) return res.status(200).json({ demo: true, cues: demoCues({ start, end, max }) });
    return res.status(200).json({ demo: false, cues: await cueClip({ key, model, source: b.source, start, end, max, style: String(b.style || '').slice(0, 200) }) });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message || 'Picture ideas failed' });
  }
}
