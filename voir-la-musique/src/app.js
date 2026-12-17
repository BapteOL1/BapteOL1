/*
 * Voir la musique — app.js
 * The page shell. It loads music (the built-in demo, a file, or a live input), keeps the audio
 * clock, runs the frame loop  music state → director → renderer,  and drives the chrome: start
 * card, loading bar, transport with a timeline of the detected sections, settings, tempo correction.
 */
(function () {
  'use strict';

  const LS = window.LS;
  const { clamp, clamp01, damp } = LS.math;
  const $ = (id) => document.getElementById(id);

  /** The whole-track analyser: analysis.js once it is complete, the compact one until then. */
  const analyser = () => (LS.analysis && LS.analysis.analyze ? LS.analysis : LS.analysisInterim);

  // ?test=1 : nothing is stepped or drawn until a test asks for a frame (software WebGL is slow,
  // and a test needs frames that do not depend on wall-clock time).
  const TEST_MODE = new URLSearchParams(location.search).get('test') === '1';

  // ── Settings: the only state kept between visits ───────────────────────────────────────────

  const SETTINGS_KEY = 'voir-la-musique.settings.v1';
  const settings = { intensity: 0.85, strobe: true, palette: 'auto', quality: 'auto', syncMs: 0, reducedMotion: false };

  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    settings.reducedMotion = true;
    settings.strobe = false;
  }

  function restoreSettings(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (typeof saved.intensity === 'number') settings.intensity = clamp(saved.intensity, 0.1, 1);
    if (typeof saved.strobe === 'boolean') settings.strobe = saved.strobe;
    if (typeof saved.palette === 'string') settings.palette = saved.palette;
    if (['auto', '0', '1', '2'].indexOf(String(saved.quality)) >= 0) settings.quality = String(saved.quality);
    if (typeof saved.syncMs === 'number') settings.syncMs = clamp(saved.syncMs, -200, 400);
    if (typeof saved.reducedMotion === 'boolean') settings.reducedMotion = saved.reducedMotion;
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (e) {
      /* storage can be unavailable in a sandboxed frame: the page works without it */
    }
  }

  // ── Stage: rig, music state, view ──────────────────────────────────────────────────────────

  const stage = $('stage');
  const rig = LS.createRigState();
  const music = LS.createMusicState();
  const view = { x: LS.CAMERA.x, y: LS.CAMERA.y, z: LS.CAMERA.z, yaw: 0, pitch: 0, roll: 0, fovY: LS.CAMERA.fovY };
  const showOpts = { intensity: 0.85, strobe: true, palette: 'auto', reducedMotion: false };
  let renderer = null;
  let director = null;

  /** 'idle' (start card) | 'loading' | 'track' | 'live' */
  let mode = 'idle';
  let track = null;

  function fatal(message) {
    $('fatal-text').textContent = message;
    $('fatal').hidden = false;
  }

  function initStage() {
    const Director = LS.director || LS.directorInterim;
    if (!LS.renderer || !Director) {
      fatal("Une partie de la page n'a pas pu se charger. Recharge-la.");
      return false;
    }
    try {
      renderer = LS.renderer.create(stage, {});
    } catch (e) {
      console.error(e);
      fatal(
        /^webgl2-unavailable/.test(String(e && e.message))
          ? "Ce navigateur n'offre pas WebGL 2, nécessaire pour dessiner la salle. Essaie avec une version récente de Chrome, Safari, Edge ou Firefox."
          : "Le rendu 3D n'a pas pu démarrer sur cet appareil. Essaie un autre navigateur."
      );
      return false;
    }
    director = Director.create({ seed: 1 });
    return true;
  }

  function syncShowOpts() {
    showOpts.intensity = settings.intensity;
    showOpts.strobe = settings.strobe && !settings.reducedMotion;
    showOpts.palette = settings.palette;
    showOpts.reducedMotion = settings.reducedMotion;
    return showOpts;
  }

  // ── Resolution: follow the window, and trade pixels for frame rate when the GPU struggles ──

  const MIN_SCALE = 0.4;
  const size = { cssW: 0, cssH: 0, scale: 1, ceiling: 1, quality: 1, avg: 1 / 60, slow: 0, fast: 0, changedAt: 0 };

  const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 2);

  function applySize() {
    size.cssW = stage.clientWidth || window.innerWidth;
    size.cssH = stage.clientHeight || window.innerHeight;
    const k = pixelRatio() * size.scale;
    if (renderer) renderer.resize(Math.max(2, Math.round(size.cssW * k)), Math.max(2, Math.round(size.cssH * k)));
    // On a narrow (portrait) screen the hall would look like a corridor: widen the vertical field
    // of view until about 62° are visible horizontally.
    const aspect = size.cssW / Math.max(1, size.cssH);
    const needed = (2 * Math.atan(Math.tan((31 * Math.PI) / 180) / aspect) * 180) / Math.PI;
    look.fitFov = clamp(Math.max(LS.CAMERA.fovY, needed), LS.CAMERA.fovY, 96);
  }

  function initialQuality() {
    if (settings.quality !== 'auto') return Number(settings.quality);
    const phone =
      window.matchMedia && window.matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820;
    return phone ? 0 : 1;
  }

  function applyQuality() {
    size.quality = initialQuality();
    size.scale = 1;
    size.ceiling = 1;
    if (renderer) renderer.setQuality(size.quality);
    applySize();
  }

  function adaptResolution(dt, now) {
    if (TEST_MODE || document.hidden) return;
    size.avg += (dt - size.avg) * 0.06;
    if (size.avg > 1 / 47) {
      size.slow += dt;
      size.fast = 0;
    } else if (size.avg < 1 / 56) {
      size.fast += dt;
      size.slow = 0;
    } else {
      size.slow = 0;
      size.fast = 0;
    }
    if (now - size.changedAt < 1.5) return;
    if (size.slow > 0.75) {
      if (size.scale > MIN_SCALE + 0.001) {
        // Remember that this scale was too much, so we do not climb back to it and oscillate.
        size.ceiling = Math.min(size.ceiling, size.scale * 0.93);
        size.scale = Math.max(MIN_SCALE, size.scale * 0.8);
      } else if (settings.quality === 'auto' && size.quality > 0) {
        size.quality -= 1;
        renderer.setQuality(size.quality);
      } else {
        return;
      }
      size.changedAt = now;
      size.slow = 0;
      applySize();
    } else if (size.fast > 5 && size.scale < size.ceiling - 0.001) {
      size.scale = Math.min(size.ceiling, size.scale * 1.15);
      size.changedAt = now;
      size.fast = 0;
      applySize();
    }
  }

  // ── Looking around ─────────────────────────────────────────────────────────────────────────

  const look = { yaw: 0, pitch: 0.02, targetYaw: 0, targetPitch: 0.02, zoom: 1, fitFov: LS.CAMERA.fovY, dragging: false, x: 0, y: 0, drift: 0 };

  // The music carries the viewer through the hall: forward while it plays, back as tension builds,
  // and a fast push through a portal when the drop lands. It stays behind the nearest row of moving
  // heads, whose crossing beams would otherwise fill the lens.
  const travel = { z: LS.CAMERA.z, x: 0 };

  function updateTravel(dt) {
    let z = LS.CAMERA.z;
    let x = 0;
    let rate = 0.7;
    if (!settings.reducedMotion && music.playing) {
      const type = music.sectionType;
      const p = music.sectionProgress;
      if (music.live) z = LS.CAMERA.z - 2.5 * music.energy;
      else if (type === LS.SECTION.DROP) {
        z = 3 - 0.8 * p;
        rate = music.barInSection < 1 ? 3 : 0.8;
      } else if (type === LS.SECTION.GROOVE) z = 4.6 - 0.8 * p;
      else if (type === LS.SECTION.BUILD) z = 5.4 + 1.2 * music.build;
      else if (type === LS.SECTION.BREAK) z = 5.4;
      // A slow side-to-side over eight bars, as if walking with the music.
      if (music.bpm > 0 && music.beatConfidence > 0.3) x = 0.4 * Math.sin((LS.math.TAU * (music.bar + music.barPhase)) / 8);
    }
    travel.z = damp(travel.z, z, rate, dt);
    travel.x = damp(travel.x, x, 1.5, dt);
    view.z = travel.z;
    view.x = LS.CAMERA.x + travel.x;
  }

  function updateView(dt) {
    updateTravel(dt);
    look.yaw = damp(look.yaw, look.targetYaw, 12, dt);
    look.pitch = damp(look.pitch, look.targetPitch, 12, dt);
    let sway = 0;
    if (!settings.reducedMotion && !look.dragging) {
      // A slow drift of the gaze keeps a still viewer from staring at a frozen frame.
      look.drift += dt;
      sway = Math.sin(look.drift * 0.11) * 0.03;
    }
    view.yaw = look.yaw + sway;
    view.pitch = look.pitch;
    view.fovY = clamp(look.fitFov * look.zoom, 35, 100);
  }

  function bindLook() {
    stage.addEventListener('pointerdown', (e) => {
      look.dragging = true;
      look.x = e.clientX;
      look.y = e.clientY;
      stage.classList.add('dragging');
      try {
        stage.setPointerCapture(e.pointerId);
      } catch (err) {
        /* not fatal */
      }
    });
    stage.addEventListener('pointermove', (e) => {
      if (!look.dragging) return;
      const radPerPx = ((view.fovY * Math.PI) / 180) / Math.max(1, size.cssH);
      // Dragging pulls the picture with the finger: drag right to see what is on the left.
      look.targetYaw -= (e.clientX - look.x) * radPerPx;
      look.targetPitch = clamp(look.targetPitch + (e.clientY - look.y) * radPerPx, -1.2, 1.3);
      look.x = e.clientX;
      look.y = e.clientY;
    });
    const end = () => {
      look.dragging = false;
      stage.classList.remove('dragging');
    };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
    stage.addEventListener('dblclick', () => {
      // Come back by the short way round, however far the viewer has turned.
      look.targetYaw = Math.round(look.yaw / (2 * Math.PI)) * 2 * Math.PI;
      look.targetPitch = 0.02;
      look.zoom = 1;
    });
    stage.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        look.zoom = clamp(look.zoom * Math.exp(e.deltaY * 0.0012), 0.65, 1.5);
      },
      { passive: false }
    );
  }

  // ── Audio clock and transport ──────────────────────────────────────────────────────────────

  let ctx = null;
  let masterGain = null;

  function audio() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('web-audio-unavailable');
      ctx = new AC({ latencyHint: 'interactive' });
      masterGain = ctx.createGain();
      masterGain.connect(ctx.destination);
      try {
        // iOS: play even when the ring/silent switch is on silent, like a music app.
        if (navigator.audioSession) navigator.audioSession.type = 'playback';
      } catch (e) {
        /* optional */
      }
    }
    return ctx;
  }

  /** Call from every click that may lead to sound: browsers only let audio start inside a user gesture. */
  function wakeAudio() {
    try {
      const c = audio();
      if (c.state !== 'running') c.resume().catch(() => {});
    } catch (e) {
      /* reported when playback is actually attempted */
    }
  }

  /** The context time of the sample the listener hears right now (the context clock runs ahead of the speakers). */
  function audibleNow() {
    if (ctx.getOutputTimestamp) {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        const t = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
        if (t <= ctx.currentTime + 0.05 && t > ctx.currentTime - 0.6) return t;
      }
    }
    return ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
  }

  const transport = { source: null, startedAt: 0, offset: 0, playing: false, lastTime: 0, token: 0 };
  let wakeLock = null;

  function currentTime() {
    if (!track) return 0;
    if (!transport.playing) return transport.offset;
    const heard = Math.max(0, audibleNow() - transport.startedAt);
    let t = clamp(transport.offset + heard - settings.syncMs / 1000, 0, track.duration);
    // Never step back: the sampler reads a backward jump as a seek and would swallow the hits.
    if (t < transport.lastTime) t = transport.lastTime;
    transport.lastTime = t;
    return t;
  }

  function resetShow() {
    if (track) track.sampler.reset();
    if (director) director.reset();
  }

  function stopSource() {
    transport.token++;
    if (transport.source) {
      transport.source.onended = null;
      try {
        transport.source.stop();
      } catch (e) {
        /* already stopped */
      }
      transport.source.disconnect();
      transport.source = null;
    }
  }

  function play() {
    if (!track || transport.playing) return;
    let c;
    try {
      c = audio();
    } catch (e) {
      toast("Ce navigateur ne sait pas jouer de l'audio dans une page.");
      return;
    }
    if (transport.offset >= track.duration - 0.05) {
      transport.offset = 0;
      resetShow();
    }
    const source = c.createBufferSource();
    source.buffer = track.buffer;
    source.connect(masterGain);
    const when = c.currentTime + 0.06;
    source.start(when, transport.offset);
    const token = ++transport.token;
    source.onended = () => {
      if (token === transport.token && transport.playing) finish();
    };
    transport.source = source;
    transport.startedAt = when;
    transport.lastTime = transport.offset;
    transport.playing = true;
    holdScreen(true);
    updatePlayButton();
    noteActivity();
  }

  function pause() {
    if (!transport.playing) return;
    transport.offset = currentTime();
    stopSource();
    transport.playing = false;
    holdScreen(false);
    updatePlayButton();
  }

  function finish() {
    stopSource();
    transport.playing = false;
    transport.offset = track ? track.duration : 0;
    holdScreen(false);
    updatePlayButton();
  }

  function seek(t) {
    if (!track) return;
    t = clamp(t, 0, Math.max(0, track.duration - 0.02));
    const wasPlaying = transport.playing;
    if (wasPlaying) {
      stopSource();
      transport.playing = false;
    }
    transport.offset = t;
    transport.lastTime = t;
    resetShow();
    if (wasPlaying) play();
  }

  function togglePlay() {
    wakeAudio();
    if (mode === 'live') {
      stopLive();
      return;
    }
    if (transport.playing) pause();
    else play();
  }

  function holdScreen(on) {
    try {
      if (on && navigator.wakeLock && !wakeLock) {
        navigator.wakeLock.request('screen').then(
          (lock) => {
            wakeLock = lock;
            lock.addEventListener('release', () => {
              wakeLock = null;
            });
          },
          () => {}
        );
      } else if (!on && wakeLock) {
        wakeLock.release().catch(() => {});
        wakeLock = null;
      }
    } catch (e) {
      /* optional */
    }
  }

  // ── Loading music ──────────────────────────────────────────────────────────────────────────

  const loadingUi = { startedAt: 0 };
  let loadToken = 0;

  function setMode(next) {
    mode = next;
    $('start').hidden = next !== 'idle';
    $('loading').hidden = next !== 'loading';
    $('transport').hidden = !(next === 'track' || next === 'live');
    $('live-badge').hidden = next !== 'live';
    $('topbar').hidden = next === 'idle'; // the start card already carries the title
    $('timeline').setAttribute('aria-hidden', next === 'live' ? 'true' : 'false');
    $('chip-bpm').disabled = next !== 'track';
    $('btn-new').textContent = next === 'live' ? 'Arrêter' : 'Autre morceau';
    closePopovers();
    updatePlayButton();
    layoutPopovers();
  }

  /** Popovers sit just above the transport bar, whose height depends on how its row wraps. */
  function layoutPopovers() {
    const bar = $('transport');
    document.documentElement.style.setProperty('--transport-height', (bar.hidden ? 0 : bar.offsetHeight) + 'px');
  }

  function showLoading(label) {
    setMode('loading');
    loadingUi.startedAt = performance.now();
    $('loading-label').textContent = label;
    $('loading-bar').style.width = '0%';
    $('loading-eta').textContent = '';
  }

  function setProgress(fraction, label) {
    const p = clamp01(fraction);
    $('loading-bar').style.width = (p * 100).toFixed(1) + '%';
    if (label) $('loading-label').textContent = label;
    const elapsed = (performance.now() - loadingUi.startedAt) / 1000;
    let text = Math.round(p * 100) + ' %';
    if (p > 0.08 && p < 0.995 && elapsed > 0.5) {
      const left = (elapsed * (1 - p)) / p;
      text += ' · encore ' + (left < 1.5 ? '1 s' : Math.round(left) + ' s');
    }
    $('loading-eta').textContent = text;
  }

  function decode(arrayBuffer) {
    const c = audio();
    return new Promise((resolve, reject) => {
      // The callback form still exists for older Safari; newer engines also return a promise.
      const p = c.decodeAudioData(arrayBuffer, resolve, reject);
      if (p && typeof p.catch === 'function') p.catch(reject);
    });
  }

  function cleanTitle(fileName) {
    return String(fileName || 'Morceau')
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/[_]+/g, ' ')
      .trim();
  }

  async function startTrack(loaded) {
    pause();
    stopLive();
    track = {
      title: loaded.title,
      buffer: loaded.buffer,
      duration: loaded.buffer.duration,
      base: loaded.analysis,
      analysis: loaded.analysis,
      sampler: analyser().createSampler(loaded.analysis),
      truth: loaded.truth || null,
      grid: { tempoScale: 1, beatShift: 0, offsetSec: 0 },
    };
    transport.offset = 0;
    transport.lastTime = 0;
    resetShow();
    setMode('track');
    $('track-title').textContent = track.title;
    updateTempoReadout();
    drawTimeline();
    if (TEST_MODE) return;
    // Start by ourselves only if the browser already lets this page make sound.
    try {
      await audio().resume();
    } catch (e) {
      /* stays suspended: the play button will do it */
    }
    if (ctx.state === 'running') {
      play();
      showLookHint();
    }
  }

  async function loadDemo() {
    if (!LS.demo || !analyser()) {
      toast("La démo n'est pas disponible dans cette version de la page.");
      return;
    }
    wakeAudio();
    const token = ++loadToken;
    showLoading('Composition de la démo');
    try {
      const demo = await LS.demo.render({ onProgress: (p) => token === loadToken && setProgress(p * 0.45) });
      if (token !== loadToken) return;
      const analysis = await analyser().analyze(demo.buffer, {
        onProgress: (p, label) => token === loadToken && setProgress(0.45 + p * 0.55, label),
      });
      if (token !== loadToken) return;
      await startTrack({ title: demo.title || 'Démo', buffer: demo.buffer, analysis, truth: demo.truth });
    } catch (e) {
      console.error(e);
      if (token !== loadToken) return;
      setMode('idle');
      toast("La démo n'a pas pu être générée sur ce navigateur. Essaie avec ton propre morceau.");
    }
  }

  async function loadFile(file) {
    if (!file) return;
    if (!analyser()) {
      toast("L'analyse n'est pas disponible dans cette version de la page.");
      return;
    }
    const token = ++loadToken;
    showLoading('Lecture du fichier');
    let buffer;
    try {
      const bytes = await file.arrayBuffer();
      if (token !== loadToken) return;
      setProgress(0.08);
      buffer = await decode(bytes);
    } catch (e) {
      console.error(e);
      if (token !== loadToken) return;
      setMode(track ? 'track' : 'idle');
      toast(
        "Ce fichier ne peut pas être lu. Les titres téléchargés depuis Apple Music, Spotify ou Deezer sont protégés : utilise un MP3, M4A, WAV ou FLAC que tu possèdes."
      );
      return;
    }
    if (token !== loadToken) return;
    try {
      setProgress(0.2, 'Analyse du morceau');
      const analysis = await analyser().analyze(buffer, {
        onProgress: (p, label) => token === loadToken && setProgress(0.2 + p * 0.8, label),
      });
      if (token !== loadToken) return;
      await startTrack({ title: cleanTitle(file.name), buffer, analysis });
    } catch (e) {
      console.error(e);
      if (token !== loadToken) return;
      setMode(track ? 'track' : 'idle');
      toast("L'analyse de ce morceau a échoué. Essaie un autre fichier.");
    }
  }

  function backToStart() {
    loadToken++;
    pause();
    stopLive();
    track = null;
    transport.offset = 0;
    if (director) director.reset();
    setMode('idle');
  }

  // ── Tempo correction ───────────────────────────────────────────────────────────────────────

  function regrid(action) {
    if (!track || !analyser().adjustGrid) return;
    const g = track.grid;
    if (action === 'half') g.tempoScale *= 0.5;
    else if (action === 'double') g.tempoScale *= 2;
    else if (action === 'shift') g.beatShift = (g.beatShift + 1) % 4;
    else if (action === 'earlier') g.offsetSec -= 0.01;
    else if (action === 'later') g.offsetSec += 0.01;
    else if (action === 'reset') {
      g.tempoScale = 1;
      g.beatShift = 0;
      g.offsetSec = 0;
    }
    g.tempoScale = clamp(g.tempoScale, 0.25, 4);
    try {
      // Always re-derive from the detected grid, so corrections do not pile up rounding errors.
      track.analysis = analyser().adjustGrid(track.base, g);
      track.sampler = analyser().createSampler(track.analysis);
      resetShow();
      updateTempoReadout();
      drawTimeline();
    } catch (e) {
      console.error(e);
      toast("Cette correction n'a pas pu être appliquée.");
    }
  }

  function updateTempoReadout() {
    if (!track) return;
    const a = track.analysis;
    const bpm = a.bpm > 0 ? a.bpm.toFixed(1).replace('.', ',') + ' BPM' : 'Pas de tempo régulier';
    $('chip-bpm').textContent = a.bpm > 0 ? Math.round(a.bpm) + ' BPM' : '– BPM';
    const shift = Math.round(track.grid.offsetSec * 1000);
    $('tempo-readout').textContent = bpm + (shift ? ' · grille ' + (shift > 0 ? '+' : '') + shift + ' ms' : '');
  }

  // ── Live input (microphone or the audio of a tab) ──────────────────────────────────────────

  const live = { stream: null, source: null, tap: null, sink: null, tracker: null };

  // Runs on the audio thread: hands the incoming signal to the page as mono blocks.
  const TAP_PROCESSOR = [
    'class LsTap extends AudioWorkletProcessor {',
    '  constructor() { super(); this.block = new Float32Array(256); this.fill = 0; }',
    '  process(inputs) {',
    '    const input = inputs[0];',
    '    if (input && input.length) {',
    '      const a = input[0], b = input.length > 1 ? input[1] : null;',
    '      for (let i = 0; i < a.length; i++) {',
    '        this.block[this.fill++] = b ? (a[i] + b[i]) * 0.5 : a[i];',
    '        if (this.fill === this.block.length) { this.port.postMessage(this.block); this.fill = 0; }',
    '      }',
    '    }',
    '    return true;',
    '  }',
    '}',
    "registerProcessor('ls-tap', LsTap);",
  ].join('\n');
  let tapModule = null;

  function liveSupport() {
    const md = navigator.mediaDevices;
    const policy = document.featurePolicy || document.permissionsPolicy;
    const framed = window.self !== window.top;
    const allowed = (feature) =>
      policy && typeof policy.allowsFeature === 'function' ? policy.allowsFeature(feature) : !framed;
    const base = !!(md && window.isSecureContext && LS.live);
    return {
      mic: base && typeof md.getUserMedia === 'function' && allowed('microphone'),
      tab:
        base &&
        typeof md.getDisplayMedia === 'function' &&
        allowed('display-capture') &&
        !(window.matchMedia && window.matchMedia('(pointer: coarse)').matches),
    };
  }

  async function createTap(c, tracker) {
    if (c.audioWorklet && window.AudioWorkletNode) {
      try {
        if (!tapModule) {
          const url = URL.createObjectURL(new Blob([TAP_PROCESSOR], { type: 'application/javascript' }));
          tapModule = c.audioWorklet.addModule(url);
        }
        await tapModule;
        const node = new AudioWorkletNode(c, 'ls-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
        node.port.onmessage = (e) => tracker.pushSamples(e.data, e.data.length);
        return node;
      } catch (e) {
        tapModule = null; // fall through to the older node
      }
    }
    const node = c.createScriptProcessor(1024, 2, 1);
    const mono = new Float32Array(1024);
    node.onaudioprocess = (e) => {
      const input = e.inputBuffer;
      const a = input.getChannelData(0);
      const b = input.numberOfChannels > 1 ? input.getChannelData(1) : null;
      for (let i = 0; i < a.length; i++) mono[i] = b ? (a[i] + b[i]) * 0.5 : a[i];
      tracker.pushSamples(mono, a.length);
    };
    return node;
  }

  async function startLive(kind) {
    wakeAudio();
    const token = ++loadToken;
    let stream;
    try {
      if (kind === 'tab') {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        if (!stream.getAudioTracks().length) {
          stream.getTracks().forEach((t) => t.stop());
          toast("Aucun son partagé. Recommence en choisissant un onglet et en cochant « Partager l'audio de l'onglet ».");
          return;
        }
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          // Music, not speech: the voice clean-up filters would flatten the beat.
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
      }
    } catch (e) {
      toast(
        kind === 'tab'
          ? "Le partage de l'onglet a été annulé."
          : "Le micro n'est pas accessible. Autorise-le dans le navigateur, puis recommence."
      );
      return;
    }
    if (token !== loadToken) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    try {
      pause();
      stopLive();
      const c = audio();
      live.stream = stream;
      live.tracker = LS.live.create({ sampleRate: c.sampleRate });
      live.source = c.createMediaStreamSource(stream);
      live.tap = await createTap(c, live.tracker);
      // The tap must reach the destination to be pulled, but must stay silent (a microphone would feed back).
      live.sink = c.createGain();
      live.sink.gain.value = 0;
      live.source.connect(live.tap);
      live.tap.connect(live.sink);
      live.sink.connect(c.destination);
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) audioTrack.addEventListener('ended', () => mode === 'live' && backToStart());
      track = null;
      if (director) director.reset();
      setMode('live');
      $('track-title').textContent = kind === 'tab' ? "Son de l'onglet" : 'Micro';
      $('chip-bpm').textContent = '– BPM';
      holdScreen(true);
      showLookHint();
    } catch (e) {
      console.error(e);
      stopLive();
      setMode('idle');
      toast("L'écoute en direct n'a pas pu démarrer sur ce navigateur.");
    }
  }

  function stopLive() {
    if (!live.stream && !live.tracker) return;
    try {
      if (live.source) live.source.disconnect();
      if (live.tap) {
        live.tap.disconnect();
        if (live.tap.port) live.tap.port.onmessage = null;
        live.tap.onaudioprocess = null;
      }
      if (live.sink) live.sink.disconnect();
      if (live.stream) live.stream.getTracks().forEach((t) => t.stop());
    } catch (e) {
      /* tearing down */
    }
    live.stream = live.source = live.tap = live.sink = live.tracker = null;
    holdScreen(false);
    if (mode === 'live') {
      if (director) director.reset();
      setMode('idle');
    }
  }

  // ── Frame loop ─────────────────────────────────────────────────────────────────────────────

  let lastFrame = 0;
  let hudTimer = 0;

  function stepMusic() {
    if (mode === 'track' && track) {
      track.sampler.sample(currentTime(), music);
      music.playing = transport.playing;
      music.live = false;
    } else if (mode === 'live' && live.tracker) {
      live.tracker.sample(music);
      music.playing = true;
      music.live = true;
    } else {
      music.playing = false;
      music.live = false;
    }
  }

  function frame(nowMs) {
    requestAnimationFrame(frame);
    const now = nowMs / 1000;
    let dt = now - lastFrame;
    lastFrame = now;
    if (!(dt > 0)) dt = 1 / 60;
    if (dt > 0.1) dt = 0.1;
    stepMusic();
    director.update(music, dt, rig, syncShowOpts());
    updateView(dt);
    renderer.render(rig, view, now);
    adaptResolution(dt, now);
    hudTimer -= dt;
    if (hudTimer <= 0) {
      hudTimer = 0.08;
      updateHud(nowMs);
    }
  }

  // ── Chrome ─────────────────────────────────────────────────────────────────────────────────

  const css = getComputedStyle(document.documentElement);
  const token = (name) => css.getPropertyValue(name).trim();
  const SECTION_STYLE = {
    intro: { label: 'Intro', color: 'rgba(240, 236, 228, 0.5)' },
    groove: { label: 'Groove', color: token('--elec') || '#5b9ef5' },
    build: { label: 'Montée', color: token('--amber') || '#c8a97a' },
    drop: { label: 'Drop', color: token('--alert') || '#c0503e' },
    break: { label: 'Break', color: token('--success') || '#4aaa76' },
    outro: { label: 'Outro', color: 'rgba(240, 236, 228, 0.5)' },
  };

  const formatTime = (s) => {
    s = Math.max(0, Math.floor(s));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };

  let lastActivity = 0;
  function noteActivity() {
    lastActivity = performance.now();
    document.body.classList.remove('immersed');
  }

  function popoverOpen() {
    return !$('settings').hidden || !$('tempo').hidden;
  }

  function closePopovers() {
    $('settings').hidden = true;
    $('tempo').hidden = true;
  }

  function togglePopover(id) {
    const el = $(id);
    const open = el.hidden;
    closePopovers();
    layoutPopovers();
    el.hidden = !open;
  }

  function updatePlayButton() {
    const liveMode = mode === 'live';
    $('icon-play').toggleAttribute('hidden', liveMode || transport.playing);
    $('icon-pause').toggleAttribute('hidden', liveMode || !transport.playing);
    $('icon-stop').toggleAttribute('hidden', !liveMode);
    $('btn-play').setAttribute('aria-label', liveMode ? "Arrêter l'écoute" : transport.playing ? 'Pause' : 'Lecture');
  }

  let toastTimer = 0;
  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 9000);
  }

  let hintShown = false;
  function showLookHint() {
    if (hintShown) return;
    hintShown = true;
    const el = $('look-hint');
    el.hidden = false;
    setTimeout(() => {
      el.hidden = true;
    }, 6200);
  }

  function updateHud(nowMs) {
    const showing = mode === 'track' || mode === 'live';
    if (showing) {
      const type = music.sectionType;
      const chip = $('chip-section');
      if (chip.dataset.type !== type) {
        chip.dataset.type = type;
        chip.textContent = (SECTION_STYLE[type] || SECTION_STYLE.groove).label;
      }
      if (mode === 'track' && track) {
        const t = currentTime();
        $('time').textContent = formatTime(t) + ' / ' + formatTime(track.duration);
        $('timeline').setAttribute('aria-valuenow', String(Math.round((t / Math.max(0.001, track.duration)) * 100)));
      } else {
        $('time').textContent = formatTime(music.time);
        $('chip-bpm').textContent = music.bpm > 0 ? Math.round(music.bpm) + ' BPM' : '– BPM';
      }
      drawTimeline();
    }
    const running = (mode === 'track' && transport.playing) || mode === 'live';
    const idleFor = nowMs - lastActivity;
    document.body.classList.toggle('immersed', running && idleFor > 3200 && !popoverOpen() && !look.dragging);
  }

  function drawTimeline() {
    const canvas = $('timeline');
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = pixelRatio();
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(240, 236, 228, 0.05)';
    g.fillRect(0, 0, w, h);

    if (mode === 'live') {
      // No timeline for a live signal: show what the tracker hears instead.
      const bins = music.spectrum;
      const bw = w / bins.length;
      g.fillStyle = 'rgba(240, 236, 228, 0.75)';
      for (let i = 0; i < bins.length; i++) {
        const bh = Math.max(1, clamp01(bins[i]) * (h - 6));
        g.fillRect(i * bw + 1, h - 3 - bh, Math.max(1, bw - 2), bh);
      }
      return;
    }
    if (!track) return;

    const duration = Math.max(0.001, track.duration);
    const sections = track.analysis.sections || [];
    g.font = '10px "DM Mono", ui-monospace, Menlo, monospace';
    g.textBaseline = 'top';
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i];
      const style = SECTION_STYLE[s.type] || SECTION_STYLE.groove;
      const x0 = (s.start / duration) * w;
      const x1 = (s.end / duration) * w;
      const bw = Math.max(1, x1 - x0 - 1);
      g.fillStyle = style.color;
      g.globalAlpha = 0.14 + 0.2 * clamp01(s.energy);
      g.fillRect(x0, 0, bw, h);
      g.globalAlpha = 1;
      g.fillRect(x0, 0, bw, 3);
      if (bw > 44) {
        g.fillStyle = 'rgba(240, 236, 228, 0.78)';
        g.fillText(style.label.toUpperCase(), x0 + 6, 8);
      }
    }

    const t = currentTime();
    const played = (t / duration) * w;
    const overview = track.analysis.overview;
    if (overview && overview.length) {
      const maxBar = h - 24;
      for (let x = 0; x < w; x += 3) {
        const i0 = Math.floor((x / w) * overview.length);
        const i1 = Math.max(i0 + 1, Math.floor(((x + 3) / w) * overview.length));
        let v = 0;
        for (let i = i0; i < i1 && i < overview.length; i++) if (overview[i] > v) v = overview[i];
        const bh = Math.max(1, v * maxBar);
        g.fillStyle = x <= played ? 'rgba(240, 236, 228, 0.92)' : 'rgba(240, 236, 228, 0.36)';
        g.fillRect(x, h - 2 - bh, 2, bh);
      }
    }
    g.fillStyle = '#ffffff';
    g.fillRect(Math.round(played) - 1, 0, 2, h);
  }

  function bindTimeline() {
    const canvas = $('timeline');
    let scrubbing = false;
    let lastSeek = 0;
    const seekTo = (e, force) => {
      if (mode !== 'track' || !track) return;
      const now = performance.now();
      if (!force && now - lastSeek < 90) return; // each seek restarts the audio source
      lastSeek = now;
      const rect = canvas.getBoundingClientRect();
      seek(clamp01((e.clientX - rect.left) / Math.max(1, rect.width)) * track.duration);
      drawTimeline();
    };
    canvas.addEventListener('pointerdown', (e) => {
      wakeAudio();
      scrubbing = true;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch (err) {
        /* not fatal */
      }
      seekTo(e, true);
    });
    canvas.addEventListener('pointermove', (e) => scrubbing && seekTo(e, false));
    const end = (e) => {
      if (scrubbing && e.type === 'pointerup') seekTo(e, true);
      scrubbing = false;
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('keydown', (e) => {
      if (mode !== 'track' || !track) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        seek(currentTime() + (e.key === 'ArrowRight' ? 5 : -5));
      }
    });
  }

  function syncSettingsUi() {
    $('set-intensity').value = String(Math.round(settings.intensity * 100));
    $('out-intensity').textContent = Math.round(settings.intensity * 100) + ' %';
    $('set-strobe').checked = settings.strobe;
    $('start-strobe').checked = settings.strobe;
    $('set-motion').checked = settings.reducedMotion;
    $('set-strobe').disabled = settings.reducedMotion;
    $('set-sync').value = String(settings.syncMs);
    $('out-sync').textContent = (settings.syncMs > 0 ? '+' : '') + settings.syncMs + ' ms';
    $('set-quality').value = settings.quality;
    const palette = $('set-palette');
    if (Array.prototype.some.call(palette.options, (o) => o.value === settings.palette)) palette.value = settings.palette;
    else {
      settings.palette = 'auto';
      palette.value = 'auto';
    }
  }

  function bindSettings() {
    const palettes = ((LS.director || LS.directorInterim || {}).PALETTES) || [];
    const select = $('set-palette');
    for (let i = 0; i < palettes.length; i++) {
      const option = document.createElement('option');
      option.value = palettes[i].id;
      option.textContent = palettes[i].label;
      select.appendChild(option);
    }
    const changed = () => {
      syncSettingsUi();
      saveSettings();
    };
    $('set-intensity').addEventListener('input', (e) => {
      settings.intensity = clamp(Number(e.target.value) / 100, 0.1, 1);
      changed();
    });
    select.addEventListener('change', (e) => {
      settings.palette = e.target.value;
      changed();
    });
    const strobe = (e) => {
      settings.strobe = e.target.checked;
      changed();
    };
    $('set-strobe').addEventListener('change', strobe);
    $('start-strobe').addEventListener('change', strobe);
    $('set-motion').addEventListener('change', (e) => {
      settings.reducedMotion = e.target.checked;
      if (settings.reducedMotion) settings.strobe = false;
      changed();
    });
    $('set-sync').addEventListener('input', (e) => {
      settings.syncMs = clamp(Number(e.target.value), -200, 400);
      changed();
    });
    $('set-quality').addEventListener('change', (e) => {
      settings.quality = e.target.value;
      applyQuality();
      changed();
    });
  }

  function toggleFullscreen() {
    const el = document.documentElement;
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    } catch (e) {
      /* refused: the page simply stays windowed */
    }
  }

  function bindChrome() {
    $('btn-demo').addEventListener('click', loadDemo);
    $('btn-file').addEventListener('click', () => {
      wakeAudio();
      $('file-input').click();
    });
    $('file-input').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      loadFile(file);
    });
    $('btn-mic').addEventListener('click', () => startLive('mic'));
    $('btn-tab').addEventListener('click', () => startLive('tab'));
    $('btn-play').addEventListener('click', togglePlay);
    $('btn-new').addEventListener('click', backToStart);
    $('btn-settings').addEventListener('click', () => togglePopover('settings'));
    $('chip-bpm').addEventListener('click', () => mode === 'track' && togglePopover('tempo'));
    $('tempo').addEventListener('click', (e) => {
      const button = e.target.closest('[data-grid]');
      if (button) regrid(button.dataset.grid);
    });
    if (document.fullscreenEnabled) $('btn-fullscreen').addEventListener('click', toggleFullscreen);
    else $('btn-fullscreen').hidden = true;

    const support = liveSupport();
    $('btn-mic').hidden = !support.mic;
    $('btn-tab').hidden = !support.tab;
    $('btn-demo').disabled = !(LS.demo && analyser());
    $('btn-file').disabled = !analyser();

    // Clicking the hall closes an open popover.
    stage.addEventListener('pointerdown', closePopovers);

    ['pointermove', 'pointerdown', 'keydown', 'touchstart'].forEach((type) =>
      window.addEventListener(type, noteActivity, { passive: true })
    );

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closePopovers();
        return;
      }
      // Keys typed into a control belong to that control.
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === ' ' || e.key === 'k') {
        if (tag === 'BUTTON') return; // the button handles its own activation
        if (mode === 'track') {
          e.preventDefault();
          togglePlay();
        }
      } else if (e.key === 'ArrowRight' && mode === 'track') {
        seek(currentTime() + 5);
      } else if (e.key === 'ArrowLeft' && mode === 'track') {
        seek(currentTime() - 5);
      } else if (e.key === 'f' && document.fullscreenEnabled) {
        toggleFullscreen();
      }
    });

    // Dropping a file anywhere on the page.
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0;
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      dragDepth++;
      $('drop-veil').hidden = false;
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) $('drop-veil').hidden = true;
    });
    window.addEventListener('dragover', (e) => {
      if (hasFiles(e)) e.preventDefault();
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $('drop-veil').hidden = true;
      loadFile(e.dataTransfer.files[0]);
    });

    window.addEventListener('resize', () => {
      size.ceiling = 1;
      applySize();
      drawTimeline();
      layoutPopovers();
    });
    document.addEventListener('visibilitychange', () => {
      // A hidden tab stops drawing; do not read the long gap as a slow GPU when it comes back.
      size.slow = 0;
      size.fast = 0;
      size.avg = 1 / 60;
      if (!document.hidden && transport.playing) holdScreen(true);
    });
  }

  // ── Test hooks ─────────────────────────────────────────────────────────────────────────────

  /**
   * Deterministic still: replay the show from the start of the track at 60 steps a second, then
   * draw the frame at time t. `seconds` of idle look are drawn instead when no track is loaded.
   */
  function frameAt(t) {
    const step = 1 / 60;
    syncShowOpts();
    director.reset();
    view.yaw = 0;
    view.pitch = 0.02;
    view.fovY = look.fitFov;
    travel.z = LS.CAMERA.z;
    travel.x = 0;
    if (mode === 'track' && track) {
      track.sampler.reset();
      for (let s = 0; s < t; s += step) {
        track.sampler.sample(s, music);
        music.playing = true;
        music.live = false;
        director.update(music, step, rig, showOpts);
        updateTravel(step);
      }
      track.sampler.sample(t, music);
      music.playing = true;
      music.live = false;
    } else {
      music.playing = false;
      music.live = false;
      for (let s = 0; s < t; s += step) director.update(music, step, rig, showOpts);
    }
    director.update(music, step, rig, showOpts);
    updateTravel(step);
    renderer.render(rig, view, t);
    updateHud(performance.now());
  }

  // ── Boot ───────────────────────────────────────────────────────────────────────────────────

  function boot(hotData) {
    try {
      restoreSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null'));
    } catch (e) {
      /* no saved settings */
    }
    restoreSettings(hotData && hotData.settings);

    const ok = initStage();
    bindSettings();
    syncSettingsUi();
    setMode('idle');
    if (!ok) return;

    bindLook();
    bindTimeline();
    bindChrome();
    applyQuality();
    noteActivity();
    if (TEST_MODE) frameAt(6);
    else requestAnimationFrame(frame);
  }

  window.__ls = {
    settings,
    music,
    rig,
    view,
    get mode() {
      return mode;
    },
    get track() {
      return track;
    },
    get playing() {
      return transport.playing;
    },
    get size() {
      return size;
    },
    loadDemo,
    loadFile,
    play,
    pause,
    seek,
    currentTime,
    frameAt,
    regrid,
  };

  // A republished page reloads for whoever has it open: hand the settings over to the new version.
  const hot = window.claude && window.claude.hot;
  if (hot && typeof hot.snapshot === 'function') hot.snapshot(() => ({ settings }));
  if (hot && typeof hot.ready === 'function') hot.ready(boot);
  else boot((hot && hot.data) || {});
})();
