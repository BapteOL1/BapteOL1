/*
 * The compact analyser (src/analysis-interim.js) against synthetic music with exact ground truth.
 * Run: node --test test/analysis-interim.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
require(path.join(SRC, 'core.js'));
require(path.join(SRC, 'dsp.js'));
const analysis = require(path.join(SRC, 'analysis-interim.js'));
const synth = require('./lib/synth-audio.js');

const LS = globalThis.LS;

function median(values) {
  const sorted = Array.from(values).sort((a, b) => a - b);
  return sorted.length ? sorted[sorted.length >> 1] : NaN;
}

/** Distance from each analysed beat to the nearest true one, inside the span the truth covers. */
function beatErrors(beats, truth) {
  const errors = [];
  let j = 0;
  for (const b of beats) {
    if (b < truth.beats[0] - 0.05 || b > truth.beats[truth.beats.length - 1] + 0.05) continue;
    while (j + 1 < truth.beats.length && Math.abs(truth.beats[j + 1] - b) < Math.abs(truth.beats[j] - b)) j++;
    errors.push(Math.abs(b - truth.beats[j]));
  }
  return errors;
}

function nearest(list, t) {
  let best = Infinity;
  for (const x of list) best = Math.min(best, Math.abs(x - t));
  return best;
}

async function analyse(spec) {
  const { audio, truth } = synth.render(spec);
  return { a: await analysis.analyze(audio, {}), truth };
}

function assertGrid(a, truth, label) {
  assert.ok(Math.abs(a.bpm - truth.bpm) < 0.1, `${label}: tempo ${a.bpm.toFixed(3)} for ${truth.bpm}`);
  const error = median(beatErrors(a.beats, truth));
  assert.ok(error < 0.02, `${label}: median beat error ${(error * 1000).toFixed(1)} ms`);
  const downbeat = nearest(truth.downbeats, a.beats[a.downbeat]);
  assert.ok(downbeat < 0.05, `${label}: first downbeat is ${(downbeat * 1000).toFixed(0)} ms from a bar line`);
}

function assertContract(a) {
  assert.ok(a.duration > 0 && a.sampleRate > 0);
  assert.ok(a.beats instanceof Float64Array);
  assert.ok(a.overview instanceof Float32Array && a.overview.length === 1024);
  assert.ok(a.downbeat >= 0 && a.downbeat <= 3);
  assert.ok(a.beatConfidence >= 0 && a.beatConfidence <= 1);
  assert.equal(a.sections[0].start, 0);
  assert.equal(a.sections[a.sections.length - 1].end, a.duration);
  const types = Object.values(LS.SECTION);
  for (let i = 0; i < a.sections.length; i++) {
    const s = a.sections[i];
    assert.ok(types.includes(s.type), `section type ${s.type}`);
    assert.ok(s.end > s.start, 'a section has a length');
    assert.ok(s.energy >= 0 && s.energy <= 1);
    if (i > 0) assert.equal(s.start, a.sections[i - 1].end, 'sections are contiguous');
  }
}

/** One section of a synthetic track. */
const part = (type, bars, voices) => Object.assign({ type, bars }, voices || {});

/** Every true drop is found on its bar line, and no drop is reported anywhere else. */
function assertDrops(a, truth, label) {
  const bar = 240 / truth.bpm;
  const found = a.sections.filter((s) => s.type === LS.SECTION.DROP).map((s) => s.start);
  const real = truth.sections.filter((s) => s.type === 'drop').map((s) => s.start);
  for (const t of real) {
    const bars = nearest(found, t) / bar;
    assert.ok(bars < 0.1, `${label}: the drop at ${t.toFixed(1)} s is ${bars.toFixed(1)} bars from the nearest one found`);
  }
  const stray = found.filter((t) => nearest(real, t) > bar);
  assert.equal(stray.length, 0, `${label}: a drop reported at ${stray.map((t) => t.toFixed(1)).join(', ')} s, where there is none`);
}

test('house track: tempo, beats, downbeat, sections', async () => {
  const { a, truth } = await analyse(synth.house({ bpm: 122 }));
  assertContract(a);
  assertGrid(a, truth, 'house 122');
  assert.ok(a.beatConfidence > 0.7);
  assert.equal(a.sections[0].type, LS.SECTION.INTRO);
  const drop = truth.sections.find((s) => s.type === 'drop');
  const found = a.sections.filter((s) => s.type === LS.SECTION.DROP);
  assert.equal(found.length, 1, 'one drop: the first passage with drums is the groove');
  assert.ok(Math.abs(found[0].start - drop.start) < 0.1, 'the drop starts on its bar line');
  const before = a.sections[a.sections.indexOf(found[0]) - 1];
  assert.equal(before.type, LS.SECTION.BUILD, 'a build-up leads into the drop');
  // Bass notes on the off-beats are not kicks.
  const kicks = a.onsets.kick.times.length;
  assert.ok(kicks > 0.85 * truth.onsets.kick.length && kicks < 1.15 * truth.onsets.kick.length, `${kicks} kicks for ${truth.onsets.kick.length}`);
});

test('the grid holds across tempos, pickups, swing and poor transfers', async () => {
  const cases = [
    ['100 BPM', synth.house({ bpm: 100, seed: 100, leadIn: 0.18 })],
    ['140 BPM', synth.house({ bpm: 140, seed: 140 })],
    ['pickup of 3 beats', synth.house({ bpm: 123, pickupBeats: 3, seed: 22 })],
    ['swing', synth.house({ bpm: 120, swing: 0.3, seed: 23 })],
    ['dull transfer', synth.house({ bpm: 122, lowpassHz: 2500, seed: 28 })],
    ['quiet master', synth.house({ bpm: 124, gainDb: -24, seed: 24 })],
    ['48 kHz', synth.house({ bpm: 125, sampleRate: 48000, seed: 29 })],
  ];
  for (const [label, spec] of cases) {
    const { a, truth } = await analyse(spec);
    assertContract(a);
    assertGrid(a, truth, label);
  }
});

test('filtered house: the grid stays within a few hundredths of a second', async () => {
  const { a, truth } = await analyse(synth.filterHouse({ bpm: 118, seed: 3 }));
  assertContract(a);
  assert.ok(Math.abs(a.bpm - truth.bpm) < 0.1);
  assert.ok(median(beatErrors(a.beats, truth)) < 0.025);
});

test('a drifting tempo is reported with low confidence', async () => {
  const { a } = await analyse(synth.house({ bpm: 120, bpmEnd: 126, seed: 31 }));
  assertContract(a);
  assert.ok(a.beatConfidence < 0.5, `confidence ${a.beatConfidence.toFixed(2)}`);
  // A slow drift too: one BPM over the track still leaves most of the grid far from the beats.
  const slow = await analyse(synth.house({ bpm: 122, bpmEnd: 123, seed: 61 }));
  assertContract(slow.a);
  assert.ok(slow.a.beatConfidence < 0.4, `122 → 123: confidence ${slow.a.beatConfidence.toFixed(2)}`);
});

test('syncopated kicks do not pull the grid off the beat', async () => {
  const cases = [
    ['kick on 1 and after 3', synth.house({ bpm: 130, seed: 8, kickPattern: [0, 10] })],
    ['tresillo', synth.house({ bpm: 124, seed: 7, kickPattern: [0, 3, 6, 10, 12] })],
    ['kick between the beats', synth.house({ bpm: 122, seed: 9, kickPattern: [2, 6, 10, 14] })],
    ['one kick a bar', synth.house({ bpm: 122, seed: 5, kickPattern: [0] })],
  ];
  for (const [label, spec] of cases) {
    const { a, truth } = await analyse(spec);
    assertContract(a);
    assertGrid(a, truth, label);
  }
});

test('the drop is found whatever leads into it', async () => {
  const cases = [
    // A kick on two beats in four is still "with drums".
    ['half-time kick', synth.house({ bpm: 122, seed: 2, kickPattern: [0, 8] })],
    ['a break of two bars', synth.house({ bpm: 124, seed: 70, sections: [part('intro', 8), part('groove', 16), part('break', 2), part('drop', 16), part('outro', 8)] })],
    ['a break of one bar', synth.house({ bpm: 124, seed: 71, sections: [part('intro', 8), part('groove', 16), part('break', 1), part('drop', 16), part('outro', 8)] })],
    ['a drop mixed quieter than the groove', synth.house({ bpm: 124, seed: 84, sections: [part('intro', 8), part('groove', 16), part('break', 8), part('build', 8), part('drop', 16, { gain: 0.8 }), part('outro', 8)] })],
    ['two drops and no groove', synth.house({ bpm: 126, seed: 75, sections: [part('intro', 8), part('build', 8), part('drop', 16), part('break', 8), part('build', 8), part('drop', 16), part('outro', 8)] })],
    [
      'three drops',
      synth.house({
        bpm: 128,
        seed: 76,
        sections: [part('intro', 16), part('build', 8), part('drop', 16), part('break', 16), part('build', 8), part('drop', 16), part('break', 8), part('build', 4), part('drop', 16), part('outro', 16)],
      }),
    ],
  ];
  for (const [label, spec] of cases) {
    const { a, truth } = await analyse(spec);
    assertContract(a);
    assertDrops(a, truth, label);
  }
});

test('music without drums: no rain of hits out of the noise floor', async () => {
  const pads = await analyse(synth.house({ bpm: 120, seed: 92, sections: [part('break', 48)] }));
  assertContract(pads.a);
  // 96 seconds of pads: a low note may pass for a kick now and then, not ten times a second.
  assert.ok(pads.a.onsets.kick.times.length < 100, `${pads.a.onsets.kick.times.length} kicks in pads without drums`);
  assert.equal(pads.a.onsets.hat.times.length, 0, 'hats in pads without drums');
  const voices = { kick: false, clap: false, bass: false };
  const hats = await analyse(
    synth.house({ bpm: 122, seed: 90, sections: [part('intro', 8), part('groove', 16, voices), part('break', 8), part('groove', 16, voices), part('outro', 8, { kick: false })] })
  );
  assertContract(hats.a);
  assert.ok(hats.a.onsets.kick.times.length < 100, `${hats.a.onsets.kick.times.length} kicks in a track that has none`);
  assert.ok(hats.a.onsets.hat.times.length > 0.5 * hats.truth.onsets.hat.length, 'the hats of that track are still heard');
});

test('192 kHz: the same analysis as at 44.1 kHz', async () => {
  const sections = [part('intro', 4), part('groove', 8), part('break', 4), part('build', 4), part('drop', 8), part('outro', 4)];
  const { a, truth } = await analyse(synth.house({ bpm: 122, seed: 31, sampleRate: 192000, sections }));
  assertContract(a);
  assertGrid(a, truth, '192 kHz');
  assertDrops(a, truth, '192 kHz');
  const kicks = a.onsets.kick.times.length;
  assert.ok(kicks > 0.85 * truth.onsets.kick.length && kicks < 1.15 * truth.onsets.kick.length, `${kicks} kicks for ${truth.onsets.kick.length}`);
});

test('one damaged sample does not poison the analysis', async () => {
  const clean = await analyse(synth.house({ bpm: 122 }));
  for (const bad of [NaN, Infinity, -Infinity]) {
    const { audio } = synth.render(synth.house({ bpm: 122 }));
    audio.getChannelData(0)[Math.round(60.3 * audio.sampleRate)] = bad;
    const a = await analysis.analyze(audio, {});
    assertContract(a);
    assert.ok(Math.abs(a.bpm - clean.a.bpm) < 1e-6, `${bad}: the tempo is unchanged`);
    assert.deepEqual(
      a.sections.map((s) => [s.type, s.start]),
      clean.a.sections.map((s) => [s.type, s.start]),
      `${bad}: the sections are unchanged`
    );
    for (const s of a.sections) assert.ok(!Number.isNaN(s.energy), `${bad}: a section without an energy`);
    for (const v of a.overview) assert.ok(!Number.isNaN(v), `${bad}: a hole in the overview`);
    const sampler = analysis.createSampler(a);
    const music = LS.createMusicState();
    for (let t = 55; t < 66; t += 1 / 60) {
      sampler.sample(t, music);
      for (const key of Object.keys(music)) if (typeof music[key] === 'number') assert.ok(!Number.isNaN(music[key]), `${bad}: ${key} is NaN at ${t.toFixed(2)} s`);
    }
  }
});

test('the analysis does not wait on timers, which a hidden tab holds back', async () => {
  const { audio } = synth.render(synth.house({ bpm: 122 }));
  const real = globalThis.setTimeout;
  let timers = 0;
  let pauses = 0;
  globalThis.setTimeout = function (...args) {
    if (String(new Error().stack).includes('analysis-interim')) timers++;
    return real.apply(this, args);
  };
  try {
    await analysis.analyze(audio, { onProgress: () => pauses++ });
  } finally {
    globalThis.setTimeout = real;
  }
  assert.ok(pauses > 5, 'the analysis reports its progress along the way');
  assert.equal(timers, 0, 'timers set by the analyser');
});

test('silence and very short audio do not break the analyser', async () => {
  for (const audio of [synth.silence(3, 44100, 2), synth.silence(0.2, 44100, 1), synth.noise(4, 44100, 2, -20, 7)]) {
    const a = await analysis.analyze(audio, {});
    assertContract(a);
    const music = LS.createMusicState();
    const sampler = analysis.createSampler(a);
    for (let t = 0; t < a.duration; t += 1 / 60) sampler.sample(t, music);
    for (const key of Object.keys(music)) {
      const v = music[key];
      if (typeof v === 'number') assert.ok(!Number.isNaN(v), `${key} is NaN`);
    }
  }
});

test('sampler: hits are edge-triggered, structure is announced ahead of time', async () => {
  const { a, truth } = await analyse(synth.house({ bpm: 122 }));
  const sampler = analysis.createSampler(a);
  const music = LS.createMusicState();
  const dt = 1 / 60;
  let kicks = 0;
  let lastDropIn = Infinity;
  let buildPeak = 0;
  let sawBlackoutWindow = false;
  const drop = a.sections.find((s) => s.type === LS.SECTION.DROP);
  for (let t = 0; t < a.duration; t += dt) {
    sampler.sample(t, music);
    if (music.kick > 0) kicks++;
    assert.ok(music.beatPhase >= 0 && music.beatPhase < 1);
    assert.ok(music.barPhase >= 0 && music.barPhase < 1);
    assert.ok(music.beatInBar >= 0 && music.beatInBar <= 3);
    assert.ok(music.level >= 0 && music.level <= 1 && music.energy >= 0 && music.energy <= 1);
    if (t < drop.start) {
      assert.ok(music.dropIn <= lastDropIn + 1e-9, 'the countdown to the drop only goes down');
      lastDropIn = music.dropIn;
      if (music.dropIn < 0.2) sawBlackoutWindow = true;
    }
    if (music.sectionType === LS.SECTION.BUILD) buildPeak = Math.max(buildPeak, music.build);
    else assert.equal(music.build, 0);
  }
  assert.ok(sawBlackoutWindow, 'the drop is announced in its last fraction of a second');
  assert.ok(buildPeak > 0.95, 'the build ramp reaches the top');
  // One report per kick: never the same hit on two consecutive frames.
  assert.ok(Math.abs(kicks - a.onsets.kick.times.length) <= 2, `${kicks} reports for ${a.onsets.kick.times.length} kicks`);
  assert.ok(Math.abs(music.bpm - truth.bpm) < 0.1);

  // A seek reports no hit for that call, then picks up again.
  sampler.sample(40, music);
  assert.equal(music.kick + music.snare + music.hat, 0);
  sampler.sample(10, music);
  assert.equal(music.kick + music.snare + music.hat, 0);
  sampler.reset();
  sampler.sample(20, music);
  assert.equal(music.kick + music.snare + music.hat, 0);
});

test('adjustGrid: double, half, shift and offset', async () => {
  const { a } = await analyse(synth.house({ bpm: 122 }));
  const period = 60 / a.bpm;
  const firstDownbeat = a.beats[a.downbeat];

  const double = analysis.adjustGrid(a, { tempoScale: 2 });
  assert.ok(Math.abs(double.bpm - 2 * a.bpm) < 1e-6);
  assert.ok(Math.abs(double.beats.length - 2 * a.beats.length) <= 2);
  assert.ok(nearest(double.beats, firstDownbeat) < 1e-6, 'the old downbeat is still a beat');
  // The bar is now half as long in seconds: the old downbeat still falls on a bar line of the new grid.
  const bars = (firstDownbeat - double.beats[double.downbeat]) / (2 * period);
  assert.ok(Math.abs(bars - Math.round(bars)) < 1e-6);

  const half = analysis.adjustGrid(a, { tempoScale: 0.5 });
  assert.ok(Math.abs(half.bpm - a.bpm / 2) < 1e-6);

  const shifted = analysis.adjustGrid(a, { beatShift: 1 });
  assert.equal(shifted.downbeat, (a.downbeat + 1) % 4);
  assert.ok(Math.abs(shifted.beats[0] - a.beats[0]) < 1e-9, 'shifting the downbeat does not move the beats');

  const later = analysis.adjustGrid(a, { offsetSec: 0.02 });
  assert.ok(Math.abs(nearest(later.beats, firstDownbeat + 0.02)) < 1e-6);

  const same = analysis.adjustGrid(a, { tempoScale: 1, beatShift: 0, offsetSec: 0 });
  assert.equal(same.downbeat, a.downbeat);
  assert.ok(Math.abs(same.beats[0] - a.beats[0]) < 1e-9);
  assert.equal(same.sections, a.sections);
});
