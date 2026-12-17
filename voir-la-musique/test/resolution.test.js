'use strict';
/*
 * The page trades pixels for frame rate when the GPU struggles (adaptResolution in src/app.js).
 * That logic is replayed here against models of machines: the block is cut out of app.js and run
 * with a fake page around it, so that what is tested is the code that ships.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');
const FROM = '  const MIN_SCALE';
const TO = '  // ── Looking around';

/** A page whose resolution logic is the real one, and whose clock is ours. */
function makePage() {
  const a = SOURCE.indexOf(FROM);
  const b = SOURCE.indexOf(TO);
  assert.ok(a > 0 && b > a, 'the resolution block of src/app.js is where this test expects it');
  const page = {
    TEST_MODE: false,
    mode: 'track',
    clock: 0, // seconds; what performance.now() and the frame loop both read
    document: { hidden: false },
    settings: { quality: 'auto' },
    renderer: { resize() {}, setQuality() {} },
    venue: { canvas: { clientWidth: 1280, clientHeight: 720 }, camera: () => ({ fovY: 58 }), wideFov: 62, maxFov: 96 },
    window: { devicePixelRatio: 1, innerWidth: 1280, innerHeight: 720, matchMedia: () => ({ matches: false }) },
    screen: { width: 1280, height: 720 },
    look: { fitFov: 58 },
    clamp: (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x),
  };
  page.performance = { now: () => page.clock * 1000 };
  // `with` lets the block read the fields of `page` as the variables it closes over in app.js.
  const api = new Function('page', 'with (page) {' + SOURCE.slice(a, b) + '\n return { size, adaptResolution, applyQuality }; }')(page);
  page.size = api.size;
  page.adapt = api.adaptResolution;
  page.applyQuality = api.applyQuality; // what a change of room and the quality setting call
  api.applyQuality();
  return page;
}

/**
 * Runs `seconds` of frames. `frameTime(t, size)` is the time the machine needs for a frame, in
 * seconds, at time t since the start of this run and at the current scale and quality.
 */
function run(page, seconds, frameTime) {
  const start = page.clock;
  const out = { frames: 0, changes: 0, belowFull: 0, minScale: page.size.scale };
  let last = page.size.scale + '/' + page.size.quality;
  while (page.clock - start < seconds) {
    const real = frameTime(page.clock - start, page.size);
    page.clock += real;
    out.frames++;
    page.adapt(Math.min(0.1, real), page.clock);
    if (page.size.scale < 0.999) out.belowFull += real;
    out.minScale = Math.min(out.minScale, page.size.scale);
    const now = page.size.scale + '/' + page.size.quality;
    if (now !== last) out.changes++;
    last = now;
  }
  out.fps = out.frames / (page.clock - start);
  return out;
}

/** A display at `hz` shows a frame that took `ms` at the next refresh. */
const vsync = (ms, hz) => (Math.ceil(ms / (1000 / hz) - 1e-9) * (1000 / hz)) / 1000;
const FAST = () => 1 / 60;

test('a machine that holds 60 frames a second keeps the full picture', () => {
  const page = makePage();
  const r = run(page, 600, FAST);
  assert.equal(page.size.scale, 1);
  assert.equal(page.size.quality, 1);
  assert.equal(r.changes, 0);
});

test('the analysis of a track is not read as a slow GPU', () => {
  const page = makePage();
  run(page, 5, FAST);
  page.mode = 'loading'; // the analyser shares the thread: 25 frames a second for a long file
  const loading = run(page, 12, () => 0.04);
  page.mode = 'track';
  const after = run(page, 60, FAST);
  assert.equal(loading.changes + after.changes, 0, 'no change of size during or after loading');
  assert.equal(page.size.scale, 1);
  assert.equal(page.size.ceiling, 1);
  assert.equal(page.size.quality, 1);
});

test('a change of room or of quality gets time to compile before frames are judged', () => {
  const page = makePage();
  run(page, 30, FAST);
  page.applyQuality();
  const r = run(page, 1.5, () => 0.1); // shaders compiling: ten frames a second for a moment
  const after = run(page, 60, FAST);
  assert.equal(r.changes + after.changes, 0);
  assert.equal(page.size.scale, 1);
  assert.equal(page.size.ceiling, 1);
});

test('a frame rate capped by the system gets its picture back', () => {
  for (const cap of [30, 45]) {
    const page = makePage();
    run(page, 3, FAST);
    const capped = run(page, 120, () => 1 / cap);
    assert.equal(page.size.scale, 1, `${cap} fps cap: full size again`);
    assert.equal(page.size.quality, 1, `${cap} fps cap: quality restored`);
    assert.ok(capped.belowFull < 15, `${cap} fps cap: below full size for ${capped.belowFull.toFixed(1)} s only`);
    const free = run(page, 60, FAST);
    assert.equal(free.changes, 0, 'and nothing moves once the cap is lifted');
    assert.equal(page.size.scale, 1);
  }
});

test('a GPU that is really too slow settles on a smaller picture and stays near 60 frames a second', () => {
  // Frame time grows with the number of pixels: 22 ms, 32 ms and 48 ms at full size.
  for (const [fixed, perPixel] of [[2, 20], [2, 30], [4, 44]]) {
    const page = makePage();
    run(page, 3, FAST);
    const r = run(page, 900, (t, s) => vsync(fixed + perPixel * s.scale * s.scale, 60));
    const needed = vsync(fixed + perPixel * page.size.scale * page.size.scale, 60);
    assert.ok(Math.abs(needed - 1 / 60) < 1e-9, `${fixed}+${perPixel}s²: the size it settles on holds 60 fps (scale ${page.size.scale.toFixed(3)})`);
    assert.ok(page.size.scale > 0.45 && page.size.scale < 1, `scale ${page.size.scale.toFixed(3)}`);
    assert.ok(r.fps > 59, `${fixed}+${perPixel}s²: ${r.fps.toFixed(2)} frames a second over a quarter of an hour`);
    // Trying a larger picture again must become rare: no endless back and forth.
    assert.ok(r.changes <= 26, `${fixed}+${perPixel}s²: ${r.changes} changes of size in a quarter of an hour`);
    const late = run(page, 600, (t, s) => vsync(fixed + perPixel * s.scale * s.scale, 60));
    assert.ok(late.changes <= 4, `and it calms down: ${late.changes} changes in the next ten minutes`);
  }
});

test('a machine too slow for anything ends at the floor and stays there', () => {
  const page = makePage();
  const r = run(page, 300, (t, s) => vsync(30 + 220 * s.scale * s.scale, 60));
  assert.equal(page.size.quality, 0);
  assert.ok(page.size.scale <= 0.41);
  assert.ok(r.changes <= 8, `${r.changes} changes`);
});

test('a passing hitch does not cost the picture for good', () => {
  const page = makePage();
  run(page, 10, FAST);
  const hitch = run(page, 2, () => 0.1); // two seconds at ten frames a second: another program, a compile
  assert.ok(page.size.scale < 1, 'the hitch is answered, as a slow GPU would be');
  const after = run(page, 150, FAST);
  assert.equal(page.size.scale, 1, 'and the full picture is back within a couple of minutes');
  assert.equal(page.size.ceiling, 1);
  assert.ok(hitch.changes + after.changes <= 8);
});

test('a hidden tab is not measured', () => {
  const page = makePage();
  run(page, 5, FAST);
  page.document.hidden = true;
  const r = run(page, 30, () => 1); // a background tab draws once a second
  page.document.hidden = false;
  assert.equal(r.changes, 0);
  assert.equal(page.size.scale, 1);
});
