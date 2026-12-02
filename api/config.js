// GET /api/config: tells the UI what this deployment can do.
import { DEFAULT_MODEL } from './_gemini.js';

export default function handler(req, res) {
  res.status(200).json({
    serverKey: !!process.env.GEMINI_API_KEY,
    demoMode: process.env.DEMO_MODE === '1',
    locked: !!process.env.APP_PASSWORD,
    model: DEFAULT_MODEL,
    // File uploads stream through the local server (server.js). Vercel functions cap request bodies at ~4.5 MB.
    uploads: process.env.LOCAL_SERVER === '1',
  });
}
