// GET /api/config: tells the UI what this deployment can do.
import { DEFAULT_MODEL, env } from './_gemini.js';

export default function handler(req, res) {
  res.status(200).json({
    serverKey: !!env('GEMINI_API_KEY'),
    demoMode: process.env.DEMO_MODE === '1',
    locked: !!env('APP_PASSWORD'),
    model: DEFAULT_MODEL,
    // File uploads stream through the local server (server.js). Vercel functions cap request bodies at ~4.5 MB.
    uploads: process.env.LOCAL_SERVER === '1',
    // local extras (server.js checks what's installed): free Whisper subtitles, links from TikTok / Twitch / Instagram
    whisper: process.env.LOCAL_SERVER === '1' && !!process.env.HAS_WHISPER,
    links: process.env.LOCAL_SERVER === '1' && !!process.env.HAS_YTDLP,
    render: process.env.LOCAL_SERVER === '1' && !!process.env.HAS_FFMPEG,
    live: process.env.LOCAL_SERVER === '1' && !!process.env.HAS_FFMPEG && !!process.env.HAS_YTDLP,
    // websites allowed to hand clips over to this local app for downloading
    handoffOrigins: process.env.LOCAL_SERVER === '1'
      ? ['https://compilation-gpt.vercel.app', ...String(process.env.HANDOFF_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean)]
      : [],
  });
}
