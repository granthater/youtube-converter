"""Personal YouTube to MP3/MP4 converter. Runs only on this computer."""
import atexit
import io
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import imageio_ffmpeg
import yt_dlp
from flask import Flask, jsonify, request, send_file
from yt_dlp.utils import download_range_func, sanitize_filename

import library
import sounds

HOST, PORT = "127.0.0.1", 8765
PAGE = f"http://localhost:{PORT}/"
KEEP_SECONDS = 60 * 60  # finished files are deleted from the temp folder after this
VIDEO_QUALITIES = {"best", "1080", "720", "480"}
AUDIO_QUALITIES = {"320", "192", "128"}
MAX_WAVEFORM_SECONDS = 2 * 60 * 60
BEST_AUDIO = "ba[audio_channels<=2]/ba/b"  # stereo rather than surround, where there's a choice

WORK = Path(tempfile.mkdtemp(prefix="yt-converter-"))
atexit.register(shutil.rmtree, WORK, ignore_errors=True)
TOOLS = Path(sys.executable).parent
DENO = TOOLS / "deno.exe"
FFMPEG = TOOLS / "ffmpeg.exe"


def prepare_ffmpeg():
    """yt-dlp's clip step only finds ffmpeg by its plain name on PATH, so put it there."""
    bundled = Path(imageio_ffmpeg.get_ffmpeg_exe())
    if not FFMPEG.exists() or FFMPEG.stat().st_size != bundled.stat().st_size:
        shutil.copy2(bundled, FFMPEG)
    os.environ["PATH"] = f"{TOOLS}{os.pathsep}{os.environ.get('PATH', '')}"


app = Flask(__name__, static_folder="static", static_url_path="/static")
jobs = {}
jobs_lock = threading.Lock()
slots = threading.Semaphore(3)  # downloads running at once
details = {}  # video id -> what we need to know about it
waveforms = {}
waveform_lock = threading.Lock()


class UserError(Exception):
    """A problem worth showing to the user as-is."""


def video_id(text):
    """Pull the 11-character video id out of any kind of YouTube link."""
    text = (text or "").strip()
    if "://" not in text:
        text = "https://" + text
    try:
        url = urlparse(text)
        host = (url.hostname or "").lower()
    except ValueError:
        raise UserError("That doesn't look like a link.")
    candidate = ""
    if host == "youtu.be":
        candidate = url.path.strip("/").split("/")[0]
    elif host in ("youtube.com", "youtube-nocookie.com") or host.endswith(".youtube.com"):
        parts = url.path.strip("/").split("/")
        if parts[0] in ("shorts", "embed", "live", "v") and len(parts) > 1:
            candidate = parts[1]
        else:
            candidate = parse_qs(url.query).get("v", [""])[0]
    if not re.fullmatch(r"[\w-]{11}", candidate, re.ASCII):
        raise UserError("That doesn't look like a link to a YouTube video.")
    return candidate


def parse_time(value):
    """'83', '1:23', '1:02:03.5' -> seconds. Blank -> None."""
    value = str(value if value is not None else "").strip()
    if not value:
        return None
    if not re.fullmatch(r"(\d+:){0,2}\d+(\.\d+)?", value, re.ASCII):
        raise UserError(f'"{value}" isn\'t a time. Use something like 1:23 or 1:02:03.')
    total = 0.0
    for part in value.split(":"):
        total = total * 60 + float(part)
    return total


def label(seconds):
    """Seconds -> filename-safe label such as 1m23s."""
    whole, ms = divmod(round(seconds * 1000), 1000)
    h, m, s = whole // 3600, whole // 60 % 60, whole % 60
    frac = f".{ms:03d}".rstrip("0") if ms else ""
    return (f"{h}h" if h else "") + f"{m}m{s:02d}{frac}s"


def base_options():
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "ffmpeg_location": str(FFMPEG),
    }
    if DENO.exists():
        opts["js_runtimes"] = {"deno": {"path": str(DENO)}}
    return opts


def clean_error(exc):
    text = re.sub(r"\x1b\[[0-9;]*m", "", str(exc))
    text = re.sub(r"^ERROR:\s*", "", text)
    return re.sub(r"^\[[^\]]+\]\s*(?:[\w-]{11}:\s*)?", "", text).strip() or "Something went wrong."


def retry_refused(fetch, *args):
    """YouTube now and then refuses (403) a link it has only just issued. Ask once more with a new one."""
    try:
        return fetch(*args)
    except (yt_dlp.utils.DownloadError, library.ClipError, sounds.ClipError) as exc:
        if "403" not in str(exc):
            raise
    time.sleep(2)
    return fetch(*args)


def fetch_with(opts, vid):
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([watch_url(vid)])


def watch_url(vid):
    return f"https://www.youtube.com/watch?v={vid}"


def look_up(vid):
    """Title, channel and length of a video, remembered so several clips don't each ask again."""
    known = details.get(vid)
    if known and not known["live"]:
        return known
    with yt_dlp.YoutubeDL(base_options()) as ydl:
        info = ydl.extract_info(watch_url(vid), download=False)
    details[vid] = {"id": vid, "title": info.get("title") or vid, "channel": info.get("uploader"),
                    "duration": info.get("duration"), "live": bool(info.get("is_live"))}
    return details[vid]


def cut_audio(vid, fmt, quality, start, end, target):
    """Decode just this part and encode it once. Copying the stream instead can't cut exactly."""
    with yt_dlp.YoutubeDL(base_options() | {"format": BEST_AUDIO}) as ydl:
        info = ydl.extract_info(watch_url(vid), download=False)
    # On some videos the link only starts working a few seconds after YouTube hands it out.
    time.sleep(min(30, max(0, (info.get("available_at") or 0) + 1 - time.time())))
    headers = "".join(f"{k}: {v}\r\n" for k, v in (info.get("http_headers") or {}).items())
    codec = ["-c:a", "pcm_s16le"] if fmt == "wav" else ["-c:a", "libmp3lame", "-b:a", f"{quality}k"]
    sounds.ffmpeg_run(FFMPEG, "-headers", headers, "-ss", start, "-t", end - start, "-i", info["url"],
                      "-vn", "-ac", "2", *codec, target)


def run_job(*args):
    with slots:
        download(*args)


def download(job, vid, fmt, quality, start, end, clip_name):
    folder = WORK / job["id"]
    try:
        folder.mkdir()
        clip = start is not None or end is not None

        def on_progress(d):
            if d["status"] == "downloading" and not clip:
                total = d.get("total_bytes") or d.get("total_bytes_estimate")
                audio = (d.get("info_dict") or {}).get("vcodec") == "none"
                job["stage"] = "Downloading audio" if audio else "Downloading video"
                job["percent"] = min(100, 100 * d["downloaded_bytes"] / total) if total else None
            elif d["status"] == "finished":
                job.update(stage="Converting", percent=None)

        opts = base_options() | {
            "outtmpl": str(folder / "out.%(ext)s"),
            "progress_hooks": [on_progress],
        }
        if fmt in ("mp3", "wav"):
            opts["format"] = BEST_AUDIO
            opts["postprocessors"] = [{"key": "FFmpegExtractAudio", "preferredcodec": fmt}]
            if fmt == "mp3":
                opts["postprocessors"][0]["preferredquality"] = quality
            opts["postprocessor_args"] = {"extractaudio": ["-ac", "2"]}  # some videos have surround sound
        else:
            opts["format"] = "bv*+ba[audio_channels<=2]/bv*+ba/b"
            opts["merge_output_format"] = "mp4"
            # H.264 + AAC plays everywhere; "best" puts resolution first, so 4K comes through.
            res = "res" if quality == "best" else f"res:{quality}"
            opts["format_sort"] = [res, "vcodec:h264", "acodec:aac"]
            opts["postprocessors"] = [{"key": "FFmpegVideoRemuxer", "preferedformat": "mp4"}]

        info = look_up(vid)
        if info["live"]:
            raise UserError("This is a live stream. Try again after it has ended.")
        duration = info["duration"]

        suffix = ""
        if clip:
            start = start or 0.0
            if duration and start >= duration:
                raise UserError("The clip starts after the video ends.")
            if duration:
                end = min(end if end is not None else duration, duration)
            if end is None:
                raise UserError("Enter an end time for the clip.")
            opts["download_ranges"] = download_range_func(None, [(start, end)])
            if fmt == "mp4":
                # Re-encode so the cut lands on the exact time, not the nearest keyframe.
                opts["force_keyframes_at_cuts"] = True
                opts["external_downloader_args"] = {"ffmpeg_o": [
                    "-c:v", "libx264", "-crf", "18", "-preset", "veryfast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
                ]}
            suffix = f" ({label(start)} to {label(end)})"
            job["stage"] = "Cutting your clip"

        output = folder / f"out.{fmt}"
        if clip and fmt != "mp4":
            retry_refused(cut_audio, vid, fmt, quality, start, end, output)
        else:
            retry_refused(fetch_with, opts, vid)

        if not output.exists():
            raise UserError("The download finished but no file was produced.")
        title = sanitize_filename(info["title"])[:120].strip(" .")
        part = sanitize_filename(clip_name)[:60].strip(" .")
        name = f"{title}{' - ' + part if part else ''}{suffix}.{fmt}"
        try:
            if fmt == "mp4":
                library.add(FFMPEG, output, name)
                job["kept"] = "Compilation"
            else:
                sounds.add(FFMPEG, output, name, name=clip_name or Path(name).stem, song=info["title"])
                job["kept"] = "Sound Match"
        except Exception as exc:  # the download itself is still fine
            print(f"Didn't add {name} to the library: {exc}")
        job.update(file=output, name=name, size=output.stat().st_size,
                   percent=100, stage="Done", status="done")
    except Exception as exc:  # reported to the page
        job.update(status="error", stage="Failed", error=clean_error(exc))
        shutil.rmtree(folder, ignore_errors=True)
    finally:
        job["finished"] = time.time()


def forget_old_jobs():
    with jobs_lock:
        for jid, job in list(jobs.items()):
            if job.get("finished") and time.time() - job["finished"] > KEEP_SECONDS:
                shutil.rmtree(WORK / jid, ignore_errors=True)
                del jobs[jid]


@app.before_request
def local_only():
    # Stops other websites open in the browser from driving this app.
    if request.host not in (f"{HOST}:{PORT}", f"localhost:{PORT}"):
        return "Forbidden", 403
    if request.method == "POST" and not request.is_json:
        return "Forbidden", 403


@app.errorhandler(UserError)
@app.errorhandler(library.ClipError)
def show_user_error(exc):
    return jsonify(error=str(exc)), 400


# YouTube refuses to play much label-owned music inside a page at a bare IP address (player error
# 150), so the page lives at localhost. Browsers store data per address: take the saved line along.
MOVE_PAGE = f"""<!DOCTYPE html><meta charset="utf-8"><title>YouTube converter</title>
<meta name="referrer" content="origin"><script>
let line = null;
try {{ line = localStorage.getItem("compilation"); }} catch {{}}
location.replace("{PAGE}" + (line ? "#line=" + encodeURIComponent(line) : ""));
</script><a href="{PAGE}">Open the converter</a>"""


@app.get("/")
def home():
    if request.host != f"localhost:{PORT}":
        return MOVE_PAGE, {"Cache-Control": "no-store"}
    return app.send_static_file("index.html")


@app.post("/api/info")
def api_info():
    vid = video_id(request.json.get("url"))
    details.pop(vid, None)  # loading a video always asks YouTube afresh
    try:
        return jsonify(look_up(vid))
    except yt_dlp.utils.DownloadError as exc:
        raise UserError(clean_error(exc))


@app.get("/api/waveform/<vid>")
def api_waveform(vid):
    vid = video_id(f"youtu.be/{vid}")
    with waveform_lock:  # one at a time; a repeat request finds the first one's result
        if vid not in waveforms:
            folder = Path(tempfile.mkdtemp(dir=WORK))
            try:
                info = look_up(vid)
                if info["live"] or (info["duration"] or 0) > MAX_WAVEFORM_SECONDS:
                    raise UserError("The waveform is only available for videos up to 2 hours long.")
                opts = base_options() | {"outtmpl": str(folder / "a.%(ext)s"), "format": BEST_AUDIO,
                                         # YouTube's AAC versions run up to 0.1 s out of step with the
                                         # Opus ones that clips are cut from. The smallest Opus is plenty.
                                         "format_sort": ["lang", "acodec:opus", "+size"]}
                retry_refused(fetch_with, opts, vid)
                waveforms[vid] = sounds.peaks(FFMPEG, next(folder.glob("a.*")))
            except yt_dlp.utils.DownloadError as exc:
                raise UserError(clean_error(exc))
            finally:
                shutil.rmtree(folder, ignore_errors=True)
            while len(waveforms) > 20:
                waveforms.pop(next(iter(waveforms)))
        return send_file(io.BytesIO(waveforms[vid]), mimetype="application/octet-stream")


@app.post("/api/jobs")
def api_start():
    forget_old_jobs()
    data = request.json
    vid = video_id(data.get("url"))
    fmt, quality = data.get("format"), str(data.get("quality"))
    if quality not in {"mp3": AUDIO_QUALITIES, "mp4": VIDEO_QUALITIES, "wav": {"16"}}.get(fmt, ()):
        raise UserError("Pick a format and quality.")
    start, end = parse_time(data.get("start")), parse_time(data.get("end"))
    if end is not None and end <= (start or 0):
        raise UserError("The end time has to be after the start time.")
    job = {"id": uuid.uuid4().hex, "status": "working", "stage": "Waiting for a turn", "percent": None}
    clip_name = str(data.get("name") or "").strip()
    with jobs_lock:
        jobs[job["id"]] = job
    threading.Thread(target=run_job, args=(job, vid, fmt, quality, start, end, clip_name), daemon=True).start()
    return jsonify(id=job["id"])


@app.get("/api/jobs/<jid>")
def api_job(jid):
    job = jobs.get(jid)
    if not job:
        return jsonify(error="That download has expired. Start it again."), 404
    return jsonify({k: job.get(k) for k in ("status", "stage", "percent", "error", "name", "size", "kept")})


@app.get("/api/jobs/<jid>/file")
def api_file(jid):
    job = jobs.get(jid)
    if not job or job["status"] != "done":
        return "That download has expired. Start it again.", 404
    return send_file(job["file"], as_attachment=True, download_name=job["name"])


@app.delete("/api/jobs/<jid>")
def api_cancel(jid):
    if job := jobs.get(jid):
        job["cancel"] = True
    return jsonify(ok=True)


@app.get("/api/library")
def api_library():
    return jsonify(library.everything())


@app.put("/api/library")
def api_library_add():
    """Add a video already on this computer. The request body is the file itself."""
    name = sanitize_filename(request.args.get("name", ""))
    temp = WORK / f"upload-{uuid.uuid4().hex}"
    try:
        with open(temp, "wb") as out:
            shutil.copyfileobj(request.stream, out, 1 << 20)
        return jsonify(library.add(FFMPEG, temp, name, move=True))
    finally:
        temp.unlink(missing_ok=True)


@app.delete("/api/library/<cid>")
def api_library_remove(cid):
    library.get(cid)
    try:
        library.remove(cid)
    except PermissionError:
        raise UserError("That clip is in use right now. Try again in a moment.")
    return jsonify(ok=True)


@app.get("/api/library/<cid>/<any(file, thumb):kind>")
def api_library_file(cid, kind):
    clip = library.get(cid)
    path = library.LIBRARY / (clip["file"] if kind == "file" else f"{cid}.jpg")
    if not path.exists():
        return "Not found", 404
    return send_file(path, conditional=True, max_age=3600)


@app.get("/api/sounds")
def api_sounds():
    return jsonify(sounds.everything())


@app.put("/api/sounds")
def api_sounds_add():
    """Add a sound already on this computer. The request body is the file itself."""
    name = sanitize_filename(request.args.get("name", ""))
    temp = WORK / f"upload-{uuid.uuid4().hex}"
    try:
        with open(temp, "wb") as out:
            shutil.copyfileobj(request.stream, out, 1 << 20)
        return jsonify(sounds.add(FFMPEG, temp, name, move=True))
    finally:
        temp.unlink(missing_ok=True)


@app.patch("/api/sounds/<sid>")
def api_sounds_update(sid):
    return jsonify(sounds.update(sid, request.json))


@app.delete("/api/sounds/<sid>")
def api_sounds_remove(sid):
    sounds.get(sid)
    try:
        sounds.remove(sid)
    except PermissionError:
        raise UserError("That sound is in use right now. Try again in a moment.")
    return jsonify(ok=True)


@app.get("/api/sounds/<sid>/file")
def api_sounds_file(sid):
    return send_file(sounds.SOUNDS / sounds.get(sid)["file"])


@app.get("/api/sounds/<sid>/<any(wav, slow):kind>")
def api_sounds_wav(sid, kind):
    """The sound (or start..end of it) as a WAV download, or at half speed for the player."""
    info = sounds.get(sid)
    start, end = parse_time(request.args.get("start")), parse_time(request.args.get("end"))
    name = info["name"]
    if kind == "wav" and end is not None:
        start = start or 0.0
        if end - start < 0.01:
            raise UserError("Select a longer part first.")
        name += f" ({label(start)} to {label(end)})"
    else:
        start = end = None
    temp = WORK / f"{uuid.uuid4().hex}.wav"
    try:
        sounds.as_wav(FFMPEG, info, temp, start, end, slow=kind == "slow")
        data = io.BytesIO(temp.read_bytes())
    finally:
        temp.unlink(missing_ok=True)
    return send_file(data, mimetype="audio/wav", as_attachment=kind == "wav",
                     download_name=sanitize_filename(name)[:180] + ".wav")


def run_export(job, timeline, size, name):
    folder = WORK / job["id"]
    try:
        folder.mkdir()
        output = library.export(FFMPEG, job, folder, timeline, size)
        job.update(file=output, name=f"{name}.mp4", size=output.stat().st_size,
                   percent=100, stage="Done", status="done")
    except Exception as exc:  # reported to the page
        cancelled = isinstance(exc, library.Cancelled)
        job.update(status="error", stage="Failed", error="Cancelled." if cancelled else clean_error(exc))
        shutil.rmtree(folder, ignore_errors=True)
    finally:
        job["finished"] = time.time()


@app.post("/api/export")
def api_export():
    forget_old_jobs()
    data = request.json
    timeline = library.plan(data.get("items"))
    size = str(data.get("size"))
    if size not in library.SIZES:
        raise UserError("Pick a video size.")
    name = sanitize_filename(str(data.get("name") or "").strip())[:150].strip(" .") or "My compilation"
    job = {"id": uuid.uuid4().hex, "status": "working", "stage": "Starting", "percent": None}
    with jobs_lock:
        jobs[job["id"]] = job
    threading.Thread(target=run_export, args=(job, timeline, size, name), daemon=True).start()
    return jsonify(id=job["id"])


if __name__ == "__main__":
    sys.stdout.reconfigure(errors="replace")  # video titles can hold characters the console can't show
    address = f"http://{HOST}:{PORT}"
    open_page = "--no-browser" not in sys.argv
    with socket.socket() as probe:
        already_running = probe.connect_ex((HOST, PORT)) == 0
    if already_running:
        print(f"Already running at {address}")
        if open_page:
            webbrowser.open(address)
        sys.exit()
    # Closing the window skips the normal cleanup, so clear what earlier runs left behind.
    for old in WORK.parent.glob("yt-converter-*"):
        if old != WORK:
            shutil.rmtree(old, ignore_errors=True)
    prepare_ffmpeg()
    print(f"\n  YouTube converter is running at {address}\n  Close this window to stop it.\n")
    if open_page:
        threading.Timer(1, webbrowser.open, [address]).start()
    app.run(HOST, PORT, threaded=True)
