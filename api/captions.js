// POST /api/captions
// body: { source, start, end, title, model }  ->  { lines: [{start, end, text}], demo }
// Times in the answer are seconds from the start of the clip. *word* marks the emphasised word.
import { CAP_VARIANTS, captionClip, checkAccess, demoCaptions, resolveKey, toSeconds } from './_gemini.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAccess(req, res)) return;
  const b = req.body || {};
  const start = toSeconds(b.start), end = toSeconds(b.end);
  if (!b.source || !b.source.kind) return res.status(400).json({ error: 'Missing video source.' });
  if (!isFinite(start) || !isFinite(end) || end <= start) return res.status(400).json({ error: 'Clip needs a start and an end.' });
  if (end - start > 600) return res.status(400).json({ error: 'Subtitles work on clips up to 10 minutes.' });
  if (b.source.kind === 'youtube' && !/^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(b.source.url || '')) {
    return res.status(400).json({ error: 'That doesn\'t look like a YouTube link.' });
  }
  const model = typeof b.model === 'string' && /^[\w.\-]+$/.test(b.model) ? b.model : undefined;
  const { key, demo } = resolveKey(req);
  try {
    if (demo) return res.status(200).json({ demo: true, lines: demoCaptions({ start, end, title: String(b.title || '') }) });
    const variant = typeof b.variant === 'string' && CAP_VARIANTS[b.variant] ? b.variant : undefined; // test switch for the sync stress test
    const debug = b.debug === true;
    const lines = await captionClip({ key, model, source: b.source, start, end, variant, debug });
    return res.status(200).json({ demo: false, lines, models: lines.models || [], ...(debug ? { raw: lines.raw } : {}) });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message || 'Subtitles failed' });
  }
}
