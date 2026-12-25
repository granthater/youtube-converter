"""Saved sounds with matching notes, plus the audio jobs the pages need."""
import array
import json
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

from library import NO_WINDOW, ClipError

SOUNDS = Path(__file__).with_name("sounds")
EXTENSIONS = {".mp3", ".wav", ".m4a", ".flac", ".ogg", ".opus", ".aac"}
MAX_SECONDS = 10 * 60  # the page holds the whole sound in memory
FIELDS = {"name": 200, "song": 200, "type": 30, "patch": 100, "notes": 5000}
PEAKS_PER_SECOND = 100


def ffmpeg_run(ffmpeg, *args):
    result = subprocess.run([str(ffmpeg), "-v", "error", "-y", *map(str, args)], stdin=subprocess.DEVNULL,
                            capture_output=True, creationflags=NO_WINDOW)
    if result.returncode:
        detail = result.stderr.decode("utf-8", "replace").strip().splitlines()
        raise ClipError("Couldn't process that sound: " + (detail[-1] if detail else "unknown error"))
    return result.stdout


def duration(ffmpeg, path):
    text = subprocess.run(
        [str(ffmpeg), "-hide_banner", "-protocol_whitelist", "file", "-i", str(path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        stdin=subprocess.DEVNULL, creationflags=NO_WINDOW).stderr
    length = re.search(r"Duration: (\d+):(\d+):([\d.]+)", text)
    if not length or not re.search(r"Stream #0.*Audio:", text):
        raise ClipError("That file isn't a sound this app can read.")
    h, m, s = length.groups()
    return int(h) * 3600 + int(m) * 60 + float(s)


def add(ffmpeg, source, filename, move=False, **details):
    ext = Path(filename).suffix.lower()
    if ext not in EXTENSIONS:
        raise ClipError("Only sound files can go here (MP3, WAV, M4A, FLAC or OGG).")
    length = duration(ffmpeg, source)
    if length > MAX_SECONDS:
        raise ClipError("Sounds here can be up to 10 minutes long. Download a clip of the part you want.")
    SOUNDS.mkdir(exist_ok=True)
    sid = uuid.uuid4().hex
    target = SOUNDS / (sid + ext)
    try:
        (shutil.move if move else shutil.copy2)(str(source), str(target))
        info = {"name": Path(filename).stem, "song": "", "type": "", "patch": "", "notes": ""} | details
        info |= {"id": sid, "file": target.name, "duration": length, "size": target.stat().st_size,
                 "added": time.time()}
        write(info)
    except BaseException:
        remove(sid)
        raise
    return info


def write(info):
    # Swap the file in whole, so a crash can't leave half-written notes.
    temp = SOUNDS / f"{info['id']}.tmp"
    temp.write_text(json.dumps(info), encoding="utf-8")
    temp.replace(SOUNDS / f"{info['id']}.json")


def get(sid):
    if isinstance(sid, str) and re.fullmatch(r"[0-9a-f]{32}", sid):
        try:
            return json.loads((SOUNDS / f"{sid}.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
    raise ClipError("That sound is no longer in your library.")


def everything():
    found = []
    for path in SOUNDS.glob("*.json"):
        try:
            found.append(get(path.stem))
        except ClipError:
            pass
    return sorted(found, key=lambda s: s["added"], reverse=True)


def update(sid, changes):
    info = get(sid)
    for field, limit in FIELDS.items():
        if field in changes:
            info[field] = str(changes[field]).strip()[:limit]
    if not info["name"]:
        raise ClipError("Give the sound a name.")
    write(info)
    return info


def remove(sid):
    for path in sorted(SOUNDS.glob(f"{sid}.*"), key=lambda p: p.suffix == ".json"):
        path.unlink(missing_ok=True)


def as_wav(ffmpeg, info, target, start=None, end=None, slow=False):
    args = []
    if start is not None:
        args += ["-ss", start, "-t", end - start]
    args += ["-i", SOUNDS / info["file"], "-vn"]
    if slow:
        args += ["-af", "rubberband=tempo=0.5"]
    ffmpeg_run(ffmpeg, *args, "-c:a", "pcm_s16le", target)


def peaks(ffmpeg, path):
    """Loudest point in every 10 ms, as one byte each, for drawing a waveform."""
    rate = 8000
    raw = ffmpeg_run(ffmpeg, "-i", path, "-vn", "-ac", "1", "-af", f"aresample={rate}:first_pts=0",
                     "-f", "s16le", "-")
    samples = array.array("h", raw[:len(raw) // 2 * 2])
    if sys.byteorder == "big":
        samples.byteswap()
    step = rate // PEAKS_PER_SECOND
    levels = [max(max(part), -min(part)) for part in
              (samples[i:i + step] for i in range(0, len(samples), step))]
    top = max(levels, default=0) or 1
    return bytes(level * 255 // top for level in levels)
