/*
 * Voir la musique — core.js
 * Namespace, shared contracts (MusicState, RigState, TrackAnalysis), room + rig layout,
 * math and colour helpers. This file is the single source of truth every module is written against.
 *
 * Every source file is a classic script wrapped in an IIFE that hangs its API on the global `LS`.
 * No modules, no build step, no dependencies: the page runs from file://, from any static host and
 * inside a sandboxed frame, and Node can require() the pure-logic files for tests (they populate
 * globalThis.LS).
 *
 * Conventions used everywhere
 *   Units      metres, seconds, radians (degrees only where a name says so).
 *   Axes       right-handed: +X right, +Y up, the camera looks toward −Z. The floor is y = 0.
 *   Colours    float colours are LINEAR RGB and may exceed 1 (HDR). Byte pixels (Uint8) are
 *              gamma-encoded sRGB. Use LS.color.putPixel to write a linear colour into a byte buffer.
 *   Frames     per-frame state objects are allocated once and mutated in place. Nothing in a
 *              per-frame path may allocate.
 *
 * Data flow each animation frame
 *   audio clock ─► sampler.sample(t, music)  ─► director.update(music, dt, rig, opts) ─► renderer.render(rig, view, t)
 *                  (analysis.js, or live.js)      (director.js)                            (renderer.js)
 *
 * Module APIs (each file documents its own details; these signatures are the contract)
 *
 *   LS.analysis.analyze(audio, {onProgress(fraction, label)}) → Promise<TrackAnalysis>
 *       audio: AudioBuffer-like {numberOfChannels, sampleRate, length, duration, getChannelData(c)}.
 *   LS.analysis.createSampler(analysis) → {sample(t, music), reset()}
 *   LS.analysis.adjustGrid(analysis, {tempoScale, beatShift, offsetSec}) → TrackAnalysis
 *
 *   LS.live.create({sampleRate}) → {pushSamples(mono, length), sample(music), setLatency(s), reset()}
 *
 *   LS.demo.render({onProgress(fraction)}) → Promise<{buffer, title, truth}>      (browser only)
 *
 *   LS.director.create({seed}) → {update(music, dt, rig, opts), reset()}
 *       opts: {intensity: 0..1, strobe: boolean, palette: 'auto' | id, reducedMotion: boolean}
 *   LS.director.PALETTES → [{id, label}]
 *
 *   LS.renderer.create(canvas, opts) → {resize(wPx, hPx), setQuality(q), render(rig, view, t), dispose(), info}
 *       view: {x, y, z, yaw, pitch, roll, fovY}   fovY in degrees.
 *       Forward vector = (sin(yaw)·cos(pitch), sin(pitch), −cos(yaw)·cos(pitch)):
 *       yaw 0 looks down −Z, positive yaw turns right, positive pitch looks up.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});
  LS.VERSION = '0.1.0';

  // ── Math ─────────────────────────────────────────────────────────────────────────────────────

  const TAU = Math.PI * 2;
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const lerp = (a, b, t) => a + (b - a) * t;
  const fract = (x) => x - Math.floor(x);
  const smoothstep = (e0, e1, x) => {
    const t = clamp01((x - e0) / (e1 - e0));
    return t * t * (3 - 2 * t);
  };

  /**
   * Frame-rate independent exponential approach of `cur` toward `target`.
   * `lambda` is the rate in s⁻¹ (≈ 1 / time constant): 63 % of the way after 1/lambda seconds.
   */
  const damp = (cur, target, lambda, dt) => cur + (target - cur) * (1 - Math.exp(-lambda * dt));

  /** Deterministic PRNG (mulberry32). Returns a function yielding floats in [0, 1). */
  function rng(seed) {
    let a = seed >>> 0;
    return function next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Deterministic hash of up to three integers → float in [0, 1). Stateless: use it for repeatable choices. */
  function hash(a, b, c) {
    let h =
      (Math.imul(a | 0, 0x27d4eb2d) ^
        Math.imul(((b | 0) + 0x9e3779b9) | 0, 0x85ebca6b) ^
        Math.imul(((c | 0) + 0x632be5ab) | 0, 0xc2b2ae35)) >>>
      0;
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12;
    h = Math.imul(h, 0x297a2d39);
    h ^= h >>> 15;
    return (h >>> 0) / 4294967296;
  }

  LS.math = { TAU, clamp, clamp01, lerp, fract, smoothstep, damp, rng, hash };

  // ── Colour ───────────────────────────────────────────────────────────────────────────────────

  const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const linearToSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

  // Linear [0,1] → gamma-encoded byte, through a table (putPixel runs thousands of times a frame).
  const BYTE_LUT_SIZE = 4096;
  const BYTE_LUT = new Uint8Array(BYTE_LUT_SIZE + 1);
  for (let i = 0; i <= BYTE_LUT_SIZE; i++) BYTE_LUT[i] = Math.round(linearToSrgb(i / BYTE_LUT_SIZE) * 255);
  const linearToByte = (x) => BYTE_LUT[x <= 0 ? 0 : x >= 1 ? BYTE_LUT_SIZE : (x * BYTE_LUT_SIZE + 0.5) | 0];

  /**
   * HSV as you would pick it on a screen → LINEAR RGB, multiplied by `gain`, written to out[o..o+2].
   * h is in turns (0..1, wraps), s and v in 0..1.
   */
  function hsv(h, s, v, out, o, gain) {
    o = o | 0;
    if (gain === undefined) gain = 1;
    const hh = fract(h) * 6;
    const i = Math.floor(hh);
    const f = hh - i;
    const p = v * (1 - s);
    const q = v * (1 - s * f);
    const t = v * (1 - s * (1 - f));
    let r, g, b;
    switch (i % 6) {
      case 0: r = v; g = t; b = p; break;
      case 1: r = q; g = v; b = p; break;
      case 2: r = p; g = v; b = t; break;
      case 3: r = p; g = q; b = v; break;
      case 4: r = t; g = p; b = v; break;
      default: r = v; g = p; b = q;
    }
    out[o] = srgbToLinear(r) * gain;
    out[o + 1] = srgbToLinear(g) * gain;
    out[o + 2] = srgbToLinear(b) * gain;
    return out;
  }

  /** '#rrggbb' (screen colour) → LINEAR RGB × gain written to out[o..o+2]. */
  function hex(str, out, o, gain) {
    o = o | 0;
    if (gain === undefined) gain = 1;
    const n = parseInt(str.charAt(0) === '#' ? str.slice(1) : str, 16);
    out[o] = srgbToLinear(((n >> 16) & 255) / 255) * gain;
    out[o + 1] = srgbToLinear(((n >> 8) & 255) / 255) * gain;
    out[o + 2] = srgbToLinear((n & 255) / 255) * gain;
    return out;
  }

  /** Write a LINEAR colour (clamped to 0..1) as pixel `index` of a gamma-encoded RGBA byte buffer. */
  function putPixel(buf, index, r, g, b) {
    const o = index * 4;
    buf[o] = linearToByte(r);
    buf[o + 1] = linearToByte(g);
    buf[o + 2] = linearToByte(b);
    buf[o + 3] = 255;
  }

  LS.color = { srgbToLinear, linearToSrgb, linearToByte, hsv, hex, putPixel };

  // ── Room and rig layout (static geometry shared by the director and the renderer) ────────────

  /** The hall is the box x ∈ [−halfWidth, halfWidth], y ∈ [0, height], z ∈ [zFar, zNear]. */
  const ROOM = { halfWidth: 6, height: 6, zFar: -26, zNear: 10 };

  /** Where the viewer stands by default. fovY is the vertical field of view in degrees. */
  const CAMERA = { x: 0, y: 1.65, z: 6, fovY: 58 };

  // Moving-head beams. Indices 0..9: ceiling, five left/right pairs from near to far
  // (index = row * 2 + (side > 0 ? 1 : 0)). Indices 10..13: floor units at the far end, left to right.
  const beams = [];
  const CEILING_ROWS_Z = [-2, -7, -12, -17, -22];
  for (let row = 0; row < CEILING_ROWS_Z.length; row++) {
    beams.push({ x: -4.4, y: 5.65, z: CEILING_ROWS_Z[row], group: 'ceiling', side: -1, row });
    beams.push({ x: 4.4, y: 5.65, z: CEILING_ROWS_Z[row], group: 'ceiling', side: 1, row });
  }
  const FLOOR_UNITS_X = [-4.5, -1.5, 1.5, 4.5];
  for (let i = 0; i < FLOOR_UNITS_X.length; i++) {
    beams.push({ x: FLOOR_UNITS_X[i], y: 0.35, z: -24.6, group: 'floor', side: FLOOR_UNITS_X[i] < 0 ? -1 : 1, row: i });
  }

  const RIG = {
    beams,

    /**
     * LED portals: inverted-U frames (left leg, top bar, right leg) standing in planes z = z[k],
     * inset from the walls and the ceiling. Index 0 is the FARTHEST frame, the last is behind the viewer.
     * Each frame has `pixels` LED segments along its path, which starts at the foot of the left leg
     * (x < 0, y = 0), climbs it, crosses the top bar left → right, and descends the right leg.
     * With inset 0.3 the legs are 5.7 m and the bar 11.4 m: pixels 0..15 left leg, 16..47 bar, 48..63 right leg.
     */
    portals: { count: 10, z: [-23.5, -20, -16.5, -13, -9.5, -6, -2.5, 1, 4.5, 8], inset: 0.3, pixels: 64 },

    /** LED matrix on the far wall (z = ROOM.zFar). Pixel (col, row): col 0 = left (x0), row 0 = BOTTOM (y0). */
    wall: { cols: 48, rows: 20, x0: -5.4, x1: 5.4, y0: 0.6, y1: 5.1 },

    /** Laser fan emitters, high on the far wall, left to right. */
    lasers: [
      { x: -2, y: 5.25, z: -25.6 },
      { x: 0, y: 5.25, z: -25.6 },
      { x: 2, y: 5.25, z: -25.6 },
    ],

    /** Laser tunnel: a cone of light whose apex is here and whose axis points at the viewer (+Z). */
    tunnel: { x: 0, y: 2.7, z: -25.6 },

    /** Blinders along the top of the far wall, left to right. They face the viewer. */
    blinders: [-5, -3, -1, 1, 3, 5].map((x) => ({ x, y: 5.6, z: -25.7 })),
  };

  LS.ROOM = ROOM;
  LS.CAMERA = CAMERA;
  LS.RIG = RIG;

  /** Order of the five wash zones in RigState.wash (three floats each). */
  LS.WASH = { FLOOR: 0, CEILING: 1, LEFT: 2, RIGHT: 3, FAR: 4 };

  // ── RigState: everything the lights are doing this frame (director writes, renderer reads) ───

  /**
   * @typedef {Object} RigState
   * @property {Float32Array} beamDir     NB×3 unit vectors: the direction the light travels, out of each fixture.
   * @property {Float32Array} beamColor   NB×3 linear RGB already multiplied by intensity. (1,1,1) = full white; up to ~4.
   * @property {Float32Array} beamSpread  NB half-angles of the cone in radians. 0.012 = pencil beam … 0.20 = wide wash.
   * @property {Uint8Array}   portalPx    NP×PPX×4 gamma-encoded RGBA. Row = portal (0 = farthest), column = pixel along the path.
   * @property {Float32Array} portalGain  NP brightness multipliers (HDR). 1 = nominal, up to ~4.
   * @property {Uint8Array}   wallPx      cols×rows×4 gamma-encoded RGBA, index = (row * cols + col) * 4, row 0 at the bottom.
   * @property {number}       wallGain    Brightness multiplier of the LED wall. 1 = nominal.
   * @property {Float32Array} laserDir    NL×3 unit vectors: the centre line of each fan.
   * @property {Float32Array} laserRoll   NL rotation of the fan's plane about that centre line. 0 = fan spreads horizontally.
   * @property {Float32Array} laserColor  NL×3 linear RGB × intensity. Zero = off.
   * @property {Float32Array} laserSpread NL half-angle of the fan in radians.
   * @property {Float32Array} laserCount  NL number of discrete rays across the fan. 0 = one continuous sheet.
   * @property {Float32Array} laserPhase  NL phase in radians: slides the rays across the fan (scanning).
   * @property {Float32Array} tunnelColor 3 linear RGB × intensity of the laser tunnel. Zero = off.
   * @property {number}       tunnelAngle Half-angle of the tunnel cone in radians (0.08 … 0.5).
   * @property {number}       tunnelCount Number of stripes around the cone. 0 = continuous.
   * @property {number}       tunnelPhase Rotation of the stripes about the axis, radians.
   * @property {Float32Array} blinder     NBL intensities, 0 … ~4.
   * @property {Float32Array} blinderColor 3 linear RGB tint of the blinders.
   * @property {Float32Array} flash       3 linear RGB: whole-room strobe flash, lighting every surface and the haze. Zero = off.
   * @property {Float32Array} wash        5×3 linear RGB per zone, in LS.WASH order. Typical 0 … 1.
   * @property {number}       haze        0 … 1 density of the haze (how visible beams and lasers are). 0.6 nominal.
   * @property {number}       exposure    Camera exposure multiplier. 1 nominal.
   * @property {number}       camFov      Multiplier on the view's vertical field of view. 1 = neutral (kick punch ≈ 0.97 … 1.03).
   * @property {number}       camShake    0 … 1 amount of camera shake.
   */

  /** @returns {RigState} a dark rig with every array allocated at its final size. */
  function createRigState() {
    const NB = RIG.beams.length;
    const NP = RIG.portals.count;
    const NL = RIG.lasers.length;
    const rig = {
      beamDir: new Float32Array(NB * 3),
      beamColor: new Float32Array(NB * 3),
      beamSpread: new Float32Array(NB),
      portalPx: new Uint8Array(NP * RIG.portals.pixels * 4),
      portalGain: new Float32Array(NP),
      wallPx: new Uint8Array(RIG.wall.cols * RIG.wall.rows * 4),
      wallGain: 1,
      laserDir: new Float32Array(NL * 3),
      laserRoll: new Float32Array(NL),
      laserColor: new Float32Array(NL * 3),
      laserSpread: new Float32Array(NL),
      laserCount: new Float32Array(NL),
      laserPhase: new Float32Array(NL),
      tunnelColor: new Float32Array(3),
      tunnelAngle: 0.22,
      tunnelCount: 24,
      tunnelPhase: 0,
      blinder: new Float32Array(RIG.blinders.length),
      blinderColor: new Float32Array(3),
      flash: new Float32Array(3),
      wash: new Float32Array(5 * 3),
      haze: 0.6,
      exposure: 1,
      camFov: 1,
      camShake: 0,
    };
    blackout(rig);
    return rig;
  }

  /** Everything off, fixtures parked: ceiling beams straight down, floor beams straight up, lasers toward the viewer. */
  function blackout(rig) {
    const NB = RIG.beams.length;
    for (let i = 0; i < NB; i++) {
      rig.beamDir[i * 3] = 0;
      rig.beamDir[i * 3 + 1] = RIG.beams[i].group === 'floor' ? 1 : -1;
      rig.beamDir[i * 3 + 2] = 0;
      rig.beamSpread[i] = 0.03;
    }
    rig.beamColor.fill(0);
    rig.portalPx.fill(0);
    for (let i = 3; i < rig.portalPx.length; i += 4) rig.portalPx[i] = 255;
    rig.portalGain.fill(1);
    rig.wallPx.fill(0);
    for (let i = 3; i < rig.wallPx.length; i += 4) rig.wallPx[i] = 255;
    rig.wallGain = 1;
    for (let i = 0; i < RIG.lasers.length; i++) {
      rig.laserDir[i * 3] = 0;
      rig.laserDir[i * 3 + 1] = 0;
      rig.laserDir[i * 3 + 2] = 1;
      rig.laserRoll[i] = 0;
      rig.laserSpread[i] = 0.5;
      rig.laserCount[i] = 0;
      rig.laserPhase[i] = 0;
    }
    rig.laserColor.fill(0);
    rig.tunnelColor.fill(0);
    rig.tunnelAngle = 0.22;
    rig.tunnelCount = 24;
    rig.tunnelPhase = 0;
    rig.blinder.fill(0);
    rig.blinderColor[0] = 1;
    rig.blinderColor[1] = 0.82;
    rig.blinderColor[2] = 0.55;
    rig.flash.fill(0);
    rig.wash.fill(0);
    rig.haze = 0.6;
    rig.exposure = 1;
    rig.camFov = 1;
    rig.camShake = 0;
    return rig;
  }

  /** Point beam `i` at the world position (tx, ty, tz). */
  function aimBeam(rig, i, tx, ty, tz) {
    const f = RIG.beams[i];
    let dx = tx - f.x;
    let dy = ty - f.y;
    let dz = tz - f.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-6) {
      dx = 0;
      dy = f.group === 'floor' ? 1 : -1;
      dz = 0;
    } else {
      dx /= len;
      dy /= len;
      dz /= len;
    }
    rig.beamDir[i * 3] = dx;
    rig.beamDir[i * 3 + 1] = dy;
    rig.beamDir[i * 3 + 2] = dz;
  }

  LS.createRigState = createRigState;
  LS.rig = { blackout, aimBeam };

  // ── MusicState: what the music is doing right now (sampler writes, director reads) ───────────

  /** Song section types. Every sampler uses exactly these strings. */
  LS.SECTION = { INTRO: 'intro', GROOVE: 'groove', BUILD: 'build', DROP: 'drop', BREAK: 'break', OUTRO: 'outro' };

  /** Indices into MusicState.bands, with their edges in Hz (band i spans BAND_EDGES[i] … BAND_EDGES[i + 1]). */
  LS.BAND = { SUB: 0, BASS: 1, LOWMID: 2, MID: 3, HIGH: 4, AIR: 5 };
  LS.BAND_EDGES = [20, 60, 250, 500, 2000, 6000, 16000];

  /** MusicState.spectrum has this many log-spaced bins across SPECTRUM_RANGE (Hz). */
  LS.SPECTRUM_BINS = 32;
  LS.SPECTRUM_RANGE = [40, 16000];

  /**
   * @typedef {Object} MusicState
   *
   * Clock
   * @property {number}  time      Seconds into the track (live: seconds of audio heard so far).
   * @property {number}  duration  Track length in seconds; 0 when live.
   * @property {boolean} playing   False while stopped or paused: the director then shows its idle look.
   * @property {boolean} live      True when the state comes from live audio: nothing is known ahead of time.
   *
   * Beat grid (4/4 assumed)
   * @property {number} bpm            Tempo; 0 while unknown.
   * @property {number} beatConfidence 0 … 1. Below ~0.3 the grid should not be trusted for hard cues.
   * @property {number} beat           Index of the current beat since the start of the grid; −1 while unknown.
   * @property {number} beatPhase      0 exactly on the beat, rising to 1 just before the next one.
   * @property {number} beatInBar      0 … 3, 0 = downbeat.
   * @property {number} bar            Index of the current bar (may be −1 during a pickup before the first downbeat).
   * @property {number} barPhase       0 on the downbeat, rising to 1 just before the next bar.
   * @property {number} nextBeatIn     Seconds until the next beat; Infinity while unknown.
   *
   * Levels — all 0 … 1 and normalised to the track itself (live: adaptive gain), so that about 0.8 means
   * "loud for this music" whatever the mastering level, and silence is 0.
   * @property {number}       level    Fast loudness (≈ 50 ms).
   * @property {number}       energy   Slow loudness (≈ 2–4 s): how intense the passage is.
   * @property {Float32Array} bands    6 fast envelopes (attack ≈ 10 ms, release ≈ 150 ms), LS.BAND order,
   *                                   each normalised on its own so its 95th percentile sits near 0.85.
   * @property {Float32Array} spectrum LS.SPECTRUM_BINS log-spaced bins, lightly smoothed, for display.
   *
   * Hits — edge-triggered. Each is 0 unless an onset of that kind happened since the previous sample()
   * call; then it is the strength of the strongest one, scaled so a solid hit of that kind in this
   * music is about 0.8 and a ghost note 0.2–0.4. A seek (time jumping back, or forward by more than
   * 0.25 s) reports no hits for that call.
   * @property {number} kick
   * @property {number} snare   Snare or clap.
   * @property {number} hat     Hi-hat, shaker and other bright ticks.
   *
   * Structure
   * @property {number} sectionIndex    Index of the current section; −1 while unknown.
   * @property {string} sectionType     One of LS.SECTION.
   * @property {number} sectionStart    Seconds.
   * @property {number} sectionEnd      Seconds (live: Infinity).
   * @property {number} sectionProgress 0 … 1 through the section (live: 0).
   * @property {number} sectionEnergy   0 … 1 how intense this section is relative to the rest of the track.
   * @property {number} barInSection    Bars elapsed since the section began (integer, ≥ 0).
   *
   * Anticipation — only known for a pre-analysed track. Live: '' and Infinity.
   * @property {string} nextSectionType Type of the section that follows, or ''.
   * @property {number} nextSectionIn   Seconds until that section starts.
   * @property {number} dropIn          Seconds until the next 'drop' section starts.
   * @property {number} build           Tension ramp: 0 outside a build-up, rising to 1 as the drop arrives.
   */

  /** @returns {MusicState} */
  function createMusicState() {
    return {
      time: 0,
      duration: 0,
      playing: false,
      live: false,
      bpm: 0,
      beatConfidence: 0,
      beat: -1,
      beatPhase: 0,
      beatInBar: 0,
      bar: 0,
      barPhase: 0,
      nextBeatIn: Infinity,
      level: 0,
      energy: 0,
      bands: new Float32Array(6),
      spectrum: new Float32Array(LS.SPECTRUM_BINS),
      kick: 0,
      snare: 0,
      hat: 0,
      sectionIndex: -1,
      sectionType: LS.SECTION.INTRO,
      sectionStart: 0,
      sectionEnd: 0,
      sectionProgress: 0,
      sectionEnergy: 0,
      barInSection: 0,
      nextSectionType: '',
      nextSectionIn: Infinity,
      dropIn: Infinity,
      build: 0,
    };
  }

  LS.createMusicState = createMusicState;

  // ── TrackAnalysis: the result of analysing a whole track ahead of playback (analysis.js) ─────

  /**
   * @typedef {Object} TrackAnalysis
   * @property {number}       duration       Seconds.
   * @property {number}       sampleRate     Of the analysed audio.
   * @property {number}       bpm            Global tempo; 0 if no steady beat was found.
   * @property {number}       beatConfidence 0 … 1.
   * @property {Float64Array} beats          Time of every beat across the WHOLE track, including
   *                                         passages without drums (the grid is extrapolated).
   * @property {number}       downbeat       Index in `beats` (0 … 3) of the first downbeat.
   * @property {Array<{start:number,end:number,type:string,energy:number}>} sections
   *                                         Contiguous, in order, covering 0 … duration.
   * @property {Float32Array} overview       1024 values 0 … 1: peak envelope of the track, for a timeline.
   * Plus whatever private feature arrays the sampler needs.
   */

  if (typeof module === 'object' && module.exports) module.exports = LS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
