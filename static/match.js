/* Sound Match tab. Shares $, api, showTime, parseTime, brush and colour with index.html. */
(() => {
const TYPES = ["Pad", "Strings", "Brass", "Bass", "Lead", "Keys", "Organ", "Bell", "Pluck", "Arp", "Effect", "Other"];
let list = [], sound = null;            // sound: {info, full, half, mono, rate, top}
let region = { a: 0, b: 0 }, clip = null, speed = 1;
let ctx = null, out = {}, run = null;   // run: the playing source and when it began
let synth = null, wanted = false, synthPower = null, synthMidi = null, capture = null;
let pickCount = 0, hover = null, listen = "clip";

const tell = text => { $("maMessage").textContent = text || ""; $("maMessage").hidden = !text; };
const visible = () => !$("matchView").hidden;
function el(tag, props = {}, ...kids) { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; }
async function call(path, options) {
  let res;
  try { res = await fetch(path, options); } catch { throw new Error("The converter isn't running. Open \"Start converter\" again."); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Something went wrong.");
  return res;
}

/* ---- library ---- */
window.refreshSounds = async () => {
  try { list = await api("/api/sounds"); } catch (e) { return tell(e.message); }
  drawList();
};
function drawList() {
  const find = $("maSearch").value.trim().toLowerCase(), kind = $("maKind").value;
  const shown = list.filter(s => (!kind || s.type === kind) &&
    (!find || [s.name, s.song, s.type, s.patch, s.notes].join(" ").toLowerCase().includes(find)));
  $("maLibraryNote").textContent = !list.length
    ? "MP3 and WAV downloads up to 10 minutes long show up here. You can also drop sound files here."
    : shown.length ? "" : "Nothing matches that search.";
  $("maLibrary").replaceChildren(...shown.map(s => {
    const b = el("button", { type: "button" }, el("span", { textContent: s.name }),
      el("span", { className: "soft", textContent: [showTime(s.duration), s.type, s.patch].filter(Boolean).join(" · ") }));
    b.setAttribute("aria-pressed", s.id === sound?.info.id);
    b.onclick = () => pick(s);
    return el("li", {}, b);
  }));
}
$("maSearch").oninput = $("maKind").onchange = drawList;
$("maKind").append(new Option("All types", ""), ...TYPES.map(t => new Option(t, t)));
$("maForm").elements.type.append(new Option("Not set", ""), ...TYPES.map(t => new Option(t, t)));

async function addFiles(files) {
  const problems = [];
  $("maPick").disabled = true;
  for (const f of files) {
    try { await call(`/api/sounds?name=${encodeURIComponent(f.name)}`, { method: "PUT", body: f }); }
    catch (e) { problems.push(`${f.name}: ${e.message}`); }
  }
  $("maPick").disabled = false;
  await refreshSounds();
  tell(problems.join(" "));
}
$("maPick").onclick = () => $("maFiles").click();
$("maFiles").onchange = async () => { await addFiles([...$("maFiles").files]); $("maFiles").value = ""; };
const shelf = document.querySelector(".ma-library");
addEventListener("dragover", e => {
  if (!visible() || !e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault(); shelf.classList.add("over");
});
addEventListener("dragleave", e => { if (!e.relatedTarget) shelf.classList.remove("over"); });
addEventListener("drop", e => {
  if (!visible() || !e.dataTransfer?.files.length) return;
  e.preventDefault(); shelf.classList.remove("over"); addFiles([...e.dataTransfer.files]);
});

/* ---- opening a sound ---- */
function engine() {
  if (ctx) return;
  ctx = new AudioContext();
  out = { clip: ctx.createGain(), clipOn: ctx.createGain(), synth: ctx.createGain(), synthOn: ctx.createGain() };
  out.clip.connect(out.clipOn).connect(ctx.destination);
  out.synth.connect(out.synthOn).connect(ctx.destination);
  out.synthOn.gain.value = 0;
}
async function load(path) { return ctx.decodeAudioData(await (await call(path)).arrayBuffer()); }
async function pick(info) {
  const mine = ++pickCount;
  stop(); tell(""); engine();
  $("maNone").hidden = false; $("maNone").textContent = "Opening…"; $("maSound").hidden = true;
  let full;
  try { full = await load(`/api/sounds/${info.id}/file`); }
  catch (e) {
    if (mine !== pickCount) return;
    $("maNone").textContent = "Pick a sound on the left to start matching.";
    return tell(e.name === "EncodingError" ? "Your browser can't open that sound." : e.message);
  }
  if (mine !== pickCount) return;
  const left = full.getChannelData(0), right = full.numberOfChannels > 1 ? full.getChannelData(1) : left;
  const mono = new Float32Array(left.length);
  let top = 0;
  for (let i = 0; i < mono.length; i++) { mono[i] = (left[i] + right[i]) / 2; top = Math.max(top, Math.abs(mono[i])); }
  sound = { info, full, half: null, mono, rate: full.sampleRate, top: top || 1 };
  $("maNone").hidden = true; $("maSound").hidden = false;
  $("maTitle").textContent = info.name;
  const form = $("maForm").elements;
  for (const f of ["name", "song", "type", "patch", "notes"]) form[f].value = info[f] || "";
  $("maSaved").textContent = "Changes save by themselves.";
  setSpeed(1); select(0, full.duration); drawList();
}
$("maForm").onsubmit = e => e.preventDefault();
$("maForm").addEventListener("change", async e => {
  const { info } = sound, field = e.target.name;
  if (field === "name" && !e.target.value.trim()) { e.target.value = info.name; return; }
  try {
    const res = await call(`/api/sounds/${info.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ [field]: e.target.value }),
    });
    Object.assign(info, await res.json());
    const row = list.find(s => s.id === info.id);
    if (row) Object.assign(row, info);
    if (sound?.info === info) { $("maTitle").textContent = info.name; $("maSaved").textContent = "Saved."; }
    drawList();
  } catch (err) { $("maSaved").textContent = `Not saved: ${err.message}`; }
});
$("maDelete").onclick = async () => {
  const { info } = sound;
  if (!confirm(`Delete "${info.name}" and its notes from this app? This can't be undone. Copies in your Downloads folder aren't touched.`)) return;
  try { await call(`/api/sounds/${info.id}`, { method: "DELETE" }); } catch (e) { return tell(e.message); }
  stop(); sound = null; $("maSound").hidden = true; $("maNone").hidden = false;
  $("maNone").textContent = "Pick a sound on the left to start matching.";
  refreshSounds();
};

/* ---- selection ---- */
function select(a, b, measureNow = true) {
  const end = sound.full.duration;
  region = { a: Math.max(0, Math.min(a, end - 0.02)), b: 0 };
  region.b = Math.min(end, Math.max(b, region.a + 0.02));
  $("maFrom").value = showTime(region.a, 2); $("maTo").value = showTime(region.b, 2);
  if (measureNow) {
    clip = DSP.measure(sound.mono, sound.rate, region.a, region.b);
    if (run) play(); else showNote("Clip", clip.midi, "No single clear note. Select one held note.");
    drawTone();
  }
  drawWaveform();
}
for (const id of ["maFrom", "maTo"]) $(id).onchange = () => {
  const a = parseTime($("maFrom").value), b = parseTime($("maTo").value);
  if (a === null || b === null || b <= a) { tell(a === null || b === null ? "Enter times like 0:01.25." : "The end has to be after the start."); return select(region.a, region.b, false); }
  tell(""); select(a, b);
};
$("maAll").onclick = () => select(0, sound.full.duration);
$("maWav").onclick = () => {
  const whole = region.a < 0.001 && region.b > sound.full.duration - 0.001;
  const range = whole ? "" : `?start=${region.a.toFixed(3)}&end=${region.b.toFixed(3)}`;
  el("a", { href: `/api/sounds/${sound.info.id}/wav${range}`, download: "" }).click();
};
$("maWave").onpointerdown = e => {
  const canvas = $("maWave"), len = sound.full.duration, at = m => (m.clientX - canvas.getBoundingClientRect().left) / canvas.clientWidth * len;
  const near = 8 / canvas.clientWidth * len, t0 = at(e);
  let fixed = Math.abs(t0 - region.a) < near ? region.b : Math.abs(t0 - region.b) < near ? region.a : t0, moved = false;
  canvas.setPointerCapture(e.pointerId);
  canvas.onpointermove = m => {
    if (!moved && Math.abs(m.clientX - e.clientX) < 4) return;
    moved = true;
    const t = Math.max(0, Math.min(at(m), len));
    select(Math.min(fixed, t), Math.max(fixed, t), false);
  };
  canvas.onpointerup = canvas.onpointercancel = () => {
    canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = null;
    if (moved) select(region.a, region.b);
    else play(t0 >= region.a && t0 < region.b ? t0 : region.a);
  };
};

/* ---- playing the clip ---- */
function play(from = region.a) {
  halt(); ctx.resume();
  const buffer = speed === 1 ? sound.full : sound.half, k = buffer.duration / sound.full.duration;
  const source = ctx.createBufferSource(), repeat = $("maRepeat").checked;
  source.buffer = buffer; source.connect(out.clip);
  source.loop = repeat; source.loopStart = region.a * k; source.loopEnd = region.b * k;
  if (repeat) source.start(0, from * k); else source.start(0, from * k, (region.b - from) * k);
  source.onended = () => { if (run?.source === source) stop(); };
  run = { source, from, k, began: ctx.currentTime, repeat };
  $("maPlay").textContent = "Stop";
  requestAnimationFrame(frame);
}
function halt() { if (run) { const { source } = run; run = null; source.onended = null; source.stop(); } }
function stop() {
  halt(); $("maPlay").textContent = "Play";
  if (sound && clip) { drawWaveform(); showNote("Clip", clip.midi, "No single clear note. Select one held note."); }
}
function position() {
  const t = run.from + (ctx.currentTime - run.began) / run.k;
  return run.repeat && t >= region.b ? region.a + (t - region.a) % (region.b - region.a) : Math.min(t, region.b);
}
function frame() { if (run) { drawWaveform(position()); requestAnimationFrame(frame); } }
async function setSpeed(value) {
  if (value !== 1 && !sound.half) {
    const mine = sound; tell(""); $("maPlay").disabled = true; $("maPlay").textContent = "Slowing…";
    try { mine.half = await load(`/api/sounds/${mine.info.id}/slow`); }
    catch (e) { tell(e.message); value = 1; }
    $("maPlay").disabled = false; $("maPlay").textContent = run ? "Stop" : "Play";
    if (sound !== mine) return;
    if (document.querySelector("[name=speed]:checked").value === "1") value = 1;
  }
  const at = run && position();
  speed = value;
  document.querySelector(`[name=speed][value="${value}"]`).checked = true;
  if (run) play(at);
}
document.querySelectorAll("[name=speed]").forEach(r => r.addEventListener("change", () => setSpeed(+r.value)));
$("maPlay").onclick = () => run ? stop() : play();
$("maRepeat").onchange = () => { if (run) play(position()); };

/* ---- the synth ---- */
async function connect() {
  engine(); ctx.resume(); tell("");
  const id = localStorage.getItem("synthInput");
  const options = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } };
  let stream;
  try {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { ...options, deviceId: { exact: id } } : options }); }
    catch (e) {
      if (!id || !["OverconstrainedError", "NotFoundError"].includes(e.name)) throw e;
      localStorage.removeItem("synthInput");   // that interface is unplugged; use the default
      stream = await navigator.mediaDevices.getUserMedia({ audio: options });
    }
  } catch (e) {
    wanted = false;
    return tell(e.name === "NotAllowedError" ? "Your browser blocked the input. Allow the microphone for this page, then connect again."
      : e.name === "NotFoundError" ? "No audio input found. Check that your interface is plugged in."
      : "Couldn't open that input. Another program, like a DAW, may be using it.");
  }
  disconnect();
  if (!visible()) return stream.getTracks().forEach(t => t.stop());
  wanted = true;
  const source = ctx.createMediaStreamSource(stream);
  const both = new GainNode(ctx, { channelCount: 2, channelCountMode: "explicit" });
  const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2), meter = ctx.createAnalyser();
  meter.fftSize = DSP.SIZE;
  source.connect(both).connect(split);
  merge.connect(out.synth); merge.connect(meter);
  synth = { stream, source, split, merge, meter, data: new Float32Array(DSP.SIZE), last: 0, timer: setInterval(listenIn, 70) };
  stream.getAudioTracks()[0].addEventListener("ended", () => { if (synth?.stream === stream) { disconnect(); tell("The synth input was unplugged."); } });
  route();
  const used = stream.getAudioTracks()[0].getSettings().deviceId;
  const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audioinput");
  $("maInput").replaceChildren(...inputs.map((d, n) => new Option(d.label || `Input ${n + 1}`, d.deviceId, false, d.deviceId === used)));
  if (!synth) return;
  for (const i of ["maInput", "maSide", "maCompare"]) $(i).hidden = false;
  $("maSynthHelp").hidden = true; $("maConnect").textContent = "Disconnect";
}
function route() {
  synth.split.disconnect();
  const side = $("maSide").value;
  synth.split.connect(synth.merge, side === "right" ? 1 : 0, 0);
  synth.split.connect(synth.merge, side === "left" ? 0 : 1, 1);
}
function disconnect() {
  if (synth) {
    clearInterval(synth.timer); synth.source.disconnect(); synth.merge.disconnect();
    synth.stream.getTracks().forEach(t => t.stop()); synth = null;
  }
  capture = null; $("maLevel").disabled = false;
  setListen("clip"); showNote("Synth", null, "Not connected");
  for (const i of ["maInput", "maSide", "maCompare"]) $(i).hidden = true;
  $("maSynthHelp").hidden = false; $("maConnect").textContent = "Connect synth";
}
$("maConnect").onclick = () => { if (synth) { wanted = false; disconnect(); } else connect(); };
$("maInput").onchange = () => { localStorage.setItem("synthInput", $("maInput").value); connect(); };
$("maSide").onchange = route;

function listenIn() {
  synth.meter.getFloatTimeDomainData(synth.data);
  const p = DSP.power(synth.data), total = DSP.sum(p);
  if (capture) {
    capture.push(DSP.loudness(p, ctx.sampleRate));
    if (capture.length >= 43) finishLevel();
  }
  // The instant a key goes down or up smears every reading, so skip moments of sudden change.
  const steady = total > synth.last / 2 && total < synth.last * 2;
  synth.last = total;
  if (total > 1e-6 && !steady) return;
  if (total > 1e-6) {
    // Follow the sound smoothly, and keep the last note on screen once it stops.
    if (!synthPower || synthPower.quiet) synthPower = p.map(v => v / total);
    else for (let i = 0; i < p.length; i++) synthPower[i] += 0.2 * (p[i] / total - synthPower[i]);
    synthPower.quiet = false;
    const n = DSP.note(synth.data, ctx.sampleRate, 0, p);
    synthMidi = n?.midi ?? null;
    showNote("Synth", synthMidi, "Several notes, or no clear pitch");
    drawTone();
  } else {
    if (synthPower) synthPower.quiet = true;
    if (synthMidi === null) showNote("Synth", null, "Play a key");
  }
}
setInterval(() => {
  if (!run) return;
  const n = DSP.note(sound.mono, sound.rate, Math.max(0, Math.floor(position() * sound.rate) - DSP.SIZE / 2));
  showNote("Clip", n?.midi ?? null, "No single clear note");
}, 100);
function showNote(who, midi, otherwise) {
  $(`ma${who}Note`).textContent = midi == null ? "–" : DSP.noteName(midi);
  const cents = midi == null ? 0 : Math.round((midi - Math.round(midi)) * 100);
  $(`ma${who}Cents`).textContent = midi == null ? otherwise
    : Math.abs(cents) < 5 ? "In tune (middle C is C4)" : `${Math.abs(cents)} cents ${cents > 0 ? "sharp" : "flat"}`;
}

function setListen(who) {
  listen = who;
  document.querySelector(`[name=listen][value=${who}]`).checked = true;
  if (!ctx) return;
  out.clipOn.gain.setTargetAtTime(who === "clip" ? 1 : 0, ctx.currentTime, 0.01);
  out.synthOn.gain.setTargetAtTime(who === "synth" ? 1 : 0, ctx.currentTime, 0.01);
}
document.querySelectorAll("[name=listen]").forEach(r => r.addEventListener("change", () => chooseListen(r.value)));
function chooseListen(who) { setListen(who); if (who === "clip" && !run && sound) play(); }
function setGain(db) {
  db = Math.max(-24, Math.min(24, db));
  $("maGain").value = db; $("maGainText").textContent = `${db > 0 ? "+" : ""}${(+db).toFixed(1)} dB`;
  if (!ctx) return;
  // Turn the louder one down instead of the quieter one up, so nothing distorts.
  out.synth.gain.value = 10 ** (Math.min(0, db) / 20);
  out.clip.gain.value = 10 ** (Math.min(0, -db) / 20);
}
$("maGain").oninput = () => setGain(+$("maGain").value);
$("maLevel").onclick = () => {
  capture = []; $("maLevel").disabled = true;
  $("maLevelNote").textContent = "Hold a note on your synth for 3 seconds…";
};
function finishLevel() {
  const level = DSP.gatedMean(capture);
  capture = null; $("maLevel").disabled = false;
  if (level < 1e-7 || !clip?.loud) { $("maLevelNote").textContent = "I didn't hear the synth. Check the input and try again."; return; }
  const db = 10 * Math.log10(clip.loud / level);
  setGain(Math.round(db * 2) / 2);
  $("maLevelNote").textContent = Math.abs(db) > 24
    ? "The levels are too far apart to match fully. Adjust the input level on your interface, then try again."
    : "Volumes matched. Press A to switch between clip and synth.";
}

/* ---- drawing ---- */
function drawWaveform(at = null) {
  if (!sound || !visible()) return;
  const { g, w, h } = brush($("maWave")), len = sound.full.duration, per = sound.mono.length / w;
  if (sound.width !== w) {   // work the shape out once per width; playback redraws every frame
    sound.width = w;
    sound.shape = Array.from({ length: Math.ceil(w) }, (_, x) => {
      let top = 0;
      const end = Math.min(sound.mono.length, (x + 1) * per), skip = Math.max(1, Math.floor(per / 400));
      for (let i = Math.floor(x * per); i < end; i += skip) { const v = Math.abs(sound.mono[i]); if (v > top) top = v; }
      return top / sound.top;
    });
  }
  const on = colour("--clip"), off = colour("--line");
  sound.shape.forEach((v, x) => {
    const t = x / w * len, tall = Math.max(1, v * (h - 12));
    g.fillStyle = t >= region.a && t <= region.b ? on : off;
    g.fillRect(x, (h - tall) / 2, 1, tall);
  });
  g.fillStyle = colour("--ink");
  if (region.a > 0) g.fillRect(region.a / len * w - 1, 0, 2, h);
  if (region.b < len) g.fillRect(region.b / len * w - 1, 0, 2, h);
  if (at !== null) { g.fillStyle = colour("--bad"); g.fillRect(at / len * w - 1, 0, 2, h); }
}
const LOW = 30, HIGH = 16000, FLOOR = -60, PAD = { l: 44, r: 12, t: 12, b: 26 };
const POINTS = Array.from({ length: 110 }, (_, i) => LOW * (HIGH / LOW) ** (i / 109));
const curve = share => POINTS.map(f => share(f / 2 ** (1 / 6), f * 2 ** (1 / 6)));   // third-octave smoothing
const hz = f => f >= 1000 ? `${+(f / 1000).toFixed(1)} kHz` : `${Math.round(f)} Hz`;
let curves = {};
function drawTone() {
  if (!clip || !visible()) return;
  const a = DSP.shares(clip.power, sound.rate), b = synthPower && DSP.shares(synthPower, ctx.sampleRate);
  curves = { clip: curve(a), synth: b && curve(b) };
  $("maBands").hidden = !b; $("maAdvice").textContent = "";
  if (b) {
    const bands = [["Lows, under 250 Hz", 20, 250], ["Mids, 250 Hz to 2 kHz", 250, 2000], ["Highs, over 2 kHz", 2000, 20000]];
    const rows = bands.map(([name, lo, hi]) => [name, Math.max(-60, a(lo, hi)), Math.max(-60, b(lo, hi))]);
    $("maBands").tBodies[0].replaceChildren(...rows.map(([name, x, y]) => {
      const d = y - x;
      return el("tr", {}, ...[name, `${Math.round(x) || 0} dB`, `${Math.round(y) || 0} dB`, Math.abs(d) < 1.5 ? "About the same" : `${Math.abs(d).toFixed(0)} dB ${d > 0 ? "more" : "less"}`]
        .map(t => el("td", { textContent: t })));
    }));
    const high = rows[2][2] - rows[2][1], low = rows[0][2] - rows[0][1];
    const off = clip.midi !== null && synthMidi !== null && Math.round(clip.midi) !== Math.round(synthMidi);
    $("maAdvice").textContent = off
      ? `Play ${DSP.noteName(clip.midi)} to match the clip. Tone only compares fairly on the same note.`
      : high < -4 ? "Your synth is darker than the clip. Try opening the filter."
      : high > 4 ? "Your synth is brighter than the clip. Try closing the filter."
      : low < -4 ? "The brightness is close, but your synth is thinner. Try adding a lower oscillator or the bass boost."
      : low > 4 ? "The brightness is close, but your synth is heavier in the lows. Try raising the high-pass filter."
      : "The overall tone is close. Compare the attack and movement by ear next.";
  }
  paintTone();
}
function paintTone() {
  const { g, w, h } = brush($("maSpectrum")), wide = w - PAD.l - PAD.r, tall = h - PAD.t - PAD.b;
  const X = f => PAD.l + Math.log(f / LOW) / Math.log(HIGH / LOW) * wide;
  const Y = db => PAD.t + Math.max(0, Math.min(1, db / FLOOR)) * tall;
  g.font = "12px 'Segoe UI', system-ui, sans-serif"; g.textBaseline = "middle"; g.lineWidth = 1;
  g.strokeStyle = colour("--line"); g.fillStyle = colour("--soft");
  g.textAlign = "right";
  for (const db of [0, -20, -40, -60]) {
    g.beginPath(); g.moveTo(PAD.l, Y(db)); g.lineTo(w - PAD.r, Y(db)); g.stroke();
    g.fillText(`${db} dB`, PAD.l - 6, Y(db));
  }
  g.textAlign = "center";
  for (const f of w < 420 ? [100, 1000, 10000] : [50, 100, 200, 500, 1000, 2000, 5000, 10000]) g.fillText(hz(f), X(f), h - PAD.b / 2);
  if (hover !== null) { g.beginPath(); g.moveTo(X(POINTS[hover]), PAD.t); g.lineTo(X(POINTS[hover]), PAD.t + tall); g.stroke(); }
  g.lineWidth = 2; g.lineJoin = "round";
  for (const who of ["clip", "synth"]) {
    if (!curves[who]) continue;
    g.strokeStyle = colour("--" + who); g.beginPath();
    curves[who].forEach((db, i) => g[i ? "lineTo" : "moveTo"](X(POINTS[i]), Y(db)));
    g.stroke();
  }
  const say = v => v <= FLOOR ? "silent" : `${v.toFixed(0)} dB`;
  $("maReadout").textContent = hover === null ? "Point at the chart to read values."
    : `${hz(POINTS[hover])}: clip ${say(curves.clip[hover])}${curves.synth ? `, synth ${say(curves.synth[hover])}` : ""}`;
}
$("maSpectrum").onpointermove = e => {
  const at = (e.offsetX - PAD.l) / ($("maSpectrum").clientWidth - PAD.l - PAD.r);
  hover = Math.max(0, Math.min(POINTS.length - 1, Math.round(at * (POINTS.length - 1)))); paintTone();
};
$("maSpectrum").onpointerleave = () => { hover = null; paintTone(); };
const redraw = () => { if (visible() && sound) { drawWaveform(run ? position() : null); paintTone(); } };
addEventListener("resize", redraw);
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", redraw);

/* ---- keys and tabs ---- */
addEventListener("keydown", e => {
  if (!visible() || !sound || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest("input:not([type=range]):not([type=radio]):not([type=checkbox]), select, textarea")) return;
  if (e.key === " " && !e.target.closest("button, input")) { e.preventDefault(); $("maPlay").click(); }
  else if (e.key.toLowerCase() === "a" && synth) chooseListen(listen === "clip" ? "synth" : "clip");
});
document.querySelectorAll("[name=view]").forEach(r => r.addEventListener("change", () => {
  const here = document.querySelector("[name=view]:checked").value === "match";
  $("matchView").hidden = !here;
  if (here) { refreshSounds(); redraw(); if (wanted) connect(); }
  else { if (run) stop(); if (synth) disconnect(); }
}));
setGain(0); showNote("Synth", null, "Not connected");
})();
