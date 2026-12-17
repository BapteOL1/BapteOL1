/*
 * End-to-end checks of the page in headless Chromium: the start card, the demo from click to
 * playback, the analysis of the demo against its own ground truth, the transport, the settings,
 * a file through the file input, a broken file, a phone layout and a few rendered frames.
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
const PAGE = process.env.VLM_PAGE || (lib && lib.fileUrl('index.html'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A 16-bit mono WAV with a kick on every beat: something real for the file input to decode. */
function writeClickTrack(file, seconds, bpm) {
  const sampleRate = 44100;
  const n = Math.floor(seconds * sampleRate);
  const pcm = new Float32Array(n);
  const beat = 60 / bpm;
  for (let b = 0; b * beat < seconds - 0.3; b++) {
    const start = Math.floor(b * beat * sampleRate);
    let phase = 0;
    for (let i = 0; i < 0.25 * sampleRate && start + i < n; i++) {
      const t = i / sampleRate;
      phase += (2 * Math.PI * (48 + 100 * Math.exp(-t * 40))) / sampleRate;
      pcm[start + i] += Math.sin(phase) * Math.exp(-t * 14) * 0.8;
    }
  }
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + n * 2, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(file, out);
}

/** Mean luminance (0 … 255) of what the stage canvas shows right after `frameAt(t)`. */
function frameLuminance(page, t) {
  return page.evaluate((time) => {
    window.__ls.frameAt(time);
    const probe = document.createElement('canvas');
    probe.width = 96;
    probe.height = 54;
    const g = probe.getContext('2d');
    g.drawImage(document.getElementById('stage'), 0, 0, probe.width, probe.height);
    const data = g.getImageData(0, 0, probe.width, probe.height).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    return sum / (data.length / 4);
  }, t);
}

test('the page, end to end', { skip, timeout: 600000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vlm-e2e-'));
  const wav = path.join(tmp, 'Clic 120.wav');
  const broken = path.join(tmp, 'casse.mp3');
  writeClickTrack(wav, 9, 120);
  fs.writeFileSync(broken, Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 37 + 11) % 256)));

  const browser = await lib.launch();
  t.after(async () => {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const errors = lib.collectErrors(page);
  await page.goto(PAGE);
  await page.waitForFunction(() => window.__ls && window.__ls.mode === 'idle');

  await t.test('opens on the start card with the hall behind it', async () => {
    assert.equal(await page.isVisible('#start'), true);
    assert.equal(await page.isVisible('#transport'), false);
    assert.equal(await page.isVisible('#fatal'), false);
    assert.equal(await page.isEnabled('#btn-demo'), true);
  });

  await t.test('the demo goes from the click to playback', async () => {
    await page.click('#btn-demo');
    await page.waitForFunction(() => window.__ls.mode === 'track', null, { timeout: 120000 });
    assert.equal(await page.evaluate(() => window.__ls.playing), true, 'starts playing by itself after the click');
    const a = await page.evaluate(() => window.__ls.currentTime());
    await sleep(1500);
    const b = await page.evaluate(() => window.__ls.currentTime());
    assert.ok(Math.abs(b - a - 1.5) < 0.25, `the clock follows real time (${a} → ${b})`);
    assert.notEqual(await page.textContent('#track-title'), '');
  });

  await t.test('the analysis of the demo matches what was composed', async () => {
    const r = await page.evaluate(() => {
      const { analysis, truth } = window.__ls.track;
      if (!truth || !truth.bpm) return null;
      const period = 60 / truth.bpm;
      const errs = [];
      for (let i = 0; i < analysis.beats.length; i++) {
        const k = Math.round((analysis.beats[i] - truth.firstBeat) / period);
        errs.push(Math.abs(analysis.beats[i] - (truth.firstBeat + k * period)));
      }
      errs.sort((x, y) => x - y);
      const firstDown = analysis.beats[analysis.downbeat];
      const downErr = Math.abs((((firstDown - truth.firstBeat) / (4 * period)) % 1) + 1) % 1;
      const drops = (list) => list.filter((s) => s.type === 'drop').map((s) => s.start);
      return {
        bpm: analysis.bpm,
        truthBpm: truth.bpm,
        medianBeatError: errs.length ? errs[Math.floor(errs.length / 2)] : null,
        downbeatOffBy: Math.min(downErr, 1 - downErr),
        drops: drops(analysis.sections),
        truthDrops: drops(truth.sections || []),
        bar: 4 * period,
      };
    });
    if (!r) return t.skip('this demo carries no ground truth');
    assert.ok(Math.abs(r.bpm - r.truthBpm) < 0.3, `tempo ${r.bpm} vs ${r.truthBpm}`);
    assert.ok(r.medianBeatError < 0.025, `beats within 25 ms of the grid (median ${r.medianBeatError})`);
    assert.ok(r.downbeatOffBy < 0.05, `first downbeat on a real bar line (off by ${r.downbeatOffBy} bar)`);
    for (const d of r.truthDrops) {
      assert.ok(r.drops.some((x) => Math.abs(x - d) <= r.bar * 1.01), `a drop is found at ${d.toFixed(2)} s (found ${r.drops.map((x) => x.toFixed(2))})`);
    }
  });

  await t.test('transport: pause, seek, keys, end of track', async () => {
    await page.mouse.move(300, 200);
    await page.click('#btn-play');
    const p1 = await page.evaluate(() => window.__ls.currentTime());
    await sleep(300);
    assert.equal(await page.evaluate(() => window.__ls.currentTime()), p1, 'pause freezes the clock');
    const box = await page.locator('#timeline').boundingBox();
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2);
    const [pos, duration] = await page.evaluate(() => [window.__ls.currentTime(), window.__ls.track.duration]);
    assert.ok(Math.abs(pos / duration - 0.5) < 0.02, 'a click on the timeline seeks there');
    await page.click('#btn-play');
    await sleep(500);
    assert.ok((await page.evaluate(() => window.__ls.currentTime())) > pos + 0.2, 'playback resumes from the seek point');
    await page.evaluate(() => window.__ls.seek(window.__ls.track.duration - 0.5));
    await sleep(1400);
    assert.equal(await page.evaluate(() => window.__ls.playing), false, 'stops at the end');
    await page.click('#btn-play');
    await sleep(400);
    assert.ok((await page.evaluate(() => window.__ls.currentTime())) < 1.5, 'play after the end starts over');
  });

  await t.test('settings and tempo correction', async () => {
    await page.click('#btn-settings');
    assert.equal(await page.isVisible('#settings'), true);
    await page.fill('#set-intensity', '40');
    await page.click('label[for="set-strobe"]');
    const s = await page.evaluate(() => ({ ...window.__ls.settings }));
    assert.equal(s.intensity, 0.4);
    assert.equal(s.strobe, false);
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#settings'), false);
    await page.click('#btn-settings');
    await page.click('label[for="set-strobe"]');
    await page.fill('#set-intensity', '85');
    await page.keyboard.press('Escape');

    const bpm = await page.evaluate(() => window.__ls.track.analysis.bpm);
    await page.click('#chip-bpm');
    await page.click('[data-grid="double"]');
    assert.ok(Math.abs((await page.evaluate(() => window.__ls.track.analysis.bpm)) - bpm * 2) < 0.01, 'tempo doubled');
    await page.click('[data-grid="reset"]');
    assert.ok(Math.abs((await page.evaluate(() => window.__ls.track.analysis.bpm)) - bpm) < 0.01, 'back to the detected tempo');
    await page.keyboard.press('Escape');
  });

  await t.test('the chrome fades away while the show runs', async () => {
    assert.equal(await page.evaluate(() => window.__ls.playing), true);
    await sleep(4000);
    assert.equal(await page.evaluate(() => document.body.classList.contains('immersed')), true);
    await page.mouse.move(320, 220);
    await sleep(150);
    assert.equal(await page.evaluate(() => document.body.classList.contains('immersed')), false);
  });

  await t.test('a file of the visitor, then a file that cannot be read', async () => {
    await page.click('#btn-new');
    assert.equal(await page.evaluate(() => window.__ls.mode), 'idle');
    await page.setInputFiles('#file-input', wav);
    await page.waitForFunction(() => window.__ls.mode === 'track', null, { timeout: 60000 });
    const info = await page.evaluate(() => ({ title: document.getElementById('track-title').textContent, bpm: window.__ls.track.analysis.bpm, duration: window.__ls.track.duration }));
    assert.equal(info.title, 'Clic 120');
    assert.ok(Math.abs(info.duration - 9) < 0.1);
    assert.ok(Math.abs(info.bpm - 120) < 1 || Math.abs(info.bpm - 60) < 1, `tempo of the click track: ${info.bpm}`);

    await page.click('#btn-new');
    await page.setInputFiles('#file-input', broken);
    await page.waitForSelector('#toast:not([hidden])', { timeout: 20000 });
    assert.equal(await page.evaluate(() => window.__ls.mode), 'idle');
    assert.match(await page.textContent('#toast'), /ne peut pas être lu/);
  });

  await t.test('no error was logged along the way', () => {
    // The browser itself logs the decoding failure of the broken file: that one is expected.
    const unexpected = errors.filter((e) => !/decod|EncodingError/i.test(e));
    assert.deepEqual(unexpected, []);
  });
  await page.close();

  await t.test('phone layout: nothing overflows, popover fits', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const phone = await context.newPage();
    const phoneErrors = lib.collectErrors(phone);
    await phone.goto(PAGE + (PAGE.includes('?') ? '&' : '?') + 'test=1');
    await phone.waitForFunction(() => window.__ls && window.__ls.mode === 'idle');
    const doc = await phone.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    assert.ok(doc.scroll <= doc.client, 'no sideways scroll');
    const card = await phone.locator('#start').boundingBox();
    assert.ok(card.x >= 0 && card.x + card.width <= 390 && card.y >= 0 && card.y + card.height <= 844, 'the start card is fully on screen');
    assert.deepEqual(phoneErrors, []);
    await context.close();
  });

  await t.test('rendered frames: the hall is lit at rest, and a drop outshines a break', async () => {
    const still = await browser.newPage({ viewport: { width: 480, height: 270 } });
    const stillErrors = lib.collectErrors(still);
    await still.goto(PAGE + (PAGE.includes('?') ? '&' : '?') + 'test=1');
    await still.waitForFunction(() => window.__ls && window.__ls.mode === 'idle');
    const idle = await frameLuminance(still, 6);
    assert.ok(idle > 1.5 && idle < 120, `the idle hall is visible and not blown out (mean luminance ${idle.toFixed(1)})`);

    await still.evaluate(() => window.__ls.loadDemo());
    await still.waitForFunction(() => window.__ls.mode === 'track', null, { timeout: 120000 });
    const sections = await still.evaluate(() => window.__ls.track.analysis.sections.map((s) => ({ type: s.type, start: s.start, end: s.end })));
    const drop = sections.find((s) => s.type === 'drop');
    const quiet = sections.find((s) => s.type === 'break') || sections.find((s) => s.type === 'intro');
    if (!drop || !quiet) return t.skip('the demo has no drop and quiet section to compare');
    // Average a few instants: any single frame can fall between two beats.
    const mean = async (s) => {
      let sum = 0;
      const n = 4;
      for (let i = 0; i < n; i++) sum += await frameLuminance(still, s.start + ((s.end - s.start) * (i + 1.5)) / (n + 2));
      return sum / n;
    };
    const dropLum = await mean(drop);
    const quietLum = await mean(quiet);
    assert.ok(dropLum > quietLum * 1.3, `drop ${dropLum.toFixed(1)} vs ${quiet.type} ${quietLum.toFixed(1)}`);
    assert.deepEqual(stillErrors, []);
    await still.close();
  });
});
