/*
 * Voir la musique — demo-track.js
 * The built-in demo: « Brume dorée », an original filtered-disco / French-house piece written for
 * this page and synthesised with the Web Audio API, so that the room has music the instant a
 * visitor presses "Démo", without any file.
 *
 *   LS.demo.render({onProgress(fraction 0 … 1)}) → Promise<{buffer, title, truth}>     (browser only)
 *       buffer  AudioBuffer, stereo, 44100 Hz, about 2 min 38 s.
 *       title   LS.demo.TITLE.
 *       truth   what was composed, exact by construction (see `describe` below).
 *   LS.demo.TITLE    the display title, available without rendering.
 *   LS.demo.truth()  the same truth object without rendering (pure data, also works in Node).
 *
 * How it works
 *   1. `compose()` writes the piece as plain data on a grid of sixteenth notes (the score).
 *   2. `describe()` turns the score into the ground truth: tempo, sections, kick and clap times.
 *   3. `synthesise()` builds ONE fixed graph of about fifty nodes in an OfflineAudioContext and plays
 *      the whole score with parameter automation. No node is created per note: in every engine an
 *      idle node costs about as much as a busy one, so a few persistent voices render far faster than
 *      thousands of short-lived ones (a phone renders this in a few seconds).
 *
 * The piece: 122 BPM, 4/4, A minor, 80 bars, first beat at 0.12 s.
 *   intro 8 · groove 16 · break 4 · build 4 · drop 16 · break 8 · build 4 · drop 16 · outro 4
 * The progression, the chord rhythm, the bass line and the lead motif were written for this demo;
 * only the conventions of the genre are borrowed (four-on-the-floor, sidechain pump, filter sweeps).
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});

  // ── Grid ─────────────────────────────────────────────────────────────────────────────────────

  const TITLE = 'Brume dorée';
  const SAMPLE_RATE = 44100;
  const BPM = 122;
  const BEATS_PER_BAR = 4;
  const STEPS_PER_BAR = 16; // the score is written in sixteenth notes ("steps")
  const FIRST_BEAT = 0.12; // seconds of lead-in: the grid does not start at zero, analysis has to find its phase
  const BEAT = 60 / BPM;
  const STEP = BEAT / 4;
  const BAR = BEAT * BEATS_PER_BAR;
  const TAIL = 0.3; // seconds kept after the last bar line

  /** [section type, length in bars]. The types are the LS.SECTION strings of core.js. */
  const ARRANGEMENT = [
    ['intro', 8],
    ['groove', 16],
    ['break', 4],
    ['build', 4],
    ['drop', 16],
    ['break', 8],
    ['build', 4],
    ['drop', 16],
    ['outro', 4],
  ];

  // ── Harmony and motifs (MIDI note numbers, 69 = A4 = 440 Hz) ─────────────────────────────────

  /** Four voices in close position, and the bass note that goes under them. */
  const CHORDS = {
    // The four-bar loop of the groove and the drops. Inner voice: G – F♯ – F – E.
    Am9: { root: 45, notes: [60, 64, 67, 71] }, //   A2 | C4 E4 G4  B4
    D9: { root: 38, notes: [60, 64, 66, 69] }, //    D2 | C4 E4 F♯4 A4
    Fmaj7: { root: 41, notes: [60, 64, 65, 69] }, // F2 | C4 E4 F4  A4
    Em7: { root: 40, notes: [59, 62, 64, 67] }, //   E2 | B3 D4 E4  G4
    E7s9: { root: 40, notes: [56, 62, 67, 71] }, //  E2 | G♯3 D4 G4 B4   E7♯9: the turnaround of the second drop
    // Breaks and builds: ninth chords moving in parallel, down in the breaks, up in the builds.
    Dm9: { root: 38, notes: [53, 57, 60, 64] }, //   F3 A3 C4 E4
    Em9: { root: 40, notes: [55, 59, 62, 66] }, //   G3 B3 D4 F♯4
    Fmaj9: { root: 41, notes: [57, 60, 64, 67] }, // A3 C4 E4 G4
    G9: { root: 43, notes: [59, 62, 65, 69] }, //    B3 D4 F4 A4
  };
  const LOOP = ['Am9', 'D9', 'Fmaj7', 'Em7'];
  const BREAK_CHORDS = ['Fmaj9', 'Fmaj9', 'Em9', 'Em9', 'Dm9', 'Dm9', 'Em9', 'Em9'];
  /** One entry per bar of a build: [[step in the bar, chord], …]. The top voice climbs E F♯ G A B into the drop. */
  const BUILD_CHORDS = [[[0, 'Dm9']], [[0, 'Em9']], [[0, 'Fmaj9']], [[0, 'G9'], [8, 'E7s9']]];

  /** Chord stabs of one bar: [step, length in steps, velocity]. */
  const STAB_PATTERNS = {
    main: [[0, 2.6, 0.85], [3, 2.6, 0.75], [6, 4.6, 1], [11, 1.6, 0.7], [13, 2.8, 0.9]],
    turn: [[0, 2.6, 0.85], [3, 2.6, 0.75], [6, 3.6, 1], [10, 1.6, 0.8], [12, 1.6, 0.7], [14, 1.8, 0.95]],
    sparse: [[0, 5.6, 0.75], [6, 4.6, 0.85], [13, 2.8, 0.7]],
    eighths: [[0, 1.6, 0.75], [2, 1.6, 0.9], [4, 1.6, 0.75], [6, 1.6, 0.9], [8, 1.6, 0.75], [10, 1.6, 0.9], [12, 1.6, 0.75], [14, 1.6, 0.9]],
    sixteenths: Array.from({ length: 16 }, (_, i) => [i, 0.8, i % 4 === 2 ? 0.95 : i % 2 === 0 ? 0.8 : 0.7]),
    last: [[0, 14, 1]],
  };

  /** Bass of one bar: [step, length in steps, semitones above the chord's root, velocity]. */
  const BASS_PATTERNS = {
    // The root swells in under the kick, then octave pops answer on the off-beats.
    main: [[0, 2.8, 0, 0.9], [3, 0.9, 12, 0.8], [6, 1.6, 0, 1], [10, 0.9, 0, 0.9], [11, 0.9, 12, 0.8], [14, 0.9, 0, 0.95], [15, 0.85, 12, 0.75]],
    // Fourth bar of the loop (on E): walks up G – G♯ into the A of the next bar.
    turn: [[0, 2.8, 0, 0.9], [3, 0.9, 12, 0.8], [6, 1.6, 0, 1], [10, 0.9, 0, 0.9], [11, 0.9, 12, 0.8], [13, 0.9, 3, 0.85], [14, 1.7, 4, 0.95]],
    last: [[0, 10, 0, 1]],
  };

  /** The lead motif of the drops, one row per bar of the loop: [step, length in steps, note, velocity]. */
  const LEAD_PHRASE = [
    [[2, 1.7, 76, 0.8], [4, 2.7, 79, 0.9], [7, 3.7, 81, 1], [11, 2.7, 79, 0.85], [14, 1.8, 76, 0.8]], // over Am9:   E5 G5 A5 G5 E5
    [[2, 1.7, 78, 0.8], [4, 2.7, 81, 0.9], [7, 3.7, 83, 1], [11, 2.7, 81, 0.85], [14, 1.8, 78, 0.8]], // over D9:    F♯5 A5 B5 A5 F♯5
    [[2, 1.7, 76, 0.8], [4, 2.7, 79, 0.9], [7, 3.7, 84, 1], [11, 2.7, 81, 0.85], [14, 1.8, 79, 0.8]], // over Fmaj7: E5 G5 C6 A5 G5
    [[2, 1.7, 76, 0.8], [4, 2.7, 74, 0.9], [7, 3.7, 71, 1], [11, 2.7, 74, 0.85], [14, 1.8, 76, 0.8]], // over Em7:   E5 D5 B4 D5 E5
  ];
  /** Second break: a few long, soft notes of the lead, each the ninth of its chord. [bar, step, length, note, velocity]. */
  const LEAD_ECHOES = [[0, 8, 6, 79, 0.5], [2, 8, 6, 78, 0.5], [4, 8, 6, 76, 0.5], [6, 4, 3.5, 74, 0.45], [6, 10, 5, 76, 0.5]];
  /** The rising tone of the builds, played by the lead: it glides from E4 up to E6. */
  const RISER_TONE = { from: 64, to: 88 };

  // ── Sound design (seconds, hertz; levels are linear gains before the master bus) ─────────────

  /** How loud each voice is in the mix. `stab`, `pad`, `lead` and `arp` multiply sums of raw oscillators. */
  const LEVEL = {
    kick: 0.5,
    bass: 0.21,
    clap: 0.95,
    snare: 0.62,
    snareBody: 0.2,
    hat: 0.1,
    crash: 0.36,
    riser: 0.34,
    stab: 0.06,
    pad: 0.034,
    lead: 0.085,
    riserTone: 0.04,
    arp: 0.08,
  };

  const KICK = {
    body: 48, // Hz the drum settles on
    punch: 150, // Hz at the onset: "150 → 48 Hz in 60 ms"
    sweep: 0.06,
    click: 1400, // Hz added on top for about a millisecond: the click of the beater
    clickTau: 0.0012,
    preRamp: 0.006, // the pitch climbs back up during this silent time before each hit
    pitchLength: 0.25,
    hold: 0.028,
    decayTau: 0.055,
    length: 0.24,
    drive: 1.9, // tanh saturation: harmonics that keep the kick audible on small speakers
  };
  /** Sidechain: every kick pushes the music down for a moment. `depth` is the share of the level removed. */
  const DUCK = { attack: 0.008, hold: 0.06, release: 0.23, musicDepth: 0.7, bassDepth: 0.92 };
  const CLAP = { frequency: 1150, q: 0.9, length: 0.26 };
  const SNARE = { frequencyFrom: 1700, frequencyTo: 3300, length: 0.105, bodyFrom: 185, bodyTo: 250, bodyLength: 0.06 };
  const HAT = { frequency: 7200, closedLength: 0.05, openSteps: 1.85 };
  const CRASH = { frequency: 7500, q: 0.7, tau: 0.75, maxLength: 3.2 };
  const RISER = { q: 2.2 };
  const BASS = { cutoff: 380, resonance: 5, pluckCents: 2000, pluckTau: 0.055 };
  const LEAD = { cutoff: 2900, resonance: 3, pluckCents: 1500, pluckTau: 0.09, detuneCents: 9 };
  const DELAY = { steps: 3, feedback: 0.36, send: 0.3, damping: 3200, pan: 0.6 };
  /** Detuning of the two saws of each chord voice, in cents: the left one flat, the right one sharp. */
  const CHORD_DETUNE = [[-9, 8], [-7, 10], [-11, 7], [-8, 11]];

  // [bar, value] breakpoints. Filters move exponentially between them, levels linearly.
  const STAB_CUTOFF = [
    [0, 230], [4, 480], [8, 1250], [16, 1700], [22, 2700], [24, 2400], [28, 520], [31.9, 6000],
    [32, 9000], [40, 9000], [44, 4200], [47.5, 9000], [48, 3200], [52, 520], [56, 640], [59.9, 7000],
    [60, 11000], [68, 11000], [70, 2600], [72, 11000], [76, 9000], [79, 1500], [80, 180],
  ];
  const STAB_RESONANCE = 8; // dB
  const PAD_CUTOFF = [
    [0, 420], [8, 900], [24, 1700], [28, 800], [31.9, 3200], [32, 2200], [48, 2000], [52, 750],
    [56, 800], [59.9, 3600], [60, 2600], [76, 2600], [80, 300],
  ];
  const PAD_LEVEL = [
    [0, 0], [2, 0.7], [7.5, 0.7], [8, 0.45], [23.5, 0.45], [24, 1], [28, 0.9], [31.9, 1], [32, 0.6],
    [47.5, 0.6], [48, 1], [56, 0.9], [59.9, 1], [60, 0.65], [76, 0.65], [79, 0.5], [79.95, 0],
  ];

  /**
   * Master bus. The compressor of the Web Audio API looks 6 ms ahead and therefore delays the signal
   * by that much (floor(0.006 × sampleRate) frames in Blink, Gecko and WebKit, which share its code):
   * everything is scheduled that much early so that the audio lands exactly on the grid of the truth.
   */
  const MASTER = {
    highpass: 28,
    threshold: -14,
    knee: 8,
    ratio: 2.5,
    attack: 0.012,
    release: 0.18,
    lookahead: 0.006,
    clipDrive: 1.5, // gain into the soft clipper
    clipKnee: [0.5, 1.5], // linear below the first value, flat above the second
    ceiling: 0.84, // −1.5 dBFS: leaves room for inter-sample peaks
  };
  /** [bar, dB] level of the finished mix, after the clipper: keeps each section in its place. */
  const TRIM = [[0, -3], [7.9, -3], [8, -1.5], [23.9, -1.5], [24, -2.5], [31.9, -1.5], [32, -0.4], [47.9, -0.4], [48, -2.5], [59.9, -1.5], [60, 0], [80, 0]];

  const PITCH_LEAD = 0.004; // pitches are set this long before a note, while its envelope is still closed
  const NOTE_GAP = 0.008; // a monophonic voice is silent for at least this long before its next note
  const NOISE_SEED = 20240612;

  const midiToHz = (note) => 440 * Math.pow(2, (note - 69) / 12);
  const dbToGain = (db) => Math.pow(10, db / 20);

  // ── 1. The score ─────────────────────────────────────────────────────────────────────────────

  let cachedScore = null;

  /** The piece as data. Every `step` is an absolute count of sixteenths from the first beat. */
  function compose() {
    if (cachedScore) return cachedScore;

    const sections = [];
    let totalBars = 0;
    for (const [type, bars] of ARRANGEMENT) {
      const pass = sections.filter((s) => s.type === type).length; // 0 for the first break / build / drop, 1 for the second
      sections.push({ type, startBar: totalBars, bars, pass });
      totalBars += bars;
    }

    const score = {
      sections,
      totalBars,
      kicks: [], //   {step}
      claps: [], //   {step, vel}
      snares: [], //  {step, vel, tone 0 … 1}
      hats: [], //    {step, vel, open}
      sweeps: [], //  {step, kind: 'crash' | 'riser' | 'downlift', level, steps, from, to}
      chords: [], //  {step, chord}             chord changes
      stabs: [], //   {step, len, vel, pluck}   pluck: cents the filter opens on the hit
      bass: [], //    {step, len, note, vel}
      lead: [], //    {step, len, note, vel, octave, glideTo, soft}
      arp: [], //     {step, len, note, vel}
    };

    let currentChord = '';
    const harmonyOf = (section, i) => {
      switch (section.type) {
        case 'break':
          return [[0, BREAK_CHORDS[i]]];
        case 'build':
          return BUILD_CHORDS[i];
        case 'drop':
          return section.pass === 1 && i % 4 === 3 ? [[0, 'Em7'], [8, 'E7s9']] : [[0, LOOP[i % 4]]];
        case 'outro':
          return [[0, i === section.bars - 1 ? 'Am9' : LOOP[i % 4]]];
        default:
          return [[0, LOOP[i % 4]]];
      }
    };

    for (const section of sections) {
      for (let i = 0; i < section.bars; i++) {
        const bar = section.startBar + i;
        const origin = bar * STEPS_PER_BAR;
        const last = i === section.bars - 1;
        const harmony = harmonyOf(section, i);
        const turn = i % 4 === 3;

        for (const [step, chord] of harmony) {
          if (chord !== currentChord) score.chords.push({ step: origin + step, chord });
          currentChord = chord;
        }

        // Small writers for one bar. They close over `origin`.
        const kick = (steps) => steps.forEach((s) => score.kicks.push({ step: origin + s }));
        const clap = (steps) => steps.forEach((s) => score.claps.push({ step: origin + s, vel: 1 }));
        const snareFill = (hits) => hits.forEach(([s, vel]) => score.snares.push({ step: origin + s, vel, tone: 0.25 }));
        const stabs = (pattern, vel, pluck) =>
          STAB_PATTERNS[pattern].forEach(([s, len, v]) => score.stabs.push({ step: origin + s, len, vel: v * vel, pluck }));
        const bass = (pattern) =>
          BASS_PATTERNS[pattern].forEach(([s, len, interval, vel]) => {
            // The bass follows the chord that sounds at that step (a bar may hold two chords).
            let chord = harmony[0][1];
            for (const [from, name] of harmony) if (s >= from) chord = name;
            score.bass.push({ step: origin + s, len, note: CHORDS[chord].root + interval, vel });
          });
        const hats = (mode, vel) => {
          for (let s = 0; s < STEPS_PER_BAR; s++) {
            const beatPart = s % 4;
            if (mode === 'offbeat') {
              if (beatPart === 2) score.hats.push({ step: origin + s, vel: 0.75 * vel, open: false });
            } else if (mode === 'sixteenths') {
              score.hats.push({ step: origin + s, vel: [0.55, 0.3, 0.8, 0.4][beatPart] * vel, open: false });
            } else if (beatPart === 2) {
              // 'open': tick, tick, then the open hat rings over the last sixteenth of the beat.
              score.hats.push({ step: origin + s, vel: 0.95 * vel, open: true });
            } else if (beatPart < 2) {
              score.hats.push({ step: origin + s, vel: [0.55, 0.3][beatPart] * vel, open: false });
            }
          }
        };
        const crash = (level) => score.sweeps.push({ step: origin, kind: 'crash', level });
        const fillBeat = [[12, 0.5], [13, 0.6], [14, 0.75], [15, 0.9]];

        switch (section.type) {
          case 'intro':
            stabs(turn ? 'turn' : 'main', 0.9, 1000);
            if (i >= 4) hats(i < 6 ? 'offbeat' : 'sixteenths', 0.55 + 0.1 * (i - 4));
            if (last) {
              score.sweeps.push({ step: origin, kind: 'riser', level: 0.4, steps: 16, from: 700, to: 4500 });
              snareFill(fillBeat);
            }
            break;

          case 'groove':
            kick(last ? [0, 4, 8] : [0, 4, 8, 12]);
            clap(last ? [4] : [4, 12]);
            if (last) snareFill(fillBeat);
            hats(i < 8 ? 'sixteenths' : 'open', 1);
            stabs(turn ? 'turn' : 'main', 1, 1700);
            bass(turn ? 'turn' : 'main');
            if (i === 0) crash(0.55);
            if (i === 8) crash(0.35);
            break;

          case 'break':
            stabs('sparse', 0.8, 600);
            if (i === 0) score.sweeps.push({ step: origin, kind: 'downlift', level: 0.5, steps: 32, from: CRASH.frequency, to: 500 });
            if (section.pass === 1) {
              for (const [b, s, len, note, vel] of LEAD_ECHOES) {
                if (b === i) score.lead.push({ step: origin + s, len, note, vel, soft: true });
              }
            }
            break;

          case 'build': {
            // Snare roll: quarters, eighths, then sixteenths, louder and brighter all the way.
            const every = i === 0 ? 4 : i === 1 ? 2 : 1;
            for (let s = 0; s < STEPS_PER_BAR; s += every) {
              const progress = (i * STEPS_PER_BAR + s) / (section.bars * STEPS_PER_BAR);
              const accent = s % 4 === 0 ? 1 : 0.85;
              score.snares.push({ step: origin + s, vel: (0.4 + 0.6 * Math.pow(progress, 1.5)) * accent, tone: progress });
            }
            stabs(i < 2 ? 'eighths' : 'sixteenths', 0.75 + 0.08 * i, 900);
            if (i === 0) {
              const steps = section.bars * STEPS_PER_BAR;
              score.sweeps.push({ step: origin, kind: 'riser', level: section.pass === 1 ? 1 : 0.9, steps, from: 450, to: 7000 });
              score.lead.push({ step: origin, len: steps - 0.3, note: RISER_TONE.from, glideTo: RISER_TONE.to, vel: section.pass === 1 ? 1 : 0.85 });
            }
            break;
          }

          case 'drop': {
            const fill = i % 8 === 7; // the last bar of each eight-bar phrase
            kick(fill ? [0, 4, 8] : [0, 4, 8, 12]);
            clap(fill ? [4] : [4, 12]);
            if (fill) snareFill(fillBeat);
            hats('open', 1);
            stabs(turn ? 'turn' : 'main', 1, 800);
            bass(turn ? 'turn' : 'main');
            if (i === 0) crash(1);
            if (i === 8) crash(0.6);
            // The lead; in the last eight bars of the second drop it is doubled an octave above.
            for (const [s, len, note, vel] of LEAD_PHRASE[i % 4]) {
              score.lead.push({ step: origin + s, len, note, vel, octave: section.pass === 1 && i >= 8 });
            }
            if (section.pass === 1) {
              // The extra layer of the second drop: sixteenths running up (odd bars: down) the chord,
              // resting on each beat where the kick is.
              const ladder = (name) => CHORDS[name].notes.map((n) => n + 12).concat(CHORDS[name].notes.map((n) => n + 24));
              for (let s = 0; s < STEPS_PER_BAR; s++) {
                if (s % 4 === 0) continue;
                let chord = harmony[0][1];
                for (const [from, name] of harmony) if (s >= from) chord = name;
                const rung = ((s / 4) | 0) + (s % 4) - 1; // 0 1 2, 1 2 3, 2 3 4, 3 4 5
                const notes = ladder(chord);
                score.arp.push({ step: origin + s, len: 0.7, note: notes[i % 2 === 0 ? rung : 5 - rung], vel: s % 4 === 2 ? 1 : 0.7 });
              }
            }
            break;
          }

          case 'outro':
            // Elements leave one bar at a time; the last bar is a single hit that rings out.
            if (last) {
              kick([0]);
              crash(0.85);
              stabs('last', 1, 0);
              bass('last');
            } else {
              kick([0, 4, 8, 12]);
              stabs('main', 0.95 - 0.1 * i, 600);
              if (i === 0) {
                clap([4, 12]);
                hats('sixteenths', 0.9);
                bass('main');
              } else if (i === 1) {
                hats('offbeat', 0.7);
              }
            }
            break;

          default:
            throw new Error('demo-track: unknown section type ' + section.type);
        }
      }
    }

    for (const key of ['kicks', 'claps', 'snares', 'hats', 'sweeps', 'chords', 'stabs', 'bass', 'lead', 'arp']) {
      score[key].sort((a, b) => a.step - b.step);
    }
    cachedScore = score;
    return score;
  }

  // ── 2. The ground truth ──────────────────────────────────────────────────────────────────────

  /** Number of frames of the rendered buffer. */
  const frameCount = (score) => Math.ceil((FIRST_BEAT + score.totalBars * BAR + TAIL) * SAMPLE_RATE);

  /**
   * What was composed, in seconds. Exact by construction: the synthesis reads the same score.
   *   bpm, firstBeat, beatsPerBar (4), bars
   *   sections  [{start, end, type, bars}] on the bar grid; the first starts at firstBeat and the
   *             last ends on the final bar line, `TAIL` seconds before the end of the buffer.
   *   kicks, claps            onset times.
   *   snares, hats, openHats, crashes   more onset times (the snares are the rolls and fills;
   *                           openHats is a subset of hats).
   *   duration, sampleRate, beatDuration, barDuration
   */
  function describe(score) {
    const time = (step) => FIRST_BEAT + step * STEP;
    const times = (events) => events.map((e) => time(e.step));
    return {
      bpm: BPM,
      firstBeat: FIRST_BEAT,
      beatsPerBar: BEATS_PER_BAR,
      bars: score.totalBars,
      sections: score.sections.map((s) => ({
        start: time(s.startBar * STEPS_PER_BAR),
        end: time((s.startBar + s.bars) * STEPS_PER_BAR),
        type: s.type,
        bars: s.bars,
      })),
      kicks: times(score.kicks),
      claps: times(score.claps),
      snares: times(score.snares),
      hats: times(score.hats),
      openHats: times(score.hats.filter((h) => h.open)),
      crashes: times(score.sweeps.filter((s) => s.kind === 'crash')),
      duration: frameCount(score) / SAMPLE_RATE,
      sampleRate: SAMPLE_RATE,
      beatDuration: BEAT,
      barDuration: BAR,
    };
  }

  // ── 3. Synthesis ─────────────────────────────────────────────────────────────────────────────

  // Envelopes are tables played with setValueCurveAtTime: one automation event per note, any shape,
  // an exact zero at the end, and the same samples in every browser.

  /** 1 before `from`, 0 after `to`, a raised cosine in between. */
  const fadeOut = (t, from, to) => (t <= from ? 1 : t >= to ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * (t - from)) / (to - from)));

  /** `shape(t)` sampled every `resolution` seconds across `duration` (both ends included). */
  function table(duration, resolution, shape) {
    const n = Math.max(2, Math.round(duration / resolution) + 1);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = shape((i / (n - 1)) * duration);
    return out;
  }

  /** Remembers tables by key: a few shapes are reused by hundreds of notes. */
  function tableCache() {
    const tables = new Map();
    return (key, make) => {
      let t = tables.get(key);
      if (!t) tables.set(key, (t = make()));
      return t;
    };
  }

  /** Note envelope: linear attack, decay toward `sustain`, release that lands on zero at `duration`. */
  const noteShape = (duration, attack, decayTau, sustain, release, peak) => (t) => {
    const body = t < attack ? t / attack : sustain + (1 - sustain) * Math.exp(-(t - attack) / decayTau);
    return peak * body * fadeOut(t, duration - release, duration);
  };

  const kickAmp = (t) =>
    Math.min(1, t / 0.0005) * (t < KICK.hold ? 1 : Math.exp(-(t - KICK.hold) / KICK.decayTau)) * fadeOut(t, KICK.length - 0.06, KICK.length);

  /** Frequency of the kick, `t` seconds after the hit (negative: the silent climb before it). */
  const kickPitch = (t) => {
    if (t < 0) return KICK.body + (KICK.punch + KICK.click - KICK.body) * (0.5 - 0.5 * Math.cos((Math.PI * (t + KICK.preRamp)) / KICK.preRamp));
    const sweep = KICK.body * Math.pow(KICK.punch / KICK.body, Math.max(0, 1 - t / KICK.sweep));
    return sweep + KICK.click * Math.exp(-t / KICK.clickTau);
  };

  /** Gain of a ducked bus around a kick at t = DUCK.attack: down fast, back up in a straight line of decibels. */
  const duckShape = (depth) => (t) => {
    const floor = 1 - depth;
    if (t < DUCK.attack) return 1 - depth * (0.5 - 0.5 * Math.cos((Math.PI * t) / DUCK.attack));
    const u = (t - DUCK.attack - DUCK.hold) / DUCK.release;
    return u <= 0 ? floor : u >= 1 ? 1 : Math.pow(floor, Math.pow(1 - u, 1.3));
  };
  const DUCK_LENGTH = DUCK.attack + DUCK.hold + DUCK.release;

  /** Three quick bursts, then the tail: hands that do not land together. */
  const clapAmp = (t) => {
    let level = 0;
    const bursts = [[0, 0.75], [0.0105, 0.85], [0.021, 1]];
    for (const [start, peak] of bursts) if (t >= start) level = Math.max(level, peak * Math.exp(-(t - start) / 0.0035));
    if (t >= 0.0315) level = Math.max(level, 0.95 * Math.exp(-(t - 0.0315) / 0.045));
    return level * fadeOut(t, CLAP.length - 0.05, CLAP.length);
  };
  const snareAmp = (t) => Math.exp(-t / 0.028) * fadeOut(t, 0.07, SNARE.length);
  const snareBodyAmp = (t) => Math.min(1, t / 0.001) * Math.exp(-t / 0.016) * fadeOut(t, 0.04, SNARE.bodyLength);
  const closedHatAmp = (t) => Math.min(1, t / 0.0005) * Math.exp(-t / 0.011) * fadeOut(t, 0.03, HAT.closedLength);
  const openHatAmp = (length) => (t) =>
    Math.min(1, t / 0.0005) * (0.55 + 0.45 * Math.exp(-t / 0.03)) * Math.exp(-t / 0.16) * fadeOut(t, length - 0.02, length);
  const crashAmp = (length) => (t) =>
    Math.min(1, t / 0.002) * (0.7 * Math.exp(-t / CRASH.tau) + 0.3 * Math.exp(-t / (CRASH.tau / 4))) * fadeOut(t, length * 0.7, length);
  const riserAmp = (length, power) => (t) => Math.pow(t / length, power) * fadeOut(t, length - 0.03, length);
  const downliftAmp = (length) => (t) => Math.min(1, t / 0.004) * Math.exp(-t / (length * 0.3)) * fadeOut(t, length * 0.7, length);

  /** Symmetric transfer curve for a WaveShaper: `shape(x)` for x in −1 … 1, with an exact zero in the middle. */
  function transferCurve(points, shape) {
    const curve = new Float32Array(points);
    const mid = (points - 1) / 2;
    for (let i = 0; i < points; i++) curve[i] = shape((i - mid) / mid);
    return curve;
  }

  /** Soft clipper: identity below `knee[0]`, a smooth shoulder, flat at 1 from `knee[1]` on. */
  function softClip(x) {
    const [a, b] = MASTER.clipKnee;
    const s = Math.abs(x);
    let y;
    if (s <= a) y = s;
    else if (s >= b) y = 1;
    else {
      // Cubic Hermite from (a, a) with slope 1 to (b, 1) with slope 0.
      const u = (s - a) / (b - a);
      const h = b - a;
      y = (2 * u * u * u - 3 * u * u + 1) * a + (u * u * u - 2 * u * u + u) * h + (-2 * u * u * u + 3 * u * u);
    }
    return x < 0 ? -y : y;
  }

  /** Engines that can compute a parameter once per block do so: several times cheaper, and inaudible for what we automate. */
  function blockRate(param) {
    try {
      param.automationRate = 'k-rate';
    } catch (e) {
      /* stays sample-accurate: only slower */
    }
  }

  function filterNode(ctx, type, frequency, q) {
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = frequency;
    filter.Q.value = q;
    // All four: one sample-accurate parameter is enough to make the engine recompute the filter every sample.
    blockRate(filter.frequency);
    blockRate(filter.detune);
    blockRate(filter.Q);
    blockRate(filter.gain);
    return filter;
  }

  function gainNode(ctx, value) {
    const node = ctx.createGain();
    node.gain.value = value;
    return node;
  }

  function oscillator(ctx, type, frequency) {
    const osc = ctx.createOscillator();
    if (typeof type === 'string') osc.type = type;
    else osc.setPeriodicWave(type);
    osc.frequency.value = frequency;
    blockRate(osc.frequency);
    return osc;
  }

  function panner(ctx, pan) {
    if (!ctx.createStereoPanner) return gainNode(ctx, 1); // very old engines: the mix is narrower, nothing else changes
    const node = ctx.createStereoPanner();
    node.pan.value = pan;
    return node;
  }

  /** Follows [bar, value] breakpoints on `param`. `timeOf(step)` maps the grid to context time. */
  function followBreakpoints(param, points, timeOf, exponential) {
    param.value = points[0][1];
    for (let i = 0; i < points.length; i++) {
      const t = Math.max(0, timeOf(points[i][0] * STEPS_PER_BAR));
      if (i === 0) param.setValueAtTime(points[i][1], t);
      else if (exponential) param.exponentialRampToValueAtTime(points[i][1], t);
      else param.linearRampToValueAtTime(points[i][1], t);
    }
  }

  /**
   * Builds the graph and schedules the whole score.
   * @param {OfflineAudioContext} ctx
   * @param {object} score  from compose()
   * @param {{solo?: string[], master?: boolean}} opts  development aids, see render()
   */
  function synthesise(ctx, score, opts) {
    const mastered = opts.master !== false;
    const latency = mastered ? Math.floor(MASTER.lookahead * SAMPLE_RATE) / SAMPLE_RATE : 0;
    /** Context time at which to schedule what must be HEARD at `step`. */
    const at = (step) => FIRST_BEAT + step * STEP - latency;
    /** 1 for the voices that play, 0 for those muted by `solo`. */
    const on = (voice) => (!opts.solo || opts.solo.indexOf(voice) >= 0 ? 1 : 0);
    const cached = tableCache();

    /** Plays an envelope table on `param`. Tables on one parameter must not overlap: `lane` remembers where the last one ended. */
    const play = (param, lane, curve, time, duration) => {
      if (time < lane.end - 1e-9) throw new Error('demo-track: overlapping envelopes on ' + lane.name + ' at ' + time.toFixed(3) + ' s');
      param.setValueCurveAtTime(curve, time, duration);
      lane.end = time + duration;
    };
    const lane = (name) => ({ name, end: 0 });

    /** Calls noteOn(note, time, gate) for each note of a monophonic line, shortening notes that would run into the next one. */
    const playLine = (notes, noteOn) => {
      for (let i = 0; i < notes.length; i++) {
        const t = at(notes[i].step);
        const next = i + 1 < notes.length ? at(notes[i + 1].step) : Infinity;
        noteOn(notes[i], t, Math.min(notes[i].len * STEP, next - t - NOTE_GAP));
      }
    };

    // ── Master bus: high-pass → compressor → soft clipper → level ──
    const mix = filterNode(ctx, 'highpass', MASTER.highpass, -3); // every voice sums here. Q is in dB for this type: −3 dB is Butterworth
    const output = gainNode(ctx, 1);
    if (mastered) {
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = MASTER.threshold;
      compressor.knee.value = MASTER.knee;
      compressor.ratio.value = MASTER.ratio;
      compressor.attack.value = MASTER.attack;
      compressor.release.value = MASTER.release;
      const clipper = ctx.createWaveShaper();
      clipper.curve = transferCurve(4097, (x) => MASTER.ceiling * softClip(x * MASTER.clipDrive));
      mix.connect(compressor);
      compressor.connect(clipper);
      clipper.connect(output);
      // The trims act on sound that already went through the compressor: real time, not at().
      output.gain.value = dbToGain(TRIM[0][1]);
      for (let i = 0; i < TRIM.length; i++) {
        const t = FIRST_BEAT + TRIM[i][0] * BAR;
        if (i === 0) output.gain.setValueAtTime(dbToGain(TRIM[i][1]), t);
        else output.gain.linearRampToValueAtTime(dbToGain(TRIM[i][1]), t);
      }
    } else {
      mix.connect(output);
    }
    // A short fade so that the buffer ends on silence whatever still rings.
    const end = frameCount(score) / SAMPLE_RATE;
    const lastTrim = mastered ? dbToGain(TRIM[TRIM.length - 1][1]) : 1;
    output.gain.setValueAtTime(lastTrim, end - 0.4);
    output.gain.linearRampToValueAtTime(0, end - 0.05);
    output.connect(ctx.destination);

    // ── Sidechain: the music and the bass duck under every kick ──
    const music = gainNode(ctx, 1); // chords, pad, lead, arpeggio and their echoes
    const bassDuck = gainNode(ctx, 1);
    music.connect(mix);
    bassDuck.connect(mix);
    {
      const musicCurve = table(DUCK_LENGTH, 0.001, duckShape(DUCK.musicDepth));
      const bassCurve = table(DUCK_LENGTH, 0.001, duckShape(DUCK.bassDepth));
      const musicLane = lane('music duck');
      const bassLane = lane('bass duck');
      for (const k of score.kicks) {
        // The dip starts a few milliseconds early so that the kick's attack finds the room already made.
        play(music.gain, musicLane, musicCurve, at(k.step) - DUCK.attack, DUCK_LENGTH);
        play(bassDuck.gain, bassLane, bassCurve, at(k.step) - DUCK.attack, DUCK_LENGTH);
      }
    }

    // ── Noise: one stereo source shared by every noisy voice ──
    const noise = ctx.createBufferSource();
    {
      const length = 1 << 18; // 5.9 s: long enough for the loop not to be heard as a pattern
      const buffer = ctx.createBuffer(2, length, SAMPLE_RATE);
      const left = buffer.getChannelData(0);
      const right = buffer.getChannelData(1);
      const random = LS.math.rng(NOISE_SEED);
      // Correlation 0.4 between the channels: wide, and still solid in mono.
      const mid = Math.sqrt(0.7);
      const side = Math.sqrt(0.3);
      for (let i = 0; i < length; i++) {
        const m = random() * 2 - 1;
        const s = random() * 2 - 1;
        left[i] = mid * m + side * s;
        right[i] = mid * m - side * s;
      }
      noise.buffer = buffer;
      noise.loop = true;
      noise.start(0);
    }

    // ── Kick: a sine whose pitch falls, through a saturator ──
    if (score.kicks.length) {
      const osc = ctx.createOscillator(); // sample-accurate pitch: the sweep is the sound
      const vca = gainNode(ctx, 0);
      const drive = ctx.createWaveShaper();
      drive.curve = transferCurve(1025, (x) => (LEVEL.kick * on('kick') * Math.tanh(KICK.drive * x)) / Math.tanh(KICK.drive));
      osc.connect(vca);
      vca.connect(drive);
      drive.connect(mix);

      const amp = table(KICK.length, 0.00025, kickAmp);
      const pitchDuration = KICK.preRamp + KICK.pitchLength;
      const pitch = table(pitchDuration, 0.00025, (t) => kickPitch(t - KICK.preRamp));

      // The oscillator runs freely, so each kick would start at whatever phase the sine has reached
      // and no two would sound alike. Nothing is heard between two kicks: the frequency held there
      // is chosen so that the sine has turned a whole number of cycles from one hit to the next,
      // and every kick starts at phase zero. Cycles turned = integral of the frequency.
      const dt = pitchDuration / (pitch.length - 1);
      let cyclesBefore = 0; // during the silent climb before the hit
      let cyclesAfter = 0; // from the hit to the end of the pitch table
      for (let i = 0; i + 1 < pitch.length; i++) {
        const cycles = ((pitch[i] + pitch[i + 1]) / 2) * dt;
        if ((i + 0.5) * dt < KICK.preRamp) cyclesBefore += cycles;
        else cyclesAfter += cycles;
      }
      const settle = 0.001; // the table's last value is held this long before the idle frequency takes over
      /** Idle frequency near the kick's body that turns `cyclesElsewhere` + itself × `seconds` into a whole number. */
      const idleFrequency = (cyclesElsewhere, seconds) => {
        if (seconds < 0.02) throw new Error('demo-track: kicks too close together to keep their phase');
        const whole = Math.round(cyclesElsewhere + KICK.body * seconds);
        return (whole - cyclesElsewhere) / seconds;
      };

      const first = at(score.kicks[0].step) - KICK.preRamp;
      const startTime = Math.max(0, first - 0.25);
      osc.frequency.value = idleFrequency(cyclesBefore, first - startTime);
      const ampLane = lane('kick');
      const pitchLane = lane('kick pitch');
      for (let i = 0; i < score.kicks.length; i++) {
        const hit = at(score.kicks[i].step);
        play(osc.frequency, pitchLane, pitch, hit - KICK.preRamp, pitchDuration);
        play(vca.gain, ampLane, amp, hit, KICK.length);
        if (i + 1 < score.kicks.length) {
          const idleFrom = hit + KICK.pitchLength + settle;
          const idleFor = at(score.kicks[i + 1].step) - KICK.preRamp - idleFrom;
          osc.frequency.setValueAtTime(idleFrequency(cyclesAfter + KICK.body * settle + cyclesBefore, idleFor), idleFrom);
        }
      }
      osc.start(startTime);
      osc.stop(at(score.kicks[score.kicks.length - 1].step) + KICK.pitchLength + 0.05);
    }

    // ── Clap and snare: the same band of noise, shaped differently ──
    {
      const band = filterNode(ctx, 'bandpass', CLAP.frequency, CLAP.q);
      const vca = gainNode(ctx, 0);
      noise.connect(band);
      band.connect(vca);
      vca.connect(mix);
      // The body of the snare: a short triangle thump under the noise.
      const body = oscillator(ctx, 'triangle', SNARE.bodyFrom);
      const bodyVca = gainNode(ctx, 0);
      body.connect(bodyVca);
      bodyVca.connect(mix);
      body.start(0);

      const hits = score.claps.map((c) => ({ step: c.step, vel: c.vel, clap: true })).concat(score.snares);
      hits.sort((a, b) => a.step - b.step);
      const noiseLane = lane('clap / snare');
      const bodyLane = lane('snare body');
      for (const hit of hits) {
        const t = at(hit.step);
        if (hit.clap) {
          band.frequency.setValueAtTime(CLAP.frequency, t - PITCH_LEAD);
          const level = LEVEL.clap * hit.vel * on('clap');
          play(vca.gain, noiseLane, cached('clap' + level, () => table(CLAP.length, 0.00025, (x) => level * clapAmp(x))), t, CLAP.length);
        } else {
          // `tone` raises the pitch of both halves: the roll of a build climbs as it speeds up.
          band.frequency.setValueAtTime(SNARE.frequencyFrom + (SNARE.frequencyTo - SNARE.frequencyFrom) * hit.tone, t - PITCH_LEAD);
          body.frequency.setValueAtTime(SNARE.bodyFrom + (SNARE.bodyTo - SNARE.bodyFrom) * hit.tone, t - PITCH_LEAD);
          const level = LEVEL.snare * hit.vel * on('snare');
          const bodyLevel = LEVEL.snareBody * hit.vel * on('snare');
          play(vca.gain, noiseLane, cached('snare' + level, () => table(SNARE.length, 0.00025, (x) => level * snareAmp(x))), t, SNARE.length);
          play(bodyVca.gain, bodyLane, cached('body' + bodyLevel, () => table(SNARE.bodyLength, 0.00025, (x) => bodyLevel * snareBodyAmp(x))), t, SNARE.bodyLength);
        }
      }
    }

    // ── Hats: high-passed noise. Closed and open share the voice, so a closed hat chokes an open one ──
    {
      const high = filterNode(ctx, 'highpass', HAT.frequency, 2);
      const vca = gainNode(ctx, 0);
      noise.connect(high);
      high.connect(vca);
      vca.connect(mix);
      const openLength = HAT.openSteps * STEP;
      const hatLane = lane('hats');
      for (const hat of score.hats) {
        const level = LEVEL.hat * hat.vel * on('hats');
        if (hat.open) {
          play(vca.gain, hatLane, cached('open' + level, () => table(openLength, 0.00025, (x) => level * openHatAmp(openLength)(x))), at(hat.step), openLength);
        } else {
          play(vca.gain, hatLane, cached('closed' + level, () => table(HAT.closedLength, 0.00025, (x) => level * closedHatAmp(x))), at(hat.step), HAT.closedLength);
        }
      }
    }

    // ── Sweeps: crashes, risers and downlifters are one band of noise that moves ──
    {
      const band = filterNode(ctx, 'bandpass', CRASH.frequency, CRASH.q);
      const vca = gainNode(ctx, 0);
      noise.connect(band);
      band.connect(vca);
      vca.connect(mix);
      const sweepLane = lane('sweeps');
      for (let i = 0; i < score.sweeps.length; i++) {
        const sweep = score.sweeps[i];
        const t = at(sweep.step);
        const next = i + 1 < score.sweeps.length ? at(score.sweeps[i + 1].step) : frameCount(score) / SAMPLE_RATE;
        const room = next - t - 2 * PITCH_LEAD; // the filter is retuned between two gestures
        if (sweep.kind === 'crash') {
          const length = Math.min(CRASH.maxLength, room);
          const level = LEVEL.crash * sweep.level * on('sweep');
          band.Q.setValueAtTime(CRASH.q, t - PITCH_LEAD);
          band.frequency.setValueAtTime(CRASH.frequency, t - PITCH_LEAD);
          play(vca.gain, sweepLane, cached('crash' + level + '/' + length, () => table(length, 0.001, (x) => level * crashAmp(length)(x))), t, length);
        } else {
          const length = Math.min(sweep.steps * STEP, room);
          const level = (sweep.kind === 'riser' ? LEVEL.riser : LEVEL.crash) * sweep.level * on('sweep');
          const shape = sweep.kind === 'riser' ? riserAmp(length, 2.4) : downliftAmp(length);
          band.Q.setValueAtTime(sweep.kind === 'riser' ? RISER.q : CRASH.q, t - PITCH_LEAD);
          band.frequency.setValueAtTime(sweep.from, t - PITCH_LEAD);
          band.frequency.exponentialRampToValueAtTime(sweep.to, t + length);
          play(vca.gain, sweepLane, table(length, 0.002, (x) => level * shape(x)), t, length);
        }
      }
    }

    // ── Chords: four voices of two detuned saws, heard twice — as filtered stabs and as a darker pad ──
    {
      const leftSide = panner(ctx, -0.6);
      const rightSide = panner(ctx, 0.6);
      // 24 dB per octave: two low-passes in series, only the first one resonant.
      const lowpassA = filterNode(ctx, 'lowpass', STAB_CUTOFF[0][1], STAB_RESONANCE);
      const lowpassB = filterNode(ctx, 'lowpass', STAB_CUTOFF[0][1], -3);
      const stabVca = gainNode(ctx, 0);
      const padFilter = filterNode(ctx, 'lowpass', PAD_CUTOFF[0][1], 0);
      const padVca = gainNode(ctx, 0);
      for (const side of [leftSide, rightSide]) {
        side.connect(lowpassA);
        side.connect(padFilter);
      }
      lowpassA.connect(lowpassB);
      lowpassB.connect(stabVca);
      stabVca.connect(music);
      padFilter.connect(padVca);
      padVca.connect(music);

      const firstChord = CHORDS[score.chords[0].chord].notes;
      const saws = [];
      for (let voice = 0; voice < 4; voice++) {
        for (let side = 0; side < 2; side++) {
          const osc = oscillator(ctx, 'sawtooth', midiToHz(firstChord[voice]));
          osc.detune.value = CHORD_DETUNE[voice][side];
          osc.connect(side === 0 ? leftSide : rightSide);
          osc.start(saws.length * 0.0007); // staggered so that the eight saws never line up
          saws.push({ osc, voice });
        }
      }
      // Chord changes fall in the gap that precedes a stab; the pad simply steps to the new chord.
      for (const change of score.chords) {
        const notes = CHORDS[change.chord].notes;
        const t = Math.max(0, at(change.step) - PITCH_LEAD);
        for (const saw of saws) saw.osc.frequency.setValueAtTime(midiToHz(notes[saw.voice]), t);
      }

      followBreakpoints(lowpassA.frequency, STAB_CUTOFF, at, true);
      followBreakpoints(lowpassB.frequency, STAB_CUTOFF, at, true);
      followBreakpoints(padFilter.frequency, PAD_CUTOFF, at, true);
      followBreakpoints(padVca.gain, PAD_LEVEL.map(([bar, level]) => [bar, level * LEVEL.pad * on('pad')]), at, false);

      const stabLane = lane('stabs');
      for (const stab of score.stabs) {
        const t = at(stab.step);
        const duration = stab.len * STEP;
        const peak = LEVEL.stab * stab.vel * on('stabs');
        play(stabVca.gain, stabLane, cached('stab' + peak + '/' + stab.len, () => table(duration, 0.0005, noteShape(duration, 0.004, 0.14, 0.55, 0.03, peak))), t, duration);
        if (stab.pluck > 0) {
          // Each hit opens the filter a little and lets it fall back: the "wah" of a stab.
          for (const filter of [lowpassA, lowpassB]) {
            filter.detune.setValueAtTime(stab.pluck, t);
            filter.detune.setTargetAtTime(0, t, 0.07);
          }
        }
      }
    }

    // ── Bass: a low-passed saw, mono ──
    {
      const osc = oscillator(ctx, 'sawtooth', midiToHz(CHORDS.Am9.root));
      const lowpass = filterNode(ctx, 'lowpass', BASS.cutoff, BASS.resonance);
      const vca = gainNode(ctx, 0);
      osc.connect(lowpass);
      lowpass.connect(vca);
      vca.connect(bassDuck);
      osc.start(0);
      const bassLane = lane('bass');
      playLine(score.bass, (note, t, gate) => {
        osc.frequency.setValueAtTime(midiToHz(note.note), t - PITCH_LEAD);
        lowpass.detune.setValueAtTime(BASS.pluckCents * note.vel, t);
        lowpass.detune.setTargetAtTime(0, t, BASS.pluckTau);
        const peak = LEVEL.bass * note.vel * on('bass');
        const key = 'bass' + peak + '/' + Math.round(gate * 1e5);
        play(vca.gain, bassLane, cached(key, () => table(gate, 0.0005, noteShape(gate, 0.003, 0.09, 0.7, 0.012, peak))), t, gate);
      });
    }

    // ── Echo: a dotted-eighth ping-pong for the lead and the arpeggio ──
    const echoSend = gainNode(ctx, DELAY.send);
    {
      const first = ctx.createDelay(1);
      const second = ctx.createDelay(1);
      first.delayTime.value = DELAY.steps * STEP;
      second.delayTime.value = DELAY.steps * STEP;
      const damping = filterNode(ctx, 'lowpass', DELAY.damping, -3);
      const feedback = gainNode(ctx, DELAY.feedback);
      const firstSide = panner(ctx, -DELAY.pan);
      const secondSide = panner(ctx, DELAY.pan);
      echoSend.connect(first);
      first.connect(second);
      second.connect(damping);
      damping.connect(feedback);
      feedback.connect(first);
      first.connect(firstSide);
      second.connect(secondSide);
      firstSide.connect(music);
      secondSide.connect(music);
    }

    // ── Lead: two detuned saws through a low-pass. In the builds it plays the rising tone ──
    if (score.lead.length) {
      const oscA = oscillator(ctx, 'sawtooth', 440);
      const oscB = oscillator(ctx, 'sawtooth', 440);
      oscA.detune.value = -LEAD.detuneCents;
      oscB.detune.value = LEAD.detuneCents;
      const lowpass = filterNode(ctx, 'lowpass', LEAD.cutoff, LEAD.resonance);
      const vca = gainNode(ctx, 0);
      oscA.connect(lowpass);
      oscB.connect(lowpass);
      lowpass.connect(vca);
      vca.connect(music);
      vca.connect(echoSend);
      const startTime = Math.max(0, at(score.lead[0].step) - 0.1);
      oscA.start(startTime);
      oscB.start(startTime + 0.0011);
      const leadLane = lane('lead');
      playLine(score.lead, (note, t, gate) => {
        const hz = midiToHz(note.note);
        oscA.frequency.setValueAtTime(hz, t - PITCH_LEAD);
        oscB.frequency.setValueAtTime(note.octave ? hz * 2 : hz, t - PITCH_LEAD);
        if (note.glideTo !== undefined) {
          // The riser: one long note that climbs and swells.
          oscA.frequency.exponentialRampToValueAtTime(midiToHz(note.glideTo), t + gate);
          oscB.frequency.exponentialRampToValueAtTime(midiToHz(note.glideTo), t + gate);
          const peak = LEVEL.riserTone * note.vel * on('lead');
          play(vca.gain, leadLane, table(gate, 0.002, (x) => peak * riserAmp(gate, 1.8)(x)), t, gate);
          return;
        }
        lowpass.detune.setValueAtTime(note.soft ? 0 : LEAD.pluckCents, t);
        lowpass.detune.setTargetAtTime(note.soft ? -1200 : 0, t, LEAD.pluckTau);
        const peak = LEVEL.lead * note.vel * on('lead');
        const attack = note.soft ? 0.03 : 0.004;
        const key = 'lead' + peak + '/' + Math.round(gate * 1e5) + '/' + attack;
        play(vca.gain, leadLane, cached(key, () => table(gate, 0.0005, noteShape(gate, attack, 0.12, 0.6, 0.03, peak))), t, gate);
      });
    }

    // ── Arpeggio: a plucked pulse wave whose brightness is fixed by its partials (no filter needed) ──
    if (score.arp.length) {
      const partials = 20;
      const real = new Float32Array(partials + 1);
      const imag = new Float32Array(partials + 1);
      for (let n = 1; n <= partials; n++) imag[n] = Math.sin(Math.PI * n * 0.32) / n / (1 + (n / 10) * (n / 10));
      const osc = oscillator(ctx, ctx.createPeriodicWave(real, imag), 440);
      const vca = gainNode(ctx, 0);
      osc.connect(vca);
      vca.connect(music);
      vca.connect(echoSend);
      osc.start(Math.max(0, at(score.arp[0].step) - 0.1));
      const arpLane = lane('arp');
      playLine(score.arp, (note, t, gate) => {
        osc.frequency.setValueAtTime(midiToHz(note.note), t - PITCH_LEAD);
        const peak = LEVEL.arp * note.vel * on('arp');
        const key = 'arp' + peak + '/' + Math.round(gate * 1e5);
        play(vca.gain, arpLane, cached(key, () => table(gate, 0.0005, noteShape(gate, 0.002, 0.04, 0.25, 0.01, peak))), t, gate);
      });
    }
  }

  // ── Rendering ────────────────────────────────────────────────────────────────────────────────

  /**
   * OfflineAudioContext reports no progress. Where the engine can pause an offline render
   * (Chromium, WebKit), we pause it at regular checkpoints, report, and resume.
   * @returns {boolean} false where that is not possible (Firefox): the caller then only gets 0 and 1.
   */
  function reportProgress(ctx, duration, onProgress) {
    if (typeof ctx.suspend !== 'function' || typeof ctx.resume !== 'function') return false;
    const checkpoints = 32;
    for (let i = 1; i < checkpoints; i++) {
      const fraction = i / checkpoints;
      let paused;
      try {
        paused = ctx.suspend(fraction * duration);
      } catch (e) {
        return i > 1;
      }
      if (!paused || typeof paused.then !== 'function') return i > 1;
      paused.then(
        () => {
          try {
            onProgress(fraction);
          } finally {
            ctx.resume(); // whatever the callback did, the render must go on
          }
        },
        () => {
          /* a checkpoint that could not be set: one progress step less */
        }
      );
    }
    return true;
  }

  /** startRendering() as a promise, including on engines that only fire `oncomplete`. */
  function startRendering(ctx) {
    return new Promise((resolve, reject) => {
      ctx.oncomplete = (event) => resolve(event.renderedBuffer);
      let pending;
      try {
        pending = ctx.startRendering();
      } catch (e) {
        reject(e);
        return;
      }
      if (pending && typeof pending.then === 'function') pending.then(resolve, reject);
    });
  }

  /**
   * Synthesises the demo.
   * @param {object} [options]
   * @param {(fraction: number) => void} [options.onProgress]  called with 0, then rising values, then 1.
   * @param {string[]} [options.solo]   development aid: render only these voices
   *        ('kick', 'clap', 'snare', 'hats', 'sweep', 'stabs', 'pad', 'bass', 'lead', 'arp').
   * @param {boolean} [options.master]  development aid: false bypasses compressor, clipper and trims.
   * @returns {Promise<{buffer: AudioBuffer, title: string, truth: object}>}
   */
  function render(options) {
    const opts = options || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const Offline = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if (!Offline) {
      return Promise.reject(new Error('Ce navigateur ne sait pas synthétiser la démo (OfflineAudioContext est absent).'));
    }
    let ctx;
    let truth;
    try {
      const score = compose();
      truth = describe(score);
      ctx = new Offline(2, frameCount(score), SAMPLE_RATE);
      synthesise(ctx, score, opts);
      if (onProgress) {
        onProgress(0);
        reportProgress(ctx, truth.duration, onProgress);
      }
    } catch (e) {
      return Promise.reject(e);
    }
    return startRendering(ctx).then((buffer) => {
      if (onProgress) onProgress(1);
      return { buffer, title: TITLE, truth };
    });
  }

  LS.demo = {
    TITLE,
    render,
    truth: () => describe(compose()),
  };

  if (typeof module === 'object' && module.exports) module.exports = LS.demo;
})(typeof globalThis !== 'undefined' ? globalThis : this);
