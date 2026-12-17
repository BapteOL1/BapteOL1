/*
 * The page shell, in headless Chromium: defects a review found in the transport, the keyboard, the
 * touch behaviour and the accessibility of the chrome, each pinned here so it cannot come back.
 * Skipped when Playwright is not installed. VLM_PAGE overrides the page URL.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

let lib = null;
try {
  lib = require('./lib/browser.js');
} catch (e) {
  /* Playwright is not installed: every test below is skipped */
}
const skip = lib ? false : 'Playwright is not installed';
const { writeClickTrack } = require('./lib/click-track.js');
const PAGE = process.env.VLM_PAGE || (lib && lib.fileUrl('index.html'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const withQuery = (query) => PAGE + (PAGE.includes('?') ? '&' : '?') + query;

/** Count the audio sources the page creates: every (re)start of the music makes one. */
function countSources(page) {
  return page.addInitScript(() => {
    window.__sources = 0;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const create = AC.prototype.createBufferSource;
    AC.prototype.createBufferSource = function () {
      window.__sources++;
      return create.call(this);
    };
  });
}

const state = (page) =>
  page.evaluate(() => ({
    mode: window.__ls.mode,
    playing: window.__ls.playing,
    time: window.__ls.currentTime(),
    duration: window.__ls.track ? window.__ls.track.duration : 0,
    sources: window.__sources,
  }));

async function loadTrack(page, file) {
  await page.setInputFiles('#file-input', file);
  await page.waitForFunction(() => window.__ls.mode === 'track' && window.__ls.playing, null, { timeout: 60000 });
}

test('the page shell', { skip, timeout: 600000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vlm-shell-'));
  const wav = path.join(tmp, 'Clic 124.wav');
  const broken = path.join(tmp, 'casse.mp3');
  writeClickTrack(wav, 24, 124);
  fs.writeFileSync(broken, Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 37 + 11) % 256)));

  const browser = await lib.launch();
  t.after(async () => {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const errors = lib.collectErrors(page);
  await countSources(page);
  await page.goto(PAGE);
  await page.waitForFunction(() => window.__ls && window.__ls.mode === 'idle');
  await loadTrack(page, wav);

  await t.test('seeking to the end while playing ends the track instead of starting it over', async () => {
    await page.evaluate(() => window.__ls.seek(window.__ls.track.duration));
    await sleep(300);
    let s = await state(page);
    assert.equal(s.playing, false, 'stopped');
    assert.ok(s.time > s.duration - 0.1, `at the end, not back at the start (${s.time.toFixed(2)} of ${s.duration.toFixed(2)})`);

    await page.evaluate(() => window.__ls.play()); // play after the end starts over
    await page.evaluate(() => window.__ls.seek(window.__ls.track.duration - 3));
    await page.mouse.move(300, 200);
    await page.keyboard.press('ArrowRight'); // five seconds forward, past the end
    await sleep(300);
    s = await state(page);
    assert.equal(s.playing, false, 'the arrow key near the end stops too');
    assert.ok(s.time > s.duration - 0.1);
  });

  await t.test('one click on the timeline restarts the audio once', async () => {
    await page.evaluate(() => window.__ls.seek(2));
    await page.evaluate(() => window.__ls.play());
    await sleep(400);
    const before = (await state(page)).sources;
    const box = await page.locator('#timeline').boundingBox();
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
    const pressedAt = Date.now();
    await page.mouse.down();
    await sleep(120);
    await page.mouse.move(box.x + box.width * 0.4 + 0.6, box.y + box.height / 2); // a finger never holds still
    await page.mouse.up();
    await sleep(200);
    const s = await state(page);
    // The audio clock runs in real time while a software renderer may take a second per frame:
    // the position is the one clicked plus, at most, the time this took.
    const waited = (Date.now() - pressedAt) / 1000;
    const clicked = 0.4 * s.duration;
    const slack = 0.05 * s.duration;
    assert.equal(s.sources - before, 1, 'one new audio source for one click');
    assert.equal(s.playing, true);
    assert.ok(s.time > clicked - slack && s.time < clicked + slack + waited, `and it plays from there (at ${s.time.toFixed(2)} s, clicked at ${clicked.toFixed(2)} s, ${waited.toFixed(2)} s ago)`);
  });

  await t.test('a scrub that runs past the end and comes back resumes playback', async () => {
    const box = await page.locator('#timeline').boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.5, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 30, y, { steps: 4 });
    await sleep(150);
    assert.equal((await state(page)).playing, false, 'past the end: stopped, not restarted from 0');
    await page.mouse.move(box.x + box.width * 0.3, y, { steps: 4 });
    await sleep(150);
    const releasedAt = Date.now();
    await page.mouse.up();
    await sleep(300);
    const s = await state(page);
    const waited = (Date.now() - releasedAt) / 1000; // see the click test: slow frames, real-time audio
    const released = 0.3 * s.duration;
    const slack = 0.06 * s.duration;
    assert.equal(s.playing, true, 'released inside the track: plays again');
    assert.ok(s.time > released - slack && s.time < released + slack + waited, `from the release point (at ${s.time.toFixed(2)} s, released at ${released.toFixed(2)} s, ${waited.toFixed(2)} s ago)`);
  });

  await t.test('keyboard: system shortcuts are left alone, a held key toggles once', async () => {
    await page.mouse.move(300, 200);
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    const t0 = (await state(page)).time;
    await page.keyboard.press('Control+k');
    await page.keyboard.press('Alt+ArrowRight');
    await sleep(150);
    let s = await state(page);
    assert.equal(s.playing, true, 'Ctrl+K does not pause');
    assert.ok(s.time - t0 < 2, 'Alt+→ does not seek');
    await page.keyboard.down('Space');
    await page.keyboard.down('Space'); // auto-repeat
    await page.keyboard.down('Space');
    await page.keyboard.up('Space');
    await sleep(150);
    s = await state(page);
    assert.equal(s.playing, false, 'a held Space pauses once and stays paused');
    await page.keyboard.press('k');
    await sleep(150);
    assert.equal((await state(page)).playing, true, 'K plays again');
  });

  await t.test('Space still pauses after a button was pressed with the mouse', async () => {
    await page.click('#btn-settings');
    await page.click('#btn-settings');
    assert.equal(await page.isVisible('#settings'), false);
    await page.keyboard.press('Space');
    await sleep(150);
    assert.equal((await state(page)).playing, false, 'paused');
    assert.equal(await page.isVisible('#settings'), false, 'and the button was not pressed again');
    await page.keyboard.press('Space');
    await sleep(150);
    assert.equal((await state(page)).playing, true);
  });

  await t.test('pause keeps the audio position when the light is delayed', async () => {
    const r = await page.evaluate(async () => {
      const ls = window.__ls;
      ls.settings.syncMs = 400;
      ls.seek(4);
      await new Promise((resolve) => setTimeout(resolve, 1300));
      const light = ls.currentTime();
      ls.pause();
      const audio = ls.currentTime();
      ls.settings.syncMs = 0;
      ls.play();
      return { light, audio };
    });
    // The light clock runs 0.4 s (plus the output latency) behind the sound: resuming from it would replay that much.
    assert.ok(r.audio - r.light > 0.3 && r.audio - r.light < 0.7, `paused at the audio position (${r.light.toFixed(3)} → ${r.audio.toFixed(3)})`);
  });

  await t.test('stroboscope and reduced motion exclude each other, both ways', async () => {
    await page.click('#btn-settings');
    await page.click('label[for="set-motion"]');
    let s = await page.evaluate(() => ({ ...window.__ls.settings }));
    assert.deepEqual([s.reducedMotion, s.strobe], [true, false]);
    assert.equal(await page.isEnabled('#set-strobe'), true, 'the switch stays usable');
    await page.click('label[for="set-strobe"]');
    s = await page.evaluate(() => ({ ...window.__ls.settings }));
    assert.deepEqual([s.reducedMotion, s.strobe], [false, true]);
    assert.equal(await page.isChecked('#set-motion'), false);
    await page.keyboard.press('Escape');
  });

  await t.test('popovers say when they are open and give the focus back', async () => {
    await page.focus('#btn-settings');
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('#btn-settings', 'aria-expanded'), 'true');
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('#settings')), true, 'the focus moves into the popover');
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#settings'), false);
    assert.equal(await page.getAttribute('#btn-settings', 'aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btn-settings', 'and comes back to the button');
    await page.evaluate(() => document.activeElement.blur());
    assert.equal(await page.getAttribute('#loading', 'role'), null, 'the loading card is not a live region as a whole');
    assert.equal(await page.getAttribute('#loading-label', 'role'), 'status');
    assert.equal(await page.getAttribute('#loading-eta', 'aria-hidden'), 'true');
    assert.match(await page.getAttribute('#timeline', 'aria-valuetext'), /^\d+:\d\d sur \d+:\d\d$/);
  });

  await t.test('a file that cannot be read gives the playing track back, still playing', async () => {
    assert.equal((await state(page)).playing, true);
    await page.setInputFiles('#file-input', broken);
    await page.waitForSelector('#toast:not([hidden])', { timeout: 20000 });
    const s = await state(page);
    assert.equal(s.mode, 'track');
    assert.equal(s.playing, true);
  });

  await t.test('no error was logged along the way', () => {
    const unexpected = errors.filter((e) => !/decod|EncodingError/i.test(e));
    assert.deepEqual(unexpected, []);
  });
  await page.close();

  await t.test('touch: the tap that wakes the faded controls does not press what was under the finger', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const phone = await context.newPage();
    await phone.goto(PAGE);
    await phone.waitForFunction(() => window.__ls && window.__ls.mode === 'idle');
    await loadTrack(phone, wav);
    await phone.waitForFunction(() => document.body.classList.contains('immersed'), null, { timeout: 15000 });
    const box = await phone.locator('#btn-new').boundingBox();
    await phone.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(200);
    assert.equal(await phone.evaluate(() => window.__ls.mode), 'track', 'the track is not thrown away by a blind tap');
    assert.equal(await phone.evaluate(() => document.body.classList.contains('immersed')), false, 'the controls are back');
    await phone.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(200);
    assert.equal(await phone.evaluate(() => window.__ls.mode), 'idle', 'a second, deliberate tap does press the button');
    await context.close();
  });

  await t.test('phone held sideways: the start card keeps its title on screen', async () => {
    const context = await browser.newContext({ viewport: { width: 740, height: 320 }, hasTouch: true, isMobile: true });
    const phone = await context.newPage();
    await phone.goto(withQuery('test=1'));
    await phone.waitForFunction(() => window.__ls && window.__ls.mode === 'idle');
    const card = await phone.locator('#start').boundingBox();
    assert.ok(card.y >= 0 && card.y + card.height <= 320, `the card fits the screen (y ${card.y}, height ${card.height})`);
    await context.close();
  });

  await t.test('without WebGL 2 the message stands alone: nothing behind it can be reached', async () => {
    const plain = await browser.newPage({ viewport: { width: 800, height: 450 } });
    await plain.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, options) {
        return type === 'webgl2' ? null : get.call(this, type, options);
      };
    });
    await plain.goto(withQuery('test=1'));
    await plain.waitForSelector('#fatal:not([hidden])');
    assert.equal(await plain.getAttribute('#fatal', 'role'), 'alert');
    assert.equal(await plain.isVisible('#start'), false);
    assert.match(await plain.textContent('#fatal-text'), /WebGL 2/);
    await plain.close();
  });
});
