"""Saved clips, and joining them into one compilation video."""
import json
import re
import shutil
import subprocess
import time
import uuid
from fractions import Fraction
from pathlib import Path

LIBRARY = Path(__file__).with_name("library")
EXTENSIONS = {".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi"}
SIZES = {"1080": (1920, 1080), "720": (1280, 720), "2160": (3840, 2160),
         "vertical": (1080, 1920), "square": (1080, 1080)}
MIN_CLIP = 0.1
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


class ClipError(Exception):
    """A problem worth showing to the user as-is."""


class Cancelled(Exception):
    pass


def probe(ffmpeg, path):
    """Read duration, frame rate and whether there is sound (ffprobe isn't bundled)."""
    text = subprocess.run(
        [str(ffmpeg), "-hide_banner", "-protocol_whitelist", "file", "-i", str(path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        stdin=subprocess.DEVNULL, creationflags=NO_WINDOW).stderr
    streams = [line for line in text.splitlines() if re.match(r"\s*Stream #0", line)]
    video = next((s for s in streams if "Video:" in s and "attached pic" not in s), None)
    length = re.search(r"Duration: (\d+):(\d+):([\d.]+)", text)
    if not video or not length:
        raise ClipError("That file isn't a video this app can read.")
    h, m, s = length.groups()
    fps = re.search(r"([\d.]+) fps", video)
    return {"duration": int(h) * 3600 + int(m) * 60 + float(s),
            "fps": float(fps[1]) if fps else 30.0,
            "audio": any("Audio:" in s for s in streams)}


def add(ffmpeg, source, name, move=False):
    """Put a video file into the library and return its details."""
    source = Path(source)
    ext = Path(name).suffix.lower()
    if ext not in EXTENSIONS:
        raise ClipError("Only video files can go in a compilation (MP4, MOV, MKV, WebM or AVI).")
    info = probe(ffmpeg, source)
    LIBRARY.mkdir(exist_ok=True)
    cid = uuid.uuid4().hex
    target = LIBRARY / (cid + ext)
    try:
        (shutil.move if move else shutil.copy2)(str(source), str(target))
        subprocess.run(
            [str(ffmpeg), "-v", "error", "-y", "-ss", str(min(info["duration"] / 3, 10)), "-i", str(target),
             "-frames:v", "1", "-vf", "scale=-2:120", str(LIBRARY / f"{cid}.jpg")],
            stdin=subprocess.DEVNULL, capture_output=True, creationflags=NO_WINDOW)
        info |= {"id": cid, "name": Path(name).stem, "file": target.name,
                 "size": target.stat().st_size, "added": time.time()}
        # Written last, so a half-added clip never shows up.
        (LIBRARY / f"{cid}.json").write_text(json.dumps(info), encoding="utf-8")
    except BaseException:
        remove(cid)
        raise
    return info


def get(cid):
    if isinstance(cid, str) and re.fullmatch(r"[0-9a-f]{32}", cid):
        try:
            return json.loads((LIBRARY / f"{cid}.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
    raise ClipError("That clip is no longer in your library.")


def everything():
    clips = []
    for path in LIBRARY.glob("*.json"):
        try:
            clips.append(get(path.stem))
        except ClipError:
            pass
    return sorted(clips, key=lambda c: c["added"], reverse=True)


def remove(cid):
    # Details go last: if the video is in use and can't be deleted, the clip stays listed.
    for path in sorted(LIBRARY.glob(f"{cid}.*"), key=lambda p: p.suffix == ".json"):
        path.unlink(missing_ok=True)


def plan(items):
    """Check the timeline sent by the page and attach each clip's details."""
    if not isinstance(items, list) or not 1 <= len(items) <= 500:
        raise ClipError("Add at least one clip to the line first.")
    result = []
    for item in items:
        clip = get(item.get("id"))
        try:
            start, end = float(item["in"]), float(item["out"])
            volume = float(item.get("vol", 1))
        except (KeyError, TypeError, ValueError):
            raise ClipError("One of the clips has a bad time.")
        end = min(end, clip["duration"])
        if not (0 <= start and end - start >= MIN_CLIP - 1e-6 and 0 <= volume <= 2):
            raise ClipError(f'"{clip["name"]}" has a bad start, end or volume.')
        result.append((clip, start, end, volume))
    return result


def frame_rate(clips):
    """Match the smoothest clip, up to 60 fps."""
    fps = min(max(c["fps"] for c in clips), 60)
    if fps < 23:
        return Fraction(30)
    for base in (24, 30, 60):
        if abs(fps - base * 1000 / 1001) < 0.011:
            return Fraction(base * 1000, 1001)
    return Fraction(round(fps))


def run_ffmpeg(ffmpeg, args, job, folder, on_time=None):
    if job.get("cancel"):
        raise Cancelled
    log = folder / "log.txt"
    with open(log, "wb") as err:
        proc = subprocess.Popen(
            [str(ffmpeg), "-v", "error", "-nostats", "-progress", "pipe:1", "-y", *map(str, args)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err, text=True, creationflags=NO_WINDOW)
        try:
            for line in proc.stdout:  # ffmpeg reports about twice a second
                if job.get("cancel"):
                    raise Cancelled
                if on_time and (hit := re.match(r"out_time_us=(\d+)", line)):
                    on_time(int(hit[1]) / 1e6)
        finally:
            if job.get("cancel"):
                proc.kill()
            proc.wait()
    if proc.returncode:
        detail = log.read_text(encoding="utf-8", errors="replace").strip().splitlines()
        raise ClipError("Couldn't build the video: " + (detail[-1] if detail else "unknown error"))


def export(ffmpeg, job, folder, timeline, size):
    """Render each clip to one common format, then join them. Returns the finished file."""
    width, height = SIZES[size]
    rate = frame_rate([clip for clip, *_ in timeline])
    # Whole frames only, so sound and picture stay together however many clips there are.
    lengths = [Fraction(max(1, round((end - start) * rate))) / rate for _, start, end, _ in timeline]
    total, done, parts = float(sum(lengths)), 0.0, []
    for i, ((clip, start, _, volume), length) in enumerate(zip(timeline, lengths)):
        job["stage"] = f"Building clip {i + 1} of {len(timeline)}"
        part = folder / f"part{i}.mov"
        silent = [] if clip["audio"] else ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
        filters = (
            f"[0:v:0]scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2"
            f":out_color_matrix=bt709:out_range=tv,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,"
            f"fps={rate}:start_time=0,format=yuv420p,"
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,"
            "tpad=stop_mode=clone:stop=-1[v];"
            f"[{1 if silent else 0}:a:0]volume={volume},aresample=48000:async=1:first_pts=0,"
            "aformat=sample_fmts=s16:channel_layouts=stereo,apad[a]")
        run_ffmpeg(ffmpeg, [
            "-ss", start, "-t", f"{float(length):.6f}", "-i", LIBRARY / clip["file"], *silent,
            "-filter_complex", filters, "-map", "[v]", "-map", "[a]", "-t", f"{float(length):.6f}",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-bf", "0",
            "-video_track_timescale", "120000", "-c:a", "pcm_s16le", part,
        ], job, folder, lambda t: job.update(percent=min(99, 100 * (done + t) / total)))
        done += float(length)
        parts.append(part)
    job.update(stage="Joining clips", percent=None)
    listing = folder / "parts.txt"
    listing.write_text("".join(f"file '{p.name}'\n" for p in parts), encoding="utf-8")
    output = folder / "out.mp4"
    run_ffmpeg(ffmpeg, ["-f", "concat", "-safe", "0", "-i", listing, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                        "-video_track_timescale", "120000", "-movflags", "+faststart", output], job, folder)
    for part in parts:
        part.unlink(missing_ok=True)
    return output
