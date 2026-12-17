/*
 * Voir la musique — live.js
 * The live tracker: follows music that arrives as a stream (a microphone in the room, the audio of a
 * browser tab) and fills a MusicState for the present moment. Nothing can be analysed ahead of time,
 * so everything here is causal: levels through an adaptive gain and a noise gate, drum hits from
 * band-wise spectral flux, a tempo and phase tracker that predicts the beat, a slow downbeat
 * estimate, and a best guess of the structure (groove, break, build, drop).
 *
 *   LS.live.create({sampleRate}) → tracker
 *     tracker.pushSamples(mono, length)  Contiguous mono Float32Array blocks of any size, straight from
 *                                        an audio callback. Never allocates. The work is one small FFT
 *                                        per hop (≈ 5.8 ms of audio) plus a tempo evaluation ten times a
 *                                        second: a few tens of microseconds per call.
 *     tracker.sample(music)              Once per animation frame: fills every field of the MusicState
 *                                        for NOW = time of the last sample pushed + latency.
 *     tracker.setLatency(seconds)        How far NOW lies beyond the last sample pushed. The beat grid
 *                                        is extrapolated that far (negative values look back). An app
 *                                        that pushes large blocks can call it every frame with
 *                                        base + (time since the last push) to keep the beat clock smooth.
 *     tracker.reset()                    Forget everything (a new source).
 *   Extras, not part of the contract:
 *     tracker.info                       {sampleRate, fftSize, hop, frameRate, analysisDelay}
 *     tracker.inspect(out)               Copies internal estimates into `out` (for tests and debugging).
 *
 * Pure logic: no DOM, no audio API, no clock, no randomness. The same samples always give the same
 * output. Loads in Node with require().
 *
 * How it works, in the order of the code
 *   1. Front end. A DC blocker, then a Hann-windowed FFT of ≈ 23 ms every quarter window. The power
 *      spectrum is summed into ~23 third-octave sub-bands (onsets), the six bands of the contract and
 *      the display spectrum.
 *   2. Gate. A small state machine decides whether there is music at all. It opens on a jump above the
 *      noise floor or on a broadband onset, and closes on silence, on a return to the floor, or when
 *      the sound has been stationary and noise-like for a while (then that sound IS the floor).
 *   3. References. Running percentiles of every level, so that 0.8 means "loud for this music" for a
 *      quiet microphone and a hot line signal alike. They rise fast, fall slowly, and hold while the
 *      gate is closed, so silence is not amplified.
 *   4. Onsets. Each sub-band is log-compressed against its own reference (adaptive whitening), and
 *      the positive change over two frames is the spectral flux. Low, mid and high groups give the
 *      kick, snare and hat detectors; a weighted sum gives the onset envelope of the beat tracker.
 *   5. Tempo induction. A leaky autocorrelation of the onset envelope (memory ≈ 8 s) scored with a
 *      comb at 1, 2, 3, 4 beats, penalised at the half-beats (so the half tempo does not win) and
 *      weighted by a prior that is flat from 90 to 140 BPM.
 *   6. Beat grid. Once the induction is stable the grid locks: onset peaks near predicted beats feed a
 *      weighted line fit (beat index → time) that refines period and phase. With no onsets the line
 *      simply extends: the grid of sequenced music does not stop. A different tempo, or the same
 *      tempo at another phase, must win for a while before the grid re-locks (hysteresis).
 *   7. Bars. Low-band accent is accumulated per beat-in-bar and the downbeat moves only when another
 *      hypothesis has led clearly for four bars. A drop always starts a bar.
 *   8. Structure. Low end present with kicks → groove; gone for more than a bar → break; brightness,
 *      level or onset density rising inside a break → build; the low end back with a kick → drop
 *      (reported in the same call as that kick) for 16 bars, then groove.
 *   9. sample(). A phase accumulator follows the fitted grid, never runs backwards and absorbs
 *      corrections smoothly, so beat and bar counters are monotonic.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});

  // In Node, pull in the contract and the shared helpers if the caller has not done it already.
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    if (!LS.createMusicState) require('./core.js');
    if (!LS.dsp) require('./dsp.js');
  }

  // ── Tuning constants ───────────────────────────────────────────────────────────────────────────
  // Times are seconds, levels are dB re full scale (RMS) unless a name says otherwise.

  const TINY = 1e-30; // added to energies so that envelopes decay to a normal number, not a denormal
  const LN10_10 = Math.LN10 / 10;
  const powToDb = (p) => Math.log(p) / LN10_10;
  const dbToPow = (db) => Math.exp(db * LN10_10);

  // Front end
  const WINDOW_SECONDS = 0.0232; // FFT window; the nearest power of two is used (1024 at 44.1 and 48 kHz)
  const DC_CUTOFF_HZ = 15;
  const ANALYSIS_DELAY_WINDOWS = 0.55; // an onset shows as a flux peak this fraction of a window after it happened

  // Levels
  const LEVEL_ATTACK = 0.008;
  const LEVEL_RELEASE = 0.05;
  const ENERGY_ATTACK = 1.2;
  const ENERGY_RELEASE = 3.0;
  const BAND_ATTACK = 0.01;
  const BAND_RELEASE = 0.15;
  const SPECTRUM_RELEASE = 0.1;
  const SPECTRUM_EXPONENT = 0.3; // display compression: power^0.3 is close to perceived loudness
  const REF_FALL_DB_PER_S = 0.15; // how fast a reference drifts down when the music gets quieter
  const REF_FALL_FAST_DB_PER_S = 4; // … once it has been more than 20 dB too high for 5 s
  const REF_FAST_START = 24; // references adapt this many times faster at the very beginning
  const REF_FAST_START_TAU = 1.0;
  const REF_CATCH_UP = 6; // a value more than this many times above its reference pulls it up at once
  const BAND_FLOOR_DB = -45; // a band that never gets within 45 dB of the total is treated as empty

  // Gate
  const ABS_SILENCE_DB = -70; // below this there is nothing, whatever the floor
  const COLD_START_ACTIVE_DB = -50; // louder than this at the very start: assume it is music
  const GATE_OPEN_DB = 9; // open when the fast level jumps this far above the floor
  const GATE_OPEN_EVENT_DB = 3; // … or this far, together with a broadband onset
  const GATE_CLOSE_DB = 4; // close after GATE_CLOSE_HOLD within this margin of the floor
  const GATE_CLOSE_HOLD = 0.6;
  const SILENCE_HOLD = 0.15;
  const STATIONARY_NOISE = 2.0; // stationary noise-like sound is declared the floor after this long
  const STATIONARY_NOISE_MUSIC = 6.0; // … when a beat was being tracked recently (a riser, a held crash)
  const STATIONARY_NOISE_FAR = 1.5; // … when it is also far below the music that came before
  const STATIONARY_TONAL = 20.0; // a held tone or chord is kept much longer than hiss
  const FLATNESS_NOISE = 0.6; // spectral flatness above this (per octave, 0.4 s average) is noise-like
  const SLOW_CHANGE_NATS = 0.2; // mean |log ratio| of sub-band energy against 1 s earlier that counts as change
  const EVENT_MIN_NATS = 0.25; // broadband onset: mean flux over all sub-bands …
  const EVENT_RATIO = 3; // … and this many times its running mean

  // Onset envelope
  const KNEE = 0.1; // log compression knee: 10 dB below the sub-band's own loud level
  const COMPRESS_CAP = 200; // c = ln(1 + min(E / knee, CAP)): no onset is worth more than ln(201) ≈ 5.3
  const SUB_REF_FALL_DB_PER_S = 0.2;

  // Hits: the waveform is split into three bands with one-pole filters, and the peak of each band over
  // a hop (≈ 5.8 ms) is watched for a jump. This sees a hit several milliseconds before a 23 ms
  // spectrum does, and the height of the jump is a linear measure of how hard the hit was.
  const HIT_KICK = 0;
  const HIT_SNARE = 1;
  const HIT_HAT = 2;
  const KICK_BAND_HZ = 180; // kick: below this
  const SNARE_BAND_HZ = [800, 5000]; // snare, clap: between these
  const HAT_BAND_HZ = 6500; // hat: above this
  const HIT_RISE = [1.3, 1.4, 1.4]; // a hit stands this far above the loudest of the previous hops …
  const HIT_LOOKBACK = [0.058, 0.035, 0.035]; // … over this long
  const HIT_MIN_STRENGTH = 0.2; // … and reaches a quarter of the amplitude of a solid hit of its kind
  const HIT_REFRACTORY = [0.06, 0.045, 0.035];
  const HIT_REF_IDLE = 4; // a solid-hit reference starts to relax after this long without hits
  const HIT_REF_RELAX = 12;
  const SNARE_MIN_FLATNESS = 0.3; // a snare or clap is a burst of noise; a chord stab is not

  // Tempo induction
  const TEMPO_MIN_BPM = 60;
  const TEMPO_MAX_BPM = 200;
  const PRIOR_LO_BPM = 90; // flat prior between these two …
  const PRIOR_HI_BPM = 140;
  const PRIOR_SIGMA_OCT = 0.3; // … falling off outside, per octave
  const ACF_MEMORY = 4.0; // time constant of the leaky autocorrelation (≈ 8 s of useful memory)
  const ACF_MIN_OVERLAP = 1.2; // a lag is trusted once this much signal has been compared at that lag
  const EVAL_INTERVAL = 0.1;
  const LOCK_SCORE = 0.2; // comb salience × prior needed to lock …
  const LOCK_STABLE = 0.5; // … held within 3 % for this long
  const FOLD_SPAN = 5.0; // seconds of onset envelope folded to find the phase
  const FOLD_MEMORY = 3.0;

  // Beat grid
  const OBS_CAPACITY = 64;
  const OBS_ACCEPT = 0.2; // an onset peak within this fraction of a beat of a predicted beat is an observation
  const OBS_SIGMA = 0.07; // … weighted by a Gaussian of this width (fraction of a beat)
  const FIT_MEMORY = 16.0; // observations fade with this time constant
  const FIT_PERIOD_PRIOR = 30; // inertia of the period, in units of observation weight × beats²
  const RELOCK_HOLD = 2.0; // another tempo must win for this long …
  const RELOCK_HOLD_RELATED = 6.0; // … an octave or 3:2 relative for this long …
  const RELOCK_MARGIN = 1.15; // … by this factor
  const RELOCK_MARGIN_RELATED = 1.5;
  const REPHASE_HOLD = 2.5; // same tempo, different phase: must persist this long
  const REPHASE_MIN_OFFSET = 0.15; // beats
  const CONF_RISE = 2.0;
  const CONF_FALL = 14.0;
  const SLEW = 6; // output phase follows the fitted grid with a time constant of 1/SLEW beat

  // Bars
  const DOWNBEAT_MEMORY_BARS = 16;
  const DOWNBEAT_MARGIN = 1.15;
  const DOWNBEAT_HOLD_BEATS = 16;
  const DOWNBEAT_REST_BEATS = 32;

  // Structure
  const DEFAULT_BEAT = 0.5; // beat length assumed while no tempo is known
  const LOW_PRESENT = 0.3; // low end "present": within 10 dB of the amplitude of the groove's kicks
  const BREAK_AFTER_BEATS = 4.25; // low end gone for more than a bar
  const DROP_BARS = 16;
  const DROP_MIN_STRENGTH = 0.4; // the kick that makes a drop: at least half the amplitude of the groove's kicks
  const DROP_MIN_BREAK_BEATS = 3; // … after at least this much music without low end
  const DROP_FIRST_BREAK = 8.0; // … or this many seconds when no groove has been heard yet
  const DROP_MAX_SILENCE_BEATS = 8;
  const BUILD_ENTER = 0.3;
  const BUILD_LEAVE = 0.12;
  const SECTION_ENERGY_WINDOW = 8.0;

  // ── Power-spectrum FFT ─────────────────────────────────────────────────────────────────────────

  /**
   * Power spectrum of a real frame of n samples (n a power of two ≥ 8), through a complex FFT of n/2
   * points: about four times faster than the general-purpose FFT of dsp.js, which matters because
   * this runs 170 times per second of audio.
   * power(frame, out) writes |X[k]|² for k = 0 … n/2 (not normalised) and returns out.
   */
  function createPowerFFT(n) {
    const m = n >>> 1;
    const levels = Math.round(Math.log2(m));
    const rev = new Uint16Array(m);
    for (let i = 0; i < m; i++) {
      let r = 0;
      for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
      rev[i] = r;
    }
    const cosT = new Float64Array(m);
    const sinT = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      cosT[k] = Math.cos((2 * Math.PI * k) / m);
      sinT[k] = Math.sin((2 * Math.PI * k) / m);
    }
    // e^(−2πik/n), to untangle the two interleaved half-spectra at the end.
    const postRe = new Float64Array(m + 1);
    const postIm = new Float64Array(m + 1);
    for (let k = 0; k <= m; k++) {
      postRe[k] = Math.cos((2 * Math.PI * k) / n);
      postIm[k] = -Math.sin((2 * Math.PI * k) / n);
    }
    const re = new Float64Array(m);
    const im = new Float64Array(m);
    const oddLevels = (levels & 1) === 1;

    function power(frame, out) {
      // Even samples become the real part, odd samples the imaginary part.
      for (let i = 0; i < m; i++) {
        const j = rev[i];
        re[j] = frame[2 * i];
        im[j] = frame[2 * i + 1];
      }
      let size = 1;
      if (oddLevels) {
        for (let i = 0; i < m; i += 2) {
          const ar = re[i];
          const ai = im[i];
          const br = re[i + 1];
          const bi = im[i + 1];
          re[i] = ar + br;
          im[i] = ai + bi;
          re[i + 1] = ar - br;
          im[i + 1] = ai - bi;
        }
        size = 2;
      }
      // Two radix-2 stages per pass (radix 4): half as many trips through memory.
      while (size < m) {
        const q = size;
        const block = size << 2;
        const step = m / block;
        for (let start = 0; start < m; start += block) {
          for (let k = 0; k < q; k++) {
            const i0 = start + k;
            const i1 = i0 + q;
            const i2 = i1 + q;
            const i3 = i2 + q;
            const t2 = (k * step) << 1;
            const w2r = cosT[t2];
            const w2i = -sinT[t2];
            let xr = re[i1];
            let xi = im[i1];
            let tr = xr * w2r - xi * w2i;
            let ti = xr * w2i + xi * w2r;
            const a0r = re[i0] + tr;
            const a0i = im[i0] + ti;
            const a1r = re[i0] - tr;
            const a1i = im[i0] - ti;
            xr = re[i3];
            xi = im[i3];
            tr = xr * w2r - xi * w2i;
            ti = xr * w2i + xi * w2r;
            const a2r = re[i2] + tr;
            const a2i = im[i2] + ti;
            const a3r = re[i2] - tr;
            const a3i = im[i2] - ti;
            const t1 = k * step;
            const w1r = cosT[t1];
            const w1i = -sinT[t1];
            tr = a2r * w1r - a2i * w1i;
            ti = a2r * w1i + a2i * w1r;
            re[i0] = a0r + tr;
            im[i0] = a0i + ti;
            re[i2] = a0r - tr;
            im[i2] = a0i - ti;
            // the second pair uses the same twiddle turned by −90°: (wr + i·wi)(−i) = wi − i·wr
            tr = a3r * w1i + a3i * w1r;
            ti = a3i * w1i - a3r * w1r;
            re[i1] = a1r + tr;
            im[i1] = a1i + ti;
            re[i3] = a1r - tr;
            im[i3] = a1i - ti;
          }
        }
        size = block;
      }
      for (let k = 0; k <= m; k++) {
        const a = k === m ? 0 : k;
        const b = k === 0 ? 0 : m - k;
        const zr = re[a];
        const zi = im[a];
        const yr = re[b];
        const yi = -im[b];
        const er = 0.5 * (zr + yr);
        const ei = 0.5 * (zi + yi);
        const dr = 0.5 * (zr - yr);
        const di = 0.5 * (zi - yi);
        const wr = postRe[k];
        const wi = postIm[k];
        const xr = er + (wr * di + wi * dr);
        const xi = ei - (wr * dr - wi * di);
        out[k] = xr * xr + xi * xi;
      }
      return out;
    }

    return { n, bins: m + 1, power };
  }

  // ── The tracker ────────────────────────────────────────────────────────────────────────────────

  function create(options) {
    const dsp = LS.dsp;
    if (!dsp || !LS.createMusicState) throw new Error('live.js: core.js and dsp.js must be loaded first');
    const SECTION = LS.SECTION;

    const sampleRate = options && options.sampleRate > 0 ? +options.sampleRate : 44100;
    let fftSize = Math.pow(2, Math.round(Math.log2(sampleRate * WINDOW_SECONDS)));
    if (fftSize < 256) fftSize = 256;
    if (fftSize > 4096) fftSize = 4096;
    const hop = fftSize >>> 2;
    const frameDt = hop / sampleRate;
    const frameRate = sampleRate / hop;
    const maxBin = fftSize >>> 1;
    const binHz = sampleRate / fftSize;
    const analysisDelay = (ANALYSIS_DELAY_WINDOWS * fftSize) / sampleRate;
    // Σ|X[k]|² over the positive bins × POW_NORM = mean square of the signal (Hann window).
    const POW_NORM = 16 / (3 * fftSize * fftSize);

    const coef = (tau) => 1 - Math.exp(-frameDt / tau);
    const frames = (seconds) => Math.max(1, Math.round(seconds * frameRate));

    const fft = createPowerFFT(fftSize);
    const win = dsp.hann(fftSize);
    const ringMask = fftSize - 1;
    const ring = new Float32Array(fftSize);
    const frameBuf = new Float32Array(fftSize);
    const power = new Float64Array(maxBin + 1);
    const dcR = Math.exp((-2 * Math.PI * DC_CUTOFF_HZ) / sampleRate);
    const lowCoef = 1 - Math.exp((-2 * Math.PI * KICK_BAND_HZ) / sampleRate);
    const lowHist = new Float32Array(16); // peak of the low-passed waveform in each of the last 16 hops

    // Sub-bands: third octaves from 40 Hz to 16 kHz, merged where they are narrower than one bin.
    const subLoList = [];
    const subHiList = [];
    {
      let prev = -1;
      for (let i = 0; i <= 26; i++) {
        let b = Math.round((40 * Math.pow(2, i / 3)) / binHz);
        if (b < 1) b = 1;
        if (b > maxBin) b = maxBin;
        if (b === prev) continue;
        if (prev >= 0) {
          subLoList.push(prev);
          subHiList.push(b);
        }
        prev = b;
      }
    }
    const NSUB = subLoList.length;
    const subLo = Int32Array.from(subLoList);
    const subHi = Int32Array.from(subHiList);
    const subLog2Hz = new Float32Array(NSUB); // log2 of the centre frequency, for the spectral centroid
    const subGroup = new Int8Array(NSUB).fill(-1); // HIT_KICK / HIT_SNARE / HIT_HAT, or −1
    const subBeatWeight = new Float32Array(NSUB);
    const subIsAccent = new Uint8Array(NSUB);
    const groupCount = [0, 0, 0];
    const groupLoBin = [maxBin, maxBin, maxBin];
    const groupHiBin = [0, 0, 0];
    let beatWeightSum = 0;
    let accentCount = 0;
    for (let b = 0; b < NSUB; b++) {
      const centre = 0.5 * (subLo[b] + subHi[b] - 1) * binHz;
      subLog2Hz[b] = Math.log2(centre);
      // The beat tracker listens mostly to the low end: in dance music the kick carries the grid.
      if (centre < 150) {
        subGroup[b] = HIT_KICK;
        subBeatWeight[b] = 2.0;
      } else if (centre < 700) {
        subBeatWeight[b] = 1.0;
      } else if (centre < 5500) {
        subGroup[b] = HIT_SNARE;
        subBeatWeight[b] = 0.6;
      } else {
        if (centre >= 6000) subGroup[b] = HIT_HAT;
        subBeatWeight[b] = 0.3;
      }
      if (subGroup[b] >= 0) {
        const g = subGroup[b];
        groupCount[g]++;
        if (subLo[b] < groupLoBin[g]) groupLoBin[g] = subLo[b];
        if (subHi[b] > groupHiBin[g]) groupHiBin[g] = subHi[b];
      }
      if (centre < 300) {
        subIsAccent[b] = 1;
        accentCount++;
      }
      beatWeightSum += subBeatWeight[b];
    }

    // The six bands of the contract and the display spectrum.
    const NBAND = LS.BAND_EDGES.length - 1;
    const bandBins = dsp.bandBins(LS.BAND_EDGES, fftSize, sampleRate);
    const NSPEC = LS.SPECTRUM_BINS;
    const specEdges = dsp.logEdges(NSPEC, LS.SPECTRUM_RANGE[0], LS.SPECTRUM_RANGE[1]);
    // Display bin i integrates the power density from x0 to x1 (in FFT bins; bin k covers k ± 0.5).
    const specFirst = new Int32Array(NSPEC);
    const specLast = new Int32Array(NSPEC);
    const specWFirst = new Float32Array(NSPEC);
    const specWLast = new Float32Array(NSPEC);
    for (let i = 0; i < NSPEC; i++) {
      const x0 = specEdges[i] / binHz;
      const x1 = specEdges[i + 1] / binHz;
      let kA = Math.floor(x0 + 0.5);
      let kB = Math.floor(x1 + 0.5);
      if (kA > maxBin) {
        specFirst[i] = -1; // above Nyquist: always empty
        continue;
      }
      if (kB > maxBin) kB = maxBin;
      if (kA < 1) kA = 1;
      if (kB < kA) kB = kA;
      specFirst[i] = kA;
      specLast[i] = kB;
      if (kA === kB) {
        specWFirst[i] = Math.max(0.05, Math.min(x1, kA + 0.5) - Math.max(x0, kA - 0.5));
        specWLast[i] = 0;
      } else {
        specWFirst[i] = Math.max(0, kA + 0.5 - x0);
        specWLast[i] = Math.max(0, Math.min(1, x1 - (kB - 0.5)));
      }
    }
    // Flatness is measured per octave between 200 Hz and 6.4 kHz (fewer octaves at low sample rates).
    const flatLo = Math.max(1, Math.round(200 / binHz));
    const flatHi = Math.min(maxBin, Math.round(6400 / binHz));
    const avgSpec = new Float64Array(maxBin + 1);

    // Per-frame scratch and state arrays (allocated once).
    const subE = new Float32Array(NSUB);
    const subSlow = new Float32Array(NSUB); // 0.4 s average, for the noise profile and slow change
    const subSnap = new Float32Array(NSUB); // subSlow one second ago
    const subNoise = new Float32Array(NSUB);
    const subRef = new Float32Array(NSUB);
    const subC0 = new Float32Array(NSUB); // compressed energy: this frame, one and two frames ago
    const subC1 = new Float32Array(NSUB);
    const subC2 = new Float32Array(NSUB);
    const bandE = new Float32Array(NBAND);
    const bandEnv = new Float32Array(NBAND);
    const bandSlow = new Float32Array(NBAND);
    const bandNoise = new Float32Array(NBAND);
    const bandRef = new Float32Array(NBAND);
    const bandOut = new Float32Array(NBAND);
    const specE = new Float32Array(NSPEC);
    const specSlow = new Float32Array(NSPEC);
    const specNoise = new Float32Array(NSPEC);
    const specOut = new Float32Array(NSPEC);

    // Hit detectors (index = HIT_KICK / HIT_SNARE / HIT_HAT).
    const hitFlux = new Float32Array(3);
    const hitPrev = new Float32Array(3);
    const hitMean = new Float32Array(3);
    const hitPeak = new Float32Array(3);
    const hitRef = new Float32Array(3);
    const hitWait = new Int32Array(3);
    const hitRest = new Int32Array(3);
    const hitLast = new Float64Array(3); // stream time of the last hit of each kind
    const hitPending = new Float32Array(3); // strongest hit since the last sample()
    const hitRefractory = Int32Array.from(HIT_REFRACTORY.map(frames));
    const hitRefRelax = Math.exp(-frameDt / HIT_REF_RELAX);

    // Onset envelope history and its leaky autocorrelation.
    let histSize = 1024;
    while (histSize < frameRate * 7.5) histSize <<= 1;
    const histMask = histSize - 1;
    const odf = new Float32Array(histSize);
    const accentHist = new Float32Array(histSize);
    const periodMinF = (60 / TEMPO_MAX_BPM) * frameRate;
    const periodMaxF = (60 / TEMPO_MIN_BPM) * frameRate;
    const lagMin = Math.floor(periodMinF) - 2;
    const lagMax = Math.ceil(4 * periodMaxF) + 2;
    const acf = new Float64Array(lagMax + 2);
    const acfU = new Float64Array(lagMax + 2); // unbiased copy made at each evaluation
    const acfLambda = Math.exp(-frameDt / ACF_MEMORY);
    const acfInvLambda = 1 / acfLambda;
    const lambdaPowNeg = new Float64Array(lagMax + 2); // λ^(−lag)
    for (let l = 0; l <= lagMax + 1; l++) lambdaPowNeg[l] = Math.pow(acfLambda, -l);
    const candCount = Math.floor((periodMaxF - periodMinF) * 2) + 1;
    const candPeriod = new Float32Array(candCount);
    const candPrior = new Float32Array(candCount);
    for (let i = 0; i < candCount; i++) {
      const p = periodMinF + i * 0.5;
      candPeriod[i] = p;
      const bpm = (60 * frameRate) / p;
      let oct = 0;
      if (bpm < PRIOR_LO_BPM) oct = Math.log2(PRIOR_LO_BPM / bpm);
      else if (bpm > PRIOR_HI_BPM) oct = Math.log2(bpm / PRIOR_HI_BPM);
      candPrior[i] = Math.exp(-0.5 * (oct / PRIOR_SIGMA_OCT) * (oct / PRIOR_SIGMA_OCT));
    }
    const fold = new Float32Array(Math.ceil(periodMaxF * 1.05) + 4);
    const evalEvery = frames(EVAL_INTERVAL);
    const evalDt = evalEvery * frameDt;
    const minOverlapFrames = frames(ACF_MIN_OVERLAP);

    // Beat observations: (beat index, onset time, weight).
    const obsK = new Int32Array(OBS_CAPACITY);
    const obsT = new Float64Array(OBS_CAPACITY);
    const obsW = new Float32Array(OBS_CAPACITY);
    const downbeatAcc = new Float32Array(4);

    // Smoothing coefficients.
    const aLevelUp = coef(LEVEL_ATTACK);
    const aLevelDown = coef(LEVEL_RELEASE);
    const aEnergyUp = coef(ENERGY_ATTACK);
    const aEnergyDown = coef(ENERGY_RELEASE);
    const aBandUp = coef(BAND_ATTACK);
    const aBandDown = coef(BAND_RELEASE);
    const aSpecDown = coef(SPECTRUM_RELEASE);
    const aGate = coef(0.3);
    const aSlow = coef(0.4);
    const aFloor = coef(0.5);
    const aHitMean = coef(0.6);
    const aEventMean = coef(1.0);
    const aOdfMean = coef(0.6);
    const aCentroid = coef(0.4);
    const aGateGainUp = coef(0.015);
    const aGateGainDown = coef(0.25);
    const aGateSlowUp = coef(0.3);
    const aGateSlowDown = coef(1.0);
    const aRamp = coef(1.0);
    const aLowDown = coef(0.12);
    const aDensity = coef(1.5);
    const snapEvery = frames(1.0);
    const WARM_FRAMES = 5; // the first frames still contain the zeros that precede the stream

    // ── State (all of it is reset by reset()) ──────────────────────────────────────────────────

    let latency = 0;
    let received = 0; // samples pushed
    let ringPos = 0;
    let hopFill = 0;
    let dcX = 0;
    let dcY = 0;
    let lowLp1 = 0;
    let lowLp2 = 0;
    let hopPeak = 0;
    let frameCount = 0;

    // levels
    let pFast = 0;
    let pGate = 0;
    let pSlow = 0;
    let refLevel = 0; // 95th percentile of pFast
    let refSlow = 0; // loudest sustained passage (peak follower of pSlow)
    let noisePow = 0; // noise floor as a power, 0 while unknown
    let activeTime = 0;
    let activeTimeSinceKick = 0; // seconds of music since the last kick
    let farTime = 0;
    let levelOut = 0;
    let energyOut = 0;
    let centroid = 0; // smoothed spectral centroid, in octaves (log2 Hz)

    // gate
    let gateActive = false;
    let gateGain = 0;
    let gateSlow = 0;
    let floorDb = -100; // −100 = unknown / digital silence
    let closeTime = 0;
    let silentTime = 0;
    let stationaryTime = 0;
    let idleTime = 0; // how long the gate has been closed
    let levelMax = 0;
    let levelMin = 0;
    let eventMean = 0;
    let flatness = 0;
    let lastEvent = false;

    // onset envelope
    let odfMean = 0;
    let acf0 = 0;
    let acfScale = 1;
    let lambdaPow = 1; // λ^(frames seen)
    let odfPower = 0; // mean square of the onset envelope over the ACF memory
    let odfPowerRef = 0;

    // induction
    let indPeriod = 0; // frames
    let indSalience = 0;
    let indScore = 0;
    let stablePeriod = 0;
    let stableTime = 0;
    let challengerPeriod = 0;
    let challengerTime = 0;
    let foldPeak = 0;
    let foldMean = 0;
    let foldRef = 0;
    let rephaseTime = 0;

    // grid
    let locked = false;
    let period = 0; // seconds per beat
    let gridT0 = 0; // fitted time of beat gridK
    let gridK = 0;
    let obsCount = 0;
    let obsHead = 0;
    let obsRef = 0; // typical strength of an on-beat onset peak
    let lastObsK = -1000000;
    let lastObsResid = 0;
    let lastObsStrength = 0;
    let nextBeatK = 0; // next beat of the grid to be closed (statistics, downbeat accent)
    let matchRate = 0;
    let gridSalience = 0;
    let confidence = 0;
    let lastConfident = -1e9; // stream time of the last moment the beat was tracked with confidence
    let relockCount = 0;

    // bars
    let barBeat0 = 0; // a beat index that is a downbeat …
    let barBase = 0; // … and the index of the bar that starts there
    let downbeatCand = -1;
    let downbeatCandBeats = 0;
    let downbeatRest = 0;

    // structure
    let sectionIndex = -1;
    let sectionType = SECTION.BREAK;
    let sectionStart = 0;
    let sectionBarStart = 0;
    let sectionPow = 0;
    let sectionEnergyOut = 0;
    let everGroove = false;
    let lowNow = 0; // amplitude of the low end over the last three hops
    let lowBefore = 0; // … and over the ten hops before those
    let lowEnv = 0; // low-end amplitude with a short release
    let kickAmpRef = 0; // amplitude of a solid kick of the current groove
    let lastLowTime = -1e9;
    let lastKickTime = -1e9;
    let breakMusic = 0; // seconds of music heard in the current break
    let silenceRun = 0; // seconds since the gate was last open
    let dropStrikes = 0;
    let density = 0; // onsets per second
    let breakCentroidMin = 0;
    let breakDbMin = 0;
    let breakDensityMin = 0;
    let ramp = 0;
    let rampLowTime = 0;
    let buildOut = 0;

    // output clock
    let lastNow = 0;
    let outBeats = 0;
    let outRunning = false;

    // ── Front end ──────────────────────────────────────────────────────────────────────────────

    function pushSamples(mono, length) {
      let n = length === undefined ? mono.length : length | 0;
      if (n > mono.length) n = mono.length;
      let i = 0;
      while (i < n) {
        // Run up to the end of the current hop with the filter states in local variables.
        let end = i + (hop - hopFill);
        if (end > n) end = n;
        let x1 = dcX;
        let y1 = dcY;
        let l1 = lowLp1;
        let l2 = lowLp2;
        let peak = hopPeak;
        let pos = ringPos;
        for (let j = i; j < end; j++) {
          let x = mono[j];
          if (!(x > -64 && x < 64)) x = 0; // NaN or a wild value must not poison the state
          // DC blocker: an offset would leak into the lowest bin and pass for bass.
          let y = x - x1 + dcR * y1;
          if (y < 1e-20 && y > -1e-20) y = 0;
          x1 = x;
          y1 = y;
          ring[pos] = y;
          pos = (pos + 1) & ringMask;
          // The low end as a waveform: its peak over a hop gives the weight of a kick within a few
          // milliseconds, where a 23 ms spectrum is still half empty.
          l1 += (y - l1) * lowCoef;
          l2 += (l1 - l2) * lowCoef;
          const a = l2 < 0 ? -l2 : l2;
          if (a > peak) peak = a;
        }
        dcX = x1;
        dcY = y1;
        lowLp1 = l1 < 1e-20 && l1 > -1e-20 ? 0 : l1;
        lowLp2 = l2 < 1e-20 && l2 > -1e-20 ? 0 : l2;
        hopPeak = peak;
        ringPos = pos;
        hopFill += end - i;
        received += end - i;
        i = end;
        if (hopFill === hop) {
          hopFill = 0;
          processFrame();
        }
      }
    }

    function processFrame() {
      const f = frameCount;
      const tEnd = (f + 1) * frameDt; // stream time of the newest sample in this frame
      const warm = f < WARM_FRAMES;

      for (let i = 0; i < fftSize; i++) frameBuf[i] = ring[(ringPos + i) & ringMask] * win[i];
      fft.power(frameBuf, power);

      // Energies: sub-bands, contract bands, display bins. All as mean-square (full scale sine = 0.5).
      let total = 0;
      let centroidSum = 0;
      for (let b = 0; b < NSUB; b++) {
        let s = 0;
        for (let k = subLo[b], hi = subHi[b]; k < hi; k++) s += power[k];
        s = s * POW_NORM + TINY;
        subE[b] = s;
        total += s;
        centroidSum += s * subLog2Hz[b];
        subSlow[b] += (s - subSlow[b]) * (warm ? 1 : aSlow);
      }
      for (let i = 0; i < NBAND; i++) {
        let s = 0;
        for (let k = bandBins[i * 2], hi = bandBins[i * 2 + 1]; k < hi; k++) s += power[k];
        s = s * POW_NORM + TINY;
        bandE[i] = s;
        bandSlow[i] += (s - bandSlow[i]) * (warm ? 1 : aSlow);
      }
      for (let i = 0; i < NSPEC; i++) {
        const kA = specFirst[i];
        let s = 0;
        if (kA >= 0) {
          const kB = specLast[i];
          s = power[kA] * specWFirst[i];
          for (let k = kA + 1; k < kB; k++) s += power[k];
          if (kB > kA) s += power[kB] * specWLast[i];
        }
        s = s * POW_NORM + TINY;
        specE[i] = s;
        specSlow[i] += (s - specSlow[i]) * (warm ? 1 : aSlow);
      }
      for (let k = flatLo; k < flatHi; k++) avgSpec[k] += (power[k] * POW_NORM + TINY - avgSpec[k]) * (warm ? 1 : aSlow);

      pFast += (total - pFast) * (warm ? 1 : total > pFast ? aLevelUp : aLevelDown);
      pGate += (total - pGate) * (warm ? 1 : aGate);
      const dbFast = powToDb(pFast + TINY);
      const dbGate = powToDb(pGate + TINY);
      const cen = centroidSum / total;
      centroid += (cen - centroid) * (warm ? 1 : aCentroid);

      // Log-compressed sub-bands and spectral flux (positive change over two frames).
      // Each sub-band is measured against its own loud level, so a dull microphone and a bright
      // line signal give the same picture; what lies below the knee (or near the noise) counts little.
      const rotate = f % 3; // which of the three buffers receives this frame
      const cNow = rotate === 0 ? subC0 : rotate === 1 ? subC1 : subC2;
      const cOld = rotate === 0 ? subC1 : rotate === 1 ? subC2 : subC0; // two frames ago
      const refFloor = refLevel * 1e-5;
      let fluxAll = 0;
      let fluxBeat = 0;
      let fluxAccent = 0;
      let fluxKick = 0;
      let fluxSnare = 0;
      let fluxHat = 0;
      let midPow = 0;
      for (let b = 0; b < NSUB; b++) {
        let knee = (subRef[b] > refFloor ? subRef[b] : refFloor) * KNEE;
        const noiseKnee = subNoise[b] * 4;
        if (noiseKnee > knee) knee = noiseKnee;
        if (knee < 1e-9) knee = 1e-9;
        let x = subE[b] / knee;
        if (x > COMPRESS_CAP) x = COMPRESS_CAP;
        const c = Math.log(1 + x);
        const d = c - cOld[b];
        cNow[b] = c;
        const g = subGroup[b];
        if (g === HIT_SNARE) midPow += subE[b];
        if (d > 0) {
          fluxAll += d;
          fluxBeat += d * subBeatWeight[b];
          if (subIsAccent[b]) fluxAccent += d;
          if (g === HIT_KICK) fluxKick += d;
          else if (g === HIT_SNARE) fluxSnare += d;
          else if (g === HIT_HAT) fluxHat += d;
        }
      }
      if (warm) {
        fluxAll = fluxBeat = fluxAccent = fluxKick = fluxSnare = fluxHat = 0;
      } else {
        fluxAll /= NSUB;
        fluxBeat /= beatWeightSum;
        if (accentCount > 0) fluxAccent /= accentCount;
        if (groupCount[HIT_KICK] > 0) fluxKick /= groupCount[HIT_KICK];
        if (groupCount[HIT_SNARE] > 0) fluxSnare /= groupCount[HIT_SNARE];
        if (groupCount[HIT_HAT] > 0) fluxHat /= groupCount[HIT_HAT];
      }

      updateGate(f, tEnd, warm, dbFast, dbGate, fluxAll);
      updateReferences(total);
      updateLevels(total);

      // Low-end amplitude from the waveform: now (three hops), just before (the ten hops preceding), and
      // an envelope with a short release for the structure.
      lowHist[f & 15] = hopPeak;
      hopPeak = 0;
      lowNow = lowHist[f & 15];
      if (lowHist[(f - 1) & 15] > lowNow) lowNow = lowHist[(f - 1) & 15];
      if (lowHist[(f - 2) & 15] > lowNow) lowNow = lowHist[(f - 2) & 15];
      lowBefore = 0;
      for (let i = 3; i <= 12; i++) if (lowHist[(f - i) & 15] > lowBefore) lowBefore = lowHist[(f - i) & 15];
      if (lowNow > lowEnv) lowEnv = lowNow;
      else lowEnv += (lowNow - lowEnv) * aLowDown;

      hitFlux[HIT_KICK] = fluxKick;
      hitFlux[HIT_SNARE] = fluxSnare;
      hitFlux[HIT_HAT] = fluxHat;
      if (!warm) detectHits(tEnd, midPow);

      // Onset envelope of the beat tracker: the weighted flux minus its running mean.
      let o = 0;
      if (!warm) {
        o = fluxBeat - 1.5 * odfMean - 0.02;
        odfMean += (fluxBeat - odfMean) * aOdfMean;
        if (o < 0 || !gateActive) o = 0;
      }
      odf[f & histMask] = o;
      accentHist[f & histMask] = warm || !gateActive ? 0 : fluxAccent;
      updateAutocorrelation(f, o);
      if (!warm) {
        trackBeats(f, tEnd);
        if (f % evalEvery === 0) evaluateTempo(f, tEnd);
        updateStructure(tEnd, dbGate);
      }
      frameCount = f + 1;
    }

    // ── Gate: is there music at all? ───────────────────────────────────────────────────────────

    function updateGate(f, tEnd, warm, dbFast, dbGate, fluxAll) {
      if (warm) {
        if (f === WARM_FRAMES - 1) {
          // Cold start. Something clearly audible is taken for music at once (and judged later);
          // anything quieter is taken for the room, and the floor is learned from it.
          levelMax = levelMin = dbGate;
          for (let b = 0; b < NSUB; b++) subSnap[b] = subSlow[b];
          if (dbGate >= COLD_START_ACTIVE_DB) {
            gateActive = true;
            floorDb = -100;
          } else {
            gateActive = false;
            floorDb = dbGate < -100 ? -100 : dbGate;
            learnNoise(1);
          }
        }
        return;
      }

      // Evidence that the sound is alive: a broadband onset, a moving level, a moving spectrum.
      const event = fluxAll > EVENT_MIN_NATS && fluxAll > EVENT_RATIO * eventMean;
      eventMean += (fluxAll - eventMean) * aEventMean;
      lastEvent = event;
      const drift = 1.2 * frameDt; // the followers close in on a steady level at 1.2 dB/s
      levelMax = dbGate > levelMax - drift ? dbGate : levelMax - drift;
      levelMin = dbGate < levelMin + drift ? dbGate : levelMin + drift;
      let changed = event || levelMax - levelMin > 3;
      if (f % snapEvery === 0) {
        // Slow spectral change: compare the 0.4 s average of each sub-band with one second ago.
        let diff = 0;
        for (let b = 0; b < NSUB; b++) {
          diff += Math.abs(Math.log((subSlow[b] + 1e-12) / (subSnap[b] + 1e-12)));
          subSnap[b] = subSlow[b];
        }
        if (diff / NSUB > SLOW_CHANGE_NATS) changed = true;
        updateFlatness();
      }

      if (gateActive) {
        silenceRun = 0;
        idleTime = 0;
        stationaryTime = changed ? 0 : stationaryTime + frameDt;
        silentTime = dbFast < ABS_SILENCE_DB ? silentTime + frameDt : 0;
        closeTime = floorDb > -99 && dbFast < floorDb + GATE_CLOSE_DB ? closeTime + frameDt : 0;
        let limit = STATIONARY_TONAL;
        if (flatness > FLATNESS_NOISE) {
          if (refLevel > 0 && pGate < refLevel * 0.01) limit = STATIONARY_NOISE_FAR;
          else limit = tEnd - lastConfident < 60 ? STATIONARY_NOISE_MUSIC : STATIONARY_NOISE;
        }
        if (silentTime > SILENCE_HOLD) {
          gateActive = false;
        } else if (closeTime > GATE_CLOSE_HOLD) {
          gateActive = false;
        } else if (stationaryTime > limit) {
          // It has not moved for a long time: this sound is the room, not the music.
          gateActive = false;
          floorDb = dbGate;
          learnNoise(1);
        }
        if (!gateActive) {
          closeTime = 0;
          silentTime = 0;
          stationaryTime = 0;
        }
      } else {
        silenceRun += frameDt;
        idleTime += frameDt;
        // While closed, keep learning the floor and its spectrum.
        floorDb += (dbGate - floorDb) * aFloor;
        if (floorDb < -100) floorDb = -100;
        learnNoise(aFloor);
        const audible = dbFast > ABS_SILENCE_DB + 6;
        const jump = audible && dbFast > floorDb + GATE_OPEN_DB;
        const onset = audible && event && dbFast > floorDb + GATE_OPEN_EVENT_DB;
        // A change of spectrum at constant level (a pad moving to another chord) also reopens it.
        let moved = false;
        if (audible && f % snapEvery === 0 && idleTime > 1.5) {
          let diff = 0;
          for (let b = 0; b < NSUB; b++) diff += Math.abs(Math.log((subSlow[b] + 1e-12) / (subNoise[b] + 1e-12)));
          moved = diff / NSUB > 2 * SLOW_CHANGE_NATS;
        }
        if (jump || onset || moved) {
          gateActive = true;
          stationaryTime = 0;
          levelMax = levelMin = dbGate;
          if (!jump) {
            // Onsets at the level of the "floor": the floor was learned from music. Forget it.
            floorDb = -100;
            learnNoise(-1);
          }
        }
      }
      const g = gateActive ? 1 : 0;
      gateGain += (g - gateGain) * (g > gateGain ? aGateGainUp : aGateGainDown);
      gateSlow += (g - gateSlow) * (g > gateSlow ? aGateSlowUp : aGateSlowDown);
      if (gateGain < 1e-4) gateGain = 0;
      if (gateSlow < 1e-4) gateSlow = 0;
    }

    /** Move the noise profile toward the current slow averages (rate 1 = copy, −1 = clear). */
    function learnNoise(rate) {
      if (rate < 0) {
        subNoise.fill(0);
        bandNoise.fill(0);
        specNoise.fill(0);
        noisePow = 0;
        return;
      }
      for (let b = 0; b < NSUB; b++) subNoise[b] += (subSlow[b] - subNoise[b]) * rate;
      for (let i = 0; i < NBAND; i++) bandNoise[i] += (bandSlow[i] - bandNoise[i]) * rate;
      for (let i = 0; i < NSPEC; i++) specNoise[i] += (specSlow[i] - specNoise[i]) * rate;
      noisePow += (pGate - noisePow) * rate;
    }

    /** Spectral flatness (geometric / arithmetic mean) per octave of the averaged spectrum: ≈ 1 for noise. */
    function updateFlatness() {
      let sum = 0;
      let count = 0;
      for (let lo = flatLo; lo * 2 <= flatHi; lo *= 2) {
        let logSum = 0;
        let lin = 0;
        const hi = lo * 2;
        for (let k = lo; k < hi; k++) {
          const v = avgSpec[k] + 1e-18;
          logSum += Math.log(v);
          lin += v;
        }
        const n = hi - lo;
        sum += Math.exp(logSum / n) / (lin / n);
        count++;
      }
      flatness = count > 0 ? sum / count : 0;
    }

    // ── References: what is loud for this music ────────────────────────────────────────────────

    function updateReferences(total) {
      if (!gateActive) return; // hold everything while there is no music: silence must not raise the gain
      activeTime += frameDt;
      const boost = 1 + REF_FAST_START * Math.exp(-activeTime / REF_FAST_START_TAU);
      // A reference that has been 20 dB too high for 5 s (the volume was turned down) falls faster.
      farTime = refLevel > 0 && pFast < refLevel * 0.01 ? farTime + frameDt : 0;
      const fall = (farTime > 5 ? REF_FALL_FAST_DB_PER_S : REF_FALL_DB_PER_S) * LN10_10 * frameDt * boost;
      // Running percentiles: step up by p/(1−p) times the step down, so the value settles where a
      // fraction p of the frames lie below it.
      const down = Math.exp(-fall);
      const up95 = Math.exp(fall * 19);
      const subFall = SUB_REF_FALL_DB_PER_S * LN10_10 * frameDt * boost;
      const subDown = Math.exp(-subFall);
      const subUp90 = Math.exp(subFall * 9);

      refLevel = stepReference(refLevel, pFast, up95, down);
      // The kick reference follows the same slow fall (as an amplitude: half the dB) once kicks are rare.
      if (kickAmpRef > 0 && activeTimeSinceKick > HIT_REF_IDLE) kickAmpRef *= Math.exp(-0.5 * fall);
      activeTimeSinceKick += frameDt;
      for (let i = 0; i < NBAND; i++) bandRef[i] = stepReference(bandRef[i], bandEnvNext(i), up95, down);
      for (let b = 0; b < NSUB; b++) subRef[b] = stepReference(subRef[b], subE[b], subUp90, subDown);

      // Slow loudness and its reference: the loudest sustained passage so far, forgotten slowly.
      pSlow += (total - pSlow) * (total > pSlow ? aEnergyUp : aEnergyDown);
      const slowFall = Math.exp(-(farTime > 5 ? REF_FALL_FAST_DB_PER_S : 0.1) * LN10_10 * frameDt);
      refSlow = pSlow > refSlow * slowFall ? pSlow : refSlow * slowFall;
    }

    function stepReference(ref, x, up, down) {
      if (ref <= 0) return x;
      if (x > ref) {
        ref *= up;
        if (x > ref * REF_CATCH_UP) ref += (x / REF_CATCH_UP - ref) * 0.3;
        return ref;
      }
      return ref * down;
    }

    /** Envelope of band i including this frame (attack ≈ 10 ms, release ≈ 150 ms). */
    function bandEnvNext(i) {
      const e = bandE[i];
      const v = bandEnv[i];
      return v + (e - v) * (e > v ? aBandUp : aBandDown);
    }

    function updateLevels(total) {
      if (!gateActive) pSlow += (TINY - pSlow) * aEnergyDown;
      for (let i = 0; i < NBAND; i++) bandEnv[i] = bandEnvNext(i);

      // level: fast loudness against its 95th percentile, minus the known noise.
      const clean = pFast - 1.5 * noisePow;
      let v = refLevel > 0 && clean > 0 ? 0.85 * Math.sqrt(clean / refLevel) * gateGain : 0;
      levelOut = v > 1 ? 1 : v < 0.002 ? 0 : v;

      v = refSlow > 0 ? 0.8 * Math.sqrt(pSlow / refSlow) * gateSlow : 0;
      energyOut = v > 1 ? 1 : v < 0.002 ? 0 : v;

      const bandFloor = refLevel * dbToPow(BAND_FLOOR_DB);
      for (let i = 0; i < NBAND; i++) {
        const c = bandEnv[i] - 2 * bandNoise[i];
        const ref = bandRef[i] > bandFloor ? bandRef[i] : bandFloor;
        v = ref > 0 && c > 0 ? 0.85 * Math.sqrt(c / ref) * gateGain : 0;
        bandOut[i] = v > 1 ? 1 : v < 0.002 ? 0 : v;
      }

      // Display spectrum: every bin against one common reference (the shape of the sound is kept),
      // where a bin holding an eighth of the loud power reads 0.8.
      const specRef = refLevel / 8;
      for (let i = 0; i < NSPEC; i++) {
        const c = specE[i] - 2 * specNoise[i];
        v = specRef > 0 && c > 0 ? 0.8 * Math.pow(c / specRef, SPECTRUM_EXPONENT) * gateGain : 0;
        if (v > 1) v = 1;
        if (v < 0.002) v = 0;
        const s = specOut[i];
        specOut[i] = v > s ? v : s + (v - s) * aSpecDown;
        if (specOut[i] < 0.002) specOut[i] = 0;
      }
      void total;
    }

    // ── Hits ───────────────────────────────────────────────────────────────────────────────────

    let snareEnergyMax = 0; // mid-band energy while a snare candidate waits for confirmation
    let snareNeedsSustain = false;

    function detectHits(tEnd, midPow) {
      for (let g = 0; g < 3; g++) {
        const flux = hitFlux[g];
        const prev = hitPrev[g];
        let threshold = HIT_ABS_MIN[g];
        const meanThreshold = HIT_MEAN_RATIO[g] * hitMean[g];
        if (meanThreshold > threshold) threshold = meanThreshold;
        const refThreshold = HIT_REF_RATIO[g] * hitRef[g];
        if (refThreshold > threshold) threshold = refThreshold;
        hitMean[g] += (flux - hitMean[g]) * aHitMean;
        hitPrev[g] = flux;
        if (gateActive && tEnd - hitLast[g] > HIT_REF_IDLE) hitRef[g] *= hitRefRelax;

        if (hitRest[g] > 0) {
          hitRest[g]--;
          continue;
        }
        if (hitWait[g] > 0) {
          // A candidate is waiting: keep its peak, decide when the wait is over.
          if (flux > hitPeak[g]) hitPeak[g] = flux;
          if (g === HIT_SNARE && midPow > snareEnergyMax) snareEnergyMax = midPow;
          if (--hitWait[g] > 0) continue;
          let ok = gateActive;
          if (g === HIT_SNARE && ok) {
            // A kick's click also lights the mid band, but only for a few milliseconds: by now it has
            // left the analysis window, while a snare or clap is still sounding.
            if (snareNeedsSustain && midPow < 0.5 * snareEnergyMax) ok = false;
            // And a snare is noise: its spectrum is flat where a chord stab has peaks.
            else if (groupFlatness(HIT_SNARE) < SNARE_MIN_FLATNESS) ok = false;
          }
          if (ok) fireHit(g, hitPeak[g], tEnd);
          else hitRest[g] = 2;
          continue;
        }
        if (flux > threshold && flux >= prev) {
          // One more frame to see the top of the peak.
          hitPeak[g] = flux;
          hitWait[g] = 1;
          if (g === HIT_SNARE) {
            snareEnergyMax = midPow;
            // On top of a kick, a weak candidate (or any candidate when no snare has been heard
            // lately) waits three frames, long enough to tell a snare from the kick's click.
            const kickNear = hitWait[HIT_KICK] > 0 || hitRest[HIT_KICK] > hitRefractory[HIT_KICK] - 4;
            const known = tEnd - hitLast[HIT_SNARE] < HIT_REF_IDLE && flux > 0.5 * hitRef[HIT_SNARE];
            snareNeedsSustain = kickNear && !known;
            if (snareNeedsSustain) hitWait[g] = 3;
          }
        }
      }
    }

    /** Spectral flatness (geometric / arithmetic mean of the bin powers) across one hit group. */
    function groupFlatness(g) {
      const lo = groupLoBin[g];
      const hi = groupHiBin[g];
      if (hi <= lo) return 1;
      let logSum = 0;
      let lin = 0;
      for (let k = lo; k < hi; k++) {
        const v = power[k] + 1e-30;
        logSum += Math.log(v);
        lin += v;
      }
      const n = hi - lo;
      return Math.exp(logSum / n) / (lin / n);
    }

    function fireHit(g, peakFlux, tEnd) {
      let strength;
      if (g === HIT_KICK) {
        // The weight of a kick is the amplitude of the low end, compared with the solid kicks of
        // this music. It must also stand clear of what the low end was doing just before: the tail
        // of the previous kick beating against the bass is not a new kick.
        if (lowNow < KICK_MIN_RISE * lowBefore) {
          hitRest[g] = 2;
          return;
        }
        const ref = kickAmpRef > 0 ? kickAmpRef : lowNow;
        strength = (0.8 * lowNow) / (ref > 1e-9 ? ref : 1e-9);
        if (strength < KICK_MIN_STRENGTH) {
          hitRest[g] = 2;
          return;
        }
        // The reference leans toward the strong kicks (quick up, slow down). During a break it is
        // left alone, so that the kick which ends the break is measured against the groove.
        if (kickAmpRef <= 0) kickAmpRef = lowNow;
        else if (sectionType === SECTION.GROOVE || sectionType === SECTION.DROP) {
          kickAmpRef += (lowNow - kickAmpRef) * (lowNow > kickAmpRef ? 0.25 : 0.06);
        }
      }
      let ref = hitRef[g];
      if (ref <= 0) ref = peakFlux;
      ref += (peakFlux - ref) * (peakFlux > ref ? 0.25 : 0.06);
      hitRef[g] = ref;
      if (g !== HIT_KICK) strength = (0.8 * peakFlux) / ref;
      if (strength > 1) strength = 1;
      if (strength > hitPending[g]) hitPending[g] = strength;
      hitRest[g] = hitRefractory[g];
      hitLast[g] = tEnd;
      density += 1 / 1.5; // one more onset in the 1.5 s density window
      if (g === HIT_KICK) onKick(strength, tEnd);
    }

    // ── Tempo induction ────────────────────────────────────────────────────────────────────────

    function updateAutocorrelation(f, o) {
      acfScale *= acfInvLambda;
      lambdaPow *= acfLambda;
      odfPower += (o * o - odfPower) * (1 - acfLambda);
      if (o > 0) {
        // Old products fade by growing the weight of the new ones instead of touching every lag.
        const v = o * acfScale;
        const top = f < lagMax ? f : lagMax;
        for (let l = lagMin; l <= top; l++) acf[l] += v * odf[(f - l) & histMask];
        acf0 += v * o;
      }
      if (acfScale > 1e100) {
        const s = 1 / acfScale;
        for (let l = 0; l <= lagMax + 1; l++) acf[l] *= s;
        acf0 *= s;
        acfScale = 1;
      }
    }

    function acfInterp(lag) {
      const i = Math.floor(lag);
      const fr = lag - i;
      return acfU[i] + (acfU[i + 1] - acfU[i]) * fr;
    }

    let acfValidLag = 0; // largest lag whose autocorrelation can be trusted yet
    let acfBaseline = 0;

    /**
     * Comb salience of a beat period (in frames), −1 if it cannot be judged yet. 1 would be a
     * perfectly periodic train of equal onsets; noise gives 0.
     */
    function combSalience(p) {
      let on = 0;
      let nOn = 0;
      let off = 0;
      let nOff = 0;
      for (let k = 1; k <= 4; k++) {
        const lag = k * p;
        if (lag + 1 > acfValidLag) break;
        on += acfInterp(lag);
        nOn++;
        const half = lag - 0.5 * p;
        if (half >= lagMin) {
          off += acfInterp(half);
          nOff++;
        }
      }
      if (nOn < 2) return -1;
      const range = acf0 - acfBaseline;
      if (range <= 0) return 0;
      let s = on / nOn - acfBaseline;
      // Energy half-way between the beats means this period is probably two beats long.
      if (nOff > 0) {
        const o = off / nOff - acfBaseline;
        if (o > 0) s -= 0.5 * o;
      }
      return s / range;
    }

    function evaluateTempo(f, tEnd) {
      // Unbias: a long lag has had less signal to correlate than a short one.
      acfValidLag = f - minOverlapFrames;
      if (acfValidLag > lagMax) acfValidLag = lagMax;
      let have = false;
      if (acfValidLag >= lagMin + 4 && acf0 > 0) {
        let sum = 0;
        for (let l = lagMin; l <= acfValidLag + 1 && l <= lagMax + 1; l++) {
          const u = (1 - lambdaPow) / (1 - lambdaPow * lambdaPowNeg[l]);
          const v = acf[l] * u;
          acfU[l] = v;
          sum += v;
        }
        acfBaseline = sum / (acfValidLag - lagMin + 2);
        have = true;
      }

      indPeriod = 0;
      indSalience = 0;
      indScore = 0;
      if (have) {
        let best = -1;
        let bestScore = 0;
        for (let i = 0; i < candCount; i++) {
          const s = combSalience(candPeriod[i]);
          if (s <= 0) continue;
          const score = s * candPrior[i];
          if (score > bestScore) {
            bestScore = score;
            best = i;
          }
        }
        if (best >= 0) {
          // Refine between the half-frame candidates.
          let p = candPeriod[best];
          let s = combSalience(p);
          for (let d = -0.375; d <= 0.376; d += 0.125) {
            if (d === 0) continue;
            const s2 = combSalience(candPeriod[best] + d);
            if (s2 > s) {
              s = s2;
              p = candPeriod[best] + d;
            }
          }
          indPeriod = p;
          indSalience = s;
          indScore = s * candPrior[best];
        }
      }

      if (!locked) {
        if (indPeriod > 0 && indScore >= LOCK_SCORE) {
          if (stablePeriod > 0 && Math.abs(indPeriod / stablePeriod - 1) < 0.03) stableTime += evalDt;
          else {
            stablePeriod = indPeriod;
            stableTime = 0;
          }
          if (stableTime >= LOCK_STABLE) lockGrid(f, indPeriod, false);
        } else {
          stableTime = 0;
          stablePeriod = 0;
        }
        return;
      }

      // Locked: how well does the tempo we are following explain the recent past?
      const pT = period * frameRate;
      let sT = have ? combSalience(pT) : -1;
      if (have) {
        const a = combSalience(pT * 0.99);
        const b = combSalience(pT * 1.01);
        if (a > sT) sT = a;
        if (b > sT) sT = b;
      }
      gridSalience = sT > 0 ? sT : 0;
      const scoreT = gridSalience * priorAt(pT);

      // Confidence: periodicity at our tempo, and onsets arriving where we predict them.
      let target = (gridSalience - 0.06) / 0.3;
      if (target > 1) target = 1;
      if (target < 0 || !gateActive) target = 0;
      target *= 0.35 + 0.65 * matchRate;
      confidence += (target - confidence) * (1 - Math.exp(-evalDt / (target > confidence ? CONF_RISE : CONF_FALL)));
      if (confidence > 0.5) lastConfident = tEnd;

      // While the onsets are as strong as when the grid was learned, remember that strength: a
      // quiet passage should not be able to overturn what the drums established.
      if (matchRate > 0.6 && gridSalience > 0.3) odfPowerRef += (odfPower - odfPowerRef) * 0.05;
      const weak = odfPower < 0.3 * odfPowerRef;

      if (indPeriod <= 0) return;
      const ratio = indPeriod / pT;
      if (Math.abs(ratio - 1) < 0.025) {
        // Same tempo. Is the phase still the one the onsets show?
        challengerTime = 0;
        checkPhase(f, pT, weak);
        return;
      }
      rephaseTime = 0;
      const related = isRelated(ratio);
      let hold = related ? RELOCK_HOLD_RELATED : RELOCK_HOLD;
      const margin = related ? RELOCK_MARGIN_RELATED : RELOCK_MARGIN;
      if (weak) hold *= 3;
      else if (matchRate < 0.3) hold *= 0.6; // our own beats have stopped matching anything
      if (indScore >= margin * scoreT) {
        if (challengerPeriod > 0 && Math.abs(indPeriod / challengerPeriod - 1) < 0.02) challengerTime += evalDt;
        else {
          challengerPeriod = indPeriod;
          challengerTime = 0;
        }
        if (challengerTime >= hold) lockGrid(f, indPeriod, true);
      } else if (challengerTime > 0) {
        challengerTime -= evalDt;
      }
    }

    function priorAt(periodFrames) {
      const bpm = (60 * frameRate) / periodFrames;
      let oct = 0;
      if (bpm < PRIOR_LO_BPM) oct = Math.log2(PRIOR_LO_BPM / bpm);
      else if (bpm > PRIOR_HI_BPM) oct = Math.log2(bpm / PRIOR_HI_BPM);
      return Math.exp(-0.5 * (oct / PRIOR_SIGMA_OCT) * (oct / PRIOR_SIGMA_OCT));
    }

    /** Tempo ratios that are the usual confusions rather than a new tempo. */
    function isRelated(ratio) {
      const r = ratio < 1 ? 1 / ratio : ratio;
      return Math.abs(r - 2) < 0.06 || Math.abs(r - 1.5) < 0.045 || Math.abs(r - 4 / 3) < 0.04 || Math.abs(r - 3) < 0.09;
    }

    /**
     * Fold the onset envelope at a beat period (frames) and return how many frames before frame `f`
     * the most recent beat fell. Sets foldPeak and foldMean.
     */
    function foldPhase(f, p) {
      let nPhi = Math.ceil(p);
      if (nPhi > fold.length - 2) nPhi = fold.length - 2;
      let turns = Math.floor((FOLD_SPAN * frameRate) / p);
      if (turns < 2) turns = 2;
      if (turns > 16) turns = 16;
      const fade = Math.exp((-p * frameDt) / FOLD_MEMORY);
      const oldest = f - histSize + 4;
      let best = 0;
      let bestV = -1;
      let sum = 0;
      for (let i = 0; i < nPhi; i++) {
        let s = 0;
        let w = 1;
        for (let j = 0; j < turns; j++) {
          const pos = f - i - j * p;
          if (pos < 1 || pos < oldest) break;
          const i0 = Math.floor(pos);
          const fr = pos - i0;
          const a = odf[i0 & histMask];
          s += w * (a + (odf[(i0 + 1) & histMask] - a) * fr);
          w *= fade;
        }
        fold[i] = s;
        sum += s;
        if (s > bestV) {
          bestV = s;
          best = i;
        }
      }
      foldPeak = bestV;
      foldMean = sum / nPhi;
      const y0 = fold[(best - 1 + nPhi) % nPhi];
      const y2 = fold[(best + 1) % nPhi];
      const den = y0 - 2 * bestV + y2;
      return best + (den < 0 ? (0.5 * (y0 - y2)) / den : 0);
    }

    // ── Beat grid ──────────────────────────────────────────────────────────────────────────────

    /** Stream time of the onset behind a flux peak at (fractional) frame index x. */
    function onsetTime(x) {
      return (x + 1) * frameDt - analysisDelay;
    }

    /** (Re)start the grid at a beat period given in frames, with the phase the onset envelope shows. */
    function lockGrid(f, periodFrames, keepPeriodIfClose) {
      const phi = foldPhase(f, periodFrames);
      const beatFrame = f - phi;
      const newPeriod = periodFrames * frameDt;
      let t0 = onsetTime(beatFrame);
      let k0 = 0;
      if (locked) {
        // Keep counting: the beat nearest to where the old grid was gets the old number.
        k0 = Math.round((t0 - gridT0) / period + gridK);
        relockCount++;
        if (confidence > 0.35) confidence = 0.35;
        downbeatAcc[0] *= 0.25;
        downbeatAcc[1] *= 0.25;
        downbeatAcc[2] *= 0.25;
        downbeatAcc[3] *= 0.25;
      } else {
        barBeat0 = 0;
        barBase = 0;
        confidence = 0.25;
        matchRate = 0.7;
      }
      void keepPeriodIfClose;
      period = newPeriod;
      gridT0 = t0;
      gridK = k0;
      locked = true;
      obsCount = 0;
      obsHead = 0;
      lastObsK = -1000000;
      challengerTime = 0;
      challengerPeriod = 0;
      rephaseTime = 0;
      foldRef = foldPeak;

      // Back-fill: the peaks that produced this phase are the first observations, so the line fit
      // starts with several seconds of evidence instead of one point.
      let turns = Math.floor((FOLD_SPAN * frameRate) / periodFrames);
      if (turns > 12) turns = 12;
      const half = Math.max(2, Math.round(0.12 * periodFrames));
      let sum = 0;
      let n = 0;
      for (let j = turns - 1; j >= 0; j--) {
        const centre = Math.round(beatFrame - j * periodFrames);
        if (centre - half < 2 || centre - half < f - histSize + 4) continue;
        let top = -1;
        let topV = 0;
        for (let i = centre - half; i <= centre + half && i < f; i++) {
          const v = odf[i & histMask];
          if (v > topV && v >= odf[(i - 1) & histMask] && v >= odf[(i + 1) & histMask]) {
            topV = v;
            top = i;
          }
        }
        if (top < 0) continue;
        sum += topV;
        n++;
        pushObservation(k0 - j, onsetTime(top + parabola(top)), topV);
      }
      obsRef = n > 0 ? sum / n : 0;
      for (let i = 0; i < obsCount; i++) {
        const w = obsRef > 0 ? obsW[i] / obsRef : 1;
        obsW[i] = w > 1.5 ? 1.5 : w;
      }
      fitGrid(onsetTime(f));
      t0 = onsetTime(f);
      nextBeatK = Math.floor((t0 - gridT0) / period + gridK) + 1;
    }

    /** Sub-frame position of an onset-envelope peak at frame i (−0.5 … 0.5). */
    function parabola(i) {
      const y0 = odf[(i - 1) & histMask];
      const y1 = odf[i & histMask];
      const y2 = odf[(i + 1) & histMask];
      const den = y0 - 2 * y1 + y2;
      if (den >= 0) return 0;
      const d = (0.5 * (y0 - y2)) / den;
      return d > 0.5 ? 0.5 : d < -0.5 ? -0.5 : d;
    }

    function pushObservation(k, t, w) {
      obsK[obsHead] = k;
      obsT[obsHead] = t;
      obsW[obsHead] = w;
      obsHead = (obsHead + 1) % OBS_CAPACITY;
      if (obsCount < OBS_CAPACITY) obsCount++;
    }

    /** Weighted line fit of onset time against beat index, with inertia on the period. */
    function fitGrid(tNow) {
      if (obsCount < 2) return;
      const newest = (obsHead - 1 + OBS_CAPACITY) % OBS_CAPACITY;
      const kRef = obsK[newest];
      const tRef = obsT[newest];
      let sw = 0;
      let sk = 0;
      let skk = 0;
      let st = 0;
      let skt = 0;
      for (let i = 0; i < obsCount; i++) {
        const w = obsW[i] * Math.exp(-(tNow - obsT[i]) / FIT_MEMORY);
        const k = obsK[i] - kRef;
        const t = obsT[i] - tRef;
        sw += w;
        sk += w * k;
        skk += w * k * k;
        st += w * t;
        skt += w * k * t;
      }
      const det = sw * (skk + FIT_PERIOD_PRIOR) - sk * sk;
      if (sw < 1e-6 || det < 1e-9) return;
      let b = (sw * (skt + FIT_PERIOD_PRIOR * period) - sk * st) / det;
      // The fit refines; a real change of tempo goes through the induction and a re-lock.
      if (b > period * 1.02) b = period * 1.02;
      if (b < period * 0.98) b = period * 0.98;
      period = b;
      gridT0 = tRef + (st - sk * b) / sw;
      gridK = kRef;
    }

    /** Per frame: turn onset peaks near predicted beats into observations, and close past beats. */
    function trackBeats(f, tEnd) {
      if (!locked) return;
      // A peak of the onset envelope one frame ago?
      const y1 = odf[(f - 1) & histMask];
      if (y1 > 0 && y1 > odf[f & histMask] && y1 >= odf[(f - 2) & histMask] && y1 > 0.2 * obsRef) {
        const t = onsetTime(f - 1 + parabola(f - 1));
        const theta = (t - gridT0) / period + gridK;
        const k = Math.round(theta);
        const off = theta - k;
        if (off > -OBS_ACCEPT && off < OBS_ACCEPT) {
          let strength = obsRef > 0 ? y1 / obsRef : 1;
          if (strength > 1.5) strength = 1.5;
          const w = strength * strength * Math.exp((-0.5 * off * off) / (OBS_SIGMA * OBS_SIGMA));
          if (k === lastObsK) {
            // Two peaks for one beat: keep the better one.
            const newest = (obsHead - 1 + OBS_CAPACITY) % OBS_CAPACITY;
            if (w > obsW[newest]) {
              obsT[newest] = t;
              obsW[newest] = w;
              lastObsResid = off;
              lastObsStrength = strength;
            }
          } else {
            pushObservation(k, t, w);
            lastObsK = k;
            lastObsResid = off;
            lastObsStrength = strength;
          }
          if (off > -OBS_SIGMA && off < OBS_SIGMA) obsRef += (y1 - obsRef) * 0.08;
          fitGrid(t);
        }
      }

      // Close the beats that are now a quarter beat behind us.
      const tOn = tEnd - analysisDelay;
      for (let guard = 0; guard < 4; guard++) {
        const tBeat = gridT0 + (nextBeatK - gridK) * period;
        if (tOn < tBeat + 0.25 * period) break;
        closeBeat(nextBeatK, tBeat);
        nextBeatK++;
      }
    }

    function closeBeat(k, tBeat) {
      const matched = lastObsK === k && lastObsResid > -0.1 && lastObsResid < 0.1 && lastObsStrength > 0.3 ? 1 : 0;
      matchRate += (matched - matchRate) * 0.12;

      // Downbeat: accumulate the low-band accent of this beat under its beat-in-bar hypothesis.
      const centre = (tBeat + analysisDelay) / frameDt - 1;
      const from = Math.round(centre - 0.08 * period * frameRate);
      const to = Math.round(centre + 0.12 * period * frameRate);
      let accent = 0;
      for (let i = from; i <= to; i++) {
        if (i < 0 || i >= frameCount || i < frameCount - histSize + 2) continue;
        const v = accentHist[i & histMask];
        if (v > accent) accent = v;
      }
      const decay = Math.exp(-1 / (4 * DOWNBEAT_MEMORY_BARS));
      for (let i = 0; i < 4; i++) downbeatAcc[i] *= decay;
      downbeatAcc[k & 3] += accent;

      if (downbeatRest > 0) downbeatRest--;
      const cur = barBeat0 & 3;
      let best = 0;
      for (let i = 1; i < 4; i++) if (downbeatAcc[i] > downbeatAcc[best]) best = i;
      if (best !== cur && downbeatAcc[best] > DOWNBEAT_MARGIN * downbeatAcc[cur] + 1e-6) {
        if (best === downbeatCand) downbeatCandBeats++;
        else {
          downbeatCand = best;
          downbeatCandBeats = 1;
        }
      } else {
        downbeatCandBeats = 0;
        downbeatCand = -1;
      }
      if (downbeatCandBeats >= DOWNBEAT_HOLD_BEATS && downbeatRest === 0) {
        // Move the downbeat without ever stepping the bar counter back: the current bar keeps its
        // number and simply ends where the new phase says.
        const bar = barBase + Math.floor((k - barBeat0) / 4);
        barBeat0 = k - ((k - best) & 3);
        barBase = bar;
        downbeatCandBeats = 0;
        downbeatCand = -1;
        downbeatRest = DOWNBEAT_REST_BEATS;
      }
    }

    /** Same tempo: re-lock the phase if the onsets have settled somewhere else for a while. */
    function checkPhase(f, pT, weak) {
      const phi = foldPhase(f, pT);
      const theta = (onsetTime(f - phi) - gridT0) / period + gridK;
      const off = theta - Math.round(theta);
      const sharp = foldPeak > 2.5 * foldMean;
      const offBeat = off > REPHASE_MIN_OFFSET || off < -REPHASE_MIN_OFFSET;
      if (!offBeat) {
        if (sharp) foldRef += (foldPeak - foldRef) * 0.05;
        if (rephaseTime > 0) rephaseTime -= evalDt;
        return;
      }
      // Only evidence as strong as the one that set the grid may move it (not the stabs of a break).
      if (sharp && !weak && foldPeak > 0.5 * foldRef) {
        rephaseTime += evalDt;
        if (rephaseTime >= REPHASE_HOLD) lockGrid(f, pT, true);
      } else if (rephaseTime > 0) {
        rephaseTime -= evalDt;
      }
    }

    // ── Structure ──────────────────────────────────────────────────────────────────────────────

    function beatLength() {
      return locked ? period : DEFAULT_BEAT;
    }

    function setSection(type, time, tEnd) {
      sectionType = type;
      sectionIndex++;
      sectionStart = time;
      sectionPow = pFast;
      // Bars are counted from the bar in progress when the section changes.
      if (locked) {
        const beat = Math.floor((tEnd - gridT0) / period + gridK);
        sectionBarStart = barBase + Math.floor((beat - barBeat0) / 4);
      } else {
        sectionBarStart = 0;
      }
      if (type === SECTION.BREAK || type === SECTION.BUILD) {
        if (type === SECTION.BREAK) {
          breakMusic = 0;
          breakCentroidMin = centroid;
          breakDbMin = 1e9;
          breakDensityMin = 1e9;
          ramp = 0;
          rampLowTime = 0;
        }
      } else {
        everGroove = true;
        buildOut = 0;
        ramp = 0;
      }
    }

    function onKick(strength, tEnd) {
      const sinceLast = tEnd - lastKickTime;
      lastKickTime = tEnd;
      activeTimeSinceKick = 0;
      if (sectionType !== SECTION.BREAK && sectionType !== SECTION.BUILD) return;

      const beat = beatLength();
      const enoughBreak = everGroove ? breakMusic >= DROP_MIN_BREAK_BEATS * beat : breakMusic >= DROP_FIRST_BREAK;
      const qualifies = strength >= DROP_MIN_STRENGTH && enoughBreak && silenceRun < DROP_MAX_SILENCE_BEATS * beat;
      const second = sinceLast > 0.12 && sinceLast < 1.2; // the second kick of a run
      const kickTime = tEnd - analysisDelay - frameDt;
      if (qualifies && (dropStrikes === 0 || second)) {
        // The low end is back with a bang.
        setSection(SECTION.DROP, kickTime, tEnd);
        lastLowTime = tEnd;
        if (locked) {
          // A drop starts a bar: make the beat of this kick a downbeat.
          const k = Math.round((kickTime - gridT0) / period + gridK);
          if (((k - barBeat0) & 3) !== 0) {
            barBase = barBase + Math.floor((k - barBeat0) / 4) + 1;
            barBeat0 = k;
          }
          let top = 0;
          for (let i = 0; i < 4; i++) if (downbeatAcc[i] > top) top = downbeatAcc[i];
          downbeatAcc[k & 3] = 1.5 * top + 1;
          downbeatCandBeats = 0;
          downbeatCand = -1;
          downbeatRest = DOWNBEAT_REST_BEATS;
          sectionBarStart = barBase + Math.floor((k - barBeat0) / 4);
        }
      } else if (second && strength >= 0.3) {
        // Kicks are back without the conditions of a drop (after silence, or creeping in).
        setSection(SECTION.GROOVE, tEnd, tEnd);
        lastLowTime = tEnd;
      }
    }

    function updateStructure(tEnd, dbGate) {
      if (sectionIndex < 0) {
        sectionIndex = 0;
        sectionType = SECTION.BREAK;
        sectionStart = 0;
        breakDbMin = 1e9;
        breakDensityMin = 1e9;
        breakCentroidMin = centroid;
      }
      const beat = beatLength();
      density -= density * aDensity;

      if (kickAmpRef > 0 && lowEnv >= LOW_PRESENT * kickAmpRef && gateActive) lastLowTime = tEnd;

      // Section energy: mean power since the section began (at most the last 8 s), against the loudest passage.
      const elapsed = tEnd - sectionStart;
      let a = frameDt / (elapsed > SECTION_ENERGY_WINDOW ? SECTION_ENERGY_WINDOW : elapsed + frameDt);
      if (a > 1) a = 1;
      sectionPow += ((gateActive ? pFast : 0) - sectionPow) * a;
      const se = refSlow > 0 ? 0.8 * Math.sqrt(sectionPow / refSlow) : 0;
      sectionEnergyOut = se > 1 ? 1 : se < 0.002 ? 0 : se;

      if (sectionType === SECTION.GROOVE || sectionType === SECTION.DROP) {
        if (elapsed > 8 * 4 * beat) dropStrikes = 0;
        if (tEnd - lastLowTime > BREAK_AFTER_BEATS * beat && tEnd - lastKickTime > BREAK_AFTER_BEATS * beat) {
          // A "drop" that loses its low end within four bars was a false alarm: ask for two kicks next time.
          if (sectionType === SECTION.DROP && elapsed < 16 * beat) dropStrikes++;
          setSection(SECTION.BREAK, tEnd, tEnd);
        } else if (sectionType === SECTION.DROP && elapsed >= DROP_BARS * 4 * beat) {
          setSection(SECTION.GROOVE, tEnd, tEnd);
        }
        return;
      }

      // Break or build: watch for tension rising.
      if (!gateActive) {
        ramp += (0 - ramp) * aRamp;
        return;
      }
      breakMusic += frameDt;
      const perBeat = density * beat;
      if (breakMusic < 1) {
        // The first second of a break only sets the baselines.
        breakCentroidMin = centroid;
        breakDbMin = dbGate;
        breakDensityMin = perBeat;
      }
      if (centroid < breakCentroidMin) breakCentroidMin = centroid;
      if (dbGate < breakDbMin) breakDbMin = dbGate;
      if (perBeat < breakDensityMin) breakDensityMin = perBeat;
      // Each cue alone can carry the ramp to 1; together they get there sooner.
      let fc = (centroid - breakCentroidMin - 0.25) / 1.25;
      fc = fc < 0 ? 0 : fc > 1 ? 1 : fc;
      let fl = (dbGate - breakDbMin - 2) / 10;
      fl = fl < 0 ? 0 : fl > 1 ? 1 : fl;
      const d0 = breakDensityMin > 1 ? breakDensityMin : 1;
      let fd = Math.log2((perBeat > 1 ? perBeat : 1) / d0) / 2.5 - 0.1;
      fd = fd < 0 ? 0 : fd > 1 ? 1 : fd;
      const raw = 1 - (1 - fc) * (1 - fl) * (1 - fd);
      ramp += (raw - ramp) * aRamp;

      if (sectionType === SECTION.BREAK) {
        if (ramp > BUILD_ENTER) {
          setSection(SECTION.BUILD, tEnd, tEnd);
          rampLowTime = 0;
        }
      } else {
        const v = (ramp - 0.25) / 0.75;
        if (v > buildOut) buildOut = v > 1 ? 1 : v;
        rampLowTime = ramp < BUILD_LEAVE ? rampLowTime + frameDt : 0;
        if (rampLowTime > 4 * beat) {
          setSection(SECTION.BREAK, tEnd, tEnd);
          buildOut = 0;
        }
      }
    }

    // ── Output ─────────────────────────────────────────────────────────────────────────────────

    function sample(music) {
      let now = received / sampleRate + latency;
      if (now < lastNow) now = lastNow; // the clock never runs backwards
      const dt = now - lastNow;
      lastNow = now;

      music.time = now;
      music.duration = 0;
      music.playing = received > 0;
      music.live = true;

      if (locked) {
        const target = (now - gridT0) / period + gridK;
        if (!outRunning) {
          outBeats = target > 0 ? target : 0;
          outRunning = true;
        } else if (dt > 0.2) {
          // sample() was not called for a while (a hidden tab): jump forward, never back.
          if (target > outBeats) outBeats = target;
        } else {
          // Free-run by one frame, then absorb part of what separates us from the fitted grid. The
          // correction is bounded so that the phase always moves forward and never leaps.
          const advance = dt / period;
          const free = outBeats + advance;
          let correction = (target - free) * (1 - Math.exp(-SLEW * advance));
          if (correction > 1.5 * advance) correction = 1.5 * advance;
          if (correction < -0.6 * advance) correction = -0.6 * advance;
          outBeats = free + correction;
        }
        const beat = Math.floor(outBeats);
        const phase = outBeats - beat;
        const inBar = (beat - barBeat0) & 3;
        const bar = barBase + Math.floor((beat - barBeat0) / 4);
        music.bpm = 60 / period;
        music.beatConfidence = confidence;
        music.beat = beat;
        music.beatPhase = phase;
        music.beatInBar = inBar;
        music.bar = bar;
        music.barPhase = (inBar + phase) / 4;
        music.nextBeatIn = (1 - phase) * period;
        const bars = bar - sectionBarStart;
        music.barInSection = bars > 0 ? bars : 0;
      } else {
        music.bpm = 0;
        music.beatConfidence = 0;
        music.beat = -1;
        music.beatPhase = 0;
        music.beatInBar = 0;
        music.bar = 0;
        music.barPhase = 0;
        music.nextBeatIn = Infinity;
        music.barInSection = 0;
      }

      music.level = levelOut;
      music.energy = energyOut;
      const bands = music.bands;
      for (let i = 0; i < NBAND && i < bands.length; i++) bands[i] = bandOut[i];
      const spectrum = music.spectrum;
      for (let i = 0; i < NSPEC && i < spectrum.length; i++) spectrum[i] = specOut[i];

      // Hits are edge-triggered: the strongest of each kind since the previous call, then cleared.
      // After a long gap between calls they are stale and dropped.
      const stale = dt > 0.25;
      music.kick = stale ? 0 : hitPending[HIT_KICK];
      music.snare = stale ? 0 : hitPending[HIT_SNARE];
      music.hat = stale ? 0 : hitPending[HIT_HAT];
      hitPending[HIT_KICK] = 0;
      hitPending[HIT_SNARE] = 0;
      hitPending[HIT_HAT] = 0;

      music.sectionIndex = sectionIndex;
      music.sectionType = sectionType;
      music.sectionStart = sectionStart;
      music.sectionEnd = Infinity;
      music.sectionProgress = 0;
      music.sectionEnergy = sectionEnergyOut;
      // Nothing is known ahead of time.
      music.nextSectionType = '';
      music.nextSectionIn = Infinity;
      music.dropIn = Infinity;
      music.build = sectionType === SECTION.BUILD ? buildOut : 0;
      return music;
    }

    function setLatency(seconds) {
      const s = +seconds;
      latency = s === s ? (s > 2 ? 2 : s < -2 ? -2 : s) : 0;
    }

    function reset() {
      ring.fill(0);
      power.fill(0);
      avgSpec.fill(0);
      subE.fill(0);
      subSlow.fill(0);
      subSnap.fill(0);
      subNoise.fill(0);
      subRef.fill(0);
      subC0.fill(0);
      subC1.fill(0);
      subC2.fill(0);
      bandE.fill(0);
      bandEnv.fill(0);
      bandSlow.fill(0);
      bandNoise.fill(0);
      bandRef.fill(0);
      bandOut.fill(0);
      specE.fill(0);
      specSlow.fill(0);
      specNoise.fill(0);
      specOut.fill(0);
      hitFlux.fill(0);
      hitPrev.fill(0);
      hitMean.fill(0);
      hitPeak.fill(0);
      hitRef.fill(0);
      hitWait.fill(0);
      hitRest.fill(0);
      hitLast.fill(-1e9);
      hitPending.fill(0);
      odf.fill(0);
      accentHist.fill(0);
      acf.fill(0);
      acfU.fill(0);
      fold.fill(0);
      obsK.fill(0);
      obsT.fill(0);
      obsW.fill(0);
      downbeatAcc.fill(0);

      received = 0;
      ringPos = 0;
      hopFill = 0;
      dcX = 0;
      dcY = 0;
      lowLp1 = lowLp2 = hopPeak = 0;
      lowHist.fill(0);
      frameCount = 0;
      pFast = pGate = pSlow = 0;
      refLevel = refSlow = noisePow = 0;
      activeTime = activeTimeSinceKick = farTime = 0;
      levelOut = energyOut = 0;
      centroid = 0;
      gateActive = false;
      gateGain = gateSlow = 0;
      floorDb = -100;
      closeTime = silentTime = stationaryTime = idleTime = 0;
      levelMax = levelMin = 0;
      eventMean = 0;
      flatness = 0;
      lastEvent = false;
      snareEnergyMax = 0;
      snareNeedsSustain = false;
      odfMean = 0;
      acf0 = 0;
      acfScale = 1;
      lambdaPow = 1;
      odfPower = odfPowerRef = 0;
      acfValidLag = 0;
      acfBaseline = 0;
      indPeriod = indSalience = indScore = 0;
      stablePeriod = stableTime = 0;
      challengerPeriod = challengerTime = 0;
      foldPeak = foldMean = foldRef = 0;
      rephaseTime = 0;
      locked = false;
      period = 0;
      gridT0 = 0;
      gridK = 0;
      obsCount = obsHead = 0;
      obsRef = 0;
      lastObsK = -1000000;
      lastObsResid = lastObsStrength = 0;
      nextBeatK = 0;
      matchRate = 0;
      gridSalience = 0;
      confidence = 0;
      lastConfident = -1e9;
      relockCount = 0;
      barBeat0 = barBase = 0;
      downbeatCand = -1;
      downbeatCandBeats = 0;
      downbeatRest = 0;
      sectionIndex = -1;
      sectionType = SECTION.BREAK;
      sectionStart = 0;
      sectionBarStart = 0;
      sectionPow = 0;
      sectionEnergyOut = 0;
      everGroove = false;
      lowNow = lowBefore = lowEnv = kickAmpRef = 0;
      lastLowTime = lastKickTime = -1e9;
      breakMusic = 0;
      silenceRun = 0;
      dropStrikes = 0;
      density = 0;
      breakCentroidMin = 0;
      breakDbMin = 1e9;
      breakDensityMin = 1e9;
      ramp = 0;
      rampLowTime = 0;
      buildOut = 0;
      lastNow = 0;
      outBeats = 0;
      outRunning = false;
      // The latency is a property of the set-up, not of the stream: reset() keeps it.
    }

    /** Copy internal estimates into `out` (tests, tuning, an on-screen debug panel). */
    function inspect(out) {
      const o = out || {};
      o.frames = frameCount;
      o.gateActive = gateActive;
      o.floorDb = floorDb;
      o.levelDb = powToDb(pFast + TINY);
      o.referenceDb = refLevel > 0 ? powToDb(refLevel) : -Infinity;
      o.flatness = flatness;
      o.locked = locked;
      o.period = period;
      o.gridSalience = gridSalience;
      o.matchRate = matchRate;
      o.inductionBpm = indPeriod > 0 ? (60 * frameRate) / indPeriod : 0;
      o.inductionSalience = indSalience;
      o.relocks = relockCount;
      o.observations = obsCount;
      o.ramp = ramp;
      o.lowLevel = kickAmpRef > 0 ? lowEnv / kickAmpRef : 0;
      o.density = density;
      o.centroid = centroid;
      o.downbeatPhase = barBeat0 & 3;
      return o;
    }

    reset();

    return {
      pushSamples,
      sample,
      setLatency,
      reset,
      inspect,
      info: { sampleRate, fftSize, hop, frameRate, analysisDelay },
    };
  }

  LS.live = { create };

  if (typeof module === 'object' && module.exports) module.exports = LS.live;
})(typeof globalThis !== 'undefined' ? globalThis : this);
