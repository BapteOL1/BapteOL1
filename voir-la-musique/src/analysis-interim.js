/*
 * Voir la musique — analysis-interim.js
 * A compact whole-track analyser with the same interface as analysis.js. The page uses it when
 * analysis.js is absent or not finished. It is made for music with a steady pulse (house, disco,
 * techno, pop): ONE tempo for the whole track, a 4/4 bar, sections cut on bar lines.
 *
 *   LS.analysisInterim.analyze(audio, {onProgress(fraction, label)}) → Promise<TrackAnalysis>
 *   LS.analysisInterim.createSampler(analysis) → {sample(t, music), reset()}
 *   LS.analysisInterim.adjustGrid(analysis, {tempoScale, beatShift, offsetSec}) → TrackAnalysis
 *
 * Pipeline
 *   1. listen     one STFT pass (46 ms window, 10 ms hop): loudness, 6 bands, 32 display bins
 *   2. onsets     rise of the log spectrum in three regions → kicks, snares/claps, hats
 *   3. tempo      autocorrelation picks the octave, then every period within ±3 % is tried by folding
 *                 the onsets onto one beat; a regression on the hits near the grid fixes period and phase
 *   4. downbeat   the beat (of four) on which the music changes most often
 *   5. sections   bar-by-bar features → change points on bar lines → intro / groove / build / drop / break / outro
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});
  if ((!LS.SECTION || !LS.dsp) && typeof require === 'function') {
    require('./core.js');
    require('./dsp.js');
  }
  const dsp = LS.dsp;
  const SECTION = LS.SECTION;

  const BANDS = 6;
  const BINS = LS.SPECTRUM_BINS;
  const HOP_SECONDS = 0.01;
  const MIN_BPM = 70;
  const MAX_BPM = 190;
  const PRIOR_BPM = 122;
  const PRIOR_OCTAVES = 0.6;
  /** Flux compares a frame with the one two hops earlier: its peak trails the attack by about one hop. */
  const FLUX_LAG = 2;
  const FLUX_DELAY = 0.008;

  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  /**
   * Hands the thread back between two slices of work. A message, not a timer: browsers hold the timers of
   * a hidden tab back to one a second, which would stretch an analysis of seconds into minutes.
   */
  const pause = () =>
    new Promise((resolve) => {
      if (typeof MessageChannel !== 'function') return setTimeout(resolve, 0);
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(0);
    });
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  /** p-th percentile of one column of a row-major table, on at most ~4000 evenly spaced rows. */
  function columnPercentile(table, stride, offset, rows, p) {
    const step = Math.max(1, Math.floor(rows / 4000));
    const tmp = new Float32Array(Math.ceil(rows / step));
    let n = 0;
    for (let i = 0; i < rows; i += step) tmp[n++] = table[i * stride + offset];
    return dsp.percentile(tmp, p, n);
  }

  // ── 1. listen ────────────────────────────────────────────────────────────────────────────────

  async function listen(mono, sampleRate, report) {
    // A window of about 46 ms whatever the sample rate (2048 samples at 44.1 kHz, 8192 at 192 kHz).
    const n = Math.max(256, 1 << Math.round(Math.log2(sampleRate * 0.046)));
    const hop = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
    const count = Math.floor(mono.length / hop) + 1;
    const half = n >> 1;
    const fft = dsp.createFFT(n);
    const win = dsp.hann(n);
    const frame = new Float32Array(n);
    const power = new Float32Array(fft.bins);
    const bandMap = dsp.bandBins(LS.BAND_EDGES, n, sampleRate);
    const binMap = dsp.bandBins(dsp.logEdges(BINS, LS.SPECTRUM_RANGE[0], LS.SPECTRUM_RANGE[1]), n, sampleRate);
    const rms = new Float32Array(count);
    const bands = new Float32Array(count * BANDS);
    const spec = new Float32Array(count * BINS);
    const bandRow = new Float32Array(BANDS);
    const binRow = new Float32Array(BINS);
    let winEnergy = 0;
    for (let j = 0; j < n; j++) winEnergy += win[j] * win[j];
    let last = now();
    for (let i = 0; i < count; i++) {
      // Frame i is centred on sample i · hop, so its time is exactly i · hop / sampleRate.
      const start = i * hop - half;
      let e = 0;
      for (let j = 0; j < n; j++) {
        const k = start + j;
        const v = k >= 0 && k < mono.length ? mono[k] * win[j] : 0;
        frame[j] = v;
        e += v * v;
      }
      rms[i] = Math.sqrt(e / winEnergy);
      fft.power(frame, power);
      bands.set(dsp.sumBands(power, bandMap, bandRow), i * BANDS);
      spec.set(dsp.sumBands(power, binMap, binRow), i * BINS);
      if ((i & 127) === 0 && now() - last > 40) {
        report(i / count);
        await pause();
        last = now();
      }
    }
    return { count, rate: sampleRate / hop, rms, bands, spec };
  }

  // ── 2. onsets ────────────────────────────────────────────────────────────────────────────────

  /** Rise of the log spectrum in three regions, and their weighted sum (the onset envelope). */
  function spectralFlux(frames) {
    const { count, spec } = frames;
    const edges = dsp.logEdges(BINS, LS.SPECTRUM_RANGE[0], LS.SPECTRUM_RANGE[1]);
    const region = new Uint8Array(BINS); // 0 low (kick), 1 mid (snare, clap), 2 high (hats), 3 unused
    const ref = new Float32Array(BINS);
    let top = 0;
    for (let b = 0; b < BINS; b++) {
      const centre = Math.sqrt(edges[b] * edges[b + 1]);
      region[b] = centre < 160 ? 0 : centre >= 250 && centre < 3500 ? 1 : centre >= 6000 ? 2 : 3;
      ref[b] = columnPercentile(spec, BINS, b, count, 0.95);
      if (ref[b] > top) top = ref[b];
    }
    // No band is measured against less than a thousandth of the loudest one: in a band the music leaves
    // empty, the noise floor would otherwise be read as hits.
    for (let b = 0; b < BINS; b++) ref[b] = Math.max(ref[b], top * 1e-3, 1e-20);
    const log = new Float32Array(count * BINS);
    for (let i = 0; i < count; i++) {
      for (let b = 0; b < BINS; b++) log[i * BINS + b] = Math.log(1 + (100 * spec[i * BINS + b]) / ref[b]);
    }
    const low = new Float32Array(count);
    const mid = new Float32Array(count);
    const high = new Float32Array(count);
    const all = new Float32Array(count);
    const sums = [0, 0, 0, 0];
    for (let i = FLUX_LAG; i < count; i++) {
      sums[0] = sums[1] = sums[2] = sums[3] = 0;
      for (let b = 0; b < BINS; b++) {
        const d = log[i * BINS + b] - log[(i - FLUX_LAG) * BINS + b];
        if (d > 0) sums[region[b]] += d;
      }
      low[i] = sums[0];
      mid[i] = sums[1];
      high[i] = sums[2];
      all[i] = 2 * sums[0] + sums[1] + 0.5 * sums[2] + 0.5 * sums[3];
    }
    return { low, mid, high, all, ref };
  }

  /** Local maxima of a flux curve that stand out of their surroundings → {times, values}. */
  function pickPeaks(flux, count, rate, floorRatio) {
    const reach = Math.max(1, Math.round(0.04 * rate));
    const span = Math.round(0.5 * rate);
    const top = dsp.percentile(flux, 0.985, count);
    const times = [];
    const values = [];
    if (!(top > 0)) return { times: new Float64Array(0), values: new Float32Array(0) };
    const prefix = new Float64Array(count + 1);
    for (let i = 0; i < count; i++) prefix[i + 1] = prefix[i] + flux[i];
    // An absolute floor as well: a track without drums has no peak worth keeping, whatever its "top" is.
    const floor = Math.max(top * floorRatio, 1);
    for (let i = 1; i < count - 1; i++) {
      const v = flux[i];
      if (v < floor) continue;
      const a = Math.max(0, i - span);
      const b = Math.min(count, i + span + 1);
      if (v < 1.7 * ((prefix[b] - prefix[a]) / (b - a))) continue;
      let isPeak = true;
      for (let k = 1; k <= reach && isPeak; k++) {
        if (i - k >= 0 && flux[i - k] > v) isPeak = false;
        if (i + k < count && flux[i + k] >= v) isPeak = false;
      }
      if (!isPeak) continue;
      const l = flux[i - 1];
      const r = flux[i + 1];
      const curve = l - 2 * v + r;
      const shift = curve < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / curve)) : 0;
      times.push(Math.max(0, (i + shift) / rate - FLUX_DELAY));
      values.push(v);
    }
    return { times: Float64Array.from(times), values: Float32Array.from(values) };
  }

  /** Raw peak values → strengths where a solid hit of this kind is about 0.8. */
  function toOnsets(peaks) {
    const strengths = new Float32Array(peaks.values.length);
    const solid = dsp.percentile(peaks.values, 0.5) || 1;
    for (let i = 0; i < strengths.length; i++) strengths[i] = clamp01((0.8 * peaks.values[i]) / solid);
    return { times: peaks.times, strengths };
  }

  function subset(peaks, keep) {
    const times = [];
    const values = [];
    for (let i = 0; i < peaks.times.length; i++) {
      if (keep(i)) {
        times.push(peaks.times[i]);
        values.push(peaks.values[i]);
      }
    }
    return { times: Float64Array.from(times), values: Float32Array.from(values) };
  }

  /**
   * Low-end onsets are kicks and bass notes alike. A kick also clicks: keep the onsets whose rise in
   * the mids is in line with that of the low-end hits that fall on the beat (in music with a kick on
   * the beat those are mostly kicks, so they tell what a kick looks like in this track).
   */
  function keepKicks(peaks, mid, frames, grid, duration) {
    const n = peaks.times.length;
    if (!(grid.period > 0) || n < 8) return peaks;
    const { count, rate } = frames;
    const click = new Float32Array(n);
    const onBeat = [];
    for (let i = 0; i < n; i++) {
      const f = Math.round((peaks.times[i] + FLUX_DELAY) * rate);
      let m = 0;
      for (let k = Math.max(0, f - 2); k <= Math.min(count - 1, f + 2); k++) if (mid[k] > m) m = mid[k];
      click[i] = m;
      const x = (peaks.times[i] - grid.phase) / grid.period;
      if (Math.abs(x - Math.round(x)) * grid.period < 0.04) onBeat.push(m);
    }
    if (onBeat.length < 0.2 * (duration / grid.period)) return peaks;
    const floor = 0.35 * dsp.percentile(Float32Array.from(onBeat), 0.5);
    return subset(peaks, (i) => click[i] >= floor);
  }

  /**
   * A rise in the mids is a snare or a clap, or only the click of a kick. The first two bring real
   * energy between 500 Hz and 6 kHz, the click hardly any: keep the onsets that do.
   */
  function keepSnares(peaks, frames) {
    const n = peaks.times.length;
    if (n < 4) return peaks;
    const { count, rate, bands } = frames;
    const rise = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const f = Math.round((peaks.times[i] + FLUX_DELAY) * rate);
      let m = 0;
      for (let k = Math.max(FLUX_LAG, f - 2); k <= Math.min(count - 1, f + 2); k++) {
        const d = bands[k * BANDS + 3] + bands[k * BANDS + 4] - bands[(k - FLUX_LAG) * BANDS + 3] - bands[(k - FLUX_LAG) * BANDS + 4];
        if (d > m) m = d;
      }
      rise[i] = m;
    }
    const floor = 0.45 * dsp.percentile(rise, 0.85);
    return subset(peaks, (i) => rise[i] >= floor);
  }

  // ── 3. tempo and grid ────────────────────────────────────────────────────────────────────────

  /** Beat period in seconds from the autocorrelation of the onset envelope (decides the octave). */
  function coarsePeriod(envelope, count, rate) {
    const span = Math.round(0.5 * rate);
    const prefix = new Float64Array(count + 1);
    for (let i = 0; i < count; i++) prefix[i + 1] = prefix[i] + envelope[i];
    const x = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const a = Math.max(0, i - span);
      const b = Math.min(count, i + span + 1);
      const d = envelope[i] - (prefix[b] - prefix[a]) / (b - a);
      x[i] = d > 0 ? d : 0;
    }
    const lo = Math.floor((rate * 60) / MAX_BPM);
    const hi = Math.ceil((rate * 60) / MIN_BPM);
    const maxLag = Math.min(count - 1, hi * 4 + 3);
    const acf = new Float32Array(hi * 4 + 4);
    for (let lag = 1; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = lag; i < count; i++) s += x[i] * x[i - lag];
      acf[lag] = s / (count - lag);
    }
    const near = (lag, reach) => {
      let m = 0;
      for (let k = lag - reach; k <= lag + reach; k++) if (acf[k] > m) m = acf[k];
      return m;
    };
    let best = 0;
    let bestLag = 0;
    for (let lag = lo; lag <= hi; lag++) {
      const bpm = (rate * 60) / lag;
      const octaves = Math.log2(bpm / PRIOR_BPM) / PRIOR_OCTAVES;
      const score = (acf[lag] + 0.5 * near(lag * 2, 1) + 0.25 * near(lag * 4, 2)) * Math.exp(-0.5 * octaves * octaves);
      if (score > best) {
        best = score;
        bestLag = lag;
      }
    }
    return bestLag > 0 ? bestLag / rate : 0;
  }

  /** Fold weighted onset times onto one period: how sharply they pile up, and where. */
  function fold(times, weights, period, hist) {
    const bins = hist.length;
    hist.fill(0);
    for (let j = 0; j < times.length; j++) {
      const x = times[j] / period;
      const pos = (x - Math.floor(x)) * bins;
      const b = pos | 0;
      const f = pos - b;
      hist[b] += weights[j] * (1 - f);
      hist[b + 1 === bins ? 0 : b + 1] += weights[j] * f;
    }
    let best = -1;
    let at = 0;
    for (let b = 0; b < bins; b++) {
      const s = 0.5 * hist[(b + bins - 1) % bins] + hist[b] + 0.5 * hist[(b + 1) % bins];
      if (s > best) {
        best = s;
        at = b;
      }
    }
    return { score: best, at };
  }

  /** One period and phase for the whole track. `phase` is the time of a beat, in [0, period). */
  function fitGrid(coarse, beatHits, allHits, duration) {
    if (!(coarse > 0) || allHits.times.length < 8) return { period: 0, phase: 0, confidence: 0 };
    const hist = new Float64Array(48);
    // Weights: every onset counts, low-end hits count double (they are the ones the lights follow).
    const times = [];
    const weights = [];
    for (let i = 0; i < allHits.times.length; i++) {
      times.push(allHits.times[i]);
      weights.push(allHits.values[i]);
    }
    let period = coarse;
    let best = -1;
    for (let rel = -0.03; rel <= 0.03; rel += 0.00004) {
      const p = coarse * (1 + rel);
      const r = fold(times, weights, p, hist);
      if (r.score > best) {
        best = r.score;
        period = p;
      }
    }
    const r = fold(times, weights, period, hist);
    const bins = hist.length;
    const l = hist[(r.at + bins - 1) % bins];
    const c = hist[r.at];
    const rr = hist[(r.at + 1) % bins];
    let phase = ((r.at + (rr - l) / Math.max(1e-9, l + c + rr)) / bins) * period;

    // Regression on the hits that sit near the grid: t ≈ phase + k · period.
    const expected = duration / period;
    const use = beatHits.times.length >= 0.25 * expected ? beatHits : allHits;
    const tolerances = [0.05, 0.035, 0.025, 0.02];
    let onGrid = 0;
    for (let pass = 0; pass < tolerances.length; pass++) {
      const tol = Math.min(tolerances[pass], period * 0.2);
      let sw = 0, sk = 0, skk = 0, st = 0, skt = 0, n = 0;
      for (let j = 0; j < use.times.length; j++) {
        const t = use.times[j];
        const k = Math.round((t - phase) / period);
        if (Math.abs(t - (phase + k * period)) > tol) continue;
        const w = use.values[j];
        sw += w;
        sk += w * k;
        skk += w * k * k;
        st += w * t;
        skt += w * k * t;
        n++;
      }
      const det = sw * skk - sk * sk;
      if (n < 8 || !(Math.abs(det) > 1e-9)) break;
      const p = (sw * skt - sk * st) / det;
      if (!(Math.abs(p / period - 1) < 0.01)) break;
      period = p;
      phase = (st - p * sk) / sw;
      onGrid = n;
    }
    phase -= Math.floor(phase / period) * period;

    // Confidence: share of the onset weight that falls within 30 ms of an eighth-note position,
    // compared with what random timing would give, and scaled down when few beats carry a hit.
    const halfBeat = period / 2;
    let on = 0;
    let total = 0;
    for (let j = 0; j < times.length; j++) {
      const x = (times[j] - phase) / halfBeat;
      const d = Math.abs(x - Math.round(x)) * halfBeat;
      total += weights[j];
      if (d < 0.03) on += weights[j];
    }
    const chance = Math.min(0.9, 0.06 / halfBeat);
    const sharp = total > 0 ? clamp01((on / total - chance) / (1 - chance)) : 0;
    // A slow drift: a stretch of the track still has a sharp pulse at this tempo, but away from the grid.
    // A stretch without any pulse (a free intro, speech) says nothing about the grid and is left out.
    let steady = 1;
    for (let q = 0; q < 4; q++) {
      let c = 0;
      let s = 0;
      let w = 0;
      for (let j = 0; j < times.length; j++) {
        if (Math.min(3, Math.floor((times[j] / duration) * 4)) !== q) continue;
        const angle = (2 * Math.PI * (times[j] - phase)) / halfBeat;
        c += weights[j] * Math.cos(angle);
        s += weights[j] * Math.sin(angle);
        w += weights[j];
      }
      if (!(w > 0.1 * total) || Math.sqrt(c * c + s * s) < 0.3 * w) continue;
      const away = (Math.abs(Math.atan2(s, c)) / (2 * Math.PI)) * halfBeat;
      steady = Math.min(steady, clamp01(2 - away / 0.04));
    }
    const coverage = clamp01(onGrid / (0.3 * expected));
    return { period, phase, confidence: clamp01(sharp * 1.15) * (0.4 + 0.6 * coverage) * steady };
  }

  /**
   * A syncopated kick can pull the grid half a beat off. Snares and claps fall on beats, not between them:
   * when nearly all of them sit half-way between the beats of the grid, the grid moves by half a beat.
   */
  function backbeat(grid, snares, duration) {
    if (!(grid.period > 0)) return grid;
    let on = 0;
    let off = 0;
    let count = 0;
    for (let i = 0; i < snares.times.length; i++) {
      const x = (snares.times[i] - grid.phase) / grid.period;
      const f = x - Math.floor(x);
      if (f < 0.1 || f > 0.9) on += snares.values[i];
      else if (f > 0.4 && f < 0.6) {
        off += snares.values[i];
        count++;
      }
    }
    if (off > 4 * on && count >= Math.max(8, (0.1 * duration) / grid.period)) {
      const phase = grid.phase + grid.period / 2;
      grid.phase = phase - Math.floor(phase / grid.period) * grid.period;
    }
    return grid;
  }

  // ── 4 and 5. downbeat and sections ───────────────────────────────────────────────────────────

  const DIMS = 5; // energy, low end, mids, highs, kick present
  const WEIGHTS = [1, 1, 0.7, 0.7, 1.2];

  function beatFeatures(beats, period, playback, kicks) {
    const { rate, count, level, bands } = playback;
    const nb = beats.length;
    const f = new Float32Array(nb * DIMS);
    const solid = 0.4; // half the strength of the usual kick
    let cursor = 0;
    for (let k = 0; k < nb; k++) {
      const a = Math.max(0, Math.min(count - 1, Math.round(beats[k] * rate)));
      const b = Math.max(a + 1, Math.min(count, Math.round((beats[k] + period) * rate)));
      let e = 0, lo = 0, mi = 0, hi = 0;
      for (let i = a; i < b; i++) {
        e += level[i];
        lo += bands[i * BANDS] + bands[i * BANDS + 1];
        mi += bands[i * BANDS + 2] + bands[i * BANDS + 3];
        hi += bands[i * BANDS + 4] + bands[i * BANDS + 5];
      }
      const n = b - a;
      f[k * DIMS] = e / n;
      f[k * DIMS + 1] = lo / (2 * n);
      f[k * DIMS + 2] = mi / (2 * n);
      f[k * DIMS + 3] = hi / (2 * n);
      const from = beats[k] - 0.15 * period;
      const to = beats[k] + 0.15 * period;
      while (cursor < kicks.times.length && kicks.times[cursor] < from) cursor++;
      let hit = 0;
      for (let j = cursor; j < kicks.times.length && kicks.times[j] <= to; j++) {
        if (kicks.strengths[j] >= solid) hit = 1;
      }
      f[k * DIMS + 4] = hit;
    }
    return f;
  }

  /** Mean of `n` rows of a feature table starting at row `from` → out. */
  function meanRows(table, from, n, out) {
    out.fill(0);
    for (let i = from; i < from + n; i++) for (let d = 0; d < DIMS; d++) out[d] += table[i * DIMS + d];
    for (let d = 0; d < DIMS; d++) out[d] /= n;
    return out;
  }

  /** Weighted distance between the `w` rows before row `at` and the `w` rows from it. */
  function change(table, at, w, before, after) {
    meanRows(table, at - w, w, before);
    meanRows(table, at, w, after);
    let s = 0;
    for (let d = 0; d < DIMS; d++) s += WEIGHTS[d] * Math.abs(after[d] - before[d]);
    return s;
  }

  function findDownbeat(features, nb) {
    const before = new Float32Array(DIMS);
    const after = new Float32Array(DIMS);
    const score = [0, 0, 0, 0];
    for (let k = 4; k + 4 <= nb; k++) {
      const c = change(features, k, 4, before, after);
      score[k % 4] += c * c * c * c; // the few big changes decide, not the many small ones
    }
    let best = 0;
    for (let o = 1; o < 4; o++) if (score[o] > score[best] * 1.02) best = o;
    return best;
  }

  function buildSections(features, beats, downbeat, period, duration) {
    const nb = beats.length;
    const nBars = Math.max(1, Math.ceil((nb - downbeat) / 4));
    const bars = new Float32Array(nBars * DIMS);
    for (let b = 0; b < nBars; b++) {
      const from = downbeat + 4 * b;
      const n = Math.min(4, nb - from);
      for (let k = from; k < from + n; k++) for (let d = 0; d < DIMS; d++) bars[b * DIMS + d] += features[k * DIMS + d] / n;
    }

    // Change points: bar lines where the four bars after differ most from the four before.
    const before = new Float32Array(DIMS);
    const after = new Float32Array(DIMS);
    const novelty = new Float32Array(nBars);
    let top = 0;
    for (let b = 2; b <= nBars - 2; b++) {
      novelty[b] = change(bars, b, Math.min(4, b, nBars - b), before, after);
      if (novelty[b] > top) top = novelty[b];
    }
    const threshold = Math.max(0.28, 0.18 * top);
    const cuts = [0];
    for (let b = 2; b <= nBars - 2; b++) {
      const v = novelty[b];
      if (v < threshold) continue;
      if (v < novelty[b - 1] || v < novelty[b - 2] || v <= novelty[b + 1] || v <= (novelty[b + 2] || 0)) continue;
      if (b - cuts[cuts.length - 1] < 2) continue;
      cuts.push(b);
    }

    // The novelty curve looks four bars each way and can peak a few bars off a short passage (a two-bar
    // break before a drop). Each cut moves to the sharpest bar-to-bar change within three bars, when that
    // one is clearly sharper.
    for (let i = 1; i < cuts.length; i++) {
      const own = change(bars, cuts[i], 1, before, after);
      const lo = Math.max(cuts[i - 1] + 1, cuts[i] - 3);
      const hi = Math.min(i + 1 < cuts.length ? cuts[i + 1] - 1 : nBars - 2, cuts[i] + 3);
      let best = own;
      let at = cuts[i];
      for (let b = lo; b <= hi; b++) {
        const c = change(bars, b, 1, before, after);
        if (c > best) {
          best = c;
          at = b;
        }
      }
      if (best > 2 * own && best >= 0.6) cuts[i] = at;
    }
    const row = new Float32Array(DIMS);
    const stats = (from, to) => {
      meanRows(bars, from, to - from, row);
      const s = { from, to, bars: to - from, e: row[0], kick: row[4], rise: 0, type: '' };
      if (s.bars >= 2) {
        const h = s.bars >> 1;
        meanRows(bars, to - h, h, after);
        meanRows(bars, from, h, before);
        s.rise = after[0] + after[3] - before[0] - before[3];
      }
      return s;
    };
    let list = [];
    for (let i = 0; i < cuts.length; i++) list.push(stats(cuts[i], i + 1 < cuts.length ? cuts[i + 1] : nBars));

    // Does this music have a kick at all? If not, "with drums" falls back on loudness.
    let kicked = 0;
    for (let k = 0; k < nb; k++) kicked += features[k * DIMS + 4];
    const hasKick = kicked >= 0.15 * nb;
    let loudest = 1e-6;
    for (const s of list) if (s.e > loudest) loudest = s.e;
    // "With drums" is measured against the busiest passage: a half-time track has a kick on two beats in
    // four at its fullest, and that still counts.
    let densest = 0;
    for (const s of list) if (s.bars >= 2 && s.kick > densest) densest = s.kick;
    const kickFloor = 0.5 * Math.min(1, densest || 1);
    for (const s of list) s.full = hasKick ? s.kick >= kickFloor : s.e >= 0.6 * loudest;
    let peakLevel = 0;
    for (const s of list) if (s.full && s.e > peakLevel) peakLevel = s.e;
    if (!(peakLevel > 0)) peakLevel = loudest;
    // The drums coming back after a passage without them are a peak even when mixed a little quieter than
    // the loudest passage of the track.
    let drums = false;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const back = drums && !list[i - 1].full && list[i - 1].bars >= 2;
      s.peak = s.full && s.e >= (back ? 0.7 : 0.85) * peakLevel;
      if (s.full) drums = true;
    }

    // A long quiet stretch that ends on a peak: its last four bars are the build-up when they rise.
    const split = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const next = list[i + 1];
      if (!s.full && next && next.peak && s.bars >= 8) {
        const tail = stats(s.to - 4, s.to);
        const head = stats(s.to - 8, s.to - 4);
        if (tail.e + tail.rise * 0.5 > head.e + 0.03 || tail.rise > 0.05) {
          const first = stats(s.from, s.to - 4);
          first.full = tail.full = false;
          first.peak = tail.peak = false;
          tail.forcedBuild = true;
          split.push(first, tail);
          continue;
        }
      }
      split.push(s);
    }
    list = split;

    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const next = list[i + 1];
      if (!s.full) {
        s.type = next && next.peak && (s.forcedBuild || s.bars <= 4 || s.rise > 0.05) ? SECTION.BUILD : SECTION.BREAK;
      } else if (!s.peak) {
        const climbs = next && next.peak && s.bars <= 8 && s.rise > 0.05 && next.e - s.e >= 0.12 * peakLevel;
        s.type = climbs ? SECTION.BUILD : SECTION.GROOVE;
      }
    }
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s.peak) continue;
      const prev = list[i - 1];
      // The first passage with drums is the groove when a drop (a peak after a quiet stretch) comes later.
      let firstFull = true;
      for (let j = 0; j < i; j++) if (list[j].full) firstFull = false;
      let laterDrop = false;
      for (let j = i + 1; j < list.length; j++) if (list[j].peak && !list[j - 1].full) laterDrop = true;
      // …unless a real build-up leads into it: then it is the first drop of several.
      const risen = prev && prev.type === SECTION.BUILD && prev.rise > 0.2;
      if (!prev || (firstFull && laterDrop && !risen)) s.type = SECTION.GROOVE;
      else if (prev.type === SECTION.BUILD || prev.type === SECTION.BREAK || prev.type === SECTION.DROP) s.type = SECTION.DROP;
      else s.type = s.e - prev.e >= 0.12 * peakLevel ? SECTION.DROP : SECTION.GROOVE;
    }
    const first = list[0];
    if (list.length > 1 && !first.peak && (!first.full || first.e < 0.7 * peakLevel)) first.type = SECTION.INTRO;
    const last = list[list.length - 1];
    if (list.length > 1 && !last.peak && (!last.full || last.e < 0.8 * peakLevel)) last.type = SECTION.OUTRO;

    // Two drops in a row are one drop: the hit belongs to the first bar only.
    const merged = [];
    for (const s of list) {
      const prev = merged[merged.length - 1];
      if (prev && prev.type === SECTION.DROP && s.type === SECTION.DROP) {
        prev.e = (prev.e * prev.bars + s.e * s.bars) / (prev.bars + s.bars);
        prev.to = s.to;
        prev.bars += s.bars;
      } else merged.push(s);
    }
    const barTime = (b) => (b <= 0 ? 0 : b >= nBars ? duration : Math.min(duration, beats[downbeat + 4 * b]));
    return merged.map((s) => ({
      start: barTime(s.from),
      end: s.to >= nBars ? duration : barTime(s.to),
      type: s.type,
      energy: clamp01(s.e / loudest),
    }));
  }

  // ── Playback arrays, overview ────────────────────────────────────────────────────────────────

  function buildPlayback(frames, ref) {
    const { count, rate, rms, bands, spec } = frames;
    const loud = dsp.percentile(rms, 0.95, count) || 1e-9;
    const level = new Float32Array(count);
    for (let i = 0; i < count; i++) level[i] = clamp01((0.85 * rms[i]) / loud);
    // Slow loudness: mean over ±1.5 s.
    const energy = new Float32Array(count);
    const span = Math.round(1.5 * rate);
    const prefix = new Float64Array(count + 1);
    for (let i = 0; i < count; i++) prefix[i + 1] = prefix[i] + level[i];
    for (let i = 0; i < count; i++) {
      const a = Math.max(0, i - span);
      const b = Math.min(count, i + span + 1);
      energy[i] = (prefix[b] - prefix[a]) / (b - a);
    }
    // Bands: amplitude, each normalised on its own, instant attack and 150 ms release.
    const outBands = new Float32Array(count * BANDS);
    const release = Math.exp(-1 / (0.15 * rate));
    for (let b = 0; b < BANDS; b++) {
      for (let i = 0; i < count; i++) outBands[i * BANDS + b] = Math.sqrt(bands[i * BANDS + b]);
      const top = columnPercentile(outBands, BANDS, b, count, 0.95) || 1e-9;
      let env = 0;
      for (let i = 0; i < count; i++) {
        const v = (0.85 * outBands[i * BANDS + b]) / top;
        env = v > env ? v : env * release;
        outBands[i * BANDS + b] = clamp01(env);
      }
    }
    // Display spectrum: decibels below each bin's own loud level, 100 ms release.
    const spectrum = new Float32Array(count * BINS);
    const fall = Math.exp(-1 / (0.1 * rate));
    for (let b = 0; b < BINS; b++) {
      let env = 0;
      for (let i = 0; i < count; i++) {
        const v = clamp01((10 * Math.log10(spec[i * BINS + b] / ref[b] + 1e-6) + 40) / 47);
        env = v > env ? v : env * fall;
        spectrum[i * BINS + b] = env;
      }
    }
    return { rate, count, level, energy, bands: outBands, spectrum };
  }

  function buildOverview(mono) {
    const out = new Float32Array(1024);
    const n = mono.length;
    let peak = 1e-9;
    for (let i = 0; i < 1024; i++) {
      const a = Math.floor((i * n) / 1024);
      const b = Math.max(a + 1, Math.floor(((i + 1) * n) / 1024));
      const step = Math.max(1, Math.floor((b - a) / 400));
      let m = 0;
      for (let k = a; k < b && k < n; k += step) {
        const v = mono[k] < 0 ? -mono[k] : mono[k];
        if (v > m) m = v;
      }
      out[i] = m;
      if (m > peak) peak = m;
    }
    for (let i = 0; i < 1024; i++) out[i] /= peak;
    return out;
  }

  function beatTimes(period, phase, duration) {
    if (!(period > 0)) return new Float64Array(0);
    const n = Math.max(0, Math.floor((duration - phase) / period) + 1);
    const beats = new Float64Array(n);
    for (let k = 0; k < n; k++) beats[k] = phase + k * period;
    return beats;
  }

  // ── Public interface ─────────────────────────────────────────────────────────────────────────

  async function analyze(audio, opts) {
    const onProgress = (opts && opts.onProgress) || function () {};
    const sampleRate = audio.sampleRate;
    const duration = audio.length / sampleRate;
    onProgress(0, 'Écoute du morceau');
    const mono = dsp.mixToMono(audio);
    // One NaN or infinite sample (a damaged file) would poison every sum it enters.
    for (let i = 0; i < mono.length; i++) if (!(mono[i] - mono[i] === 0)) mono[i] = 0;
    const frames = await listen(mono, sampleRate, (f) => onProgress(0.02 + 0.78 * f, 'Écoute du morceau'));

    onProgress(0.82, 'Recherche du tempo');
    await pause();
    const flux = spectralFlux(frames);
    const kickPeaks = pickPeaks(flux.low, frames.count, frames.rate, 0.25);
    const snarePeaks = pickPeaks(flux.mid, frames.count, frames.rate, 0.3);
    const hatPeaks = pickPeaks(flux.high, frames.count, frames.rate, 0.25);
    const allPeaks = pickPeaks(flux.all, frames.count, frames.rate, 0.15);
    const snares = keepSnares(snarePeaks, frames);
    const grid = backbeat(fitGrid(coarsePeriod(flux.all, frames.count, frames.rate), kickPeaks, allPeaks, duration), snares, duration);
    const beats = beatTimes(grid.period, grid.phase, duration);
    const onsets = {
      kick: toOnsets(keepKicks(kickPeaks, flux.mid, frames, grid, duration)),
      snare: toOnsets(snares),
      hat: toOnsets(hatPeaks),
    };
    const playback = buildPlayback(frames, flux.ref);

    onProgress(0.93, 'Découpage en sections');
    await pause();
    let downbeat = 0;
    let sections = [{ start: 0, end: duration, type: SECTION.GROOVE, energy: 1 }];
    if (beats.length >= 16) {
      const features = beatFeatures(beats, grid.period, playback, onsets.kick);
      downbeat = findDownbeat(features, beats.length);
      sections = buildSections(features, beats, downbeat, grid.period, duration);
    }
    onProgress(1, 'Prêt');
    return {
      duration,
      sampleRate,
      bpm: grid.period > 0 ? 60 / grid.period : 0,
      beatConfidence: grid.confidence,
      beats,
      downbeat,
      sections,
      overview: buildOverview(mono),
      grid: { period: grid.period, phase: beats.length ? beats[0] : 0 },
      onsets,
      playback,
    };
  }

  function createSampler(a) {
    const pb = a.playback;
    const kinds = [a.onsets.kick, a.onsets.snare, a.onsets.hat];
    const cursor = [0, 0, 0];
    let previous = -1;
    let current = 0;

    /** Strongest onset of one kind with from < time ≤ to. */
    function hit(kind, from, to) {
      const times = kinds[kind].times;
      const strengths = kinds[kind].strengths;
      const n = times.length;
      let c = Math.min(cursor[kind], n);
      while (c > 0 && times[c - 1] > from) c--;
      while (c < n && times[c] <= from) c++;
      let best = 0;
      for (; c < n && times[c] <= to; c++) if (strengths[c] > best) best = strengths[c];
      cursor[kind] = c;
      return best;
    }

    return {
      sample(t, m) {
        m.time = t;
        m.duration = a.duration;
        m.live = false;

        const f = Math.max(0, Math.min(pb.count - 1, t * pb.rate));
        const i0 = f | 0;
        const i1 = Math.min(pb.count - 1, i0 + 1);
        const u = f - i0;
        m.level = pb.level[i0] * (1 - u) + pb.level[i1] * u;
        m.energy = pb.energy[i0] * (1 - u) + pb.energy[i1] * u;
        for (let b = 0; b < BANDS; b++) m.bands[b] = pb.bands[i0 * BANDS + b] * (1 - u) + pb.bands[i1 * BANDS + b] * u;
        for (let b = 0; b < BINS; b++) m.spectrum[b] = pb.spectrum[i0 * BINS + b] * (1 - u) + pb.spectrum[i1 * BINS + b] * u;

        if (previous >= 0 && t >= previous && t - previous <= 0.25) {
          m.kick = hit(0, previous, t);
          m.snare = hit(1, previous, t);
          m.hat = hit(2, previous, t);
        } else {
          m.kick = m.snare = m.hat = 0;
        }
        previous = t;

        const period = a.grid.period;
        if (period > 0) {
          const x = (t - a.grid.phase) / period;
          const k = Math.floor(x);
          const rel = k - a.downbeat;
          m.bpm = a.bpm;
          m.beatConfidence = a.beatConfidence;
          m.beat = k < 0 ? -1 : k;
          m.beatPhase = x - k;
          m.beatInBar = ((rel % 4) + 4) % 4;
          m.bar = Math.floor(rel / 4);
          m.barPhase = (m.beatInBar + m.beatPhase) / 4;
          m.nextBeatIn = (k + 1 - x) * period;
        } else {
          m.bpm = 0;
          m.beatConfidence = 0;
          m.beat = -1;
          m.beatPhase = 0;
          m.beatInBar = 0;
          m.bar = 0;
          m.barPhase = 0;
          m.nextBeatIn = Infinity;
        }

        const list = a.sections;
        if (current >= list.length) current = list.length - 1;
        while (current < list.length - 1 && t >= list[current].end) current++;
        while (current > 0 && t < list[current].start) current--;
        const s = list[current];
        const next = list[current + 1];
        m.sectionIndex = current;
        m.sectionType = s.type;
        m.sectionStart = s.start;
        m.sectionEnd = s.end;
        m.sectionProgress = clamp01((t - s.start) / Math.max(1e-6, s.end - s.start));
        m.sectionEnergy = s.energy;
        m.barInSection = period > 0 ? Math.max(0, Math.floor((t - s.start) / (4 * period) + 1e-6)) : 0;
        m.nextSectionType = next ? next.type : '';
        m.nextSectionIn = next ? next.start - t : Infinity;
        m.dropIn = Infinity;
        for (let j = current + 1; j < list.length; j++) {
          if (list[j].type === SECTION.DROP) {
            m.dropIn = list[j].start - t;
            break;
          }
        }
        m.build = s.type === SECTION.BUILD ? m.sectionProgress : 0;
      },
      reset() {
        previous = -1;
        current = 0;
        cursor[0] = cursor[1] = cursor[2] = 0;
      },
    };
  }

  /**
   * The same analysis on a corrected grid. `tempoScale` 2 doubles the tempo, 0.5 halves it;
   * `beatShift` moves the downbeat by that many beats; `offsetSec` moves every beat.
   */
  function adjustGrid(a, g) {
    const period0 = a.grid.period;
    if (!(period0 > 0)) return a;
    const scale = g && g.tempoScale > 0 ? g.tempoScale : 1;
    const shift = g && g.beatShift ? Math.round(g.beatShift) : 0;
    const offset = g && g.offsetSec ? +g.offsetSec : 0;
    const period = period0 / scale;
    const firstDownbeat = a.grid.phase + a.downbeat * period0 + offset + shift * period;
    const phase = firstDownbeat - Math.floor(firstDownbeat / period) * period;
    const beats = beatTimes(period, phase, a.duration);
    const index = Math.round((firstDownbeat - phase) / period);
    return Object.assign({}, a, {
      bpm: 60 / period,
      beats,
      downbeat: ((index % 4) + 4) % 4,
      grid: { period, phase },
    });
  }

  LS.analysisInterim = { analyze, createSampler, adjustGrid };

  if (typeof module === 'object' && module.exports) module.exports = LS.analysisInterim;
})(typeof globalThis !== 'undefined' ? globalThis : this);
