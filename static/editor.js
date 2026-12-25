/* Compilation tab. Shares $, api, showTime, parseTime and player with index.html. */
(() => {
const SAVE_KEY = "compilation", MIN = 0.1;
const screens = [...document.querySelectorAll("#edScreen video")];
let library = [], items = [], selected = null;   // items: {key, id, in, out, vol}
let undo = [], redo = [];
let time = 0, index = 0, front = 0, playing = false, scale = 10;
let audio = null, gains = [];

const clipOf = item => library.find(c => c.id === item.id);
const len = item => item.out - item.in;
const total = () => items.reduce((s, i) => s + len(i), 0);
const startOf = n => items.slice(0, n).reduce((s, i) => s + len(i), 0);
const round = t => Math.round(t * 100) / 100;
const current = () => items.find(i => i.key === selected);
const tell = text => { $("edMessage").textContent = text || ""; $("edMessage").hidden = !text; };
function el(tag, props = {}, ...kids) { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; }

/* ---- saving and undo ---- */
const snapshot = () => JSON.stringify(items);
const save = () => localStorage.setItem(SAVE_KEY, snapshot());
function edit(change) {
  pause();
  const before = snapshot();
  change();
  if (snapshot() !== before) { undo.push(before); redo = []; if (undo.length > 100) undo.shift(); }
  save(); render(); seek(time);
}
function step(from, to) {
  if (!from.length) return;
  pause(); to.push(snapshot()); items = JSON.parse(from.pop());
  save(); render(); seek(time);
}

/* ---- library ---- */
window.refreshLibrary = async () => {
  try { library = await api("/api/library"); } catch (e) { return tell(e.message); }
  const known = items.filter(clipOf);
  if (known.length !== items.length) { items = known; save(); }
  const mb = library.reduce((s, c) => s + c.size, 0) / 1048576;
  $("edLibraryNote").textContent = library.length
    ? `${library.length} saved, using ${mb < 1000 ? mb.toFixed(0) + " MB" : (mb / 1024).toFixed(1) + " GB"}. You can also drop videos here.`
    : "MP4s you download from now on show up here. For older ones, use Add from computer or drop them here.";
  $("edLibrary").replaceChildren(...library.map(c => {
    const add = el("button", { type: "button", textContent: "Add to line" });
    add.setAttribute("aria-label", `Add ${c.name} to line`);
    add.onclick = () => edit(() => {
      const item = { key: crypto.randomUUID(), id: c.id, in: 0, out: c.duration, vol: 1 };
      time = total(); items.push(item); selected = item.key;
    });
    const del = el("button", { type: "button", textContent: "Delete" });
    del.setAttribute("aria-label", `Delete ${c.name}`);
    del.onclick = () => removeClip(c);
    return el("li", {}, el("img", { src: `/api/library/${c.id}/thumb`, alt: "", loading: "lazy" }),
      el("p", { textContent: c.name, title: c.name }),
      el("div", { className: "row" }, el("span", { className: "soft ed-num", textContent: showTime(c.duration) }), add, del));
  }));
  render(); seek(time);
};
async function removeClip(c) {
  const used = items.some(i => i.id === c.id) ? " It will also come off your line." : "";
  if (!confirm(`Delete "${c.name}" from this app?${used} This can't be undone. Copies in your Downloads folder aren't touched.`)) return;
  pause();
  for (const v of screens) if (v.dataset.id === c.id) { v.removeAttribute("src"); v.load(); delete v.dataset.id; }
  try {
    await api2(`/api/library/${c.id}`, { method: "DELETE" });
    undo = []; redo = [];   // older versions of the line may use the deleted clip
    tell("");
  } catch (e) { tell(e.message); }
  refreshLibrary();
}
async function api2(path, options) {
  let res;
  try { res = await fetch(path, options); } catch { throw new Error("The converter isn't running. Open \"Start converter\" again."); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}
async function addFiles(files) {
  const problems = [];
  $("edPick").disabled = true;
  for (const [n, f] of [...files].entries()) {
    $("edPick").textContent = `Adding ${n + 1} of ${files.length}…`;
    try { await api2(`/api/library?name=${encodeURIComponent(f.name)}`, { method: "PUT", body: f }); }
    catch (e) { problems.push(`${f.name}: ${e.message}`); }
  }
  $("edPick").disabled = false; $("edPick").textContent = "Add from computer";
  await refreshLibrary();
  tell(problems.join(" "));
}
$("edPick").onclick = () => $("edFiles").click();
$("edFiles").onchange = async () => { await addFiles($("edFiles").files); $("edFiles").value = ""; };
const shelf = document.querySelector(".ed-library");
addEventListener("dragover", e => {
  if ($("editorView").hidden || !e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault(); shelf.classList.add("over");
});
addEventListener("dragleave", e => { if (!e.relatedTarget) shelf.classList.remove("over"); });
addEventListener("drop", e => {
  if ($("editorView").hidden || !e.dataTransfer?.files.length) return;
  e.preventDefault(); shelf.classList.remove("over"); addFiles(e.dataTransfer.files);
});

/* ---- preview: two players take turns so the next clip is ready in time ---- */
function setGain(n, vol) {
  if (gains[n]) gains[n].gain.value = vol; else screens[n].volume = Math.min(1, vol);
}
function cue(n, item, offset) {
  const v = screens[n];
  if (v.dataset.id !== item.id) { v.dataset.id = item.id; v.src = `/api/library/${item.id}/file`; }
  v.currentTime = Math.min(item.in + offset, item.out - 0.03);
  setGain(n, item.vol);
}
function cueNext() { if (items[index + 1]) cue(1 - front, items[index + 1], 0); }
function seek(t) {
  time = Math.max(0, Math.min(t, total()));
  $("edEmpty").hidden = !!items.length;
  screens.forEach((v, n) => v.classList.toggle("on", !!items.length && n === front));
  if (items.length) {
    let left = time; index = 0;
    while (index < items.length - 1 && left >= len(items[index]) - 1e-6) left -= len(items[index++]);
    cue(front, items[index], left);
    if (playing) { screens[1 - front].pause(); screens[front].play().catch(playFailed); cueNext(); }
  }
  drawHead();
}
function playFailed(e) {
  if (e.name === "AbortError") return;
  pause(); tell("Your browser can't preview this clip, but it will still export.");
}
function play() {
  if (!items.length) return;
  if (!audio) {   // lets quiet clips be boosted past 100%
    audio = new AudioContext();
    gains = screens.map(v => {
      const g = audio.createGain(); v.volume = 1;
      audio.createMediaElementSource(v).connect(g).connect(audio.destination); return g;
    });
  }
  audio.resume();
  playing = true; $("edPlay").textContent = "Pause";
  seek(time >= total() - 0.05 ? 0 : time);
  requestAnimationFrame(tick);
}
function pause() {
  playing = false; screens.forEach(v => v.pause()); $("edPlay").textContent = "Play";
}
function tick() {
  if (!playing) return;
  const v = screens[front], item = items[index];
  if (!v.seeking && v.readyState) {
    time = startOf(index) + Math.max(0, Math.min(v.currentTime - item.in, len(item)));
    if (v.ended || v.currentTime >= item.out - 0.02) {
      if (index === items.length - 1) { pause(); time = total(); drawHead(); return; }
      v.pause(); index++; front = 1 - front;
      screens[front].classList.add("on"); v.classList.remove("on");
      screens[front].play().catch(playFailed);
      cueNext();
    }
  }
  drawHead(true);
  requestAnimationFrame(tick);
}
$("edPlay").onclick = () => playing ? pause() : play();
document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); });

/* ---- the line ---- */
function drawHead(follow) {
  const x = time * scale, box = $("edScroll");
  $("edHead").style.transform = `translateX(${x}px)`;
  $("edHead").hidden = !items.length;
  $("edClock").textContent = `${showTime(Math.floor(time * 10) / 10)} / ${showTime(total())}`;
  if (follow && (x > box.scrollLeft + box.clientWidth - 20 || x < box.scrollLeft)) box.scrollLeft = x - 40;
}
function render() {
  const sum = total(), box = $("edScroll");
  const fit = Math.min(80, (box.clientWidth - 12) / (sum || 1));
  scale = fit * 2 ** $("edZoom").value;
  const width = sum * scale;
  const hadFocus = document.activeElement?.classList.contains("ed-item");
  $("edRuler").style.width = $("edTrack").style.width = width + "px";
  const gap = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].find(g => g * scale >= 70) || 7200;
  const marks = [];
  for (let t = 0; t < sum; t += gap) {
    const m = el("span", { textContent: showTime(t) }); m.style.left = t * scale + "px"; marks.push(m);
  }
  $("edRuler").replaceChildren(...marks);
  let at = 0;
  const boxes = items.map((item, n) => {
    const clip = clipOf(item), d = el("div", { className: "ed-item", tabIndex: 0, title: clip?.name || "" });
    d.dataset.key = item.key;
    d.setAttribute("role", "button");
    d.setAttribute("aria-label", `Clip ${n + 1}: ${clip?.name}, ${showTime(len(item))}`);
    d.setAttribute("aria-pressed", item.key === selected);
    d.classList.toggle("sel", item.key === selected);
    d.style.left = at * scale + "px"; d.style.width = len(item) * scale + "px";
    d.style.backgroundImage = `url(/api/library/${item.id}/thumb)`;
    d.append(el("i"), el("b", { textContent: `${showTime(len(item))}  ${clip?.name || ""}` }), el("i"));
    at += len(item);
    return d;
  });
  if (!boxes.length) boxes.push(el("p", { className: "soft", textContent: "Use Add to line on a clip above to start your compilation." }));
  $("edTrack").replaceChildren(...boxes);
  if (hadFocus) document.querySelector(".ed-item.sel")?.focus({ preventScroll: true });

  const sel = current(), n = items.indexOf(sel);
  $("edClip").hidden = !sel;
  if (sel) {
    $("edClipName").textContent = clipOf(sel)?.name || "";
    $("edIn").value = showTime(sel.in); $("edOut").value = showTime(sel.out);
    $("edVol").value = sel.vol; $("edVolText").textContent = Math.round(sel.vol * 100) + "%";
    $("edLeft").disabled = n === 0; $("edRight").disabled = n === items.length - 1;
  }
  for (const id of ["edPlay", "edSplit", "edClear", "edGo"]) $(id).disabled = !items.length;
  $("edUndo").disabled = !undo.length; $("edRedo").disabled = !redo.length;
  drawHead();
}
const xOf = e => e.clientX - $("edScroll").getBoundingClientRect().left + $("edScroll").scrollLeft;
function track(move, up) {
  const end = e => {
    removeEventListener("pointermove", move); removeEventListener("pointerup", end); removeEventListener("pointercancel", end);
    up(e, e.type === "pointercancel");
  };
  addEventListener("pointermove", move); addEventListener("pointerup", end); addEventListener("pointercancel", end);
}
$("edRuler").onpointerdown = e => {
  if (!items.length) return;
  pause(); seek(xOf(e) / scale);
  track(m => seek(xOf(m) / scale), () => {});
};
$("edTrack").onpointerdown = e => {
  const box = e.target.closest(".ed-item");
  if (!box || e.button) return;
  const item = items.find(i => i.key === box.dataset.key), x0 = xOf(e);
  if (e.target.tagName === "I") {
    e.preventDefault(); return trim(item, e.target === box.querySelector("i") ? "in" : "out", x0);
  }
  let dragging = false, to = 0;
  track(m => {
    if (!dragging && Math.abs(xOf(m) - x0) < 6) return;
    if (!dragging) { dragging = true; pause(); box.classList.add("moving"); $("edDrop").hidden = false; }
    const t = xOf(m) / scale;
    to = items.findIndex((it, n) => t < startOf(n) + len(it) / 2);
    if (to < 0) to = items.length;
    $("edDrop").style.transform = `translateX(${startOf(to) * scale - 2}px)`;
    const r = $("edScroll").getBoundingClientRect();
    if (m.clientX > r.right - 30) $("edScroll").scrollLeft += 12;
    if (m.clientX < r.left + 30) $("edScroll").scrollLeft -= 12;
  }, (_, cancelled) => {
    $("edDrop").hidden = true;
    if (dragging && !cancelled) moveTo(item, to);
    else if (dragging) render();
    else if (!cancelled) { pause(); selected = item.key; render(); seek(x0 / scale); }
  });
};
function moveTo(item, to) {
  edit(() => {
    const from = items.indexOf(item);
    items.splice(from, 1); items.splice(to > from ? to - 1 : to, 0, item);
    selected = item.key; time = startOf(items.indexOf(item));
  });
}
function trim(item, side, x0) {
  pause();
  const before = snapshot(), was = item[side], px = scale, max = clipOf(item).duration;
  track(m => {
    const t = round(was + (xOf(m) - x0) / px);
    item[side] = side === "in" ? Math.max(0, Math.min(t, item.out - MIN)) : Math.min(max, Math.max(t, item.in + MIN));
    render();
    seek(startOf(items.indexOf(item)) + (side === "in" ? 0 : len(item) - 0.04));
  }, () => {
    if (snapshot() !== before) { undo.push(before); redo = []; }
    save(); render();
  });
}
$("edTrack").addEventListener("keydown", e => {
  const box = e.target.closest(".ed-item");
  if (box && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault(); e.stopPropagation(); pause(); selected = box.dataset.key;
    render(); seek(startOf(items.indexOf(current())));
  }
});

/* ---- buttons ---- */
for (const [id, side] of [["edIn", "in"], ["edOut", "out"]]) {
  $(id).onchange = () => {
    const item = current(), t = parseTime($(id).value), max = clipOf(item).duration;
    const next = { ...item, [side]: Math.min(t ?? -1, max) };
    if (t === null || len(next) < MIN - 1e-6) {
      tell(t === null ? "Enter times like 1:23 or 1:02:03." : "The end has to be after the start.");
      return render();
    }
    tell(""); edit(() => { item[side] = next[side]; });
  };
}
$("edVol").oninput = () => {
  const vol = +$("edVol").value; $("edVolText").textContent = Math.round(vol * 100) + "%";
  if (items[index]?.key === selected) setGain(front, vol);
};
$("edVol").onchange = () => { const vol = +$("edVol").value; edit(() => { current().vol = vol; }); };
$("edLeft").onclick = () => { const i = current(); moveTo(i, items.indexOf(i) - 1); };
$("edRight").onclick = () => { const i = current(); moveTo(i, items.indexOf(i) + 2); };
$("edCopy").onclick = () => edit(() => {
  const i = current(), copy = { ...i, key: crypto.randomUUID() };
  items.splice(items.indexOf(i) + 1, 0, copy); selected = copy.key;
});
const removeSelected = () => current() && edit(() => { items.splice(items.indexOf(current()), 1); selected = null; });
$("edRemove").onclick = removeSelected;
function split() {
  if (!items.length) return;
  pause();
  const item = items[index], cut = round(item.in + time - startOf(index));
  if (cut - item.in < MIN || item.out - cut < MIN) return tell("Move the red line inside a clip, then split.");
  tell("");
  edit(() => {
    const second = { ...item, key: crypto.randomUUID(), in: cut };
    item.out = cut; items.splice(index + 1, 0, second); selected = second.key;
  });
}
$("edSplit").onclick = split;
$("edUndo").onclick = () => step(undo, redo);
$("edRedo").onclick = () => step(redo, undo);
$("edClear").onclick = () => edit(() => { items = []; selected = null; });
$("edZoom").oninput = () => { render(); $("edScroll").scrollLeft = time * scale - $("edScroll").clientWidth / 2; };
$("edSize").onchange = () => { $("edScreen").className = "ed-screen " + $("edSize").value; };
addEventListener("resize", () => { if (!$("editorView").hidden) render(); });
addEventListener("keydown", e => {
  if ($("editorView").hidden || e.target.closest("input:not([type=range]):not([type=radio]), select, textarea")) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === "z") { e.preventDefault(); e.shiftKey ? step(redo, undo) : step(undo, redo); }
  else if ((e.ctrlKey || e.metaKey) && key === "y") { e.preventDefault(); step(redo, undo); }
  else if (e.ctrlKey || e.metaKey || e.altKey) return;
  else if (key === " " && !e.target.closest("button")) { e.preventDefault(); playing ? pause() : play(); }
  else if (key === "delete" || key === "backspace") removeSelected();
  else if (key === "s") split();
});

/* ---- export ---- */
$("edExport").onsubmit = async e => {
  e.preventDefault();
  if (!items.length) return;
  pause(); tell("");
  const name = el("strong", { textContent: $("edName").value.trim() || "My compilation" });
  const note = el("p", { className: "soft", textContent: "Starting" }), bar = el("progress", { max: 100 });
  const stop = el("button", { type: "button", textContent: "Cancel" });
  $("edJobs").prepend(el("div", { className: "job" }, name, note, bar, stop));
  try {
    const { id } = await api("/api/export", { items, size: $("edSize").value, name: $("edName").value });
    stop.onclick = () => { stop.disabled = true; api2(`/api/jobs/${id}`, { method: "DELETE" }).catch(() => {}); };
    for (;;) {
      const job = await api(`/api/jobs/${id}`);
      if (job.status === "error") throw new Error(job.error);
      if (job.status === "done") {
        const link = el("a", { href: `/api/jobs/${id}/file`, download: job.name, textContent: "Save again" });
        name.textContent = job.name;
        note.textContent = `Saved to your browser's downloads (${(job.size / 1048576).toFixed(1)} MB). `;
        note.append(link); bar.remove(); stop.remove(); link.click();
        return;
      }
      note.textContent = job.stage + (job.percent == null ? "…" : ` (${Math.round(job.percent)}%)`);
      if (job.percent == null) bar.removeAttribute("value"); else bar.value = job.percent;
      await new Promise(r => setTimeout(r, 500));
    }
  } catch (err) {
    note.textContent = err.message; note.classList.add("bad"); bar.remove(); stop.remove();
  }
};

/* ---- switching tabs ---- */
document.querySelectorAll("[name=view]").forEach(r => r.addEventListener("change", () => {
  const view = document.querySelector("[name=view]:checked").value, editing = view === "compilation";
  $("downloadView").hidden = view !== "download"; $("editorView").hidden = !editing;
  document.body.classList.toggle("editing", view !== "download");
  if (view === "download") drawWave(); else player?.pauseVideo?.();
  if (editing) refreshLibrary(); else pause();
}));
document.querySelector("[name=view][value=download]").checked = true;
try { items = JSON.parse(localStorage.getItem(SAVE_KEY)) || []; } catch { items = []; }
})();
