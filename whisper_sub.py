#!/usr/bin/env python3
"""Whisper subtitles for CompilationGPT (local mode). Free, runs on your computer.

    python3 whisper_sub.py --src video.mp4 --start 60 --end 105
    python3 whisper_sub.py --url "https://www.tiktok.com/@x/video/1" --start 0 --end 30

Prints JSON: {"words": [{"w": "Hello", "s": 0.42, "e": 0.71}, ...], "model": "small", "language": "en"}
Times are seconds from the clip start. Needs:  pip install faster-whisper yt-dlp   (and ffmpeg)

The model downloads once on first use (small = about 470 MB). Pick another with WHISPER_MODEL
(tiny, base, small, medium, large-v3, or a folder that holds a converted model).
"""
import argparse, json, os, subprocess, sys, tempfile

MODEL = os.environ.get("WHISPER_MODEL", "small")


def die(msg, code=2):
    print(json.dumps({"error": msg}))
    sys.exit(code)


def clip_audio(src, start, dur, out):
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}",
                        "-i", src, "-vn", "-ac", "1", "-ar", "16000", out], capture_output=True, text=True)
    if r.returncode or not os.path.isfile(out) or os.path.getsize(out) < 1000:
        die(f"ffmpeg could not read the audio: {(r.stderr or '').strip()[-300:]}")


def fetch_audio(url, start, dur, out_dir):
    """Download only this clip's audio from any yt-dlp site (YouTube, TikTok, Twitch, Instagram...)."""
    try:
        import yt_dlp
        from yt_dlp.utils import download_range_func
    except ImportError:
        die("yt-dlp isn't installed. Run:  pip install yt-dlp")
    opts = {
        "format": "bestaudio/best", "outtmpl": os.path.join(out_dir, "a.%(ext)s"), "quiet": True, "noprogress": True,
        "no_warnings": True, "noplaylist": True,
        # a little extra on each side: section cuts land on the nearest keyframe
        "download_ranges": download_range_func(None, [(max(0, start - 2), start + dur + 2)]), "force_keyframes_at_cuts": False,
    }
    if os.environ.get("YTDLP_COOKIES_BROWSER"):
        opts["cookiesfrombrowser"] = (os.environ["YTDLP_COOKIES_BROWSER"],)
    try:
        with yt_dlp.YoutubeDL(opts) as y:
            y.download([url])
    except Exception as e:  # noqa: BLE001 - report any downloader failure as JSON
        die(f"Couldn't download the audio: {str(e)[:300]}")
    files = [f for f in os.listdir(out_dir) if f.startswith("a.")]
    if not files:
        die("Couldn't download the audio.")
    return os.path.join(out_dir, files[0]), max(0, start - 2)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src")
    ap.add_argument("--url")
    ap.add_argument("--start", type=float, required=True)
    ap.add_argument("--end", type=float, required=True)
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--language", default=os.environ.get("WHISPER_LANGUAGE") or None)
    a = ap.parse_args()
    dur = a.end - a.start
    if dur <= 0:
        die("Clip needs an end after its start.")
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        die("Whisper isn't installed. Run:  pip install faster-whisper")

    tmp = tempfile.mkdtemp(prefix="cgpt_wh_")
    wav = os.path.join(tmp, "clip.wav")
    if a.src:
        if not os.path.isfile(a.src):
            die("The video file is missing.")
        clip_audio(a.src, a.start, dur, wav)
    elif a.url:
        got, offset = fetch_audio(a.url, a.start, dur, tmp)
        # the download may start a bit before the clip (or at 0 if the site ignores ranges): trim by its real start
        probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", got],
                               capture_output=True, text=True).stdout.strip()
        length = float(probe or 0)
        # a section download is about dur+4 s long; anything much longer is the whole video
        rel = a.start - offset if length < dur + 30 else a.start
        clip_audio(got, rel, dur, wav)
    else:
        die("Give --src or --url.")

    try:
        model = WhisperModel(a.model, device="auto", compute_type="int8")
    except Exception as e:  # noqa: BLE001
        die(f"Couldn't load the Whisper model '{a.model}': {str(e)[:300]}")
    # read the 16 kHz mono wav ourselves (avoids PyAV version clashes inside faster-whisper)
    import wave, numpy as np
    with wave.open(wav) as w:
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    segs, info = model.transcribe(audio, word_timestamps=True, vad_filter=True, beam_size=5,
                                  language=a.language, condition_on_previous_text=False)
    words = []
    for s in segs:
        for w in s.words or []:
            t = w.word.strip()
            if t:
                words.append({"w": t, "s": round(max(0.0, w.start), 3), "e": round(min(dur, w.end), 3)})
    print(json.dumps({"words": words, "model": a.model, "language": info.language}))


if __name__ == "__main__":
    main()
