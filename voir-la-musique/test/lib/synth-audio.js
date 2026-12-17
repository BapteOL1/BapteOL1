/*
 * Synthetic music with exact ground truth, for testing the analyser (src/analysis.js).
 *
 * Pure JS, deterministic (seeded noise), no dependency. A track is described as an arrangement of
 * sections that switch instruments on and off; the renderer returns an AudioBuffer-like object and
 * the truth: every beat, every downbeat, the section boundaries with their types and the onset
 * times of each kind of drum hit.
 *
 *   const synth = require('./lib/synth-audio.js');
 *   const { audio, truth } = synth.render(synth.house({ bpm: 122 }));
 *
 * Spec (all optional except `sections`)
 *   sampleRate    44100
 *   channels      2 (1 = the stereo mix summed to mono)
 *   seed          1
 *   bpm           122; with `bpmEnd` the tempo ramps linearly from bpm to bpmEnd across the track
 *   swing         0 … 0.5: odd sixteenths of hats are delayed by this fraction of a sixteenth
 *   leadIn        seconds of silence before the first note
 *   pickupBeats   the audio starts this many beats before the first downbeat (track starts mid-bar)
 *   cutEndBeats   the audio stops this many beats before the end of the last bar (ends mid-bar)
 *   gainDb        master gain applied after the mix has been normalised to a −1 dBFS peak
 *   clip          hard-clip the master to ±1 (use with a positive gainDb)
 *   noiseFloorDb  add white noise at this level (dBFS RMS)
 *   lowpassHz     low-pass the whole master (a dull transfer)
 *   dcOffset      constant added to every sample
 *   kickPattern   sixteenth positions of the kick in a bar, default [0, 4, 8, 12] (four on the floor)
 *   sections      [{ type, bars, ...voices }]; missing voices come from PRESETS[type]. Voices:
 *                   kick, clap, snare (on beats 2 and 4), openHat, crash, riser, roll: boolean
 *                   hats: false | '8' | '16'        bass: false | 'offbeat' | 'riff'
 *                   chords: false | 'pad' | 'stab'
 *                   filter: { target: 'chords' | 'all', from: Hz, to: Hz } low-pass sweeping across the section
 *                   gain: linear gain of the whole section (default 1)
 *
 * Truth
 *   beats, downbeats   Float64Array of times (s); beats cover the whole track from the first one
 *   sections           [{ start, end, type, bars }] covering 0 … duration
 *   onsets             { kick, snare, hat }: Float64Array of times. `snare` holds snares and claps,
 *                      `hat` closed and open hats. Crashes, bass notes and chords are not listed.
 *   bpm, bpmEnd, beatDuration, barDuration (of the initial tempo), duration, sampleRate
 */
'use strict';

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

/** Deterministic PRNG (mulberry32) → floats in [0, 1). */
function prng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function whiteNoise(n, rand) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = rand() * 2 - 1;
  return out;
}

/** RBJ cookbook biquad coefficients, normalised by a0, written into `c` (b0, b1, b2, a1, a2). */
function biquad(type, freq, q, sampleRate, c) {
  const f = Math.min(freq, sampleRate * 0.45);
  const w0 = (2 * Math.PI * f) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  let b0, b1, b2;
  if (type === 'lowpass') {
    b0 = (1 - cos) / 2;
    b1 = 1 - cos;
    b2 = b0;
  } else if (type === 'highpass') {
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = b0;
  } else {
    // band-pass, 0 dB peak gain
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
  }
  const a0 = 1 + alpha;
  c[0] = b0 / a0;
  c[1] = b1 / a0;
  c[2] = b2 / a0;
  c[3] = (-2 * cos) / a0;
  c[4] = (1 - alpha) / a0;
  return c;
}

/** Filter `buf` in place with a fixed biquad. */
function filterInPlace(buf, type, freq, q, sampleRate) {
  const c = biquad(type, freq, q, sampleRate, new Float64Array(5));
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    const y = c[0] * x + z1;
    z1 = c[1] * x - c[3] * y + z2;
    z2 = c[2] * x - c[4] * y;
    buf[i] = y;
  }
  return buf;
}

/**
 * Low-pass buf[from … to) in place with a cutoff that follows cutoffAt(sampleIndex); the
 * coefficients are refreshed every 32 samples.
 */
function sweepLowpassInPlace(buf, from, to, cutoffAt, sampleRate) {
  const c = new Float64Array(5);
  let z1 = 0;
  let z2 = 0;
  for (let i = from; i < to; i++) {
    if (((i - from) & 31) === 0) biquad('lowpass', cutoffAt(i), 0.9, sampleRate, c);
    const x = buf[i];
    const y = c[0] * x + z1;
    z1 = c[1] * x - c[3] * y + z2;
    z2 = c[2] * x - c[4] * y;
    buf[i] = y;
  }
}

function fadeTail(buf, seconds, sampleRate) {
  const n = Math.min(buf.length, Math.round(seconds * sampleRate));
  for (let i = 0; i < n; i++) buf[buf.length - 1 - i] *= i / n;
  return buf;
}

// ── Voices (each rendered once, then mixed wherever it plays) ────────────────────────────────

/** Kick: a sine sweeping about 150 → 48 Hz with a short bright click at the very first sample. */
function makeKick(sr, rand) {
  const n = Math.round(0.36 * sr);
  const out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 48 + 102 * Math.exp(-t / 0.03);
    const attack = t < 0.0012 ? t / 0.0012 : 1;
    out[i] = Math.tanh(1.5 * Math.sin(phase) * attack * Math.exp(-t / 0.11)) / 0.905;
    phase += (2 * Math.PI * f) / sr;
  }
  const clickLength = Math.round(0.004 * sr);
  let previous = 0;
  for (let i = 0; i < clickLength; i++) {
    const w = rand() * 2 - 1;
    out[i] += 0.22 * (w - previous) * Math.exp(-i / sr / 0.0007);
    previous = w;
  }
  return fadeTail(out, 0.02, sr);
}

/** Clap: band-passed noise, three quick bursts then a tail. Two decorrelated channels. */
function makeClap(sr, rand) {
  const n = Math.round(0.3 * sr);
  const common = filterInPlace(whiteNoise(n, rand), 'bandpass', 1500, 1.1, sr);
  const sides = [whiteNoise(n, rand), whiteNoise(n, rand)];
  const out = [];
  for (let ch = 0; ch < 2; ch++) {
    const side = filterInPlace(sides[ch], 'bandpass', 2400, 0.8, sr);
    const buf = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      let env = 0;
      for (let b = 0; b < 3; b++) {
        const tb = t - b * 0.009;
        if (tb >= 0) env = Math.max(env, Math.exp(-tb / 0.0035));
      }
      if (t >= 0.026) env = Math.max(env, 0.8 * Math.exp(-(t - 0.026) / 0.055));
      buf[i] = (common[i] * 1.6 + side[i] * 0.9) * env;
    }
    out.push(fadeTail(buf, 0.02, sr));
  }
  return out;
}

/** Snare: a short 190 Hz body plus high-passed noise. `decay` shortens it for rolls. */
function makeSnare(sr, rand, decay) {
  const n = Math.round((0.12 + decay * 2.5) * sr);
  const noise = filterInPlace(whiteNoise(n, rand), 'highpass', 1200, 0.7, sr);
  const out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 180 + 50 * Math.exp(-t / 0.02);
    out[i] = 0.55 * Math.sin(phase) * Math.exp(-t / 0.045) + 0.75 * noise[i] * Math.exp(-t / decay);
    phase += (2 * Math.PI * f) / sr;
  }
  return fadeTail(out, 0.015, sr);
}

/** Hi-hat or cymbal: noise high-passed twice. */
function makeHat(sr, rand, cutoff, decay, seconds) {
  const n = Math.round(seconds * sr);
  const out = whiteNoise(n, rand);
  filterInPlace(out, 'highpass', cutoff, 0.7, sr);
  filterInPlace(out, 'highpass', cutoff, 0.7, sr);
  for (let i = 0; i < n; i++) out[i] *= Math.exp(-i / sr / decay);
  return fadeTail(out, Math.min(0.02, seconds / 4), sr);
}

/** Bass note: a fundamental with a few harmonics and a soft attack. */
function makeBassNote(sr, freq, seconds) {
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const partials = [1, 0.5, 0.33, 0.2, 0.12, 0.08];
  const attack = Math.round(0.012 * sr);
  const release = Math.round(0.03 * sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let s = 0;
    for (let k = 0; k < partials.length; k++) s += partials[k] * Math.sin(2 * Math.PI * freq * (k + 1) * t);
    let env = 1;
    if (i < attack) env = 0.5 - 0.5 * Math.cos((Math.PI * i) / attack);
    if (i > n - release) env *= (n - i) / release;
    out[i] = s * env * 0.5;
  }
  return out;
}

/**
 * Chord: saw-like notes (harmonics 1/k up to 6 kHz), rendered with rotating phasors.
 * No envelope: the mixer shapes each use.
 */
function makeChord(sr, freqs, seconds) {
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  for (let v = 0; v < freqs.length; v++) {
    for (let k = 1; k <= 12; k++) {
      const f = freqs[v] * k;
      if (f > 6000) break;
      const w = (2 * Math.PI * f) / sr;
      const cw = Math.cos(w);
      const sw = Math.sin(w);
      // start each partial at a fixed pseudo-random phase so the chord does not begin with a spike
      const p0 = ((v * 7 + k * 13) % 17) * 0.37;
      let c = Math.cos(p0);
      let s = Math.sin(p0);
      const amp = 1 / k;
      for (let i = 0; i < n; i++) {
        out[i] += amp * s;
        const c2 = c * cw - s * sw;
        s = s * cw + c * sw;
        c = c2;
      }
    }
  }
  const norm = 1 / freqs.length;
  for (let i = 0; i < n; i++) out[i] *= norm;
  return out;
}

// ── Arrangement ──────────────────────────────────────────────────────────────────────────────

/** Default voices of each section type. */
const PRESETS = {
  intro: { chords: 'pad', filter: { target: 'chords', from: 500, to: 2500 } },
  groove: { kick: true, clap: true, hats: '16', openHat: true, bass: 'offbeat', chords: 'pad' },
  break: { chords: 'pad' },
  build: { chords: 'pad', riser: true, roll: true, filter: { target: 'chords', from: 700, to: 9000 } },
  drop: { kick: true, clap: true, hats: '16', openHat: true, bass: 'offbeat', chords: 'pad', crash: true },
  outro: { kick: true, hats: '8' },
};

/** Semitone offsets from A3 of the four chords of the loop (one per bar), and their bass notes from A1. */
const CHORDS = [
  [0, 3, 7, 10], // Am7
  [-4, 0, 3, 7], // Fmaj7
  [3, 7, 10, 14], // Cmaj7
  [-2, 2, 5, 10], // G
];
const BASS_ROOTS = [0, -4, 3, -2];

/** Bass riff: [sixteenth, length in sixteenths, semitones above the root]. */
const BASS_RIFF = [
  [0, 3, 0],
  [3, 2, 0],
  [6, 2, 12],
  [10, 3, 0],
  [14, 2, 7],
];
const STAB_STEPS = [0, 3, 6, 10, 12];

/** The corpus arrangement: drumless intro, groove, 16-bar break, build, drop, outro. */
function house(overrides) {
  const spec = {
    bpm: 122,
    sections: [
      { type: 'intro', bars: 8 },
      { type: 'groove', bars: 16 },
      { type: 'break', bars: 16 },
      { type: 'build', bars: 8 },
      { type: 'drop', bars: 16 },
      { type: 'outro', bars: 8 },
    ],
  };
  return Object.assign(spec, overrides || {});
}

/**
 * One groove all the way, shaped only by a low-pass on the whole mix (filtered disco house):
 * no break, no build, no drop.
 */
function filterHouse(overrides) {
  const spec = {
    bpm: 124,
    sections: [
      { type: 'groove', bars: 8, filter: { target: 'all', from: 350, to: 350 } },
      { type: 'groove', bars: 8, filter: { target: 'all', from: 350, to: 6000 } },
      { type: 'groove', bars: 16 },
      { type: 'groove', bars: 8, filter: { target: 'all', from: 900, to: 900 } },
      { type: 'groove', bars: 16 },
      { type: 'groove', bars: 8, filter: { target: 'all', from: 5000, to: 300 } },
    ],
  };
  return Object.assign(spec, overrides || {});
}

function render(spec) {
  const sr = spec.sampleRate || 44100;
  const channels = spec.channels || 2;
  const rand = prng(spec.seed === undefined ? 1 : spec.seed);
  const bpm = spec.bpm || 122;
  const bpmEnd = spec.bpmEnd || bpm;
  const swing = spec.swing || 0;
  const leadIn = spec.leadIn || 0;
  const kickPattern = spec.kickPattern || [0, 4, 8, 12];

  const sections = spec.sections.map((s) => Object.assign({ gain: 1 }, PRESETS[s.type] || {}, s));
  let totalBars = 0;
  for (const s of sections) {
    s.firstBar = totalBars;
    totalBars += s.bars;
  }
  const total16 = totalBars * 16;
  const pickup16 = Math.round((spec.pickupBeats || 0) * 4);
  const end16 = total16 - Math.round((spec.cutEndBeats || 0) * 4);

  // Time of every sixteenth boundary from −pickup16 to total16 (index 0 is position −pickup16).
  const grid = new Float64Array(pickup16 + total16 + 1);
  grid[0] = leadIn;
  for (let i = 0; i < grid.length - 1; i++) {
    const p = i - pickup16;
    const tempo = bpm + (bpmEnd - bpm) * Math.min(1, Math.max(0, p / total16));
    grid[i + 1] = grid[i] + 15 / tempo;
  }
  /** Seconds at (possibly fractional) sixteenth position `p` counted from the first downbeat. */
  const timeAt = (p) => {
    const x = p + pickup16;
    const i = Math.min(grid.length - 2, Math.max(0, Math.floor(x)));
    return grid[i] + (grid[i + 1] - grid[i]) * (x - i);
  };

  const duration = timeAt(end16) + (end16 === total16 ? 0.25 : 0);
  const length = Math.round(duration * sr);
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  const truthKick = [];
  const truthSnare = [];
  const truthHat = [];

  /** Mix a mono voice into the master, optionally shaped by a fade-in/fade-out and limited to `count` samples. */
  function mix(src, time, gainL, gainR, count, fadeIn, fadeOut) {
    const start = Math.round(time * sr);
    const n = Math.min(count === undefined ? src.length : Math.min(count, src.length), length - start);
    const fi = fadeIn || 0;
    const fo = fadeOut || 0;
    for (let i = start < 0 ? -start : 0; i < n; i++) {
      let g = 1;
      if (i < fi) g = 0.5 - 0.5 * Math.cos((Math.PI * i) / fi);
      if (i >= n - fo) g *= (n - i) / fo;
      const v = src[i] * g;
      left[start + i] += v * gainL;
      right[start + i] += v * gainR;
    }
    return start / sr;
  }

  // Voices
  const kick = makeKick(sr, rand);
  const clap = makeClap(sr, rand);
  const snare = makeSnare(sr, rand, 0.07);
  const rollSnare = makeSnare(sr, rand, 0.03);
  const closedHat = makeHat(sr, rand, 7500, 0.016, 0.08);
  const openHat = makeHat(sr, rand, 6500, 0.085, 0.32);
  const crash = makeHat(sr, rand, 4000, 0.45, 1.6);
  let longestBar = 0;
  for (let i = 0; i + 16 < grid.length; i += 16) longestBar = Math.max(longestBar, grid[i + 16] - grid[i]);
  const chordBuffers = CHORDS.map((semis) => makeChord(sr, semis.map((s) => 220 * Math.pow(2, s / 12)), longestBar + 0.05));
  const bassCache = new Map();
  const bassNote = (semitone, seconds) => {
    const key = semitone + ':' + Math.round(seconds * sr);
    if (!bassCache.has(key)) bassCache.set(key, makeBassNote(sr, 55 * Math.pow(2, semitone / 12), seconds));
    return bassCache.get(key);
  };
  const scratch = new Float32Array(Math.round((longestBar + 0.1) * sr));

  /** Events of one bar of section `s`; `bar` is the bar index from the first downbeat (−1 = pickup). */
  function renderBar(s, bar) {
    const p0 = bar * 16;
    const chordIndex = ((bar % 4) + 4) % 4;
    const sectionStart = timeAt(s.firstBar * 16);
    const sectionEnd = timeAt((s.firstBar + s.bars) * 16);
    const filterAt = (t) => {
      const x = Math.min(1, Math.max(0, (t - sectionStart) / (sectionEnd - sectionStart)));
      return s.filter.from * Math.pow(s.filter.to / s.filter.from, x);
    };
    const audible = (p) => p >= -pickup16 && p < end16;
    const g = s.gain;

    for (let step = 0; step < 16; step++) {
      const p = p0 + step;
      if (!audible(p)) continue;
      const sixteenth = timeAt(p + 1) - timeAt(p);
      const t = timeAt(p);
      const swung = t + (step % 2 === 1 ? swing * sixteenth : 0);

      if (s.kick && kickPattern.indexOf(step) >= 0) truthKick.push(mix(kick, t, 0.9 * g, 0.9 * g));
      if (s.clap && (step === 4 || step === 12)) {
        const at = mix(clap[0], t, 0.34 * g, 0);
        mix(clap[1], t, 0, 0.34 * g);
        truthSnare.push(at);
      }
      if (s.snare && (step === 4 || step === 12)) truthSnare.push(mix(snare, t, 0.42 * g, 0.42 * g));
      if (s.hats === '16' || (s.hats === '8' && step % 2 === 0)) {
        const accent = step % 4 === 0 ? 0.8 : step % 2 === 0 ? 1 : 0.55;
        const pan = step % 4 < 2 ? 0.3 : -0.3;
        truthHat.push(mix(closedHat, swung, 0.13 * accent * g * (1 - pan), 0.13 * accent * g * (1 + pan)));
      }
      if (s.openHat && step % 4 === 2) truthHat.push(mix(openHat, t, 0.1 * g, 0.16 * g));
      if (s.bass === 'offbeat' && step % 4 === 2) {
        const seconds = timeAt(p + 2) - t;
        mix(bassNote(BASS_ROOTS[chordIndex], seconds), t, 0.62 * g, 0.62 * g);
      }
      if (s.chords === 'stab' && STAB_STEPS.indexOf(step) >= 0) {
        const count = Math.round(sixteenth * 1.6 * sr);
        mixChord(chordBuffers[chordIndex], t, count, 0.17 * g, Math.round(0.004 * sr), Math.round(sixteenth * sr), s, filterAt);
      }
    }
    if (s.bass === 'riff') {
      for (const [step, len, semis] of BASS_RIFF) {
        if (!audible(p0 + step)) continue;
        const t = timeAt(p0 + step);
        mix(bassNote(BASS_ROOTS[chordIndex] + semis, timeAt(p0 + step + len) - t), t, 0.6 * g, 0.6 * g);
      }
    }
    if (s.chords === 'pad' && audible(p0)) {
      const t = timeAt(p0);
      const count = Math.round((timeAt(Math.min(p0 + 16, end16)) - t) * sr);
      mixChord(chordBuffers[chordIndex], t, count, 0.15 * g, Math.round(0.02 * sr), Math.round(0.05 * sr), s, filterAt);
    }
  }

  /** Mix a chord buffer, through the section's low-pass sweep when it targets the chords. */
  function mixChord(src, time, count, gain, fadeIn, fadeOut, s, filterAt) {
    if (s.filter && s.filter.target === 'chords') {
      const n = Math.min(count, src.length, scratch.length);
      scratch.set(src.subarray(0, n));
      const start = Math.round(time * sr);
      sweepLowpassInPlace(scratch, 0, n, (i) => filterAt((start + i) / sr), sr);
      mix(scratch, time, gain, gain, n, fadeIn, fadeOut);
    } else {
      mix(src, time, gain, gain, count, fadeIn, fadeOut);
    }
  }

  /** Snare roll across a build: quarter notes, then eighths, sixteenths and finally thirty-seconds, getting louder. */
  function renderRoll(s) {
    const first = s.firstBar * 16;
    const total = s.bars * 16;
    for (let q = 0; q < total * 2; q++) {
      const p = q / 2; // position in sixteenths, at thirty-second resolution
      const x = p / total; // 0 … 1 through the build
      const every = x < 0.5 ? 8 : x < 0.75 ? 4 : x < 0.9375 ? 2 : 1; // spacing in thirty-seconds
      if (q % every !== 0 || first + p >= end16) continue;
      const g = (0.16 + 0.3 * x) * s.gain;
      truthSnare.push(mix(rollSnare, timeAt(first + p), g, g));
    }
  }

  /** Noise riser across a build: level and brightness both climb. */
  function renderRiser(s) {
    const from = Math.round(timeAt(s.firstBar * 16) * sr);
    const to = Math.min(length, Math.round(timeAt(Math.min(end16, (s.firstBar + s.bars) * 16)) * sr));
    if (to <= from) return;
    const n = to - from;
    const targets = [left, right];
    for (let ch = 0; ch < 2; ch++) {
      const noise = whiteNoise(n, rand);
      sweepLowpassInPlace(noise, 0, n, (i) => 400 * Math.pow(30, i / n), sr);
      filterInPlace(noise, 'highpass', 300, 0.7, sr);
      const out = targets[ch];
      for (let i = 0; i < n; i++) {
        const x = i / n;
        // 20 ms fade at both ends so the riser itself adds no click
        const edge = Math.min(1, i / (0.02 * sr), (n - i) / (0.02 * sr));
        out[from + i] += noise[i] * (0.03 + 0.3 * x * x) * edge * s.gain;
      }
    }
  }

  for (const s of sections) {
    const firstBar = s === sections[0] && pickup16 > 0 ? -Math.ceil(pickup16 / 16) : s.firstBar;
    for (let bar = firstBar; bar < s.firstBar + s.bars; bar++) renderBar(s, bar);
    if (s.roll) renderRoll(s);
    if (s.riser) renderRiser(s);
    if (s.crash && s.firstBar * 16 < end16) mix(crash, timeAt(s.firstBar * 16), 0.2 * s.gain, 0.24 * s.gain);
  }
  // Whole-mix filters run after everything is mixed, section by section.
  for (const s of sections) {
    if (!s.filter || s.filter.target !== 'all') continue;
    const t0 = s === sections[0] ? 0 : timeAt(s.firstBar * 16);
    const t1 = timeAt(Math.min(end16, (s.firstBar + s.bars) * 16));
    const from = Math.round(t0 * sr);
    const to = Math.min(length, Math.round(t1 * sr));
    const cutoffAt = (i) => {
      const x = Math.min(1, Math.max(0, (i - from) / Math.max(1, to - from)));
      return s.filter.from * Math.pow(s.filter.to / s.filter.from, x);
    };
    sweepLowpassInPlace(left, from, to, cutoffAt, sr);
    sweepLowpassInPlace(right, from, to, cutoffAt, sr);
  }

  // Master: normalise the peak to −1 dBFS, then gain, noise floor, low-pass, DC, clipping.
  let peak = 0;
  for (let i = 0; i < length; i++) {
    const a = Math.abs(left[i]);
    const b = Math.abs(right[i]);
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  const masterGain = (peak > 0 ? 0.891 / peak : 1) * Math.pow(10, (spec.gainDb || 0) / 20);
  const noiseAmp = spec.noiseFloorDb === undefined || spec.noiseFloorDb === null ? 0 : Math.pow(10, spec.noiseFloorDb / 20) * Math.sqrt(3);
  for (let i = 0; i < length; i++) {
    left[i] = left[i] * masterGain + (noiseAmp ? (rand() * 2 - 1) * noiseAmp : 0);
    right[i] = right[i] * masterGain + (noiseAmp ? (rand() * 2 - 1) * noiseAmp : 0);
  }
  if (spec.lowpassHz) {
    filterInPlace(left, 'lowpass', spec.lowpassHz, 0.707, sr);
    filterInPlace(right, 'lowpass', spec.lowpassHz, 0.707, sr);
  }
  const dc = spec.dcOffset || 0;
  if (dc || spec.clip) {
    for (let i = 0; i < length; i++) {
      let l = left[i] + dc;
      let r = right[i] + dc;
      if (spec.clip) {
        l = l > 1 ? 1 : l < -1 ? -1 : l;
        r = r > 1 ? 1 : r < -1 ? -1 : r;
      }
      left[i] = l;
      right[i] = r;
    }
  }

  let data;
  if (channels === 1) {
    for (let i = 0; i < length; i++) left[i] = (left[i] + right[i]) * 0.5;
    data = [left];
  } else {
    data = [left, right];
  }
  const audio = makeAudio(data, sr);

  // Truth
  const beats = [];
  const downbeats = [];
  for (let p = -Math.floor(pickup16 / 4) * 4; p < end16; p += 4) {
    const t = timeAt(p);
    if (t >= audio.duration) break;
    beats.push(t);
    if (((p % 16) + 16) % 16 === 0) downbeats.push(t);
  }
  const truthSections = [];
  for (const s of sections) {
    const start = s === sections[0] ? 0 : timeAt(s.firstBar * 16);
    if (start >= audio.duration) break;
    const isLast = s === sections[sections.length - 1] || timeAt((s.firstBar + s.bars) * 16) >= audio.duration;
    truthSections.push({ start, end: isLast ? audio.duration : timeAt((s.firstBar + s.bars) * 16), type: s.type, bars: s.bars });
    if (isLast) break;
  }
  const sorted = (list) => Float64Array.from(list.filter((t) => t >= 0 && t < audio.duration)).sort();
  const truth = {
    bpm,
    bpmEnd,
    beatDuration: 60 / bpm,
    barDuration: 240 / bpm,
    duration: audio.duration,
    sampleRate: sr,
    beats: Float64Array.from(beats),
    downbeats: Float64Array.from(downbeats),
    sections: truthSections,
    onsets: { kick: sorted(truthKick), snare: sorted(truthSnare), hat: sorted(truthHat) },
  };
  return { audio, truth };
}

/** Wrap channel arrays as an AudioBuffer-like object. */
function makeAudio(channelData, sampleRate) {
  const length = channelData.length ? channelData[0].length : 0;
  return {
    numberOfChannels: channelData.length,
    sampleRate,
    length,
    duration: length / sampleRate,
    getChannelData(c) {
      return channelData[c];
    },
  };
}

/** `seconds` of digital silence. */
function silence(seconds, sampleRate, channels) {
  const sr = sampleRate || 44100;
  const data = [];
  for (let c = 0; c < (channels || 2); c++) data.push(new Float32Array(Math.round(seconds * sr)));
  return makeAudio(data, sr);
}

/** `seconds` of white noise at `db` dBFS RMS. */
function noise(seconds, sampleRate, channels, db, seed) {
  const sr = sampleRate || 44100;
  const rand = prng(seed === undefined ? 7 : seed);
  const amp = Math.pow(10, (db === undefined ? -12 : db) / 20) * Math.sqrt(3);
  const data = [];
  for (let c = 0; c < (channels || 2); c++) {
    const buf = new Float32Array(Math.round(seconds * sr));
    for (let i = 0; i < buf.length; i++) buf[i] = (rand() * 2 - 1) * amp;
    data.push(buf);
  }
  return makeAudio(data, sr);
}

/** Write an AudioBuffer-like object as a 16-bit WAV file (to listen to a test case). */
function writeWav(audio, filePath) {
  const fs = require('fs');
  const channels = audio.numberOfChannels;
  const n = audio.length;
  const buffer = Buffer.alloc(44 + n * channels * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + n * channels * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(audio.sampleRate, 24);
  buffer.writeUInt32LE(audio.sampleRate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(n * channels * 2, 40);
  const data = [];
  for (let c = 0; c < channels; c++) data.push(audio.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels; c++) {
      const v = Math.max(-1, Math.min(1, data[c][i]));
      buffer.writeInt16LE(Math.round(v * 32767), o);
      o += 2;
    }
  }
  fs.writeFileSync(filePath, buffer);
}

module.exports = { render, house, filterHouse, silence, noise, makeAudio, writeWav, PRESETS };
