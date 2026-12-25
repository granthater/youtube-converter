# YouTube converter

Personal, local-only Flask + yt-dlp app. Windows: `Start converter.bat`, port 8765. Not hosted, and not meant to be.
Cloud sessions can edit the code but may not reach YouTube, so real downloads need checking on the PC.

- `app.py` downloads and clips; `library.py` + `static/editor.js` Compilation tab; `sounds.py` + `static/match.js` + `static/dsp.js` Sound Match tab (matching sounds on a DeepMind synth).
- yt-dlp's clip step ignores `ffmpeg_location` and only finds ffmpeg on PATH, so app.py copies it into `.venv/Scripts` and extends PATH. Keep that.
- If downloads suddenly fail, restart first: the launcher updates yt-dlp.
- Keep the page at `localhost`, never `127.0.0.1`: YouTube's embedded player blocks much label-owned music on a bare IP (error 150).
- Never stream-copy audio clips (Opus cuts land early); `cut_audio` decodes instead.
- Fetching a stream URL directly has to wait for its `available_at`, or YouTube answers 403 (yt-dlp's own downloader waits by itself).
- YouTube AAC runs 40-100 ms off Opus, so the waveform and audio clips both use stereo Opus.
- Compilation export renders every clip to one common format before joining; that keeps sync.
- `library/` and `sounds/` hold personal media and are not in git.
