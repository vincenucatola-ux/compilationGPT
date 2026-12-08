# CompilationGPT

Describe the compilation you want. AI watches the footage, finds the moments, and you get an editable clip list, a live back-to-back preview, and finished MP4s: one full compilation plus every clip as its own vertical short.

> "Funniest moments from this 4-hour stream" · "Every catch and every drop by #12" · "Viral-ready clips with a hook in the first 2 seconds"

---

## Quick start (about 5 minutes)

**On a Mac, the easy way:** double-click **Setup Mac** once. It installs everything, including Whisper and the link downloader, and opens `.env` for your key. After that, double-click **Start CompilationGPT** whenever you want to use the app.

**You need:** [Node.js 18+](https://nodejs.org), [ffmpeg](https://ffmpeg.org/download.html) (only for rendering MP4s), Python 3.8+ (comes with macOS), and a free Gemini API key from https://aistudio.google.com/apikey.

```bash
cd compilationgpt
cp .env.example .env        # paste your key after GEMINI_API_KEY=
node server.js              # open http://localhost:3000
```

With no key, the app runs in **demo mode**: everything works, but the moments are sample timestamps, clearly labelled. Use it to show the flow; use a real key to show the magic.

### Local extras: free Whisper subtitles + TikTok / Twitch / Instagram links

```bash
pip install faster-whisper yt-dlp
node server.js
```

The startup message says which extras are on.

- **Whisper subtitles (free, runs on your computer).** It has word-level timing, so subtitles follow the voice more tightly than Gemini's. Under Subtitles, *Transcribe with* defaults to **Auto: Whisper first, Gemini as backup**, which keeps your free Gemini quota for finding moments. If either engine fails, Auto tries the other. Whisper works on uploads, downloaded links, and YouTube links (it fetches just that clip's audio). The first run downloads the model (`small`, about 470 MB). Set `WHISPER_MODEL` in `.env` to `base` (faster) or `medium` / `large-v3` (more accurate, slower).
- **Any link.** Paste TikTok, Twitch (VODs and clips), Instagram Reels, X, Kick and more. The app downloads the video into `media/`, plays it from there, sends it to Gemini when there's a key, and render.py uses it automatically.
  - Instagram often wants a login. Add `YTDLP_COOKIES_BROWSER=chrome` (or `firefox`, `edge`, `safari`) to `.env` while you're signed in to Instagram in that browser.
  - Live streams can't be grabbed until they end and the VOD is up.
- **No Gemini at all?** Uploads and links still play. You can add clips by hand, get Whisper subtitles, and render. Only *Find moments*, *Condense*, picture ideas and facecam detection need Gemini.

The hosted website (Vercel) can't run Whisper or download from other sites. It stays YouTube + Gemini.

## Framing vertical videos

- **Smart crop (the default Fit):** before a 9:16 or square video is made, the AI watches each clip and moves the frame to follow the action, instead of always cutting the center. Clips where the action is too wide to fit show the whole frame over a blurred background.
- **Frame button** on any clip opens the editor:
  - **Phone preview:** shows exactly what will download.
  - **Drag the video** (mouse or finger) to move the frame. Use the slider to zoom.
  - **Pan points:** add points to make the frame move during the clip.
  - **More controls:** *Follow the action (AI)*, *Center*, or *Show the whole frame*.
- **Phone view** (next to the play buttons): plays the whole compilation in that phone framing.

## Ranking videos

Pick **Rank funniest**, say what to rank ("biggest fails", "funniest reactions"), choose how many (3–10) and hit **Find & rank the funniest**.
- **Ranks by how funny each clip is.** The AI scores every clip only on how funny it is, and the list is ranked from that score.
- **A 1–3 word label per clip,** like "Belly flop" or "Chair betrayal". You can edit any label.
- **Reorder freely.** Move a clip up or down to change its rank.
- **Preview it.** *Play compilation* shows the countdown with the on-screen list filling in.
- **Download** makes one 9:16 video in the "Ranking the …" format: the title on top, the numbered list (gold, silver and bronze for 1–3), each label revealed as its clip plays, counting down to #1 (or #1 first).

## Live clipping (Mac app)

Pick **● Live**, paste a live stream link (Twitch, YouTube Live, Kick and other links yt-dlp can open), and hit **Start live clipping**.
- **Records while it watches.** The app records the stream and checks the newest stretch every 1, 2 or 5 minutes (your pick).
- **Clips arrive on their own.** Each strong moment becomes a finished vertical clip with captions and smart framing. It shows up in the live panel, ready to play or download.
- **Keep clips scoring** decides how picky it is (higher means fewer, stronger clips).
- **Stop** ends the recording, checks the last stretch, and finishes any clips still being made. **Download all** saves every clip.
- Needs the Mac app running (ffmpeg and yt-dlp). On the website, Live hands the job to the app on your Mac, just like Download does. Sessions stop by themselves after 8 hours.

## Your own videos, edited by hand (Mac app)

Drop in videos from your computer. They're saved on your Mac straight away; nothing goes to the AI unless you use an AI feature.
- **+ Use as a clip** next to a video adds the whole thing as a clip. Do it for each video you want to combine.
- **Trim:** type the start/end times, or play the clip, pause, and press **⇤** (start here) or **⇥** (end here).
- **Then customize everything:** titles, subtitles (Whisper writes them, and you can edit every line), framing, pictures, order, split screen, template.
- **Download** as separate files or as one video. Clips you make yourself stay put if you run Find moments afterwards.

## Built to be trusted: what happens to every video

- **Clean cuts:** each cut is nudged (up to about 1.5 s) into the pause between words, so nobody gets cut off mid-word. Times you set yourself are kept exactly.
- **Subtitles never missing:** with subtitles on, any clip without them gets them written before the video is made.
- **Upload-ready:** H.264 High, 1080×1920 (or your shape), 30 fps, AAC 48 kHz, and every clip at -14 LUFS (the loudness TikTok, Shorts and Reels play at), so no clip is quieter or louder than the next. Text stays clear of the TikTok/Shorts buttons.
- **Checked before you get it:** every finished video is checked for the right length, size, sound, and a black or frozen picture. If a check fails, the clip is made again the safe way automatically (whole source download, text drawn as pictures). The app tells you what was checked, and exactly what's wrong if anything still is.
- **Before you download:** the download bar flags clips over 3:00 (the Shorts/Reels limit), under 3 s, two clips showing the same moment, and very long titles.

## Split screen

Your clip on top, a looping video underneath (Minecraft parkour, Subway Surfers, satisfying clips), and the subtitles on the line between them, in 9:16. Tap the **Split screen** template or turn on the **Split screen** panel.
- **Bottom video:** paste a link (YouTube, TikTok…) or upload a file. The app keeps it, so it's still there next time.
- **Top video size:** 45–60% of the screen. Smart crop and the Frame editor frame the top part.
- **Bottom video sound:** off, quiet or medium.
- It starts at a random spot in the bottom video and keeps going from clip to clip, looping if it runs out, so no two exports look the same.
- The phone preview shows both videos and the subtitles in place. Works with Download and Live clipping.
- Use gameplay you have the rights to: your own recordings, or videos made free to use.

## Templates

The chips at the top set everything in one tap: shape, length, captions, titles and what to look for.
- **Built in:** TikTok Gaming, Podcast, Sports, IRL Stream, Streamer facecam, Scary, YouTube 16:9.
- **+ Save mine** saves your current settings as your own template (kept in this browser).

## Two modes

- **Find moments:** pull the best clips that match a request ("funniest moments", "every play by #12").
- **Condense a long video:** cut a speech, interview or story down to a target length (say 3:00). It keeps the most essential lines in their original order and cuts at sentence boundaries, so it plays as one continuous video. Title cards switch off automatically.

## Using it

1. **Footage:** paste YouTube links (public videos, streams, VODs), TikTok / Twitch / Instagram links (local app), or drop video files (Twitch VOD downloads, game film, your own recordings). Add several sources to build one compilation from many videos.
2. **Ask:** type what you want or tap a preset. Pick how many clips, min/max length, and detail (*High* for sports, where jersey numbers and small details matter).
3. **Find moments:** long videos are split into sections and scanned in parallel. The best picks across all sources are merged, de-duplicated and ranked.
4. **Edit:** fix any start or end time, rename, reorder, turn clips off, add your own clip at the playhead. Click a red block on a timeline to jump to it.
5. **Subtitles (optional, off by default):** flip the switch in the Subtitles panel and pick a look:

   | Style | Font | Feel |
   |---|---|---|
   | Gaming & streams | Luckiest Guy | loud, cartoon-bold, yellow highlight, pops in |
   | Sports | Anton | broadcast italic, condensed, gold highlight |
   | Podcast & history | DM Serif Display | calm serif on a dark box, warm gold highlight |
   | Scary | Creepster | creepy lettering, blood-red highlight, slow fade |
   | IRL & vlogs | Archivo Black | heavy TikTok-style, green highlight |

   Choose a position (lower third, center, bottom) and a size, then **Generate subtitles**: AI transcribes each clip into short 1–5 word lines and highlights the key word. Edit any line under its clip (wrap a word in `*asterisks*` to highlight it), or redo one clip. Your style choice is remembered. Subtitles show live in the preview and get burned into the render. Moving a clip's start time keeps its subtitles lined up with the words.
6. **Pictures (optional, off by default):** flip the switch in the Pictures panel, pick a style (cartoon, meme sticker, comic, realistic photo, vintage for history, 3D emoji) and hit **Suggest pictures**. AI finds the punchlines and key points that deserve a pop-up picture. For each one, **Make with AI** (Gemini's Nano Banana image models) or **Upload** your own. Pictures pop in with a white border, sit clear of the subtitles, and are saved inside `clips.json`, so the renderer needs nothing else. AI pictures never copy a real person's face. AI images may need billing turned on for your Gemini key; uploads always work.
7. **Streamer layout (optional, off by default):** flip the switch in the Streamer layout panel and hit **Find facecam with AI**. The facecam goes on top and the gameplay underneath, in 9:16. **Adjust boxes** lets you drag and resize both crops on the player, and the vertical preview shows the stacked result live. Each source keeps its own boxes, and the render is 9:16 while this is on.
8. **Play compilation:** previews the whole reel back to back with title cards (and subtitles, if on).
9. **Download:** hit **Download** (or **Select clips**) above the clip list. Tick the clips you want, pick **Separate videos** (one MP4 per clip, ready to post) or **One video** (all picked clips back to back), and hit the download button. The app makes the finished MP4s with your subtitles, layout and pictures, and they land in your Downloads folder. This works in the local app (it needs ffmpeg; *Setup Mac* installs it). On the website, keep the app running on your computer (double-click *Start CompilationGPT*): the website's Download button hands your picked clips to it, a CompilationGPT tab opens and makes the videos, and they land in your Downloads. (The website itself can't fetch YouTube footage to cut it.) If the app isn't running, the website says so and offers the project file (`clips.json`), which you can load later with **Open a saved project**.

**Advanced: render it yourself** with `clips.json` (under Export → Advanced):

```bash
python3 render.py clips.json --map S1="~/Videos/stream.mp4"
```

Output in `./out/`: `compilation.mp4` plus `shorts/01_title.mp4 …`, in 9:16 vertical with a blurred background (or crop-to-fill), titles on screen and short fades. Flags: `--aspect 16:9|9:16|1:1`, `--fit blur|crop`, `--no-separate`, `--no-titles`, `--quality best`, `--out folder`. The streamer layout and pictures also follow the app; skip them with `--no-layout` or `--no-pics`. Subtitles follow what you set in the app; override with `--subs` / `--no-subs`, `--sub-style gaming|sports|doc|horror|irl`, `--sub-position lower|center|bottom`, `--sub-size s|m|l`. Subtitles are **synced to the voice** at render time: the renderer listens to each clip's audio, finds where speech starts and stops, and snaps every line onto it (tested to within about 0.01-0.1 s of the spoken words, including with background noise and music). When the audio has no clear pauses it keeps the AI timing rather than guess; `--no-sync` turns it off. Subtitles need an ffmpeg built with libass (the brew, winget and ffmpeg.org builds all have it). When subtitles are on, clip titles move to the top so they don't overlap.

Uploaded files are found automatically if they sit next to `clips.json`. Linked sources (YouTube, TikTok, Twitch...) are downloaded once into `media/` with yt-dlp if you have it; or point `--map` at your own copy. `--no-download` turns that off.

## Deploy (shareable link)

Push the folder to GitHub, import it in Vercel, and set `GEMINI_API_KEY` in Project → Settings → Environment Variables. YouTube-link analysis works on Vercel. **File uploads only work in the local app** (`node server.js`), because Vercel functions cap uploads at about 4.5 MB. **Protect your quota:** also set `APP_PASSWORD` to any access code. The app then asks visitors for it before it will analyze anything, so only people you give the code to can spend your Gemini credits. Alternatively, leave `GEMINI_API_KEY` unset and each visitor pastes their own key in Settings.

## How it works

```
public/        the editor (plain HTML/CSS/JS, YouTube IFrame player for previews)
api/analyze    sends one section of video + your request to Gemini, gets back JSON clips
api/captions   transcribes one clip into short timed subtitle lines (in ~20 s windows)
api/cues       finds where a pop-up picture would land a joke or a point
api/image      generates a picture with Gemini's image models
api/layout     finds the streamer's facecam box
public/fonts   the five caption fonts (open licenses included), used by the preview and the renderer
api/_gemini    prompt, response schema, timestamp clean-up, demo-mode generator
server.js      local server: serves the app, runs /api, streams uploads to the Gemini Files API
render.py      ffmpeg: trim → reframe → title → fade → join, plus separate shorts
```

The model sees about one frame per second plus the audio, so it catches what's said and what's shown. Standard detail uses Gemini's low media resolution (about 100 tokens per second of video) and 30-minute sections; High uses medium resolution and 12-minute sections. Change the model with `GEMINI_MODEL` in `.env` or in Settings.

**Limits to know** (Gemini, as of Dec 2026): YouTube links must be public; the free tier allows about 8 hours of YouTube video a day; uploaded files are kept by Google for 48 hours, up to 2 GB on the free tier and 20 GB on paid.

## Rights

The tool edits footage you supply. Whoever publishes the result is responsible for having the right to: your own content, a creator who hired or permitted you (most clipping programs), or genuine fair use such as commentary. That is why the renderer only works on local files you already have.

## Roadmap ideas

- Word-by-word karaoke highlighting (Whisper already gives the word timing)
- Custom brand style: upload your own font and colors
- Face and subject tracking for smarter 9:16 crops
- Twitch chat-spike detection as an extra "funny/hype" signal
- No-Gemini moment finding: Whisper transcript + loudness spikes
- Batch queue: drop 10 VODs overnight, wake up to 100 shorts
- Search across a whole channel ("every time he rages at Valorant this month")
- One-click posting to TikTok, YouTube Shorts and Reels
