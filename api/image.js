// POST /api/image  { prompt, aspect } -> { mime, data (base64), demo }
import { checkAccess, demoImage, generateImage, resolveKey } from './_gemini.js';

const ASPECTS = ['1:1', '4:3', '3:4', '16:9', '9:16'];

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!checkAccess(req, res)) return;
  const b = req.body || {};
  const prompt = String(b.prompt || '').trim().slice(0, 1200);
  if (!prompt) return res.status(400).json({ error: 'Describe the picture first.' });
  const aspect = ASPECTS.includes(b.aspect) ? b.aspect : '1:1';
  const { key, demo } = resolveKey(req);
  try {
    if (demo) return res.status(200).json(demoImage({ prompt }));
    const img = await generateImage({ key, prompt, aspect });
    return res.status(200).json({ demo: false, mime: img.mime, data: img.data });
  } catch (e) {
    return res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message || 'Image generation failed' });
  }
}
