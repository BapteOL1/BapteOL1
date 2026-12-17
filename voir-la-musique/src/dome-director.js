/*
 * Voir la musique — dome-director.js
 * The show of the second venue, « le Dôme »: turns the MusicState of every frame into a DomeState
 * (src/dome-core.js). The screen is the lead instrument, the rig accompanies it.
 *
 *   LS.domeDirector.create({seed}) → {update(music, dt, dome, opts), reset()}
 *   LS.domeDirector.PALETTES → [{id, label}]
 *
 * MILESTONE 1: a simple but complete show (every DomeState field written, scenes by tag, travel on
 * the beat, the drop). The full writing replaces it step by step; the interface does not change.
 *
 * Pure logic: no DOM, no clock, no randomness beyond the seed. Loads in Node with require().
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});
  if ((!LS.math || !LS.DOME) && typeof require === 'function') {
    require('./core.js');
    require('./dome-core.js');
  }
  const { clamp01, lerp, fract, smoothstep, hash, TAU } = LS.math;
  const { hsv } = LS.color;
  const DOME = LS.DOME;
  const S = LS.SECTION;
  const NB = DOME.beams.length;
  const NL = DOME.lasers.length;
  const NBL = DOME.blinders.length;
  const BINS = LS.SPECTRUM_BINS;

  // ── The numbers that shape the show ──────────────────────────────────────────────────────────

  const TUNE = {
    defaultBpm: 120, // tempo of the director's own clock while the music gives none
    minConfidence: 0.3, // below this the beat grid is not followed
    seekJump: 0.25, // a step of music.time that differs from dt by more than this (s) is a seek
    phraseBars: 8, // one scene per phrase
    crossfadeBars: 1, // length of the crossfade between two phrases of one section
    kickDecay: 0.25, // seconds for the kick envelope to fall to 1/e … and the others
    snareDecay: 0.16,
    hatDecay: 0.08,
    hitDecay: 0.4,
    hitGain: 2, // screen gain at the instant of a drop
    darkBeats: 1, // length of the blackout before a drop, in beats
    safeFlashes: 3, // safe mode: accents allowed per window …
    safeWindow: 1.08, // … of this many seconds
    defaultIntensity: 0.85,
  };

  // Screen gain, travel speed (units per beat; 1 = locked to the beat), rig level, haze, crowd.
  const LOOKS = {
    idle: { gain: 0.3, speed: 0.08, rig: 0.25, haze: 0.5, crowd: 0, spread: 0.03 },
    intro: { gain: 0.45, speed: 0.12, rig: 0.3, haze: 0.5, crowd: 0.1, spread: 0.02 },
    outro: { gain: 0.4, speed: 0.1, rig: 0.25, haze: 0.5, crowd: 0.1, spread: 0.02 },
    groove: { gain: 0.9, speed: 1, rig: 0.6, haze: 0.6, crowd: 0.55, spread: 0.03 },
    break: { gain: 0.5, speed: 0.04, rig: 0.4, haze: 0.7, crowd: 0.08, spread: 0.16 },
    build: { gain: 0.6, speed: 0.25, rig: 0.5, haze: 0.65, crowd: 0.3, spread: 0.05 },
    drop: { gain: 1, speed: 1, rig: 1, haze: 0.6, crowd: 1, spread: 0.028 },
  };

  // Hues in turns with their saturation: key, second and accent of the screen. `hot` palettes are for drops.
  const PALETTES = [
    { id: 'nuit', label: 'Nuit électrique', hot: false, hues: [0.61, 0.9, 0.5, 0.85, 0.9, 0.8] },
    { id: 'ultraviolet', label: 'Ultraviolet', hot: false, hues: [0.74, 0.88, 0.5, 0.85, 0.93, 0.8] },
    { id: 'braise', label: 'Braise', hot: true, hues: [0.015, 0.95, 0.1, 0.9, 0.9, 0.75] },
    { id: 'neon', label: 'Néon rose', hot: true, hues: [0.9, 0.9, 0.6, 0.88, 0.15, 0.85] },
    { id: 'or', label: 'Or blanc', hot: true, hues: [0.105, 0.82, 0.13, 0.4, 0.58, 0.7] },
    { id: 'acide', label: 'Vert laser', hot: false, hues: [0.36, 0.9, 0.53, 0.85, 0.83, 0.8] },
  ];
  for (const p of PALETTES) {
    p.screen = new Float32Array(9);
    for (let k = 0; k < 3; k++) hsv(p.hues[k * 2], p.hues[k * 2 + 1], 1, p.screen, k * 3, 1);
  }

  const num = (x, fallback) => (typeof x === 'number' && x === x && x !== Infinity && x !== -Infinity ? x : fallback);

  function tagOf(type) {
    return type === S.GROOVE ? 'groove' : type === S.BUILD ? 'build' : type === S.DROP ? 'drop' : type === S.BREAK ? 'break' : 'calm';
  }

  /**
   * @param {{seed?: number}} [options]
   * @returns {{update: function(MusicState, number, DomeState, Object=): void, reset: function(): void}}
   */
  function create(options) {
    const seed = ((options && options.seed) | 0) || 1;

    // Scene numbers by tag, read when the director is created: a screen may have appended scenes.
    const byTag = { calm: [], groove: [], build: [], drop: [], break: [] };
    for (let i = 0; i < LS.DOME_SCENES.length; i++) {
      const tags = LS.DOME_SCENES[i].tags || [];
      for (const tag of tags) if (byTag[tag]) byTag[tag].push(i);
    }
    for (const tag of Object.keys(byTag)) if (!byTag[tag].length) byTag[tag].push(0);

    const color = new Float32Array(9); // screen colours now (they glide between palettes)
    const flashAt = new Float64Array(TUNE.safeFlashes).fill(-99);
    const st = {
      started: false, clock: 0, lastTime: 0, wasPlaying: false,
      beat: 0, travel: 0, sceneTime: 0,
      kick: 0, snare: 0, hat: 0, hit: 0,
      section: -9, type: '', phrase: -1, scene: 0, prev: 0, palette: PALETTES[0],
      gain: 0, rig: 0, speed: 0, flashHead: 0, laserPhase: 0,
    };

    function reset() {
      st.started = false;
      st.clock = 0;
      st.beat = 0;
      st.travel = 0;
      st.sceneTime = 0;
      st.kick = st.snare = st.hat = st.hit = 0;
      st.section = -9;
      st.type = '';
      st.phrase = -1;
      st.gain = st.rig = st.speed = 0;
      st.laserPhase = 0;
      flashAt.fill(-99);
    }

    /** Safe mode: may one more accent fire now? Never more than TUNE.safeFlashes per window. */
    function allowAccent() {
      if (st.clock - flashAt[st.flashHead] < TUNE.safeWindow) return false;
      flashAt[st.flashHead] = st.clock;
      st.flashHead = (st.flashHead + 1) % flashAt.length;
      return true;
    }

    function sceneFor(tag, section, phrase) {
      const list = byTag[tag];
      const n = list.length;
      const start = Math.floor(hash(seed, section, 11) * n);
      return list[(start + phrase) % n];
    }

    function paletteFor(type, section, opts) {
      const id = opts && opts.palette;
      if (id && id !== 'auto') for (let i = 0; i < PALETTES.length; i++) if (PALETTES[i].id === id) return PALETTES[i];
      const hot = type === S.DROP;
      let pick = Math.floor(hash(seed, hot ? section : (section + 1) >> 1, hot ? 7 : 3) * 3);
      for (let i = 0; i < PALETTES.length; i++) if (PALETTES[i].hot === hot && pick-- === 0) return PALETTES[i];
      return PALETTES[0];
    }

    /**
     * Write the DomeState of this frame.
     * @param {MusicState} music
     * @param {number} dt seconds since the previous frame
     * @param {DomeState} dome written in place
     * @param {{intensity?: number, strobe?: boolean, palette?: string, reducedMotion?: boolean}} [opts]
     */
    function update(music, dt, dome, opts) {
      opts = opts || OPTS;
      dt = num(dt, 0);
      const playing = !!music.playing;
      const time = num(music.time, 0);
      let seek = !st.started || dt > 0.25 || dt < 0;
      if (playing && st.wasPlaying && Math.abs(time - st.lastTime - dt) > TUNE.seekJump) seek = true;
      dt = dt > 0.1 ? 0.1 : dt > 0 ? dt : 0;
      st.lastTime = time;
      st.wasPlaying = playing;
      st.clock += dt;

      const safe = !opts.strobe || !!opts.reducedMotion;
      const reduced = !!opts.reducedMotion;
      const master = clamp01(num(opts.intensity, TUNE.defaultIntensity));
      const type = playing ? String(music.sectionType) : 'idle';
      const look = LOOKS[type] || LOOKS.intro;
      const bpm = num(music.bpm, 0);
      const hasGrid = playing && bpm >= 30 && bpm <= 400 && num(music.beatConfidence, 0) >= TUNE.minConfidence;
      const beatLen = 60 / (hasGrid ? bpm : TUNE.defaultBpm);
      const phase = hasGrid ? clamp01(num(music.beatPhase, 0)) : 0;
      const barPhase = hasGrid ? clamp01(num(music.barPhase, 0)) : fract(st.beat / 4);
      const build = playing ? clamp01(num(music.build, 0)) : 0;
      const dropIn = playing ? num(music.dropIn, Infinity) : Infinity;

      // ── Clock: the grid when there is one, the director's own otherwise; never backward ──
      let dBeat = dt / beatLen;
      if (hasGrid) {
        const g = Math.max(0, num(music.beat, 0)) + phase;
        if (seek || Math.abs(g - st.beat - dBeat) > 2) st.beat = g;
        else {
          const next = Math.max(st.beat, g);
          dBeat = next - st.beat;
          st.beat = next;
        }
      } else st.beat += dBeat;

      // ── Section and phrase: one scene per phrase ──
      const section = playing ? num(music.sectionIndex, -1) | 0 : -1;
      const phrase = playing ? Math.floor(Math.max(0, num(music.barInSection, 0)) / TUNE.phraseBars) : 0;
      const tag = tagOf(type);
      let dropHit = false;
      if (seek || section !== st.section || type !== st.type) {
        dropHit = !seek && type === S.DROP;
        st.section = section;
        st.type = type;
        st.phrase = phrase;
        st.scene = st.prev = sceneFor(tag, section, phrase);
        st.palette = paletteFor(type, section, opts);
        if (seek || type === S.DROP) color.set(st.palette.screen);
      } else if (phrase !== st.phrase) {
        st.phrase = phrase;
        st.prev = st.scene;
        st.scene = sceneFor(tag, section, phrase);
      }
      if (opts.palette && opts.palette !== 'auto' && st.palette.id !== opts.palette) st.palette = paletteFor(type, section, opts);
      const glide = 1 - Math.exp(-dt * 3);
      for (let c = 0; c < 9; c++) color[c] += (st.palette.screen[c] - color[c]) * glide;

      // Crossfade over the first bar of a phrase; a drop and a new section cut.
      const barsIn = playing ? Math.max(0, num(music.barInSection, 0)) - phrase * TUNE.phraseBars + barPhase : 1;
      const mix = st.prev === st.scene ? 1 : smoothstep(0, TUNE.crossfadeBars, barsIn);
      if (mix >= 1) st.prev = st.scene;
      dome.sceneA = st.prev;
      dome.sceneB = st.scene;
      dome.sceneMix = st.prev === st.scene ? 0 : mix;
      dome.seed = 1 + Math.floor(hash(seed, section, phrase + 77) * 65535);

      // ── Envelopes from the edge-triggered hits ──
      let kick = playing ? clamp01(num(music.kick, 0)) : 0;
      let snare = playing ? clamp01(num(music.snare, 0)) : 0;
      let hat = playing ? clamp01(num(music.hat, 0)) : 0;
      kick = kick > 0.15 ? 0.6 + 0.4 * kick : 0;
      snare = snare > 0.15 ? 0.6 + 0.4 * snare : 0;
      hat = hat > 0.15 ? 0.6 + 0.4 * hat : 0;
      if (safe) {
        // One budget for every accent: never more than three rises of the screen in a second.
        if (dropHit) allowAccent();
        else if (kick > 0 && !allowAccent()) kick = 0;
        kick *= 0.6;
        snare = 0;
        hat = 0;
      }
      st.kick = Math.max(st.kick * Math.exp(-dt / TUNE.kickDecay), kick);
      st.snare = Math.max(st.snare * Math.exp(-dt / TUNE.snareDecay), snare);
      st.hat = Math.max(st.hat * Math.exp(-dt / TUNE.hatDecay), hat);
      st.hit *= Math.exp(-dt / (safe ? TUNE.hitDecay * 1.6 : TUNE.hitDecay));
      if (dropHit) st.hit = 1;

      // ── Screen ──
      // The last beat before a drop is dark: the silence before the impact.
      const dark = dropIn < beatLen * TUNE.darkBeats ? 0 : dropIn < beatLen * (TUNE.darkBeats + 0.5) ? (dropIn - beatLen * TUNE.darkBeats) / (beatLen * 0.5) : 1;
      let gain = look.gain;
      if (type === S.BUILD) gain = lerp(look.gain, 0.95, build);
      st.gain += (gain - st.gain) * (dropHit || seek ? 1 : 1 - Math.exp(-dt * 3));
      const hitGain = safe ? 1 + 0.35 * st.hit : 1 + (TUNE.hitGain - 1) * st.hit;
      dome.screenGain = st.gain * hitGain * dark * master;
      dome.screenColor.set(color);
      for (let c = 0; c < 9; c++) dome.screenColor[c] = clamp01(dome.screenColor[c]);

      st.sceneTime += dt * (reduced ? 0.35 : 1);
      dome.sceneTime = st.sceneTime;
      dome.beat = st.beat;
      dome.bar = st.beat / 4;

      // Travel: one unit per beat in groove and drop, pulled onto the beat phase; a fraction elsewhere.
      let speed = type === S.BUILD ? lerp(look.speed, 0.9, build * build) : look.speed;
      const locked = hasGrid && look.speed === 1 && !reduced;
      if (reduced) speed *= 0.25;
      st.speed += (speed - st.speed) * (locked || seek ? 1 : 1 - Math.exp(-dBeat * 1.5));
      let step = dBeat * st.speed;
      if (locked) {
        let err = fract(st.beat) - fract(st.travel + step);
        err -= Math.round(err);
        step = Math.max(step * 0.4, step + err * (1 - Math.exp(-dBeat * 1.4)));
      }
      st.travel += step;
      dome.travel = st.travel;

      dome.kick = st.kick;
      dome.snare = st.snare;
      dome.hat = st.hat;
      dome.level = playing ? clamp01(num(music.level, 0)) : 0;
      dome.energy = playing ? clamp01(num(music.energy, 0)) : 0;
      dome.build = build;
      dome.hit = st.hit;
      const spectrum = music.spectrum;
      for (let b = 0; b < BINS; b++) dome.spectrum[b] = playing && spectrum ? clamp01(num(spectrum[b], 0)) : 0;

      // ── Rig ──
      st.rig += (look.rig - st.rig) * (dropHit || seek ? 1 : 1 - Math.exp(-dt * 3));
      const level = st.rig * dark * master;
      const cyc = fract(st.beat / 8);
      const pulse = hasGrid ? 0.55 + 0.45 * Math.exp(-phase * 4) : 0.8;
      const up = type !== S.GROOVE && type !== S.DROP; // calm looks point at the sky
      const every = type === S.DROP || type === S.BUILD ? 1 : type === S.GROOVE ? 2 : 3;
      for (let i = 0; i < NB; i++) {
        const f = DOME.beams[i];
        const o = i * 3;
        const side = f.x < 0 ? -1 : 1;
        const sway = Math.sin(TAU * (cyc + i / 12));
        if (f.group === 'floor' || up) {
          // Converging on the sky above the crowd.
          LS.dome.aimBeam(dome, i, f.x * (0.35 + 0.1 * sway) * (1 - 0.7 * build), 34, -4 + 3 * sway);
        } else {
          // A fan over the crowd, mirrored left and right, well below the viewer's eye line.
          LS.dome.aimBeam(dome, i, f.x * 0.5 + side * (5 + 4 * sway), 0, f.z + 9 + 3 * sway);
        }
        const lit = f.group === 'floor' ? type === S.DROP || (type === S.BUILD && build > 0.5) : (f.index + (phrase & 1)) % every === 0;
        const amount = lit ? level * (up && type !== S.BUILD ? 0.8 : pulse) * 1.2 : 0;
        const k = (f.index & 1) * 3;
        dome.beamColor[o] = color[k] * amount;
        dome.beamColor[o + 1] = color[k + 1] * amount;
        dome.beamColor[o + 2] = color[k + 2] * amount;
        dome.beamSpread[i] = type === S.BUILD ? lerp(look.spread, 0.014, build) : look.spread;
      }

      // Lasers: builds and drops only.
      st.laserPhase += dBeat * 0.6;
      for (let i = 0; i < NL; i++) {
        const o = i * 3;
        const x = (i - 1) * 0.5;
        const y = 0.45 + 0.12 * Math.sin(TAU * (cyc * 2 + i / 3));
        const len = Math.sqrt(x * x + y * y + 1);
        dome.laserDir[o] = x / len;
        dome.laserDir[o + 1] = y / len;
        dome.laserDir[o + 2] = 1 / len;
        dome.laserRoll[i] = (i - 1) * 0.6;
        dome.laserSpread[i] = 0.45;
        dome.laserCount[i] = 9;
        dome.laserPhase[i] = st.laserPhase;
        const g = type === S.DROP ? level * 0.8 : type === S.BUILD ? level * build * 0.6 : 0;
        dome.laserColor[o] = color[6] * g;
        dome.laserColor[o + 1] = color[7] * g;
        dome.laserColor[o + 2] = color[8] * g;
      }

      // Blinders and the flash belong to the drop.
      const blind = st.hit * (safe ? 0.5 : 2.2) * master;
      for (let b = 0; b < NBL; b++) dome.blinder[b] = blind;
      dome.blinderColor[0] = 1;
      dome.blinderColor[1] = 0.86;
      dome.blinderColor[2] = 0.66;
      const flash = st.hit * st.hit * (safe ? 0.25 : 1.2) * master;
      dome.flash[0] = flash;
      dome.flash[1] = flash * 0.96;
      dome.flash[2] = flash * 0.9;

      dome.haze = type === S.BUILD ? lerp(look.haze, 0.85, build) : look.haze;
      dome.exposure = 1;
      dome.camFov = reduced ? 1 : 1 + 0.05 * st.hit - 0.012 * st.kick;
      dome.camShake = reduced ? 0 : clamp01(st.hit * 0.7);
      dome.crowd = look.crowd;
      st.started = true;
    }

    reset();
    return { update, reset };
  }

  const OPTS = {};

  LS.domeDirector = { create, PALETTES: PALETTES.map((p) => ({ id: p.id, label: p.label })) };

  if (typeof module === 'object' && module.exports) module.exports = LS.domeDirector;
})(typeof globalThis !== 'undefined' ? globalThis : this);
