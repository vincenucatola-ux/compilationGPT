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
import argparse, base64, json, os, re, shutil, subprocess, sys, tempfile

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


def write_ass(path, lines, W, H, aspect, style_key, position, size_key):
    st = STYLES.get(style_key, STYLES["gaming"])
    portrait = H > W
    scale = (W / 1080 if portrait else H / 1080) * SUB_SIZE.get(size_key, 1.0)
    size = round(st["size"] * scale)
    if position == "center":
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
Style: Main,{st['font']},{size},{fill},{fill},{outline_col},{back_col},0,{st['italic']},0,0,100,100,{st['spacing']},0,{border_style},{round(st['ow'] * scale)},{round(st['shadow'] * scale)},{align},{round(W * 0.07)},{round(W * 0.07)},{mv},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    anim = r"{\fad(40,0)\fscx80\fscy80\t(0,120,\fscx100\fscy100)}" if st["pop"] else r"{\fad(120,80)}"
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


def build_filter(W, H, fit, dur, title_file, font, aspect, ass_file=None, stack=None, pics=(), audio_in="[1:a]", pic_in=2):
    fade = min(0.25, dur / 6)
    if stack:  # facecam crop on top, gameplay crop below, a thin dark seam between them
        FH, GH = stack["fh"], H - stack["fh"]
        (fw, fh, fx, fy), (gw, gh, gx, gy) = stack["face"], stack["game"]
        v = (f"[0:v]split=2[fa][ga];"
             f"[fa]crop={fw}:{fh}:{fx}:{fy},scale={W}:{FH}:force_original_aspect_ratio=increase,crop={W}:{FH},setsar=1[fc];"
             f"[ga]crop={gw}:{gh}:{gx}:{gy},scale={W}:{GH}:force_original_aspect_ratio=increase,crop={W}:{GH},setsar=1[gc];"
             f"[fc][gc]vstack=inputs=2,drawbox=x=0:y={FH - 3}:w=iw:h=6:color=black@0.7:t=fill")
    elif fit == "crop":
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
        if stack:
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

    chain = []
    if ass_file:
        chain.append(f"subtitles=filename='{ff_path(ass_file)}':fontsdir='{ff_path(FONTS_DIR)}'")
    if title_file and font:
        size = int(W * (0.055 if aspect == "9:16" else 0.04))
        if stack:   # just under the seam, so it never covers the streamer's face
            y = str(stack["fh"] + 36)
        else:       # with subtitles on, titles move to the top so the two never overlap
            y = "h*0.12" if aspect == "9:16" else ("h*0.06" if ass_file else "h*0.80")
        chain.append(f"drawtext=fontfile='{ff_path(font)}':textfile='{ff_path(title_file)}':expansion=none:fontcolor=white:fontsize={size}"
                     f":box=1:boxcolor=black@0.6:boxborderw={size // 3}:x=(w-text_w)/2:y={y}:enable='lt(t,2.8)'")
    chain.append(f"fade=t=in:st=0:d={fade:.2f},fade=t=out:st={max(0, dur - fade):.2f}:d={fade:.2f},format=yuv420p")
    v += f";{cur}" + ",".join(chain) + "[v]"
    a = f"{audio_in}aresample=48000,afade=t=in:st=0:d={fade:.2f},afade=t=out:st={max(0, dur - fade):.2f}:d={fade:.2f}[a]"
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
    ap.add_argument("--out", default="out", help="output folder (default: out)")
    ap.add_argument("--aspect", choices=SIZES.keys(), help="override the format chosen in the app")
    ap.add_argument("--fit", choices=["blur", "crop"], help="override the fit chosen in the app")
    ap.add_argument("--separate", dest="separate", action="store_true", default=None, help="also save each clip as its own video")
    ap.add_argument("--no-separate", dest="separate", action="store_false")
    ap.add_argument("--no-titles", action="store_true", help="don't put clip titles on screen")
    ap.add_argument("--quality", choices=["fast", "best"], default="fast")
    ap.add_argument("--subs", dest="subs", action="store_true", default=None, help="burn in subtitles (default: as set in the app)")
    ap.add_argument("--no-subs", dest="subs", action="store_false")
    ap.add_argument("--sub-style", choices=STYLES.keys(), help="override the subtitle style chosen in the app")
    ap.add_argument("--sub-position", choices=["lower", "center", "bottom"])
    ap.add_argument("--sub-size", choices=["s", "m", "l"])
    ap.add_argument("--no-layout", action="store_true", help="ignore the streamer layout (facecam on top) set in the app")
    ap.add_argument("--no-pics", action="store_true", help="leave out the picture pop-ups")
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
    face_share = max(0.2, min(0.5, float(lo.get("faceShare", 0.35) or 0.35)))
    layouts = {s["id"]: s.get("layout") for s in data.get("sources", []) if s.get("layout")}
    aspect = "9:16" if layout_on else (args.aspect or opts.get("aspect", "16:9"))
    fit = args.fit or opts.get("fit", "blur")
    separate = opts.get("separate", True) if args.separate is None else args.separate
    titles = opts.get("titles", True) and not args.no_titles
    W, H = SIZES[aspect]
    so = opts.get("subtitles") or {}
    subs = bool(so.get("enabled")) if args.subs is None else args.subs
    sub_style = args.sub_style or so.get("style", "gaming")
    sub_pos = args.sub_position or so.get("position", "lower")
    sub_size = args.sub_size or so.get("size", "m")
    if subs:
        flt = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True).stdout
        if " subtitles " not in flt:
            print("  (This ffmpeg was built without libass, so subtitles are skipped. The ffmpeg from brew, winget or ffmpeg.org includes it.)")
            subs = False
        elif not os.path.isdir(FONTS_DIR):
            print(f"  (fonts folder not found next to render.py; subtitles will use a fallback font)")
    media_dir = args.media_dir or os.path.dirname(os.path.abspath(args.clips))

    # resolve each source to a local file
    mapping = {}
    for m in args.map:
        if "=" not in m:
            die(f"--map needs ID=PATH, got: {m}")
        k, v = m.split("=", 1)
        mapping[k.strip()] = os.path.expanduser(v.strip().strip('"'))
    paths, missing = {}, []
    for s in data.get("sources", []):
        p = mapping.get(s["id"])
        if not p and s.get("fileName"):
            p = os.path.join(media_dir, s["fileName"])
        if not p or not os.path.isfile(p):
            hint = f' (YouTube: {s.get("url")})' if s.get("kind") == "youtube" else ""
            missing.append(f'{s["id"]} "{s.get("title", "")}"{hint}')
        else:
            paths[s["id"]] = p
    if missing:
        die("No local file for:\n    " + "\n    ".join(missing) +
            "\n\n  Point each one at a video on your computer, e.g.  --map S1=\"/path/to/video.mp4\"")

    clips = data.get("clips", [])
    if not clips:
        die("clips.json has no clips turned on.")

    font = next((f for f in FONT_CANDIDATES if os.path.isfile(f)), None) if titles else None
    if titles and not font:
        print("  (No bold system font found, so clip titles won't be drawn. Use --no-titles to hide this note.)")

    os.makedirs(args.out, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="cgpt_")
    audio_cache, size_cache = {}, {}
    pics_total = 0
    preset, crf = ("veryfast", "21") if args.quality == "fast" else ("slow", "18")
    segs = []
    print(f"\n  Rendering {len(clips)} clips at {W}x{H} ({aspect}, {'streamer layout' if layout_on else fit})" + (f", subtitles: {sub_style}" if subs else "") + "\n")
    try:
        for i, c in enumerate(clips, 1):
            src = paths[c["sourceId"]]
            start, end = float(c["start"]), float(c["end"])
            dur = max(0.5, end - start)
            if src not in audio_cache:
                audio_cache[src] = has_audio(src)
            title_file = None
            if font and c.get("title"):
                title_file = os.path.join(tmp, f"t{i}.txt")
                with open(title_file, "w", encoding="utf-8") as tf:
                    tf.write(wrap_title(c["title"], aspect))
            ass_file = None
            if subs and c.get("captions"):
                ass_file = os.path.join(tmp, f"s{i}.ass")
                if not write_ass(ass_file, c["captions"], W, H, aspect, sub_style, sub_pos, sub_size):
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
            out = os.path.join(tmp, f"seg_{i:03d}.mp4")
            cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                   "-ss", f"{start:.2f}", "-t", f"{dur:.2f}", "-i", src]
            if audio_cache[src]:
                audio_in, pic_in = "[0:a]", 1
            else:
                cmd += ["-f", "lavfi", "-t", f"{dur:.2f}", "-i", "anullsrc=r=48000:cl=stereo"]
                audio_in, pic_in = "[1:a]", 2
            for pf, _ in pic_files:
                cmd += ["-loop", "1", "-t", f"{dur:.2f}", "-i", pf]
            fc = build_filter(W, H, fit, dur, title_file, font, aspect, ass_file, stack=stack,
                              pics=[p for _, p in pic_files], audio_in=audio_in, pic_in=pic_in)
            cmd += ["-filter_complex", fc, "-map", "[v]", "-map", "[a]",
                    "-c:v", "libx264", "-preset", preset, "-crf", crf, "-c:a", "aac", "-b:a", "160k", "-ac", "2",
                    "-movflags", "+faststart", out]
            print(f"  [{i}/{len(clips)}] {c.get('title', '')[:60]}  ({dur:.0f}s)")
            r = subprocess.run(cmd, capture_output=True, text=True)
            if r.returncode != 0:
                die(f"ffmpeg failed on clip {i}:\n{r.stderr[-1500:]}")
            segs.append(out)
            if separate:
                os.makedirs(os.path.join(args.out, "shorts"), exist_ok=True)
                shutil.copyfile(out, os.path.join(args.out, "shorts", f"{i:02d}_{slug(c.get('title', ''))}.mp4"))

        listfile = os.path.join(tmp, "list.txt")
        with open(listfile, "w", encoding="utf-8") as lf:
            for s in segs:
                lf.write(f"file '{s}'\n")
        final = os.path.join(args.out, "compilation.mp4")
        r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0",
                            "-i", listfile, "-c", "copy", "-movflags", "+faststart", final], capture_output=True, text=True)
        if r.returncode != 0:
            die(f"ffmpeg failed joining clips:\n{r.stderr[-1500:]}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    total = sum(float(c["end"]) - float(c["start"]) for c in clips)
    print(f"\n  Done. {final}  ({int(total // 60)}:{int(total % 60):02d})")
    if separate:
        print(f"  Individual clips: {os.path.join(args.out, 'shorts')}")
    print()


if __name__ == "__main__":
    main()
