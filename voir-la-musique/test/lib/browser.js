/*
 * Headless Chromium for tests and dev scripts.
 * Playwright and its Chromium are preinstalled in the dev container (never run `playwright install`).
 * The software renderer gives WebGL2 without a GPU: frames are correct but slow, so render single
 * frames and never measure performance here.
 */
'use strict';

const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');

/** Launch Chromium with WebGL2 (SwiftShader) and audio that may start without a click. */
function launch(options) {
  const extra = (options && options.args) || [];
  return chromium.launch(
    Object.assign({}, options, {
      args: [
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--autoplay-policy=no-user-gesture-required',
      ].concat(extra),
    })
  );
}

/** file:// URL of a path relative to the project folder, with an optional query string. */
function fileUrl(relativePath, query) {
  const url = 'file://' + path.join(ROOT, relativePath).split(path.sep).join('/');
  return query ? url + '?' + query : url;
}

/** Collect console errors and uncaught exceptions of a page into the returned array. */
function collectErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.stack ? e.stack : String(e))));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push('console.error: ' + msg.text());
  });
  return errors;
}

module.exports = { launch, fileUrl, collectErrors, ROOT };
