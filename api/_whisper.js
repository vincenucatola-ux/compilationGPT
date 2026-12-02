// Whisper words -> short TikTok-style subtitle lines (same shape Gemini's subtitles use).
import { cleanLines } from './_gemini.js';

const STOP = new Set('the a an and or but so to of in on at for by with from that this these those it its is was were are be been am i me my we our you your he him his she her they them their what when where who how not no yes just like really very then than there here have has had do did does can could would should will gonna wanna got get all some any one out up down about into over off'.split(' '));

// words: [{ w, s, e }] with seconds from the clip start
export function wordsToCaptionLines(words, dur) {
  // Whisper sometimes splits a word ("drop" + "-in", "can" + "'t"): glue those pieces back on
  const W = [];
  for (const x of words) {
    const w = String(x.w || '').trim();
    if (!w || !isFinite(x.s)) continue;
    const item = { w, s: +x.s, e: isFinite(x.e) ? +x.e : +x.s + 0.3 };
    const prev = W[W.length - 1];
    if (prev && /^(-|'|’)\p{L}/u.test(w) && item.s - prev.e < 0.15) { prev.w += w; prev.e = item.e; } else W.push(item);
  }
  // 1) phrases: break at pauses and at sentence or clause ends
  const phrases = [];
  let cur = [];
  W.forEach(x => {
    const prev = cur[cur.length - 1];
    if (prev && (x.s - prev.e > 0.35 || /[.!?]["')\]]?$/.test(prev.w) || (/[,;:]$/.test(prev.w) && cur.length >= 3))) { phrases.push(cur); cur = []; }
    cur.push(x);
  });
  if (cur.length) phrases.push(cur);
  // 2) long phrases: split into evenly sized lines (no stranded single word at the end)
  const lines = phrases.flatMap(ws => {
    const chars = ws.map(y => y.w).join(' ').length;
    const k = Math.max(1, Math.ceil(ws.length / 5), Math.ceil(chars / 26));
    const out = [];
    let i = 0;
    for (let n = 0; n < k; n++) {
      const take = Math.round((ws.length - i) / (k - n));
      out.push(ws.slice(i, i + take)); i += take;
    }
    return out.filter(x => x.length);
  });
  const out = lines.map((ws, k) => {
    const next = lines[k + 1];
    let text = ws.map(y => y.w).join(' ');
    if (ws.length >= 3) { // highlight the strongest word: the longest one that isn't filler
      let best = -1, len = 3;
      ws.forEach((y, j) => { const n = y.w.replace(/[^\p{L}\p{N}'-]/gu, ''); if (!STOP.has(n.toLowerCase()) && n.length > len) { best = j; len = n.length; } });
      if (best >= 0) text = ws.map((y, j) => j === best ? y.w.replace(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u, '$1*$2*$3') : y.w).join(' ');
    }
    const end = Math.min(ws[ws.length - 1].e + 0.25, next ? next[0].s : Infinity);
    return { start: ws[0].s, end, text };
  });
  return cleanLines(out, { dur });
}
