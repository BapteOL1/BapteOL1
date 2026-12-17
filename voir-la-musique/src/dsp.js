/*
 * Voir la musique — dsp.js
 * Small signal-processing helpers shared by the offline analyser (analysis.js) and the live
 * tracker (live.js): FFT, windows, band maps, order statistics. Pure functions, no state beyond
 * what a factory returns, usable in the browser and in Node.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});

  /**
   * Real-input FFT of a fixed power-of-two size.
   * @param {number} n
   * @returns {{n:number, bins:number, magnitudes(frame:Float32Array, out:Float32Array):Float32Array,
   *            power(frame:Float32Array, out:Float32Array):Float32Array}}
   *   `frame` holds n (already windowed) samples and is not modified. `out` receives n/2 + 1 values:
   *   |X[k]| for magnitudes, |X[k]|² for power. Not normalised: divide by the window sum if you need
   *   absolute levels.
   */
  function createFFT(n) {
    if (n < 2 || (n & (n - 1)) !== 0) throw new Error('FFT size must be a power of two, got ' + n);
    const levels = Math.round(Math.log2(n));
    const half = n >>> 1;
    const cos = new Float32Array(half);
    const sin = new Float32Array(half);
    for (let i = 0; i < half; i++) {
      cos[i] = Math.cos((2 * Math.PI * i) / n);
      sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
      rev[i] = r >>> 0;
    }
    const re = new Float32Array(n);
    const im = new Float32Array(n);

    function transform(frame) {
      for (let i = 0; i < n; i++) {
        re[rev[i]] = frame[i];
        im[i] = 0;
      }
      for (let size = 2; size <= n; size <<= 1) {
        const h = size >>> 1;
        const step = n / size;
        for (let start = 0; start < n; start += size) {
          for (let j = start, k = 0; j < start + h; j++, k += step) {
            const l = j + h;
            const tre = re[l] * cos[k] + im[l] * sin[k];
            const tim = im[l] * cos[k] - re[l] * sin[k];
            re[l] = re[j] - tre;
            im[l] = im[j] - tim;
            re[j] += tre;
            im[j] += tim;
          }
        }
      }
    }

    return {
      n,
      bins: half + 1,
      magnitudes(frame, out) {
        transform(frame);
        for (let k = 0; k <= half; k++) out[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        return out;
      },
      power(frame, out) {
        transform(frame);
        for (let k = 0; k <= half; k++) out[k] = re[k] * re[k] + im[k] * im[k];
        return out;
      },
    };
  }

  /** Periodic Hann window of length n (the right one for overlapped STFT frames). */
  function hann(n) {
    const w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    return w;
  }

  /** `count + 1` logarithmically spaced edges from fMin to fMax (Hz). */
  function logEdges(count, fMin, fMax) {
    const e = new Float32Array(count + 1);
    const ratio = Math.log(fMax / fMin);
    for (let i = 0; i <= count; i++) e[i] = fMin * Math.exp((ratio * i) / count);
    return e;
  }

  /**
   * Map band edges in Hz to FFT bin ranges.
   * @returns {Int32Array} 2 × bands values: [lo0, hi0, lo1, hi1, …], each band covering bins lo … hi − 1,
   *   never empty (a band narrower than one bin borrows the nearest bin) and never beyond Nyquist.
   */
  function bandBins(edgesHz, fftSize, sampleRate) {
    const bands = edgesHz.length - 1;
    const maxBin = fftSize >>> 1;
    const out = new Int32Array(bands * 2);
    for (let b = 0; b < bands; b++) {
      let lo = Math.round((edgesHz[b] * fftSize) / sampleRate);
      let hi = Math.round((edgesHz[b + 1] * fftSize) / sampleRate);
      if (lo < 1) lo = 1;
      if (lo > maxBin) lo = maxBin;
      if (hi > maxBin + 1) hi = maxBin + 1;
      if (hi <= lo) hi = lo + 1;
      out[b * 2] = lo;
      out[b * 2 + 1] = hi;
    }
    return out;
  }

  /** Sum `spectrum` over each band of `bins` (from bandBins) into out[band]. */
  function sumBands(spectrum, bins, out) {
    const bands = bins.length >>> 1;
    const limit = spectrum.length;
    for (let b = 0; b < bands; b++) {
      let s = 0;
      const hi = bins[b * 2 + 1] < limit ? bins[b * 2 + 1] : limit;
      for (let k = bins[b * 2]; k < hi; k++) s += spectrum[k];
      out[b] = s;
    }
    return out;
  }

  /**
   * p-th percentile (p in 0 … 1) of the first `length` values of `values`, by sorting a copy.
   * Meant for analysis passes, not for per-frame use.
   */
  function percentile(values, p, length) {
    const n = length === undefined ? values.length : length;
    if (n <= 0) return 0;
    const copy = Float32Array.from(n === values.length ? values : values.subarray(0, n));
    copy.sort();
    const pos = (n - 1) * (p < 0 ? 0 : p > 1 ? 1 : p);
    const i = Math.floor(pos);
    const f = pos - i;
    return i + 1 < n ? copy[i] * (1 - f) + copy[i + 1] * f : copy[i];
  }

  /** Mean of the channels of an AudioBuffer-like object as one Float32Array. */
  function mixToMono(audio) {
    const n = audio.length;
    const channels = audio.numberOfChannels;
    const mono = new Float32Array(n);
    for (let c = 0; c < channels; c++) {
      const data = audio.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += data[i];
    }
    if (channels > 1) {
      const g = 1 / channels;
      for (let i = 0; i < n; i++) mono[i] *= g;
    }
    return mono;
  }

  LS.dsp = { createFFT, hann, logEdges, bandBins, sumBands, percentile, mixToMono };

  if (typeof module === 'object' && module.exports) module.exports = LS.dsp;
})(typeof globalThis !== 'undefined' ? globalThis : this);
