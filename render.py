#!/usr/bin/env python3
"""
CompilationGPT renderer: turns clips.json (exported from the app) into finished videos.

  python3 render.py clips.json --map S1="my_vod.mp4"

Outputs (in ./out by default):
  compilation.mp4          every clip back to back
  shorts/01_title.mp4 ...  each clip on its own (when --separate is on)

Needs ffmpeg + ffprobe on your PATH. Python 3.8+, no packages.
It only cuts files you already have on disk; it never downloads anything.
"""
import argparse, base64, json, os, random, re, shutil, subprocess, sys, tempfile

SIZES = {"16:9": (1920, 1080), "9:16": (1080, 1920), "1:1": (1080, 1080)}
FONT_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "C:/Windows/Fonts/segoeuib.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
]


FONTS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public", "fonts")

# Subtitle looks. Keep in sync with SUB_STYLES in public/app.js and .cs-* in style.css.
# size is in pixels for a 1080-wide vertical frame; colours are RGB hex.
STYLES = {
    "gaming": dict(font="Luckiest Guy", size=96, fill="FFFFFF", em="FFE14D", outline="000000", ow=7, shadow=3, upper=True, italic=0, box=False, pop=True, spacing=1),
    "sports": dict(font="Anton", size=124, fill="FFFFFF", em="FFD400", outline="000000", ow=6, shadow=0, upper=True, italic=1, box=False, pop=True, spacing=1),
    "doc": dict(font="DM Serif Display", size=88, fill="FFFFFF", em="F2C46D", outline="000000", ow=16, shadow=0, upper=False, italic=0, box=True, pop=False, spacing=0),
    "horror": dict(font="Creepster", size=108, fill="ECE6D6", em="E01B24", outline="000000", ow=4, shadow=6, upper=False, italic=0, box=False, pop=False, spacing=2),
    "irl": dict(font="Archivo Black", size=88, fill="FFFFFF", em="3CFF8F", outline="000000", ow=7, shadow=2, upper=False, italic=0, box=False, pop=True, spacing=0),
}
SUB_SIZE = {"s": 0.8, "m": 1.0, "l": 1.25}


def ass_color(rgb, alpha=0):
    rgb = rgb.lstrip("#")
    return f"&H{alpha:02X}{rgb[4:6]}{rgb[2:4]}{rgb[0:2]}".upper()


def ass_time(t):
    t = max(0.0, t)
    h, rem = divmod(t, 3600)
    m, s = divmod(rem, 60)
    return f"{int(h)}:{int(m):02d}:{s:05.2f}"


def write_ass(path, lines, W, H, aspect, style_key, position, size_key, seam_y=None):
    st = STYLES.get(style_key, STYLES["gaming"])
    portrait = H > W
    scale = (W / 1080 if portrait else H / 1080) * SUB_SIZE.get(size_key, 1.0)
    size = round(st["size"] * scale)
    if position == "center" or seam_y is not None:
        align, mv = 5, 0
    elif position == "bottom":
        align, mv = 2, round(H * (0.10 if portrait else 0.05))
    else:  # lower third (clears TikTok/Shorts buttons and captions on vertical)
        align, mv = 2, round(H * (0.27 if portrait else 0.11))
    border_style = 3 if st["box"] else 1
    outline_col = ass_color("141414") if st["box"] else ass_color(st["outline"])
    back_col = ass_color("000000", 0x80)
    fill = ass_color(st["fill"])
    em = ass_color(st["em"])
    head = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,{st['font']},{size},{fill},{fill},{outline_col},{back_col},0,{st['italic']},0,0,100,100,{st['spacing']},0,{border_style},{round(st['ow'] * scale)},{round(st['shadow'] * scale)},{align},{round(W * (0.11 if portrait else 0.07))},{round(W * (0.11 if portrait else 0.07))},{mv},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    anim = r"{\fad(40,0)\fscx80\fscy80\t(0,120,\fscx100\fscy100)}" if st["pop"] else r"{\fad(120,80)}"
    if seam_y is not None:   # split screen: centred on the line between the two videos
        anim = "{\\an5\\pos(" + f"{W // 2},{int(seam_y)}" + ")}" + anim
    out = []
    for l in lines:
        text = re.sub(r"[{}\\]", "", str(l.get("text", ""))).strip()
        if not text:
            continue
        if st["upper"]:
            text = text.upper()
        text = re.sub(r"\*([^*]+)\*", lambda m: "{\\c" + em + "&}" + m.group(1) + "{\\c" + fill + "&}", text).replace("*", "")
        out.append(f"Dialogue: 0,{ass_time(float(l['start']))},{ass_time(float(l['end']))},Main,,0,0,0,,{anim}{text}")
    with open(path, "w", encoding="utf-8") as f:
        f.write(head + "\n".join(out) + "\n")
    return len(out)


# ---------------- subtitle sync: snap lines onto the actual voice ----------------
FRAME = 0.02  # 20 ms loudness frames


MEDIA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "media")


YT_FORMAT = "bv*[height<=1080][vcodec^=avc1][protocol=https]+ba[ext=m4a][protocol=https]/bv*[height<=1080][protocol=https]+ba[protocol=https]/b[height<=1080][protocol=https]/b[height<=1080]"


def stream_source(s):
    """Direct stream addresses for a linked video, so each clip fetches only its own seconds
    instead of downloading the whole video. Returns {"v", "a", "headers"} or None."""
    try:
        import yt_dlp
    except ImportError:
        return None
    opts = {"format": YT_FORMAT, "quiet": True, "no_warnings": True, "noplaylist": True}
    if os.environ.get("YTDLP_COOKIES_BROWSER"):
        opts["cookiesfrombrowser"] = (os.environ["YTDLP_COOKIES_BROWSER"],)
    try:
        with yt_dlp.YoutubeDL(opts) as y:
            info = y.extract_info(s["url"], download=False)
    except Exception as e:  # noqa: BLE001
        print(f"  (couldn't stream {s['id']}: {str(e)[:160]}; downloading it instead)", flush=True)
        return None
    fmts = info.get("requested_formats") or [info]
    v = next((f for f in fmts if f.get("vcodec") not in (None, "none")), None)
    a = next((f for f in fmts if f.get("acodec") not in (None, "none") and f is not v), None)
    if not v or not v.get("url") or str(v.get("protocol", "https")).startswith(("m3u8", "http_dash_segments")):
        return None
    hdr = {**(info.get("http_headers") or {}), **(v.get("http_headers") or {})}
    return {"v": v["url"], "a": a["url"] if a else None, "headers": "".join(f"{k}: {val}\r\n" for k, val in hdr.items()),
            "dur": float(info.get("duration") or 0)}


def fetch_piece(st, start, dur, out):
    """Pull [start, start+dur] of a streamed source into a small local file (exact cut)."""
    net = ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]
    if st["headers"]:
        net += ["-headers", st["headers"]]
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *net, "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", st["v"]]
    if st["a"]:
        cmd += [*net, "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", st["a"], "-map", "0:v:0", "-map", "1:a:0"]
    else:
        cmd += ["-map", "0:v:0", "-map", "0:a:0?"]
    cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "14", "-c:a", "aac", "-b:a", "192k", out]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    return r.returncode == 0 and os.path.isfile(out) and os.path.getsize(out) > 1000


def _src_tag(s):
    return re.sub(r"[^\w-]+", "_", s.get("url", ""))[-60:]


def cached_source(s):
    if not os.path.isdir(MEDIA_DIR):
        return None
    tag = _src_tag(s)
    for f in os.listdir(MEDIA_DIR):
        if f.startswith("src-" + tag + ".") and f.endswith((".mp4", ".mkv", ".webm")) and ".part" not in f and not re.search(r"\.f\d+\.", f):
            return os.path.join(MEDIA_DIR, f)
    return None


def download_source(s):
    """Download a linked source (any yt-dlp site) into ./media once and reuse it on later renders."""
    try:
        import yt_dlp
    except ImportError:
        return None
    os.makedirs(MEDIA_DIR, exist_ok=True)
    tag = _src_tag(s)
    done = cached_source(s)
    if done:
        return done
    print(f'  Downloading {s["id"]} "{s.get("title", "")[:50]}" ...', flush=True)
    opts = {"format": YT_FORMAT,
            "merge_output_format": "mp4", "outtmpl": os.path.join(MEDIA_DIR, "src-" + tag + ".%(ext)s"),
            "quiet": True, "no_warnings": True, "noplaylist": True}
    if os.environ.get("YTDLP_COOKIES_BROWSER"):
        opts["cookiesfrombrowser"] = (os.environ["YTDLP_COOKIES_BROWSER"],)
    try:
        with yt_dlp.YoutubeDL(opts) as y:
            y.download([s["url"]])
    except Exception as e:  # noqa: BLE001
        print(f"  (couldn't download it: {str(e)[:200]})")
        return None
    return cached_source(s)


class ClipFailed(Exception):
    pass


CUT_PAD = 1.6   # seconds of extra audio looked at on each side of a cut


def clean_cut(src, start, dur, src_len=0.0):
    """Nudge a clip's start and end into the pauses between words, so nobody gets cut off mid-word.
    Small moves only (at most ~1.5 s). Returns (start, dur); unchanged when the audio has no clear pauses."""
    a = max(0.0, start - CUT_PAD)
    win = dur + (start - a) + CUT_PAD
    if src_len:
        win = min(win, src_len - a)
    spans = speech_spans(src, a, win)
    if not spans:
        return start, dur
    t0, t1 = start - a, start - a + dur
    n0, n1 = t0, t1
    for s0, s1 in spans:
        if s0 < t0 < s1:                      # starts mid-word or mid-sentence
            if t0 - s0 <= 1.2:
                n0 = max(0.0, s0 - 0.12)       # back to where they started talking
            elif s1 - t0 <= 0.7:
                n0 = s1 + 0.05                 # or skip the tail of the last sentence
        elif 0 <= s0 - t0 < 0.1:               # a word starts right on the cut: give it a breath
            n0 = max(0.0, s0 - 0.12)
        if s0 < t1 < s1:                      # ends mid-word
            if s1 - t1 <= 1.5:
                n1 = s1 + 0.2                  # let them finish
            elif t1 - s0 <= 0.6:
                n1 = max(n0 + 1.0, s0 - 0.05)  # or end before the new sentence starts
    n1 = min(n1, win - 0.05)
    if n1 - n0 < 1.0:
        return start, dur
    return a + n0, n1 - n0


def shift_clip(c, delta, new_dur):
    """The clip now starts delta seconds later (earlier if negative) and lasts new_dur: keep subtitles and pictures on their words."""
    caps = []
    for l in c.get("captions") or []:
        a, b = float(l["start"]) - delta, float(l["end"]) - delta
        if b > 0.05 and a < new_dur - 0.05:
            caps.append({**l, "start": round(max(0.0, a), 2), "end": round(min(new_dur, b), 2)})
    if c.get("captions"):
        c["captions"] = caps
    pics = []
    for p in c.get("pics") or []:
        at = float(p.get("at", 0)) - delta
        if at < new_dur - 0.3 and at + float(p.get("dur", 2)) > 0:
            pics.append({**p, "at": round(max(0.0, at), 2)})
    if c.get("pics"):
        c["pics"] = pics


def check_video(path, want_dur, W, H, want_audio):
    """Look at a finished video before anyone gets it. Returns (problems that mean it must be remade, things worth knowing)."""
    hard, soft = [], []
    pr = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", path],
                        capture_output=True, text=True)
    try:
        info = json.loads(pr.stdout or "{}")
    except ValueError:
        return ["the file can't be opened"], []
    vs = [x for x in info.get("streams", []) if x.get("codec_type") == "video"]
    au = [x for x in info.get("streams", []) if x.get("codec_type") == "audio"]
    dur = float((info.get("format") or {}).get("duration") or 0)
    if not vs:
        return ["no picture"], []
    if (vs[0].get("width"), vs[0].get("height")) != (W, H):
        hard.append(f"came out {vs[0].get('width')}x{vs[0].get('height')} instead of {W}x{H}")
    if abs(dur - want_dur) > max(0.5, want_dur * 0.03):
        hard.append(f"{dur:.1f}s long instead of {want_dur:.1f}s")
    if not au:
        hard.append("no sound track")
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-vf", "blackdetect=d=0.4:pix_th=0.05,freezedetect=n=0.001:d=3",
                        "-af", "volumedetect", "-f", "null", "-"], capture_output=True, text=True)
    log = r.stderr
    black = sum(float(x) for x in re.findall(r"black_duration:\s*([\d.]+)", log))
    if dur and black > 0.5 * dur:
        hard.append("the picture is mostly black")
    elif black > 1.0:
        soft.append(f"{black:.1f}s of black screen")
    frozen = sum(float(x) for x in re.findall(r"freeze_duration:\s*([\d.]+)", log))
    if dur and frozen > 0.6 * dur:
        soft.append("the picture barely moves (still image?)")
    mx = re.search(r"max_volume:\s*(-?[\d.]+|-inf) dB", log)
    if want_audio and au and mx and (mx.group(1) == "-inf" or float(mx.group(1)) < -45):
        hard.append("no sound (silent audio)")
    return hard, soft


def source_silent(src, start, dur):
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-ss", f"{start:.2f}", "-t", f"{dur:.2f}", "-i", src, "-vn",
                        "-af", "volumedetect", "-f", "null", "-"], capture_output=True, text=True)
    m = re.search(r"max_volume:\s*(-?[\d.]+|-inf) dB", r.stderr)
    return bool(m) and (m.group(1) == "-inf" or float(m.group(1)) < -45)


def probe_duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
                       capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


def background_video(bg, need, tmp, media_dir):
    """The bottom video of a split screen (Minecraft parkour, Subway Surfers...) as a local file: (path, seconds)."""
    p = bg.get("localPath")
    if not (p and os.path.isfile(p)) and bg.get("fileName"):
        for d in (media_dir, MEDIA_DIR):
            q = os.path.join(d, os.path.basename(str(bg["fileName"])))
            if os.path.isfile(q):
                p = q
                break
    if (not p or not os.path.isfile(p)) and bg.get("url"):
        s = {"id": "bottom video", "url": bg["url"], "title": bg.get("title", "")}
        p = cached_source(s)
        if not p:
            st = stream_source(s)
            if st:   # only the seconds these clips need, from a random spot so every video looks different
                total = st.get("dur") or 0
                start = random.uniform(0, total - need - 5) if total > need + 10 else 0
                out = os.path.join(tmp, "bottom.mp4")
                print(f"  Fetching {need:.0f}s of the bottom video...", flush=True)
                if fetch_piece(st, start, need + 2, out):
                    p = out
            if not p:
                p = download_source(s)
    if not p or not os.path.isfile(p):
        return None, 0.0
    return p, probe_duration(p)


def speech_spans(src, start, dur):
    """Where someone is speaking inside [start, start+dur], from the clip's own audio.
    Returns [(on, off), ...] in clip time, or None when the audio has no clear pauses."""
    import array, math
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", src,
                        "-vn", "-ac", "1", "-ar", "16000", "-af", "highpass=f=120,lowpass=f=4000", "-f", "s16le", "-"],
                       capture_output=True)
    pcm = array.array("h"); pcm.frombytes(r.stdout[: len(r.stdout) // 2 * 2])
    n = int(16000 * FRAME)
    if len(pcm) < n * 10:
        return None
    db = []
    for i in range(0, len(pcm) - n + 1, n):
        chunk = pcm[i:i + n]
        e = sum(x * x for x in chunk) / n
        db.append(10 * math.log10(e + 1e-9))
    srt = sorted(db)
    floor, peak = srt[int(len(srt) * 0.15)], srt[int(len(srt) * 0.95)]
    if peak - floor < 9:          # no real pauses (music, crowd, constant noise): leave timing alone
        return None
    thr = floor + 0.38 * (peak - floor)
    voiced = [d > thr for d in db]

    def runs(v):
        out, i = [], 0
        while i < len(v):
            j = i
            while j < len(v) and v[j] == v[i]:
                j += 1
            out.append([v[i], i, j]); i = j
        return out
    for fill, keep_short in ((False, 7), (True, 4)):   # close word gaps < 0.14 s, then drop blips < 0.08 s
        for val, a, b in runs(voiced):
            if val == fill and b - a < keep_short and a > 0 and b < len(voiced):
                for k in range(a, b):
                    voiced[k] = not fill
    return [(a * FRAME, b * FRAME) for val, a, b in runs(voiced) if val]


def _starts_phrase(lines, i):
    if i == 0:
        return True
    prev = lines[i - 1]
    return bool(re.search(r"[.!?,;:]\*?[\"')\]]?$", prev["text"].strip())) or lines[i]["start"] - prev["end"] > 0.15


def _ends_phrase(lines, i):
    if i == len(lines) - 1:
        return True
    return bool(re.search(r"[.!?,;:]\*?[\"')\]]?$", lines[i]["text"].strip())) or lines[i + 1]["start"] - lines[i]["end"] > 0.15


def _coarse_fit(L, spans):
    """Best overall delay and stretch (t -> d + k*t): phrase starts should land on speech onsets,
    and subtitle time should sit on speech. Phrase starts carry the decision because AI lines are
    often stretched across pauses, which blurs the overlap measure."""
    import math
    onsets = [a for a, _ in spans]
    starts = [l["start"] for i, l in enumerate(L) if _starts_phrase(L, i)] or [l["start"] for l in L]
    span_len = sum(l["end"] - l["start"] for l in L) or 1.0

    def on_speech(d, k):
        tot = 0.0
        for l in L:
            a, b = d + k * l["start"], d + k * l["end"]
            for s0, s1 in spans:
                if s1 <= a:
                    continue
                if s0 >= b:
                    break
                tot += min(b, s1) - max(a, s0)
        return tot / span_len

    def fit(d, k):
        hit = 0.0
        for t in starts:
            x = d + k * t
            near = min(abs(o - x) for o in onsets)
            hit += math.exp(-(near / 0.18) ** 2)
        return hit / len(starts) + 0.3 * on_speech(d, k) - 0.3 * abs(k - 1) - 0.04 * abs(d)

    ident = fit(0.0, 1.0)
    best = (ident, 0.0, 1.0)
    # if the subtitles already broadly agree with the voice, only allow small corrections; big
    # shifts are for timing that clearly disagrees (a lucky alignment in music must not win)
    agree = sum(1 for t in starts if min(abs(o - t) for o in onsets) < 0.25) / len(starts)
    k_range, d_range = ((97, 104, 1), (-6, 7)) if agree >= 0.5 else ((88, 117, 2), (-30, 31))
    for k100 in range(*k_range):
        k = k100 / 100
        for d10 in range(*d_range):
            d = d10 / 10
            sc = fit(d, k)
            if sc > best[0] + 0.002:
                best = (sc, d, k)
    if best[0] < ident + 0.06:          # not clearly better than leaving it alone: don't move
        return 0.0, 1.0
    _, d0, k0 = best
    for k1000 in range(int(k0 * 1000) - 10, int(k0 * 1000) + 11, 5):    # refine: 0.5% stretch, 20 ms delay
        for d100 in range(int(d0 * 100) - 10, int(d0 * 100) + 11, 2):
            sc = fit(d100 / 100, k1000 / 1000)
            if sc > best[0]:
                best = (sc, d100 / 100, k1000 / 1000)
    return best[1], best[2]


def sync_lines(lines, spans, max_shift=0.8):
    """Warp subtitle times so phrase starts land on real speech onsets (piecewise-linear between
    matched anchors, so drift and delay are both corrected), then snap phrase ends to the voice."""
    if not spans or not lines:
        return lines, 0
    L = sorted((dict(l) for l in lines), key=lambda l: float(l["start"]))
    for l in L:
        l["start"], l["end"] = float(l["start"]), float(l["end"])
    onsets = [a for a, _ in spans]
    offsets = [b for _, b in spans]
    # 0) overall delay and stretch first, so the fine matching below starts close
    d, k = _coarse_fit(L, spans)
    for l in L:
        l["start"], l["end"] = d + k * l["start"], d + k * l["end"]
    # silence before each onset: real phrase starts follow a pause, a word-internal blip does not
    pause_before = [onsets[0]] + [onsets[k] - offsets[k - 1] for k in range(1, len(onsets))]

    def pick(t, lo_k, window):
        """best onset for a phrase that the subtitles start at t: close, and after a real pause"""
        best, best_cost = None, None
        for k in range(lo_k, len(onsets)):
            d = onsets[k] - t
            if d < -window:
                continue
            if d > window:
                break
            cost = abs(d) - 0.8 * min(pause_before[k], 1.0)
            if best is None or cost < best_cost:
                best, best_cost = k, cost
        return best

    # 1) anchors: phrase-start lines matched in order to onsets
    anchors, j = [], 0
    for i, l in enumerate(L):
        if not _starts_phrase(L, i):
            continue
        k = pick(l["start"], j, max_shift)
        if k is not None:
            anchors.append((l["start"], onsets[k])); j = k + 1
    if not anchors:
        return lines, 0
    clean = []
    for a, b in anchors:   # strictly increasing on both sides
        if not clean or (a > clean[-1][0] + 0.05 and b > clean[-1][1] + 0.05):
            clean.append((a, b))
    anchors = clean

    def warp(t):
        if len(anchors) == 1 or t <= anchors[0][0]:
            return t + (anchors[0][1] - anchors[0][0])
        if t >= anchors[-1][0]:
            return t + (anchors[-1][1] - anchors[-1][0])
        for (a0, b0), (a1, b1) in zip(anchors, anchors[1:]):
            if a0 <= t <= a1:
                return b0 + (t - a0) * (b1 - b0) / (a1 - a0)
        return t
    for l in L:
        l["start"], l["end"] = warp(l["start"]), warp(l["end"])
    # 2) phrase starts sit exactly on an onset (after a pause, close by); those lines are pinned
    j, pinned = 0, set()
    for i, l in enumerate(L):
        if _starts_phrase(L, i):
            k = pick(l["start"], j, 0.5)
            if k is not None:
                l["start"] = onsets[k]; j = k + 1; pinned.add(i)
    # lines between two pinned starts must fit before the next pinned start: squeeze them, never
    # push a pinned start later
    pins = sorted(pinned) + [len(L)]
    for a_i, b_i in zip([0] + pins[:-1], pins):
        if b_i >= len(L) or b_i - a_i < 1:
            continue
        lo, hi = L[a_i]["start"], L[b_i]["start"] - 0.02
        seg = L[a_i:b_i]
        top = max(x["end"] for x in seg)
        if top > hi and top > lo:
            f = (hi - lo) / (top - lo)
            for idx, x in enumerate(seg):
                if idx or a_i not in pinned:
                    x["start"] = lo + (x["start"] - lo) * f
                x["end"] = lo + (x["end"] - lo) * f
    # ...and phrase ends at the last moment of speech before the next line starts, searching from
    # the start of the phrase (a mid-phrase line can be timed a little late)
    phrase_from = 0.0
    for i, l in enumerate(L):
        if _starts_phrase(L, i):
            phrase_from = l["start"]
        if not _ends_phrase(L, i):
            continue
        nxt = L[i + 1]["start"] if i + 1 < len(L) else None
        if nxt is not None:
            before = [o for o in offsets if phrase_from + 0.2 < o <= nxt + 0.02]
            if not before:
                continue
            end = min(before[-1] + 0.08, nxt)
        else:   # last line: the end of the speech it sits in (or the next stretch of speech)
            after = [o for o in offsets if o > phrase_from + 0.2 and o <= max(l["end"], l["start"]) + 0.8]
            if not after:
                after = [o for o in offsets if o > l["start"]][:1]
            if not after:
                continue
            end = after[-1] + 0.08
        l["end"] = end
        words = max(1, len(l["text"].split()))
        if l["start"] > end - 0.3:             # the line itself was timed late: pull it in
            l["start"] = max(end - min(0.25 * words + 0.2, 1.5), (L[i - 1]["start"] + 0.15) if i else 0.0)
            if i and i not in pinned:
                L[i - 1]["end"] = min(L[i - 1]["end"], l["start"])
    # confidence: in real sync most phrase starts lock onto an onset; if they don't, the audio
    # can't be trusted (music, crowd, overlapping voices): keep the AI timing instead
    n_phr = sum(1 for i in range(len(L)) if _starts_phrase(L, i))
    if n_phr >= 3 and len(pinned) < 0.5 * n_phr:
        return lines, 0
    # 3) tidy: in order, no overlaps, nothing shorter than 0.3 s
    for i, l in enumerate(L):
        if i and l["start"] < L[i - 1]["end"]:
            L[i - 1]["end"] = max(L[i - 1]["start"] + 0.15, l["start"])
            if i not in pinned:
                l["start"] = max(l["start"], L[i - 1]["end"])
        l["end"] = max(l["end"], l["start"] + 0.3)
        l["start"], l["end"] = round(max(0.0, l["start"]), 2), round(l["end"], 2)
    return L, len(anchors)


def die(msg):
    print(f"\n  Error: {msg}\n", file=sys.stderr)
    sys.exit(1)


def need(tool):
    if not shutil.which(tool):
        die(f"{tool} not found. Install ffmpeg (macOS: brew install ffmpeg, Windows: winget install ffmpeg) and try again.")


def has_audio(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", path],
                         capture_output=True, text=True)
    return bool(out.stdout.strip())


def ff_path(p):
    """Escape a path for use inside an ffmpeg filter argument."""
    p = os.path.abspath(p).replace("\\", "/")
    return p.replace(":", "\\:").replace("'", "\\'")


def slug(s, n=40):
    s = re.sub(r"[^\w\s-]", "", s).strip().lower()
    return re.sub(r"[\s_-]+", "_", s)[:n] or "clip"


def even(v):
    return max(2, int(round(v / 2.0)) * 2)


def probe_size(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                          "-of", "csv=p=0:s=x", path], capture_output=True, text=True).stdout.strip().splitlines()
    try:
        w, h = out[0].split("x")[:2]
        return int(w), int(h)
    except Exception:
        return None


def px_box(box, iw, ih):
    """A 0-1 box from the app -> an even-sized pixel crop that stays inside the frame."""
    x = max(0.0, min(0.98, float(box.get("x", 0)))); y = max(0.0, min(0.98, float(box.get("y", 0))))
    w = max(0.02, min(1 - x, float(box.get("w", 1)))); h = max(0.02, min(1 - y, float(box.get("h", 1))))
    cw, ch = min(even(w * iw), iw - iw % 2), min(even(h * ih), ih - ih % 2)
    cx, cy = min(int(x * iw), iw - cw), min(int(y * ih), ih - ch)
    return cw, ch, max(0, cx), max(0, cy)


# ---------------- text drawn as images (for ffmpeg builds without drawtext / libass) ----------------
# Homebrew's current ffmpeg leaves out the text filters, so titles and subtitles are drawn with Pillow
# and laid over the video like the picture pop-ups. Same looks as the ASS styles above.
STYLE_FONT_FILES = {"Luckiest Guy": "LuckiestGuy-Regular.ttf", "Anton": "Anton-Regular.ttf", "DM Serif Display": "DMSerifDisplay-Regular.ttf",
                    "Creepster": "Creepster-Regular.ttf", "Archivo Black": "ArchivoBlack-Regular.ttf"}


def ff_filters():
    try:
        return subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True).stdout
    except Exception:  # noqa: BLE001
        return ""


def load_pillow():
    """Pillow draws the text; install it into this Python the first time it's needed."""
    try:
        from PIL import Image, ImageDraw, ImageFont  # noqa: F401
        return True
    except ImportError:
        print("  Installing Pillow (draws titles and subtitles, one time)...", flush=True)
        r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "pillow"], capture_output=True, text=True)
        if r.returncode:
            r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--user", "--break-system-packages", "pillow"], capture_output=True, text=True)
        try:
            from PIL import Image, ImageDraw, ImageFont  # noqa: F401
            return True
        except ImportError:
            return False


def _rgb(h, a=255):
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), a)


def _wrap_runs(runs, font, max_w, draw, spacing):
    """runs: [(word, is_emphasis)] -> rows of runs that fit max_w."""
    rows, row, width = [], [], 0
    space = draw.textlength(" ", font=font) + spacing
    for w, em in runs:
        ww = draw.textlength(w, font=font) + spacing * len(w)
        if row and width + space + ww > max_w:
            rows.append(row); row, width = [], 0
        width += (space if row else 0) + ww
        row.append((w, em))
    if row:
        rows.append(row)
    return rows


def text_png(path, text, W, H, st, scale):
    """One subtitle line as a transparent PNG in the given style. Returns (w, h)."""
    from PIL import Image, ImageDraw, ImageFont
    size = max(12, round(st["size"] * scale))
    fpath = os.path.join(FONTS_DIR, STYLE_FONT_FILES.get(st["font"], ""))
    font = ImageFont.truetype(fpath, size) if os.path.isfile(fpath) else ImageFont.load_default(size)
    text = re.sub(r"[{}\\]", "", str(text)).strip()
    if st["upper"]:
        text = text.upper()
    runs = []
    for part in re.split(r"(\*[^*]+\*)", text):
        em = part.startswith("*") and part.endswith("*") and len(part) > 2
        runs += [(w, em) for w in part.strip("*").split()]
    probe = ImageDraw.Draw(Image.new("RGBA", (8, 8)))
    sp = st["spacing"] * scale
    rows = _wrap_runs(runs, font, W * (0.78 if H > W else 0.86), probe, sp)   # vertical: clear of the like/comment buttons
    ow, sh = max(1, round(st["ow"] * scale)), round(st["shadow"] * scale)
    asc, desc = font.getmetrics()
    lh = asc + desc
    pad = ow + sh + (round(size * 0.35) if st["box"] else 0) + 4
    widths = [sum(probe.textlength(w, font=font) + sp * len(w) for w, _ in r) + probe.textlength(" ", font=font) * (len(r) - 1) for r in rows]
    iw, ih = int(max(widths) + 2 * pad), int(lh * len(rows) + lh * 0.12 * (len(rows) - 1) + 2 * pad)
    img = Image.new("RGBA", (iw, ih), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if st["box"]:
        d.rounded_rectangle([pad - round(size * 0.3), pad - round(size * 0.18), iw - pad + round(size * 0.3), ih - pad + round(size * 0.18)],
                            radius=round(size * 0.18), fill=(20, 20, 20, 200))
    y = pad
    for r, rw in zip(rows, widths):
        x = (iw - rw) / 2
        for w, em in r:
            col = _rgb(st["em"] if em else st["fill"])
            for ch in w:
                if sh:
                    d.text((x + sh, y + sh), ch, font=font, fill=(0, 0, 0, 170), stroke_width=ow if not st["box"] else 0, stroke_fill=(0, 0, 0, 170))
                d.text((x, y), ch, font=font, fill=col, stroke_width=0 if st["box"] else ow, stroke_fill=_rgb(st["outline"]))
                x += d.textlength(ch, font=font) + sp
            x += d.textlength(" ", font=font)
        y += lh * 1.12
    if st["italic"]:  # sports: lean it like a broadcast lower third
        k = 0.18
        img = img.transform((iw + int(ih * k), ih), Image.AFFINE, (1, k, -ih * k, 0, 1, 0), resample=Image.BICUBIC)
    img.save(path)
    return img.size


def title_png(path, title_text, font_file, W, aspect):
    """The clip title on a dark box, like the drawtext version."""
    from PIL import Image, ImageDraw, ImageFont
    size = int(W * (0.055 if aspect == "9:16" else 0.04))
    font = ImageFont.truetype(font_file, size) if font_file and os.path.isfile(font_file) else ImageFont.load_default(size)
    lines = title_text.split("\n")
    probe = ImageDraw.Draw(Image.new("RGBA", (8, 8)))
    asc, desc = font.getmetrics()
    lh, pad = asc + desc, size // 3
    iw = int(max(probe.textlength(l, font=font) for l in lines) + 2 * pad)
    ih = int(lh * len(lines) + 2 * pad)
    img = Image.new("RGBA", (iw, ih), (0, 0, 0, 153))
    d = ImageDraw.Draw(img)
    for k, l in enumerate(lines):
        d.text(((iw - probe.textlength(l, font=font)) / 2, pad + k * lh), l, font=font, fill=(255, 255, 255, 255))
    img.save(path)
    return img.size


# ---------------- ranking videos ("Ranking the funniest ...": #N down to #1 with a labelled list) ----------------
RANK_COLORS = {1: (255, 211, 77, 255), 2: (215, 221, 230, 255), 3: (227, 155, 91, 255)}


def _font(name, size):
    from PIL import ImageFont
    f = os.path.join(FONTS_DIR, name)
    return ImageFont.truetype(f, size) if os.path.isfile(f) else ImageFont.load_default(size)


def _wrap_words(text, font, max_w, draw):
    lines, cur = [], ""
    for w in text.split():
        t = (cur + " " + w).strip()
        if cur and draw.textlength(t, font=font) > max_w:
            lines.append(cur); cur = w
        else:
            cur = t
    if cur:
        lines.append(cur)
    return lines


def ranking_layout(W, H, title, n):
    """Positions shared by every clip of the ranking, so the list never jumps between clips."""
    from PIL import Image, ImageDraw
    portrait = H > W
    d = ImageDraw.Draw(Image.new("RGBA", (8, 8)))
    tsize = int(W * (0.082 if portrait else 0.045))
    tfont = _font("LuckiestGuy-Regular.ttf", tsize)
    tlines = _wrap_words(title.upper(), tfont, W * 0.9, d)[:2]
    asc, desc = tfont.getmetrics()
    ty = int(H * (0.055 if portrait else 0.04))
    list_top = ty + (asc + desc) * len(tlines) + int(H * 0.018)
    room = H * (0.40 if portrait else 0.62)
    rsize = int(min(W * (0.066 if portrait else 0.04), room / max(n, 1) / 1.22))
    return dict(tfont=tfont, tlines=tlines, ty=ty, tlh=asc + desc, list_top=list_top, rfont=_font("ArchivoBlack-Regular.ttf", rsize),
                rsize=rsize, rlh=int(rsize * 1.22), x=int(W * (0.055 if portrait else 0.04)), n=n)


def ranking_pngs(tmp, i, W, H, L, labels, current):
    """Two transparent full-frame layers for one clip: the list as it stands (labels of clips already shown),
    and the label of the clip now playing (faded in on top)."""
    from PIL import Image, ImageDraw
    base = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    top = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    db, dt = ImageDraw.Draw(base), ImageDraw.Draw(top)
    sw = max(3, int(L["tfont"].size * 0.09))
    for k, line in enumerate(L["tlines"]):
        lw = db.textlength(line, font=L["tfont"])
        db.text(((W - lw) / 2, L["ty"] + k * L["tlh"]), line, font=L["tfont"], fill=(255, 255, 255, 255), stroke_width=sw, stroke_fill=(0, 0, 0, 255))
    rs = max(3, int(L["rsize"] * 0.11))
    numw = db.textlength(f"{L['n']}.", font=L["rfont"]) + L["rsize"] * 0.35
    for r in range(1, L["n"] + 1):
        y = L["list_top"] + (r - 1) * L["rlh"]
        db.text((L["x"], y), f"{r}.", font=L["rfont"], fill=RANK_COLORS.get(r, (255, 255, 255, 255)), stroke_width=rs, stroke_fill=(0, 0, 0, 255))
        lab = labels.get(r)
        if not lab:
            continue
        lab = lab.upper()
        if r == current:
            dt.text((L["x"] + numw, y), lab, font=L["rfont"], fill=(255, 225, 77, 255), stroke_width=rs, stroke_fill=(0, 0, 0, 255))
        else:
            db.text((L["x"] + numw, y), lab, font=L["rfont"], fill=(255, 255, 255, 255), stroke_width=rs, stroke_fill=(0, 0, 0, 255))
    fb, ft = os.path.join(tmp, f"rank{i}_base.png"), os.path.join(tmp, f"rank{i}_now.png")
    base.save(fb); top.save(ft)
    return fb, ft


def sub_overlays(tmp, i, lines, W, H, style_key, position, size_key, dur, seam_y=None):
    """Subtitle lines as PNG overlays: [{file, x, y, start, end, fin, fout}]."""
    st = STYLES.get(style_key, STYLES["gaming"])
    portrait = H > W
    scale = (W / 1080 if portrait else H / 1080) * SUB_SIZE.get(size_key, 1.0)
    out = []
    for k, l in enumerate(lines):
        a, b = max(0.0, float(l["start"])), min(dur, float(l["end"]))
        if not str(l.get("text", "")).strip() or b - a < 0.05:
            continue
        f = os.path.join(tmp, f"sub{i}_{k}.png")
        w, h = text_png(f, l["text"], W, H, st, scale)
        if seam_y is not None:
            y = seam_y - h / 2
        elif position == "center":
            y = (H - h) / 2
        elif position == "bottom":
            y = H - round(H * (0.10 if portrait else 0.05)) - h
        else:
            y = H - round(H * (0.27 if portrait else 0.11)) - h
        out.append(dict(file=f, x=int((W - w) / 2), y=int(y), start=a, end=b,
                        fin=0.04 if st["pop"] else 0.12, fout=0.0 if st["pop"] else 0.08))
    return out


# ---------------- reframing: a crop window that can sit anywhere and move during the clip ----------------
def _piecewise(keys, attr, dur):
    """ffmpeg expression for a value that moves linearly between keyframes over time t."""
    pts = sorted(((max(0.0, min(dur, float(k.get("t", 0)))), max(0.0, min(1.0, float(k.get(attr, 0.5))))) for k in keys), key=lambda p: p[0])
    dedup = []
    for t, v in pts:
        if dedup and t - dedup[-1][0] < 0.05:
            dedup[-1] = (t, v)
        else:
            dedup.append((t, v))
    pts = dedup or [(0.0, 0.5)]
    expr = f"{pts[-1][1]:.4f}"
    for (t0, v0), (t1, v1) in reversed(list(zip(pts, pts[1:]))):
        expr = f"if(lt(t,{t1:.3f}),{v0:.4f}+({v1 - v0:.4f})*(t-{t0:.3f})/{max(t1 - t0, 0.001):.3f},{expr})"
    return f"if(lt(t,{pts[0][0]:.3f}),{pts[0][1]:.4f},{expr})"


def reframe_filter(frame, iw, ih, W, H, dur):
    """crop=... for the clip's frame (keys of x/y centres 0-1, zoom). None if it can't apply."""
    if not frame or not iw or not ih:
        return None
    keys = frame.get("keys") or [{"t": 0, "x": 0.5, "y": 0.5}]
    zoom = max(1.0, min(3.0, float(frame.get("zoom") or 1)))
    out_a = W / H
    ch = ih / zoom
    cw = ch * out_a
    if cw > iw:
        cw = iw / zoom
        ch = cw / out_a
    cw, ch = max(2, int(cw) // 2 * 2), max(2, int(ch) // 2 * 2)
    xe = f"max(0,min({iw - cw},({_piecewise(keys, 'x', dur)})*{iw}-{cw / 2:.1f}))"
    ye = f"max(0,min({ih - ch},({_piecewise(keys, 'y', dur)})*{ih}-{ch / 2:.1f}))"
    return f"crop=w={cw}:h={ch}:x='{xe}':y='{ye}',scale={W}:{H},setsar=1"


def build_filter(W, H, fit, dur, title_file, font, aspect, ass_file=None, stack=None, pics=(), audio_in="[1:a]", pic_in=2,
                 overlays=(), ov_in=None, title_img=None, reframe=None, split=None, loud=True):
    fade = min(0.25, dur / 6)
    if split:  # the clip on top, the bottom video (parkour, Subway Surfers...) underneath, looping
        TH, BH = split["th"], H - split["th"]
        if reframe:
            top = f"[0:v]{reframe}"
        elif fit == "blur":
            top = (f"[0:v]split=2[ta][tb];[ta]scale={W}:{TH}:force_original_aspect_ratio=increase,crop={W}:{TH},boxblur=20:2,"
                   f"eq=brightness=-0.08[tg];[tb]scale={W}:{TH}:force_original_aspect_ratio=decrease[tf];[tg][tf]overlay=(W-w)/2:(H-h)/2,setsar=1")
        else:
            top = f"[0:v]scale={W}:{TH}:force_original_aspect_ratio=increase,crop={W}:{TH},setsar=1"
        v = (f"{top},fps=30[tp];[{split['inp']}:v]scale={W}:{BH}:force_original_aspect_ratio=increase,crop={W}:{BH},setsar=1,fps=30[bt];"
             f"[tp][bt]vstack=inputs=2")
    elif reframe and not stack:  # the clip's own frame (dragged in the app, or placed by the AI)
        v = f"[0:v]{reframe}"
    elif stack:  # facecam crop on top, gameplay crop below, a thin dark seam between them
        FH, GH = stack["fh"], H - stack["fh"]
        (fw, fh, fx, fy), (gw, gh, gx, gy) = stack["face"], stack["game"]
        v = (f"[0:v]split=2[fa][ga];"
             f"[fa]crop={fw}:{fh}:{fx}:{fy},scale={W}:{FH}:force_original_aspect_ratio=increase,crop={W}:{FH},setsar=1[fc];"
             f"[ga]crop={gw}:{gh}:{gx}:{gy},scale={W}:{GH}:force_original_aspect_ratio=increase,crop={W}:{GH},setsar=1[gc];"
             f"[fc][gc]vstack=inputs=2,drawbox=x=0:y={FH - 3}:w=iw:h=6:color=black@0.7:t=fill")
    elif fit in ("crop", "smart"):
        v = f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},setsar=1"
    else:  # blurred copy of the clip behind the full frame
        v = (f"[0:v]split=2[a][b];"
             f"[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=20:2,eq=brightness=-0.08[bg];"
             f"[b]scale={W}:{H}:force_original_aspect_ratio=decrease[fg];"
             f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1")
    v += ",fps=30,format=yuv420p[base]"
    cur = "[base]"

    # picture pop-ups: white border, quick fade in and out, centred over the action
    if pics:
        portrait = H > W
        if split:   # middle of the top video, clear of the subtitles on the seam
            pw, ph, yc = int(W * 0.58), int(split["th"] * 0.5), int(split["th"] * 0.45)
        elif stack:
            # upper part of the gameplay area, clear of lower-third subtitles
            pw, ph, yc = int(W * 0.58), int((H - stack["fh"]) * 0.33), int(stack["fh"] + (H - stack["fh"]) * 0.27)
        elif portrait:
            pw, ph, yc = int(W * 0.62), int(H * 0.30), int(H * 0.40)
        else:
            pw, ph, yc = int(W * 0.36), int(H * 0.46), int(H * 0.42)
        for j, pic in enumerate(pics):
            at = max(0.0, float(pic["at"])); d = max(0.5, min(float(pic["dur"]), dur - at))
            if at >= dur - 0.2:
                continue
            f = min(0.15, d / 4)
            v += (f";[{pic_in + j}:v]scale={pw}:{ph}:force_original_aspect_ratio=decrease,pad=iw+20:ih+20:10:10:color=white,format=rgba,"
                  f"fade=t=in:st={at:.2f}:d={f:.2f}:alpha=1,fade=t=out:st={at + d - f:.2f}:d={f:.2f}:alpha=1[p{j}];"
                  f"{cur}[p{j}]overlay=x=(W-w)/2:y={yc}-h/2:enable='between(t,{at:.2f},{at + d:.2f})'[o{j}]")
            cur = f"[o{j}]"

    # text drawn as images (titles / subtitles when ffmpeg has no text filters)
    if ov_in is None:
        ov_in = pic_in + len(pics)
    for k, o in enumerate(overlays):
        a, b = o["start"], o["end"]
        fx = f"fade=t=in:st={a:.2f}:d={o['fin']:.2f}:alpha=1" if o["fin"] else "null"
        if o["fout"] and b - o["fout"] > a:
            fx += f",fade=t=out:st={b - o['fout']:.2f}:d={o['fout']:.2f}:alpha=1"
        v += (f";[{ov_in + k}:v]format=rgba,{fx}[tx{k}];"
              f"{cur}[tx{k}]overlay=x={o['x']}:y={o['y']}:enable='between(t,{a:.2f},{b:.2f})'[ox{k}]")
        cur = f"[ox{k}]"

    chain = []
    if ass_file:
        chain.append(f"subtitles=filename='{ff_path(ass_file)}':fontsdir='{ff_path(FONTS_DIR)}'")
    if title_file and font and not title_img:
        size = int(W * (0.055 if aspect == "9:16" else 0.04))
        if split:   # top of the screen; the subtitles have the seam
            y = "h*0.05"
        elif stack:   # just under the seam, so it never covers the streamer's face
            y = str(stack["fh"] + 36)
        else:       # with subtitles on, titles move to the top so the two never overlap
            y = "h*0.12" if aspect == "9:16" else ("h*0.06" if ass_file else "h*0.80")
        chain.append(f"drawtext=fontfile='{ff_path(font)}':textfile='{ff_path(title_file)}':expansion=none:fontcolor=white:fontsize={size}"
                     f":box=1:boxcolor=black@0.6:boxborderw={size // 3}:x=(w-text_w)/2:y={y}:enable='lt(t,2.8)'")
    chain.append(f"fade=t=in:st=0:d={fade:.2f},fade=t=out:st={max(0, dur - fade):.2f}:d={fade:.2f},format=yuv420p")
    v += f";{cur}" + ",".join(chain) + "[v]"
    # same loudness on every clip, at the level TikTok / Shorts / Reels play at
    a_fx = ("loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000," if loud else "") + \
        f"afade=t=in:st=0:d={fade:.2f},afade=t=out:st={max(0, dur - fade):.2f}:d={fade:.2f}[a]"
    if split and split.get("vol"):   # the bottom video's own sound, quietly under the clip
        a = (f"{audio_in}aresample=48000[ma];[{split['inp']}:a]aresample=48000,volume={split['vol']:.2f}[ba];"
             f"[ma][ba]amix=inputs=2:duration=first:normalize=0," + a_fx)
    else:
        a = f"{audio_in}aresample=48000," + a_fx
    return v + ";" + a


def wrap_title(title, aspect):
    width = 22 if aspect == "9:16" else 40
    words, lines, line = title.split(), [], ""
    for w in words:
        if len(line) + len(w) + 1 > width and line:
            lines.append(line); line = w
        else:
            line = f"{line} {w}".strip()
    if line:
        lines.append(line)
    return "\n".join(lines[:3])


def main():
    ap = argparse.ArgumentParser(description="Render a CompilationGPT clips.json into MP4s.")
    ap.add_argument("clips", help="clips.json exported from the app")
    ap.add_argument("--map", action="append", default=[], metavar="ID=PATH", help="local video file for a source, e.g. S1=vod.mp4")
    ap.add_argument("--media-dir", default=None, help="folder to look in for uploaded files (default: next to clips.json)")
    ap.add_argument("--no-download", action="store_true", help="don't download linked sources with yt-dlp")
    ap.add_argument("--full-download", action="store_true", help="download whole linked videos instead of fetching only the clips")
    ap.add_argument("--out", default="out", help="output folder (default: out)")
    ap.add_argument("--aspect", choices=SIZES.keys(), help="override the format chosen in the app")
    ap.add_argument("--fit", choices=["blur", "crop", "smart"], help="override the fit chosen in the app")
    ap.add_argument("--separate", dest="separate", action="store_true", default=None, help="also save each clip as its own video")
    ap.add_argument("--no-separate", dest="separate", action="store_false")
    ap.add_argument("--no-compilation", action="store_true", help="only save each clip on its own (skip the joined video)")
    ap.add_argument("--name", default="compilation", help="file name for the joined video (default: compilation)")
    ap.add_argument("--no-titles", action="store_true", help="don't put clip titles on screen")
    ap.add_argument("--quality", choices=["fast", "best"], default="fast")
    ap.add_argument("--subs", dest="subs", action="store_true", default=None, help="burn in subtitles (default: as set in the app)")
    ap.add_argument("--no-subs", dest="subs", action="store_false")
    ap.add_argument("--sub-style", choices=STYLES.keys(), help="override the subtitle style chosen in the app")
    ap.add_argument("--sub-position", choices=["lower", "center", "bottom"])
    ap.add_argument("--sub-size", choices=["s", "m", "l"])
    ap.add_argument("--no-layout", action="store_true", help="ignore the streamer layout (facecam on top) set in the app")
    ap.add_argument("--no-split", action="store_true", help="ignore the split screen (bottom video) set in the app")
    ap.add_argument("--exact-cuts", action="store_true", help="cut exactly at the given times (don't nudge cuts into pauses between words)")
    ap.add_argument("--no-pics", action="store_true", help="leave out the picture pop-ups")
    ap.add_argument("--no-sync", action="store_true", help="don't snap subtitles onto the voice (use the AI timing as is)")
    args = ap.parse_args()

    need("ffmpeg"); need("ffprobe")
    try:
        with open(args.clips, encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        die(f"Couldn't read {args.clips}: {e}")

    opts = data.get("render", {})
    lo = opts.get("layout") or {}
    layout_on = bool(lo.get("enabled")) and not args.no_layout
    if layout_on and args.aspect and args.aspect != "9:16":
        print("  (--aspect overrides the streamer layout, which is 9:16 only; rendering without it)")
        layout_on = False
    clean_cuts = opts.get("cleanCuts", True) is not False and not args.exact_cuts
    loudness = opts.get("loudness", True) is not False
    sp = opts.get("split") or {}
    split_on = bool(sp.get("enabled")) and isinstance(sp.get("bg"), dict) and not args.no_split
    if split_on and args.aspect and args.aspect != "9:16":
        print("  (--aspect overrides the split screen, which is 9:16 only; rendering without it)")
        split_on = False
    if split_on:
        layout_on = False   # one or the other
    top_share = max(0.35, min(0.7, float(sp.get("share", 0.5) or 0.5)))
    split_vol = max(0.0, min(1.0, float(sp.get("volume", 0) or 0)))
    face_share = max(0.2, min(0.5, float(lo.get("faceShare", 0.35) or 0.35)))
    layouts = {s["id"]: s.get("layout") for s in data.get("sources", []) if s.get("layout")}
    aspect = "9:16" if (layout_on or split_on) else (args.aspect or opts.get("aspect", "16:9"))
    fit = args.fit or opts.get("fit", "blur")
    separate = opts.get("separate", True) if args.separate is None else args.separate
    if args.no_compilation:
        separate = True
    titles = opts.get("titles", True) and not args.no_titles
    ranking = opts.get("ranking") or {}
    rank_on = bool(ranking.get("enabled"))
    if rank_on:
        titles = False   # the ranked list on screen takes the place of title cards
        if not load_pillow():
            die("Ranking videos need Pillow to draw the list. Run:  pip install pillow")
    W, H = SIZES[aspect]
    so = opts.get("subtitles") or {}
    subs = bool(so.get("enabled")) if args.subs is None else args.subs
    sub_style = args.sub_style or so.get("style", "gaming")
    sub_pos = args.sub_position or so.get("position", "lower")
    sub_size = args.sub_size or so.get("size", "m")
    flt = ff_filters()
    # Homebrew's ffmpeg (and other slim builds) has no drawtext / libass: draw the text as images instead
    force_img = os.environ.get("CGPT_TEXT_AS_IMAGES") == "1"   # also handy for testing
    img_subs = subs and (force_img or " subtitles " not in flt)
    img_titles = titles and (force_img or " drawtext " not in flt)
    if (img_subs or img_titles) and not load_pillow():
        if img_subs:
            print("  (Couldn't set up Pillow, and this ffmpeg can't draw subtitles, so they're skipped.)")
            subs = img_subs = False
        if img_titles:
            print("  (Couldn't set up Pillow, and this ffmpeg can't draw titles, so they're skipped.)")
            titles = img_titles = False
    if subs and not os.path.isdir(FONTS_DIR):
        print(f"  (fonts folder not found next to render.py; subtitles will use a fallback font)")
    media_dir = args.media_dir or os.path.dirname(os.path.abspath(args.clips))

    # resolve each source to a local file
    mapping = {}
    for m in args.map:
        if "=" not in m:
            die(f"--map needs ID=PATH, got: {m}")
        k, v = m.split("=", 1)
        mapping[k.strip()] = os.path.expanduser(v.strip().strip('"'))
    paths, missing, streams = {}, [], {}
    sources_by_id = {s["id"]: s for s in data.get("sources", [])}
    for s in data.get("sources", []):
        p = mapping.get(s["id"])
        if not p and s.get("localPath") and os.path.isfile(s["localPath"]):
            p = s["localPath"]                       # saved by the local app (uploads and downloaded links)
        if not p and s.get("fileName"):
            for d in (media_dir, MEDIA_DIR):
                if os.path.isfile(os.path.join(d, s["fileName"])):
                    p = os.path.join(d, s["fileName"]); break
        if (not p or not os.path.isfile(p)) and s.get("url") and not args.no_download:
            # YouTube / TikTok / Twitch / Instagram link: a finished download is reused; otherwise each clip
            # fetches only its own seconds, and only if that fails is the whole video downloaded
            done = cached_source(s)
            if done:
                p = done
            elif not args.full_download and (st := stream_source(s)):
                streams[s["id"]] = st
                continue
            else:
                p = download_source(s)
        if not p or not os.path.isfile(p):
            hint = f' (YouTube: {s.get("url")})' if s.get("kind") == "youtube" else ""
            missing.append(f'{s["id"]} "{s.get("title", "")}"{hint}')
        else:
            paths[s["id"]] = p
    if missing:
        die("No local file for:\n    " + "\n    ".join(missing) +
            "\n\n  Point each one at a video on your computer, e.g.  --map S1=\"/path/to/video.mp4\"")

    clips = data.get("clips", [])
    rank_layout, rank_shown = None, {}
    if rank_on:
        n_ranks = int(ranking.get("count") or max((int(c.get("rank") or 0) for c in clips), default=len(clips)))
        rank_layout = ranking_layout(W, H, str(ranking.get("title") or "Ranking the funniest moments"), n_ranks)
    if not clips:
        die("clips.json has no clips turned on.")

    font = next((f for f in FONT_CANDIDATES if os.path.isfile(f)), None) if titles else None
    if titles and not font:
        print("  (No bold system font found, so clip titles won't be drawn. Use --no-titles to hide this note.)")

    os.makedirs(args.out, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="cgpt_")
    audio_cache, size_cache, dur_cache = {}, {}, {}
    checks = []
    pics_total = 0
    preset, crf = ("veryfast", "21") if args.quality == "fast" else ("slow", "18")
    segs = []
    TH, bg_file, bg_dur, bg_pos, bg_audio = 0, None, 0.0, 0.0, False
    if split_on:
        need_s = sum(max(0.5, float(c["end"]) - float(c["start"])) for c in clips)
        bg_file, bg_dur = background_video(sp["bg"], need_s, tmp, media_dir)
        if not bg_file:
            print("  (Couldn't get the bottom video, so these are made without the split screen.)")
            split_on = False
        else:
            TH = even(H * top_share)
            bg_audio = split_vol > 0 and has_audio(bg_file)
            bg_pos = random.uniform(0, bg_dur - need_s) if bg_dur > need_s + 1 else 0.0
    look = "split screen" if split_on else "streamer layout" if layout_on else fit
    print(f"\n  Rendering {len(clips)} clips at {W}x{H} ({aspect}, {look})" + (f", subtitles: {sub_style}" if subs else "") + "\n")
    def make_clip(i, c, safe=False):
        """Render one clip. safe=True: whole-source download and text drawn as pictures (the most reliable way)."""
        nonlocal bg_pos, pics_total
        isubs = img_subs or (safe and subs and load_pillow())
        ititles = img_titles or (safe and titles and load_pillow())
        start, end = float(c["start"]), float(c["end"])
        dur = max(0.5, end - start)
        sid = c["sourceId"]
        if sid in streams and sid not in paths and not safe:
            print(f"  Fetching clip {i} of {len(clips)}...", flush=True)
            piece = os.path.join(tmp, f"piece_{i:03d}.mp4")
            p0 = max(0.0, start - CUT_PAD) if clean_cuts else start   # a little extra each side, for clean cuts
            if fetch_piece(streams[sid], p0, dur + (start - p0) + (CUT_PAD if clean_cuts else 0), piece):
                src, start = piece, start - p0
            else:
                print("  (fetching just the clip didn't work; downloading the whole video once instead)", flush=True)
                full = download_source(sources_by_id[sid])
                if not full:
                    raise ClipFailed(f"Couldn't get the video for clip {i}.")
                paths[sid] = full
                src = full
        else:
            if sid not in paths:   # safe mode: the whole source, once
                full = download_source(sources_by_id[sid])
                if not full:
                    raise ClipFailed(f"Couldn't get the video for clip {i}.")
                paths[sid] = full
            src = paths[sid]
        if src not in audio_cache:
            audio_cache[src] = has_audio(src)
        if clean_cuts and not c.get("exact") and audio_cache[src]:
            if src not in dur_cache:
                dur_cache[src] = probe_duration(src)
            n_start, n_dur = clean_cut(src, start, dur, dur_cache[src])
            if abs(n_start - start) > 0.04 or abs(n_dur - dur) > 0.04:
                shift_clip(c, n_start - start, n_dur)
                print(f"  (clip {i}: cut moved {n_start - start:+.1f}s at the start, {(n_start + n_dur) - (start + dur):+.1f}s at the end so no word gets cut off)", flush=True)
                start, dur = n_start, n_dur
        title_file = None
        if font and c.get("title"):
            title_file = os.path.join(tmp, f"t{i}.txt")
            with open(title_file, "w", encoding="utf-8") as tf:
                tf.write(wrap_title(c["title"], aspect))
        ass_file = None
        if subs and c.get("captions") and not args.no_sync:
            spans = speech_spans(src, start, dur)
            synced, n_anchor = sync_lines(c["captions"], spans)
            if n_anchor:
                c["captions"] = synced
                sync_note = f"subtitles synced to the voice ({n_anchor} anchor{'s' if n_anchor != 1 else ''})"
            else:
                sync_note = "subtitles kept as timed (no clear pauses to sync to)"
        else:
            sync_note = ""
        overlays = []
        if subs and c.get("captions") and isubs:
            overlays = sub_overlays(tmp, i, c["captions"], W, H, sub_style, sub_pos, sub_size, dur, seam_y=TH if split_on else None)
        elif subs and c.get("captions"):
            ass_file = os.path.join(tmp, f"s{i}.ass")
            if not write_ass(ass_file, c["captions"], W, H, aspect, sub_style, sub_pos, sub_size, seam_y=TH if split_on else None):
                ass_file = None
        stack = None
        lay = layouts.get(c["sourceId"]) if layout_on else None
        if lay and lay.get("face"):
            if src not in size_cache:
                size_cache[src] = probe_size(src)
            if size_cache[src]:
                iw, ih = size_cache[src]
                stack = {"fh": even(H * face_share), "face": px_box(lay["face"], iw, ih),
                         "game": px_box(lay.get("game") or {"x": 0, "y": 0, "w": 1, "h": 1}, iw, ih)}
        pic_files = []
        if not args.no_pics:
            for j, pic in enumerate(c.get("pics") or []):
                m = re.match(r"data:image/[\w.+-]+;base64,(.+)$", str(pic.get("data", "")), re.S)
                if not m:
                    continue
                pf = os.path.join(tmp, f"p{i}_{j}.png")
                with open(pf, "wb") as fh_:
                    fh_.write(base64.b64decode(m.group(1)))
                pic_files.append((pf, pic))
        pics_total += len(pic_files)
        if title_file and ititles:
            tf_png = os.path.join(tmp, f"t{i}.png")
            with open(title_file, encoding="utf-8") as tf:
                tw, th = title_png(tf_png, tf.read(), font, W, aspect)
            if split_on:
                ty = int(H * 0.05)
            elif stack:
                ty = stack["fh"] + 36
            elif aspect == "9:16":
                ty = int(H * 0.12)
            else:
                ty = int(H * (0.06 if (subs and c.get("captions")) else 0.80))
            overlays.append(dict(file=tf_png, x=int((W - tw) / 2), y=ty, start=0.0, end=min(2.8, dur), fin=0.0, fout=0.15))
        if rank_layout and c.get("rank"):
            rk = int(c["rank"])
            rank_shown[rk] = str(c.get("label") or c.get("title") or "")[:22]
            fb, ft = ranking_pngs(tmp, i, W, H, rank_layout, rank_shown, rk)
            overlays.append(dict(file=fb, x=0, y=0, start=0.0, end=dur, fin=0.0, fout=0.0))
            overlays.append(dict(file=ft, x=0, y=0, start=min(0.15, dur / 4), end=dur, fin=0.3, fout=0.0))
        clip_fit, refr = fit, None
        fr = c.get("frame") or None
        if fr and not stack:
            if fr.get("mode") == "fit":
                clip_fit = "blur"
            else:
                if src not in size_cache:
                    size_cache[src] = probe_size(src)
                if size_cache[src]:
                    refr = reframe_filter(fr, *size_cache[src], W, TH if split_on else H, dur)
        out = os.path.join(tmp, f"seg_{i:03d}.mp4")
        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
               "-ss", f"{start:.2f}", "-t", f"{dur:.2f}", "-i", src]
        if audio_cache[src]:
            audio_in, pic_in = "[0:a]", 1
        else:
            cmd += ["-f", "lavfi", "-t", f"{dur:.2f}", "-i", "anullsrc=r=48000:cl=stereo"]
            audio_in, pic_in = "[1:a]", 2
        split = None
        if split_on:   # the bottom video carries on where the last clip left it, looping if it runs out
            off = bg_pos % bg_dur if bg_dur > 1 else 0.0
            bg_pos += dur
            cmd += ["-stream_loop", "-1", "-ss", f"{off:.2f}", "-t", f"{dur:.2f}", "-i", bg_file]
            split = {"th": TH, "inp": pic_in, "vol": split_vol if bg_audio else 0}
            pic_in += 1
        for pf, _ in pic_files:
            cmd += ["-loop", "1", "-t", f"{dur:.2f}", "-i", pf]
        for o in overlays:
            cmd += ["-loop", "1", "-t", f"{dur:.2f}", "-i", o["file"]]
        fc = build_filter(W, H, clip_fit, dur, title_file, font, aspect, ass_file, stack=stack, reframe=refr,
                          pics=[p for _, p in pic_files], audio_in=audio_in, pic_in=pic_in,
                          overlays=overlays, ov_in=pic_in + len(pic_files), title_img=ititles, split=split, loud=loudness)
        cmd += ["-filter_complex", fc, "-map", "[v]", "-map", "[a]",
                "-c:v", "libx264", "-preset", preset, "-crf", crf, "-profile:v", "high", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", "48000", "-movflags", "+faststart", out]
        print(f"  [{i}/{len(clips)}] {c.get('title', '')[:60]}  ({dur:.0f}s){'  · ' + sync_note if sync_note else ''}", flush=True)
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise ClipFailed(f"ffmpeg failed on clip {i}:\n{r.stderr[-1500:]}")
        # a source with no sound of its own (AI clips, screen recordings) is fine silent
        return out, dur, audio_cache[src] and not source_silent(src, start, dur)

    try:
        for i, c in enumerate(clips, 1):
            keep, pos0 = json.loads(json.dumps(c)), bg_pos
            try:
                out, want_dur, want_audio = make_clip(i, c)
                hard, soft = check_video(out, want_dur, W, H, want_audio)
            except ClipFailed as e:
                hard, soft = [str(e).split("\n")[0][:160]], []
            retried = False
            if hard:   # never hand over a broken video: make it again the safe way
                print(f"  ! Clip {i} failed the check ({'; '.join(hard)}). Making it again the safe way...", flush=True)
                c.clear(); c.update(keep); bg_pos = pos0; retried = True
                try:
                    out, want_dur, want_audio = make_clip(i, c, safe=True)
                except ClipFailed as e:
                    die(str(e))
                hard, soft = check_video(out, want_dur, W, H, want_audio)
            checks.append({"clip": i, "title": c.get("title", ""), "ok": not hard, "problems": hard + soft, "retried": retried, "seconds": round(want_dur, 1)})
            print("CHECK\t" + json.dumps(checks[-1]), flush=True)
            segs.append(out)
            if separate:
                os.makedirs(os.path.join(args.out, "shorts"), exist_ok=True)
                shutil.copyfile(out, os.path.join(args.out, "shorts", f"{i:02d}_{slug(c.get('title', ''))}.mp4"))

        final = None
        if not args.no_compilation:
            print("  Joining the clips...", flush=True)
            listfile = os.path.join(tmp, "list.txt")
            with open(listfile, "w", encoding="utf-8") as lf:
                for s in segs:
                    lf.write(f"file '{s}'\n")
            final = os.path.join(args.out, f"{slug(args.name, 60) or 'compilation'}.mp4")
            r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0",
                                "-i", listfile, "-c", "copy", "-movflags", "+faststart", final], capture_output=True, text=True)
            if r.returncode != 0:
                die(f"ffmpeg failed joining clips:\n{r.stderr[-1500:]}")
            seg_total = sum(x["seconds"] for x in checks)
            hard, soft = check_video(final, seg_total, W, H, any(audio_cache.values()))
            print("CHECK\t" + json.dumps({"clip": 0, "title": "the whole video", "ok": not hard, "problems": hard + soft, "retried": False, "seconds": round(seg_total, 1)}), flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    total = sum(float(c["end"]) - float(c["start"]) for c in clips)
    print(f"\n  Done. {final or 'clips saved'}  ({int(total // 60)}:{int(total % 60):02d})")
    if separate:
        print(f"  Individual clips: {os.path.join(args.out, 'shorts')}")
    print()


if __name__ == "__main__":
    main()
