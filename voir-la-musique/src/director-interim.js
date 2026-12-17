/*
 * Voir la musique — director-interim.js
 * A compact first show with the same API as director.js, used until the full lighting design is
 * ready and as a fallback if it fails to load. It follows the beat grid and the sections, but has
 * few looks and no phrase-level writing.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});
  const { clamp01, lerp, smoothstep, hash, fract, TAU } = LS.math;
  const { hsv, putPixel } = LS.color;
  const RIG = LS.RIG;
  const CAM = LS.CAMERA;
  const WASH = LS.WASH;
  const S = LS.SECTION;
  const NB = RIG.beams.length;
  const NP = RIG.portals.count;
  const PPX = RIG.portals.pixels;
  const NL = RIG.lasers.length;
  const NBL = RIG.blinders.length;
  const WC = RIG.wall.cols;
  const WR = RIG.wall.rows;

  // Two hues each (turns) with their saturation. `hot` palettes are kept for drops.
  const PALETTES = [
    { id: 'nuit', label: 'Nuit électrique', a: 0.62, sa: 0.95, b: 0.52, sb: 0.8, hot: false },
    { id: 'ultraviolet', label: 'Ultraviolet', a: 0.74, sa: 0.9, b: 0.5, sb: 0.85, hot: false },
    { id: 'braise', label: 'Braise', a: 0.015, sa: 0.95, b: 0.09, sb: 0.9, hot: true },
    { id: 'neon', label: 'Néon rose', a: 0.9, sa: 0.9, b: 0.6, sb: 0.9, hot: true },
    { id: 'or', label: 'Or blanc', a: 0.105, sa: 0.75, b: 0.13, sb: 0.2, hot: true },
    { id: 'acide', label: 'Vert laser', a: 0.36, sa: 0.9, b: 0.55, sb: 0.85, hot: false },
  ];

  const FAN = 0;
  const CROSS = 1;
  const CONVERGE = 2;
  const SKY = 3;
  const FACE = 4;

  function create(options) {
    const seed = ((options && options.seed) | 0) || 1;
    const dir = new Float32Array(NB * 3); // where each head points now
    const colA = new Float32Array(3);
    const colB = new Float32Array(3);
    const wantA = new Float32Array(3);
    const wantB = new Float32Array(3);
    const tmp = new Float32Array(3);
    const waveAge = new Float32Array(6).fill(99);
    const waveAmp = new Float32Array(6);
    const flashAt = new Float64Array(3).fill(-99); // times of the last three flashes, for the safe mode
    const st = {
      time: 0, waveHead: 0, flashHead: 0, kick: 0, snare: 0, hat: 0, hit: 0, bass: 0, level: 0, ring: 99,
      section: -2, palette: PALETTES[0], frame: 0, laserPhase: 0, tunnelPhase: 0, started: false,
      musicTime: 0, lastKick: -99, lastSnare: -99,
    };

    function reset() {
      for (let i = 0; i < NB; i++) {
        dir[i * 3] = 0;
        dir[i * 3 + 1] = RIG.beams[i].group === 'floor' ? 1 : -1;
        dir[i * 3 + 2] = 0;
      }
      waveAge.fill(99);
      flashAt.fill(-99);
      st.kick = st.snare = st.hat = st.hit = st.bass = 0;
      st.ring = 99;
      st.section = -2;
      st.started = false;
    }
    reset();

    function setPalette(p, snap, dt) {
      hsv(p.a, p.sa, 1, wantA, 0, 1);
      hsv(p.b, p.sb, 1, wantB, 0, 1);
      const k = snap || !st.started ? 1 : 1 - Math.exp(-dt * 2.5);
      for (let c = 0; c < 3; c++) {
        colA[c] += (wantA[c] - colA[c]) * k;
        colB[c] += (wantB[c] - colB[c]) * k;
      }
    }

    function choosePalette(music, opts) {
      if (opts.palette && opts.palette !== 'auto') {
        for (let i = 0; i < PALETTES.length; i++) if (PALETTES[i].id === opts.palette) return PALETTES[i];
      }
      const hot = music.sectionType === S.DROP;
      const r = hash(seed, music.sectionIndex, hot ? 7 : 3);
      let n = 0;
      for (let i = 0; i < PALETTES.length; i++) if (PALETTES[i].hot === hot) n++;
      let pick = Math.floor(r * n);
      for (let i = 0; i < PALETTES.length; i++) {
        if (PALETTES[i].hot !== hot) continue;
        if (pick-- === 0) return PALETTES[i];
      }
      return PALETTES[0];
    }

    /** May a flash fire now? In safe mode never more than three in any second. */
    function allowFlash(safe) {
      if (!safe) return true;
      const oldest = flashAt[st.flashHead];
      if (st.time - oldest < 1.05) return false;
      flashAt[st.flashHead] = st.time;
      st.flashHead = (st.flashHead + 1) % 3;
      return true;
    }

    function aim(i, formation, cyc, out) {
      const f = RIG.beams[i];
      const s = f.side;
      const r = f.row;
      if (f.group === 'floor') {
        if (formation === FACE) {
          out[0] = f.x * 0.6 + Math.sin(TAU * (cyc * 2 + r * 0.25)) * 1.6;
          out[1] = CAM.y + 3.2;
          out[2] = CAM.z;
        } else {
          out[0] = f.x * (0.5 + 0.7 * Math.sin(TAU * (cyc + r * 0.125)));
          out[1] = 6;
          out[2] = f.z + 9 + 4 * Math.sin(TAU * cyc + r);
        }
        return;
      }
      switch (formation) {
        case CROSS:
          out[0] = -s * (1 + 2.6 * (0.5 + 0.5 * Math.sin(TAU * (cyc + r * 0.1))));
          out[1] = 0;
          out[2] = f.z + 3;
          break;
        case CONVERGE:
          out[0] = 0;
          out[1] = 1;
          out[2] = lerp(-20, 1, 0.5 + 0.5 * Math.sin(TAU * cyc));
          break;
        case SKY:
          out[0] = s * 2.4;
          out[1] = 0;
          out[2] = f.z + 6 + 2 * Math.sin(TAU * (cyc * 0.5 + r * 0.13));
          break;
        case FACE:
          // Past the viewer, never through the lens: a beam through the camera fills the whole frame.
          out[0] = CAM.x + s * (2.2 + 2.4 * (0.5 + 0.5 * Math.sin(TAU * (cyc * 2 + r * 0.2))));
          out[1] = CAM.y + 1.1 + 0.9 * Math.sin(TAU * (cyc + r * 0.3));
          out[2] = CAM.z;
          break;
        default: // FAN
          out[0] = s * (0.8 + 3.3 * (0.5 + 0.5 * Math.sin(TAU * (cyc + r * 0.2))));
          out[1] = 0;
          out[2] = f.z + 1.5;
      }
    }

    function update(music, dt, rig, opts) {
      dt = dt > 0.1 ? 0.1 : dt > 0 ? dt : 1 / 60;
      st.time += dt;
      st.frame++;
      const safe = !opts.strobe || opts.reducedMotion;
      const master = opts.intensity === undefined ? 0.85 : opts.intensity;
      const playing = music.playing;
      const type = playing ? music.sectionType : 'idle';
      const hasGrid = playing && music.bpm > 0 && music.beatConfidence >= 0.3;
      const beatLen = hasGrid ? 60 / music.bpm : 0.5;

      // ── Section change ──
      // Seconds of music since the previous frame: a jump means that frames were missed (a hidden
      // tab, a stall), not that a drop has just landed.
      const step = music.time - st.musicTime;
      st.musicTime = music.time;
      let dropHit = false;
      if (playing && music.sectionIndex !== st.section) {
        dropHit = type === S.DROP && st.section !== -2 && step >= 0 && step <= 0.25;
        st.section = music.sectionIndex;
        st.palette = choosePalette(music, opts);
        setPalette(st.palette, type === S.DROP, dt);
      } else if (!playing) {
        st.section = -2;
        st.palette = opts.palette && opts.palette !== 'auto' ? choosePalette(music, opts) : PALETTES[0];
      } else if (opts.palette && opts.palette !== 'auto' && st.palette.id !== opts.palette) {
        st.palette = choosePalette(music, opts);
      }
      setPalette(st.palette, false, dt);
      st.started = true;

      // ── Envelopes ──
      let kick = playing && music.kick > 0.15 ? 0.6 + 0.4 * music.kick : 0;
      let snare = playing && music.snare > 0.15 ? 0.6 + 0.4 * music.snare : 0;
      const hat = playing && music.hat > 0.15 ? 0.6 + 0.4 * music.hat : 0;
      if (safe) {
        // Safe modes: at most three pulses a second, whatever the drummer does. Kicks lead; a snare
        // joins the kick it lands with, or fills a gap that the kicks leave.
        if (kick > 0) {
          if (st.time - st.lastKick < 0.34) kick = 0;
          else st.lastKick = st.time;
        }
        if (snare > 0) {
          const sinceKick = st.time - st.lastKick;
          if (sinceKick > 0.06 && (sinceKick < 0.34 || st.time - st.lastSnare < 0.34)) snare = 0;
          else st.lastSnare = st.time;
        }
      }
      st.kick = Math.max(st.kick * Math.exp(-dt * 7), kick);
      st.snare = Math.max(st.snare * Math.exp(-dt * 9), snare);
      st.hat = Math.max(st.hat * Math.exp(-dt * 14), hat);
      st.hit *= Math.exp(-dt * (safe ? 3.5 : 6));
      st.bass += ((playing ? music.bands[1] : 0) - st.bass) * (1 - Math.exp(-dt * 10));
      st.ring += dt;
      if (kick > 0) {
        st.ring = 0;
        waveAge[st.waveHead] = 0;
        waveAmp[st.waveHead] = kick;
        st.waveHead = (st.waveHead + 1) % waveAge.length;
      }
      for (let w = 0; w < waveAge.length; w++) waveAge[w] += dt;
      // "Reduced motion" promises no flash at all: the drop then arrives without its burst.
      if (dropHit && !opts.reducedMotion && allowFlash(safe)) st.hit = 1;

      // ── How much of the rig this passage deserves ──
      const energy = playing ? 0.55 + 0.45 * music.sectionEnergy : 0.5;
      let level;
      let formation;
      let spread;
      let cyc = hasGrid ? ((music.bar & 3) + music.barPhase) / 4 : fract(st.time / 8);
      const phrase = playing ? Math.floor(music.barInSection / 4) : 0;
      const pick = hash(seed, st.section, phrase);
      switch (type) {
        case S.DROP:
          level = 1;
          formation = pick < 0.34 ? FAN : pick < 0.67 ? CROSS : FACE;
          spread = 0.028;
          cyc = fract(cyc * 2);
          break;
        case S.BUILD:
          level = 0.35 + 0.6 * music.build;
          formation = CONVERGE;
          spread = lerp(0.05, 0.014, music.build);
          break;
        case S.BREAK:
          level = 0.3;
          formation = SKY;
          spread = 0.1;
          break;
        case S.GROOVE:
          level = 0.6;
          formation = pick < 0.5 ? FAN : CROSS;
          spread = 0.035;
          break;
        case 'idle':
          level = 0.42;
          formation = SKY;
          spread = 0.07;
          cyc = fract(st.time / 24);
          break;
        default: // intro, outro
          level = 0.42;
          formation = SKY;
          spread = 0.06;
          cyc = fract(cyc * 0.5);
      }
      level *= energy;
      st.level += (level - st.level) * (1 - Math.exp(-dt * (type === S.DROP ? 30 : 3)));
      // Half a beat of darkness before a drop we know is coming.
      let dark = 1;
      if (playing && music.dropIn < beatLen * 0.5) dark = smoothstep(0, 0.08, music.dropIn - beatLen * 0.42);
      const L = st.level * master * dark;
      // The beams breathe on the beat. Safe modes: never more than three pulses a second, whatever
      // the grid says (Tempo × 2, a tempo read double): then on every second or fourth beat only.
      let every = 1;
      if (safe && hasGrid) while (every < 8 && music.bpm / 60 / every > 3) every *= 2;
      const sincePulse = every > 1 ? (((music.beat % every) + every) % every) + music.beatPhase : music.beatPhase;
      const beatPulse = hasGrid ? 0.5 + 0.5 * Math.exp(-sincePulse * 4) : 0.6 + 0.4 * st.kick;

      LS.rig.blackout(rig);
      rig.haze = type === S.BREAK || type === 'idle' ? 0.7 : type === S.DROP ? 0.5 : 0.6;

      // ── Moving heads ──
      const glide = 1 - Math.exp(-dt * (opts.reducedMotion ? 1.5 : type === S.DROP ? 7 : 4));
      for (let i = 0; i < NB; i++) {
        const f = RIG.beams[i];
        aim(i, formation, cyc, tmp);
        let dx = tmp[0] - f.x;
        let dy = tmp[1] - f.y;
        let dz = tmp[2] - f.z;
        let len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        dx /= len;
        dy /= len;
        dz /= len;
        const o = i * 3;
        dx = dir[o] + (dx - dir[o]) * glide;
        dy = dir[o + 1] + (dy - dir[o + 1]) * glide;
        dz = dir[o + 2] + (dz - dir[o + 2]) * glide;
        len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        dir[o] = dx / len;
        dir[o + 1] = dy / len;
        dir[o + 2] = dz / len;
        rig.beamDir[o] = dir[o];
        rig.beamDir[o + 1] = dir[o + 1];
        rig.beamDir[o + 2] = dir[o + 2];
        rig.beamSpread[i] = spread;

        // Which heads are lit: a few in quiet passages, every one in a drop.
        let on;
        if (f.group === 'floor') on = type === S.DROP ? 1 : type === S.BUILD ? music.build : 0;
        else if (type === S.DROP || type === S.BUILD) on = 1;
        else if (type === S.GROOVE) on = f.row % 2 === 0 ? 1 : 0;
        else if (type === S.BREAK || type === 'idle') on = f.row % 2 === 1 ? 1 : 0;
        else on = f.row === 1 || f.row === 3 ? 1 : 0;
        if (on <= 0) continue;
        let amount = L * on * (type === S.BREAK || type === 'idle' ? 0.9 : beatPulse) * (type === S.DROP ? 1.25 : 1.1);
        if (type === S.BUILD && !safe && hasGrid) {
          // Flicker that doubles as the roll accelerates: quarters, eighths, sixteenths.
          let div = music.build < 0.4 ? 1 : music.build < 0.75 ? 2 : 4;
          // Never more than 10 flashes a second, whatever the grid says (Tempo × 2, a tempo read double).
          while (div > 0.5 && (music.bpm / 60) * div > 10) div *= 0.5;
          amount *= fract(music.beatPhase * div) < 0.5 ? 1 : 0.15;
        }
        const col = (f.row + (f.group === 'floor' ? 1 : 0)) % 2 === 0 ? colA : colB;
        const whiten = type === S.BUILD ? music.build * 0.6 : 0;
        rig.beamColor[o] = lerp(col[0], 1, whiten) * amount;
        rig.beamColor[o + 1] = lerp(col[1], 0.95, whiten) * amount;
        rig.beamColor[o + 2] = lerp(col[2], 0.9, whiten) * amount;
      }

      // ── Portals: the kick sends a wave of light down the tunnel, far to near ──
      const travel = 0.24;
      for (let k = 0; k < NP; k++) {
        let glow;
        if (type === S.BUILD) glow = k / NP < music.build ? 0.5 + 0.5 * music.build : 0.04;
        else if (type === 'idle') glow = 0.16 + 0.14 * Math.sin(st.time * 0.6 - k * 0.7);
        else if (type === S.BREAK) glow = 0.1 + 0.06 * Math.sin(st.time * 0.4 - k * 0.5);
        else glow = type === S.DROP ? 0.12 : 0.07;
        let wave = 0;
        for (let w = 0; w < waveAge.length; w++) {
          const age = waveAge[w];
          if (age > 1.2) continue;
          const d = (age / travel) * (NP - 1) - k;
          wave += waveAmp[w] * Math.exp(-(d * d) / (safe ? 6 : 2.2)) * Math.exp(-age * 2.5);
        }
        wave *= type === S.DROP ? 1.6 : type === S.GROOVE ? 0.9 : 0.45;
        const snareSide = (k & 1) === 0 ? st.snare : 0;
        rig.portalGain[k] = Math.min(3.5, (glow + wave + snareSide * 0.5) * ((0.35 * master) / 0.85 + L) * 1.6) * dark;
        const mixB = clamp01(snareSide + (type === S.BUILD ? music.build * 0.5 : 0));
        const hot = clamp01(wave * 0.5);
        const pr = lerp(lerp(colA[0], colB[0], mixB), 1, hot);
        const pg = lerp(lerp(colA[1], colB[1], mixB), 1, hot);
        const pb = lerp(lerp(colA[2], colB[2], mixB), 1, hot);
        for (let p = 0; p < PPX; p++) {
          // Hats sprinkle white sparks along the frames.
          const spark = st.hat > 0.3 && hash(st.frame >> 1, k, p) > 0.93 ? st.hat : 0;
          putPixel(rig.portalPx, k * PPX + p, lerp(pr, 1, spark), lerp(pg, 1, spark), lerp(pb, 1, spark));
        }
      }

      // ── Blinders and the drop hit ──
      const popLevel = type === S.DROP ? 1.3 : type === S.GROOVE ? 0.22 : 0;
      for (let b = 0; b < NBL; b++) {
        let v = safe ? 0 : st.snare * popLevel * ((b & 1) === (music.beat & 1) ? 1 : 0.5);
        v += st.hit * (safe ? 1 : 2.4);
        rig.blinder[b] = v * master;
      }
      const flash = st.hit * st.hit * (safe ? 0.5 : 1.8) * master;
      rig.flash[0] = flash;
      rig.flash[1] = flash * 0.96;
      rig.flash[2] = flash * 0.9;

      // ── Lasers in the drops, the tunnel in the breaks ──
      st.laserPhase += dt * (hasGrid ? music.bpm / 60 : 1.5);
      st.tunnelPhase += dt * 0.25;
      if (type === S.DROP) {
        for (let i = 0; i < NL; i++) {
          const o = i * 3;
          const x = (i - 1) * 0.28;
          const y = -0.14 + 0.1 * Math.sin(TAU * (cyc + i / 3));
          const len = Math.sqrt(x * x + y * y + 1);
          rig.laserDir[o] = x / len;
          rig.laserDir[o + 1] = y / len;
          rig.laserDir[o + 2] = 1 / len;
          rig.laserRoll[i] = (i - 1) * 0.55 + Math.sin(TAU * cyc) * 0.5;
          rig.laserSpread[i] = 0.5;
          rig.laserCount[i] = 9;
          rig.laserPhase[i] = st.laserPhase * 0.6;
          const g = L * (0.55 + 0.6 * st.hat);
          rig.laserColor[o] = colB[0] * g;
          rig.laserColor[o + 1] = colB[1] * g;
          rig.laserColor[o + 2] = colB[2] * g;
        }
      }
      if (type === S.BREAK) {
        const g = 0.5 * master * dark;
        rig.tunnelColor[0] = colA[0] * g;
        rig.tunnelColor[1] = colA[1] * g;
        rig.tunnelColor[2] = colA[2] * g;
        rig.tunnelAngle = 0.2 + 0.04 * Math.sin(st.time * 0.3);
        rig.tunnelCount = 16;
        rig.tunnelPhase = st.tunnelPhase;
      }

      // ── Washes breathe with the bass ──
      const wall = (0.1 + 0.55 * st.bass + 0.25 * st.kick) * L;
      for (let c = 0; c < 3; c++) {
        rig.wash[WASH.LEFT * 3 + c] = colA[c] * wall;
        rig.wash[WASH.RIGHT * 3 + c] = colA[c] * wall;
        rig.wash[WASH.FLOOR * 3 + c] = colA[c] * 0.05 * L;
        rig.wash[WASH.FAR * 3 + c] = colB[c] * 0.14 * L;
      }

      // ── LED wall: the music, drawn ──
      const cx = (WC - 1) / 2;
      const cy = (WR - 1) / 2;
      const ringR = type === S.BUILD ? (1 - fract(music.build * 8)) * 26 : st.ring * 46;
      for (let y = 0; y < WR; y++) {
        for (let x = 0; x < WC; x++) {
          let v = 0;
          let mix = y / (WR - 1);
          if (type === S.DROP || type === S.BUILD) {
            const dx = (x - cx) * 0.5;
            const dy = y - cy;
            const d = Math.sqrt(dx * dx + dy * dy) * 2 - ringR;
            v = Math.exp(-(d * d) / 6) * (type === S.BUILD ? 0.5 + 0.5 * music.build : Math.exp(-st.ring * 3.5));
            mix = clamp01(v);
          } else if (type === S.BREAK || type === 'idle') {
            v = 0.22 * (0.5 + 0.5 * Math.sin(x * 0.28 + st.time * 0.5) * Math.sin(y * 0.45 - st.time * 0.35));
          }
          if (playing && type !== S.BREAK) {
            // Spectrum bars rising from the bottom edge.
            const bin = music.spectrum[Math.min(LS.SPECTRUM_BINS - 1, Math.floor((x / WC) * LS.SPECTRUM_BINS))];
            const h = bin * WR * (type === S.DROP ? 0.55 : 0.8);
            if (y < h) v = Math.max(v, 0.35 + 0.65 * (y / WR));
          }
          putPixel(rig.wallPx, y * WC + x, lerp(colA[0], colB[0], mix) * v, lerp(colA[1], colB[1], mix) * v, lerp(colA[2], colB[2], mix) * v);
        }
      }
      rig.wallGain = ((0.5 * master) / 0.85 + 1.1 * L) * dark;

      // ── Camera ──
      if (opts.reducedMotion) {
        rig.camFov = 1;
        rig.camShake = 0;
      } else {
        rig.camFov = 1 - 0.018 * st.kick * (type === S.DROP ? 1 : 0.5);
        rig.camShake = clamp01(st.hit * 0.8);
      }
    }

    return { update, reset };
  }

  LS.directorInterim = { create, PALETTES: PALETTES.map((p) => ({ id: p.id, label: p.label })) };

  if (typeof module === 'object' && module.exports) module.exports = LS.directorInterim;
})(typeof globalThis !== 'undefined' ? globalThis : this);
