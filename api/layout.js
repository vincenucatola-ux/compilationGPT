// POST /api/layout  { source, start, end, model } -> { found, face: {x,y,w,h}, game: {x,y,w,h}, demo }
// Boxes are fractions (0-1) of the video frame.
import { checkAccess, demoLayout, detectLayout, resolveKey, toSeconds } from './_gemini.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAccess(req, res)) return;
  const b = req.body || {};
  if (!b.source || !b.source.kind) return res.status(400).json({ error: 'Missing video source.' });
  if (b.source.kind === 'youtube' && !/^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(b.source.url || '')) return res.status(400).json({ error: 'That doesn\'t look like a YouTube link.' });
  let start = toSeconds(b.start); if (!isFinite(start) || start < 0) start = 0;
  let end = toSeconds(b.end); if (!isFinite(end) || end <= start) end = start + 12;
  end = Math.min(end, start + 20);
  const model = typeof b.model === 'string' && /^[\w.\-]+$/.test(b.model) ? b.model : undefined;
  const { key, demo } = resolveKey(req);
  try {
    if (demo) return res.status(200).json(demoLayout());
    return res.status(200).json({ demo: false, ...(await detectLayout({ key, model, source: b.source, start, end })) });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message || 'Facecam detection failed' });
  }
}
