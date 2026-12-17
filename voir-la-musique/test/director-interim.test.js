'use strict';
/*
 * The show of the Tunnel (src/director-interim.js) against a scored track: what the light does at
 * a drop, and above all how often it flashes. The music is written here as a score (tempo,
 * sections, drum patterns) and fed to the director frame by frame, without audio or analysis.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const LS = require(path.join(__dirname, '..', 'src', 'core.js'));
const director = require(path.join(__dirname, '..', 'src', 'director-interim.js'));

const FPS = 60;
const EIGHTHS = [0, 2, 4, 6, 8, 10, 12, 14];
const FOUR_ON_THE_FLOOR = [0, 4, 8, 12];
const BACKBEAT = [4, 12];
const SIXTEENTHS = Array.from({ length: 16 }, (_, i) => i);

/**
 * A track as a drummer would write it. Patterns are positions in sixteenth notes within a bar.
 * @param {{bpm: number, dense?: boolean}} o  dense: a kick on every eighth note instead of every beat.
 */
function score(o) {
  const kick = o.dense ? EIGHTHS : FOUR_ON_THE_FLOOR;
  const sections = [
    { type: 'intro', bars: 4, energy: 0.3, kick: [], snare: [], hat: EIGHTHS },
    { type: 'groove', bars: 8, energy: 0.7, kick, snare: BACKBEAT, hat: EIGHTHS },
    { type: 'build', bars: 4, energy: 0.6, kick: [], snare: SIXTEENTHS, hat: [] },
    { type: 'drop', bars: 8, energy: 1, kick, snare: BACKBEAT, hat: SIXTEENTHS },
    { type: 'break', bars: 2, energy: 0.3, kick: [], snare: [], hat: [] },
  ];
  const beatLen = 60 / o.bpm;
  let bar = 0;
  for (const s of sections) {
    s.firstBar = bar;
    s.start = bar * 4 * beatLen;
    bar += s.bars;
    s.end = bar * 4 * beatLen;
  }
  const onsets = (name) => {
    const times = [];
    for (const s of sections) for (let b = 0; b < s.bars; b++) for (const p of s[name]) times.push(s.start + (b * 4 + p / 4) * beatLen);
    return times;
  };
  return { bpm: o.bpm, beatLen, sections, duration: bar * 4 * beatLen, kick: onsets('kick'), snare: onsets('snare'), hat: onsets('hat') };
}

/** What the sampler of the page does, from a score: the music at time t, hits edge-triggered. */
function createSampler(track) {
  const heads = { kick: 0, snare: 0, hat: 0 };
  let last = -1;
  return function sample(t, music) {
    if (t < last) heads.kick = heads.snare = heads.hat = 0;
    for (const name of ['kick', 'snare', 'hat']) {
      const times = track[name];
      let hit = 0;
      while (heads[name] < times.length && times[heads[name]] <= t) {
        if (times[heads[name]] > last) hit = 1;
        heads[name]++;
      }
      music[name] = hit;
    }
    last = t;
    const beats = t / track.beatLen;
    const index = track.sections.findIndex((s) => t < s.end);
    const at = index < 0 ? track.sections.length - 1 : index;
    const s = track.sections[at];
    const next = track.sections[at + 1];
    music.time = t;
    music.playing = true;
    music.live = false;
    music.bpm = track.bpm;
    music.beatConfidence = 1;
    music.beat = Math.floor(beats);
    music.beatPhase = beats - Math.floor(beats);
    music.bar = Math.floor(beats / 4);
    music.barPhase = beats / 4 - Math.floor(beats / 4);
    music.sectionIndex = at;
    music.sectionType = s.type;
    music.sectionEnergy = s.energy;
    music.sectionStart = s.start;
    music.barInSection = music.bar - s.firstBar;
    music.build = s.type === 'build' ? Math.min(1, (t - s.start) / (s.end - s.start)) : 0;
    music.dropIn = next && next.type === 'drop' ? next.start - t : Infinity;
    music.level = s.energy;
    music.energy = s.energy;
    for (let b = 0; b < music.bands.length; b++) music.bands[b] = 0.5 * s.energy;
    for (let b = 0; b < music.spectrum.length; b++) music.spectrum[b] = 0.4 * s.energy;
  };
}

const lum = (a, o) => 0.2126 * a[o] + 0.7152 * a[o + 1] + 0.0722 * a[o + 2];

/**
 * Plays a score through a fresh director and records, frame by frame, the output of every kind
 * of light. `skip(t)` true means that no frame is drawn at t (a hidden tab, a stall).
 */
function play(track, opts, skip, fps) {
  fps = fps || FPS;
  const sample = createSampler(track);
  const show = director.create({ seed: 1 });
  const rig = LS.createRigState();
  const music = LS.createMusicState();
  const NB = LS.RIG.beams.length;
  const series = { flash: [], blinder: [], wall: [], wash: [], beams: [], camShake: [], time: [] };
  for (let k = 0; k < rig.portalGain.length; k++) series['portal' + k] = [];
  for (let b = 0; b < NB; b++) series['beam' + b] = [];
  let last = 0;
  const frames = Math.floor(track.duration * fps);
  for (let i = 0; i < frames; i++) {
    const t = i / fps;
    if (skip && skip(t)) continue;
    sample(t, music);
    show.update(music, Math.min(0.1, t - last) || 1 / fps, rig, opts);
    last = t;
    series.time.push(t);
    series.flash.push(Math.max(rig.flash[0], rig.flash[1], rig.flash[2]));
    series.blinder.push(Math.max(...rig.blinder));
    series.wall.push(rig.wallGain);
    series.wash.push(lum(rig.wash, 0));
    series.camShake.push(rig.camShake);
    let mean = 0;
    for (let b = 0; b < NB; b++) {
      const l = lum(rig.beamColor, b * 3);
      series['beam' + b].push(l);
      mean += l;
    }
    series.beams.push(mean / NB);
    for (let k = 0; k < rig.portalGain.length; k++) series['portal' + k].push(rig.portalGain[k]);
  }
  return series;
}

/**
 * Flashes in the worst second of a series. A flash is a pair of opposing changes of at least 30 %
 * of what this light reaches at most (and at least a tenth of full scale); a change without its
 * opposite inside the second is not one.
 */
function worstSecond(values, times) {
  const peak = Math.max(...values);
  const threshold = Math.max(0.1, 0.3 * peak);
  const turns = [];
  let dir = 0;
  let lo = values[0];
  let hi = values[0];
  for (let i = 1; i < values.length; i++) {
    const v = values[i];
    if (dir >= 0) {
      if (v > hi) hi = v;
      if (hi - v >= threshold) {
        turns.push(times[i]);
        dir = -1;
        lo = hi = v;
        continue;
      }
    }
    if (dir <= 0) {
      if (v < lo) lo = v;
      if (v - lo >= threshold) {
        turns.push(times[i]);
        dir = 1;
        lo = hi = v;
      }
    }
  }
  let most = 0;
  for (let i = 0, j = 0; i < turns.length; i++) {
    while (turns[i] - turns[j] > 1) j++;
    most = Math.max(most, i - j + 1);
  }
  return Math.floor(most / 2);
}

/** The flash rate of the fastest light of the rig, and which one it is. */
function fastest(series, only) {
  let worst = { name: '', flashes: 0 };
  for (const name of Object.keys(series)) {
    if (name === 'time' || name === 'camShake') continue;
    if (only && !only.test(name)) continue;
    const flashes = worstSecond(series[name], series.time);
    if (flashes > worst.flashes) worst = { name, flashes };
  }
  return worst;
}

const DEFAULT = { intensity: 0.85, strobe: true, palette: 'auto', reducedMotion: false };
const STROBE_OFF = { intensity: 0.85, strobe: false, palette: 'auto', reducedMotion: false };
const REDUCED = { intensity: 0.85, strobe: false, palette: 'auto', reducedMotion: true };
const SAFE = [['strobe off', STROBE_OFF], ['reduced motion', REDUCED]];

const between = (series, name, from, to) => series[name].filter((_, i) => series.time[i] >= from && series.time[i] < to);

test('safe modes: no light of the rig flashes more than three times a second, however dense the drums', () => {
  for (const bpm of [100, 128, 150, 175]) {
    const track = score({ bpm, dense: true });
    for (const [label, opts] of SAFE) {
      const worst = fastest(play(track, opts));
      assert.ok(worst.flashes <= 3, `${bpm} BPM, ${label}: ${worst.name} makes ${worst.flashes} flashes in a second`);
    }
  }
});

test('safe modes: the limit holds when the grid runs at twice or four times the tempo', () => {
  for (const bpm of [244, 488]) {
    const track = score({ bpm });
    for (const [label, opts] of SAFE) {
      const worst = fastest(play(track, opts, null, 120));
      assert.ok(worst.flashes <= 3, `${bpm} BPM, ${label}: ${worst.name} makes ${worst.flashes} flashes in a second`);
    }
  }
});

test('stroboscope on: the flicker of a build never exceeds ten flashes a second', () => {
  for (const bpm of [122, 150, 190, 244, 488]) {
    const track = score({ bpm });
    const build = track.sections.find((s) => s.type === 'build');
    const series = play(track, DEFAULT, null, 120);
    let most = 0;
    for (let b = 0; b < LS.RIG.beams.length; b++) {
      const times = series.time.filter((t) => t >= build.start && t < build.end);
      most = Math.max(most, worstSecond(between(series, 'beam' + b, build.start, build.end), times));
    }
    assert.ok(most <= 10, `${bpm} BPM: a moving head makes ${most} flashes in a second`);
    if (bpm === 122) assert.ok(most >= 6, `at a normal tempo the strobe is still a strobe (${most} flashes a second)`);
  }
});

test('the drop lands with a flash, softened without the stroboscope, absent with reduced motion', () => {
  const track = score({ bpm: 122 });
  const drop = track.sections.find((s) => s.type === 'drop');
  const landing = (opts) => {
    const series = play(track, opts);
    return {
      flash: Math.max(...between(series, 'flash', drop.start, drop.start + 0.3)),
      blinder: Math.max(...between(series, 'blinder', drop.start, drop.start + 0.3)),
      everFlash: Math.max(...series.flash),
      everBlinder: Math.max(...series.blinder),
      shake: Math.max(...series.camShake),
    };
  };
  const full = landing(DEFAULT);
  assert.ok(full.flash > 1 && full.blinder > 1, `default: flash ${full.flash.toFixed(2)}, blinders ${full.blinder.toFixed(2)}`);
  const soft = landing(STROBE_OFF);
  assert.ok(soft.flash > 0.1 && soft.flash < full.flash * 0.5, `strobe off: a softer flash (${soft.flash.toFixed(2)})`);
  const calm = landing(REDUCED);
  assert.equal(calm.everFlash, 0, 'reduced motion: the room never flashes');
  assert.equal(calm.everBlinder, 0, 'reduced motion: the blinders stay dark');
  assert.equal(calm.shake, 0, 'reduced motion: the camera does not shake');
});

test('frames that resume in the middle of a drop do not fire the flash of its landing', () => {
  const track = score({ bpm: 122 });
  const drop = track.sections.find((s) => s.type === 'drop');
  // The tab is hidden three seconds before the drop and shown again five seconds into it.
  const hidden = (t) => t > drop.start - 3 && t < drop.start + 5;
  const series = play(track, DEFAULT, hidden);
  const after = series.time.map((t, i) => (t >= drop.start + 5 && t < drop.start + 6 ? i : -1)).filter((i) => i >= 0);
  assert.ok(after.length > 30);
  assert.equal(Math.max(...after.map((i) => series.flash[i])), 0, 'no flash when the picture comes back');
  assert.equal(Math.max(...after.map((i) => series.camShake[i])), 0, 'no camera shake either');
});

test('the intensity setting dims every light by the same amount', () => {
  const track = score({ bpm: 122 });
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const at = (intensity) => play(track, { intensity, strobe: true, palette: 'auto', reducedMotion: false });
  const full = at(1);
  const dim = at(0.1);
  for (const name of ['portal0', 'portal5', 'wall', 'beams', 'flash', 'blinder']) {
    const ratio = mean(dim[name]) / mean(full[name]);
    assert.ok(Math.abs(ratio - 0.1) < 0.01, `${name}: ${ratio.toFixed(3)} of its full output at 10 %`);
  }
});

test('whatever the music does, the rig stays finite and within range', () => {
  for (const bpm of [61, 122, 244]) {
    const series = play(score({ bpm, dense: true }), DEFAULT);
    for (const name of Object.keys(series)) {
      for (const v of series[name]) assert.ok(Number.isFinite(v) && v >= 0, `${name} at ${bpm} BPM: ${v}`);
    }
    for (let k = 0; k < 10; k++) if (series['portal' + k]) assert.ok(Math.max(...series['portal' + k]) <= 3.5);
  }
});
