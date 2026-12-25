/* Sound measurements: spectrum, loudness and note detection. No page code in here. */
const DSP = (() => {
const SIZE = 8192;
const hann = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
const cos = Float64Array.from({ length: SIZE / 2 }, (_, i) => Math.cos(2 * Math.PI * i / SIZE));
const sin = Float64Array.from({ length: SIZE / 2 }, (_, i) => Math.sin(2 * Math.PI * i / SIZE));

/* Power in each frequency bin of up to SIZE samples from `at`. */
function power(data, at = 0) {
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE);
  for (let i = 0; i < SIZE; i++) re[i] = (data[at + i] || 0) * hann[i];
  for (let i = 1, j = 0; i < SIZE; i++) {
    let bit = SIZE >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
  }
  for (let len = 2; len <= SIZE; len <<= 1) {
    const half = len >> 1, step = SIZE / len;
    for (let i = 0; i < SIZE; i += len) for (let k = 0; k < half; k++) {
      const c = cos[k * step], s = -sin[k * step], a = i + k, b = a + half;
      const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
      re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
    }
  }
  const out = new Float64Array(SIZE / 2);
  const scale = 2 / (SIZE * SIZE * 0.375);   // so the bins add up to the mean square
  for (let i = 1; i < out.length; i++) out[i] = (re[i] * re[i] + im[i] * im[i]) * scale;
  return out;
}
const sum = p => { let s = 0; for (const v of p) s += v; return s; };

/* Loudness with the ear's weighting (roughly the K curve used for broadcast). Linear, not dB. */
function loudness(p, rate) {
  let total = 0;
  for (let i = 1; i < p.length; i++) {
    const f2 = (i * rate / SIZE) ** 2;
    total += p[i] * f2 / (f2 + 38 * 38) * (1 + 1.51 * f2 / (f2 + 1680 * 1680));
  }
  return total;
}
/* Average, ignoring anything well below the loudest moment (gaps, tails). */
function gatedMean(values) {
  const top = Math.max(0, ...values), kept = values.filter(v => v > top / 10);
  return kept.length ? kept.reduce((a, b) => a + b, 0) / kept.length : 0;
}

/* Share of the sound between two frequencies, reading between bins. */
function shares(p, rate) {
  const cum = new Float64Array(p.length + 1);
  for (let i = 0; i < p.length; i++) cum[i + 1] = cum[i] + p[i];
  const total = cum[p.length] || 1;
  const upTo = f => {
    const x = Math.max(0, Math.min(p.length, f * SIZE / rate + 0.5)), i = Math.floor(x);
    return cum[i] + (i < p.length ? p[i] * (x - i) : 0);
  };
  return (lo, hi) => 10 * Math.log10(Math.max(1e-12, (upTo(hi) - upTo(lo)) / total));
}

/* The one note being played, or null for chords, noise and silence. */
function note(data, rate, at = 0, p = power(data, at)) {
  const total = sum(p);
  if (total < 1e-7) return null;
  const W = 2048, max = Math.min(Math.floor(rate / 26), SIZE - W - 1), min = Math.floor(rate / 4300);
  const offset = at + (SIZE - W - max >> 1);
  const x = i => data[offset + i] || 0;
  const nsdf = new Float64Array(max + 1);
  let e0 = 0, e1 = 0;
  for (let i = 0; i < W; i++) e0 += x(i) ** 2;
  e1 = e0;
  const buf = Float64Array.from({ length: W + max + 1 }, (_, i) => x(i));
  for (let lag = 0; lag <= max; lag++) {
    let c = 0;
    for (let i = 0; i < W; i++) c += buf[i] * buf[i + lag];
    nsdf[lag] = 2 * c / (e0 + e1 || 1);
    e1 += buf[lag + W] ** 2 - buf[lag] ** 2;
  }
  let lag = 1;
  while (lag < max && nsdf[lag] > 0) lag++;
  const tops = [];
  while (lag < max) {
    while (lag < max && nsdf[lag] <= 0) lag++;
    let best = lag;
    while (lag < max && nsdf[lag] > 0) { if (nsdf[lag] > nsdf[best]) best = lag; lag++; }
    if (best >= min && best < max && nsdf[best] >= nsdf[best - 1] && nsdf[best] >= nsdf[best + 1]) tops.push(best);
  }
  if (!tops.length) return null;
  const high = Math.max(...tops.map(t => nsdf[t]));
  if (high < 0.8) return null;
  const peak = i => {
    const a = nsdf[i - 1], b = nsdf[i], c = nsdf[i + 1], d = a - 2 * b + c;
    return i + (d ? (a - c) / (2 * d) : 0);
  };
  let period = peak(tops.find(t => nsdf[t] >= 0.93 * high));
  // Measure across more cycles for a finer reading on high notes.
  for (let m = 2; m <= 16 && period * m < max - 3; m *= 2) {
    let i = Math.round(period * m);
    for (let n = 0; n < 3; n++) { if (nsdf[i + 1] > nsdf[i]) i++; else if (nsdf[i - 1] > nsdf[i]) i--; }
    period = peak(i) / m;
  }
  const f = rate / period;
  // A chord also repeats, but far below its real notes: insist on energy at the note itself.
  let low = 0;
  for (const h of [1, 2, 3]) {
    const c = f * h * SIZE / rate;
    for (let i = Math.max(1, Math.round(c - 2)); i <= Math.round(c + 2) && i < p.length; i++) low += p[i];
  }
  if (low < 0.06 * total) return null;
  return { hz: f, midi: 69 + 12 * Math.log2(f / 440) };
}
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const noteName = midi => { const n = Math.round(midi); return NAMES[(n % 12 + 12) % 12] + (Math.floor(n / 12) - 1); };

/* Average spectrum, loudness and main note of part of a recording. */
function measure(data, rate, from, to) {
  const a = Math.floor(from * rate), room = Math.max(0, Math.floor((to - from) * rate) - SIZE);
  const count = room ? Math.min(40, Math.ceil(room / 2048) + 1) : 1;
  const part = room ? data : data.slice(a, Math.floor(to * rate)), base = room ? a : 0;
  const mean = new Float64Array(SIZE / 2), loud = [], notes = {};
  for (let n = 0; n < count; n++) {
    const at = base + (count > 1 ? Math.floor(room * n / (count - 1)) : 0), p = power(part, at);
    for (let i = 0; i < mean.length; i++) mean[i] += p[i] / count;
    loud.push(loudness(p, rate));
    const found = note(part, rate, at, p);
    if (found) (notes[Math.round(found.midi)] ??= []).push(found.midi);
  }
  const main = Object.values(notes).sort((x, y) => y.length - x.length)[0];
  const midi = main && main.length >= count / 3 ? main.sort((x, y) => x - y)[main.length >> 1] : null;
  return { power: mean, loud: gatedMean(loud), midi };
}
return { SIZE, power, sum, loudness, gatedMean, shares, note, noteName, measure };
})();
