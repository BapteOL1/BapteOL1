/*
 * Voir la musique — app.js
 * The page shell. It loads music (the built-in demo, a file, or a live input), keeps the audio
 * clock, runs the frame loop  music state → director → renderer  in the room the viewer chose, and
 * drives the chrome: start card, loading bar, transport with a timeline of the detected sections,
 * settings, tempo correction.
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
  const settings = { venue: 'dome', intensity: 0.85, strobe: true, palette: 'auto', quality: 'auto', syncMs: 0, reducedMotion: false };

  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    settings.reducedMotion = true;
    settings.strobe = false;
  }

  function restoreSettings(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (typeof saved.venue === 'string') settings.venue = saved.venue;
    if (typeof saved.intensity === 'number') settings.intensity = clamp(saved.intensity, 0.1, 1);
    if (typeof saved.strobe === 'boolean') settings.strobe = saved.strobe;
    if (typeof saved.palette === 'string') settings.palette = saved.palette;
    if (['auto', '0', '1', '2'].indexOf(String(saved.quality)) >= 0) settings.quality = String(saved.quality);
    if (typeof saved.syncMs === 'number') settings.syncMs = clamp(saved.syncMs, -200, 400);
    if (typeof saved.reducedMotion === 'boolean') settings.reducedMotion = saved.reducedMotion;
    if (settings.reducedMotion) settings.strobe = false; // the two exclude each other
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (e) {
      /* storage can be unavailable in a sandboxed frame: the page works without it */
    }
  }

  // ── Stage: music state, rooms, view ────────────────────────────────────────────────────────

  const music = LS.createMusicState();
  const view = { x: LS.CAMERA.x, y: LS.CAMERA.y, z: LS.CAMERA.z, yaw: 0, pitch: 0, roll: 0, fovY: LS.CAMERA.fovY };
  const showOpts = { intensity: 0.85, strobe: true, palette: 'auto', reducedMotion: false };

  /**
   * The rooms the show can play in. Each has a canvas of its own (a canvas belongs to one WebGL
   * context); its renderer, director and state are created the first time the room is entered.
   *   wideFov  degrees that stay visible horizontally on an upright phone (the vertical field widens)
   *   pitch    how far the viewer may look down and up, radians
   */
  const VENUES = [
    {
      id: 'dome',
      label: 'Le Dôme',
      detail: 'écran géant et formes',
      canvas: $('stage-dome'),
      available: () => !!(LS.DOME && LS.createDomeState && LS.domeRenderer && LS.domeDirector),
      camera: () => LS.DOME.camera,
      wideFov: 74,
      maxFov: 104,
      pitch: [-0.45, 1.5],
      createRenderer: (canvas) => LS.domeRenderer.create(canvas, {}),
      createState: () => LS.createDomeState(),
      directors: () => LS.domeDirector,
    },
    {
      id: 'hall',
      label: 'Le Tunnel',
      detail: 'faisceaux et lasers',
      canvas: $('stage'),
      available: () => !!(LS.renderer && (LS.director || LS.directorInterim)),
      camera: () => LS.CAMERA,
      wideFov: 62,
      maxFov: 96,
      pitch: [-1.2, 1.3],
      createRenderer: (canvas) => LS.renderer.create(canvas, {}),
      createState: () => LS.createRigState(),
      directors: () => LS.director || LS.directorInterim,
    },
  ];

  let venue = null; // the room on screen …
  let renderer = null; // … and its renderer, director and state
  let director = null;
  let rig = null;

  /** 'idle' (start card) | 'loading' | 'track' | 'live' */
  let mode = 'idle';
  let track = null;

  /** Where the gaze rests in the room on screen: the hall is looked at level, the dome slightly upward. */
  const restPitch = () => (venue && venue.camera().pitch) || 0.02;
  const usableVenues = () => VENUES.filter((v) => v.available() && !v.failed);

  function fatal(message) {
    $('fatal-text').textContent = message;
    $('fatal').hidden = false;
  }

  /** Create what a room needs to be drawn. False if it cannot be drawn on this device. */
  function buildVenue(v) {
    if (v.renderer) return true;
    if (v.failed || !v.available()) return false;
    try {
      v.renderer = v.createRenderer(v.canvas);
      v.director = v.directors().create({ seed: 1 });
      v.state = v.createState();
      return true;
    } catch (e) {
      console.error(e);
      v.failed = true;
      v.error = String((e && e.message) || e);
      try {
        if (v.renderer) v.renderer.dispose();
      } catch (err) {
        /* nothing left to free */
      }
      v.renderer = v.director = v.state = null;
      return false;
    }
  }

  /** Enter a room. Returns false, and stays in the current one, if that room cannot be drawn. */
  function enterVenue(id) {
    const next = VENUES.find((v) => v.id === id);
    if (!next) return false;
    if (next === venue) return true;
    if (!buildVenue(next)) return false;
    if (venue) venue.canvas.hidden = true;
    venue = next;
    venue.canvas.hidden = false;
    renderer = venue.renderer;
    director = venue.director;
    rig = venue.state;
    director.reset();
    const cam = venue.camera();
    view.x = cam.x;
    view.y = cam.y;
    view.z = cam.z;
    travel.z = cam.z;
    travel.x = 0;
    look.yaw = look.targetYaw = 0;
    look.pitch = look.targetPitch = restPitch();
    look.zoom = 1;
    fillPalettes();
    applyQuality();
    return true;
  }

  /** The viewer picks a room. */
  function chooseVenue(id) {
    if (!venue || venue.id === id) return;
    if (enterVenue(id)) {
      settings.venue = id;
      saveSettings();
      if (mode === 'loading') warmVenue();
    } else {
      toast("Cette salle ne peut pas s'afficher sur cet appareil.");
    }
    syncSettingsUi();
  }

  function initStage() {
    // The room asked for, or failing that any room this device can draw.
    const wanted = [settings.venue].concat(VENUES.map((v) => v.id));
    for (let i = 0; i < wanted.length; i++) {
      if (enterVenue(wanted[i])) {
        settings.venue = venue.id;
        return true;
      }
    }
    const errors = VENUES.map((v) => v.error || '').join(' ');
    fatal(
      !VENUES.some((v) => v.available())
        ? "Une partie de la page n'a pas pu se charger. Recharge-la."
        : /webgl2-unavailable/.test(errors)
          ? "Ce navigateur n'offre pas WebGL 2, nécessaire pour dessiner la salle. Essaie avec une version récente de Chrome, Safari, Edge ou Firefox."
          : "Le rendu 3D n'a pas pu démarrer sur cet appareil. Essaie un autre navigateur."
    );
    return false;
  }

  /** Compile every shader of the room while a loading bar is on screen, not on the first drop. */
  function warmVenue() {
    if (!venue || venue.warm || !renderer || typeof renderer.warmUp !== 'function') return;
    venue.warm = true;
    try {
      renderer.warmUp();
    } catch (e) {
      console.error(e);
    }
  }

  function syncShowOpts() {
    showOpts.intensity = settings.intensity;
    showOpts.strobe = settings.strobe && !settings.reducedMotion;
    showOpts.palette = settings.palette;
    showOpts.reducedMotion = settings.reducedMotion;
    return showOpts;
  }

  // "Mouvement réduit" promises slow lights, no flash and a still camera. The page keeps that
  // promise itself, whatever the director of the room wrote: the channels that only exist to hit
  // (the room flash, the blinders, the burst of the screen) stay dark, the camera stays put, and
  // the screen of the Dôme cannot jump to bright: it fades in.
  const CALM_GAIN_RISE = 1.6; // screen gain per second
  const calm = { state: null, gain: 0 };

  /** One step of the show: the director of the room writes its state, then the promise above is kept. */
  function direct(dt) {
    director.update(music, dt, rig, showOpts);
    if (!showOpts.reducedMotion) {
      calm.state = null;
      return;
    }
    if (rig.flash) rig.flash.fill(0);
    if (rig.blinder) rig.blinder.fill(0);
    if (typeof rig.hit === 'number') rig.hit = 0;
    if (typeof rig.camShake === 'number') rig.camShake = 0;
    if (typeof rig.camFov === 'number') rig.camFov = 1;
    if (typeof rig.screenGain === 'number') {
      // The first calm frame starts from what is on screen: no dip, no jump.
      if (calm.state !== rig) calm.gain = rig.screenGain;
      calm.gain = Math.min(rig.screenGain, calm.gain + CALM_GAIN_RISE * dt);
      rig.screenGain = calm.gain;
    }
    calm.state = rig;
  }

  // ── Resolution: follow the window, and trade pixels for frame rate when the GPU struggles ──

  const MIN_SCALE = 0.4;
  const PROBE_WAIT = 20; // seconds of fast frames at the ceiling before a larger picture is tried again
  const PROBE_WINDOW = 20; // a cut this soon after such a try means that the try failed
  const size = {
    cssW: 0, cssH: 0, scale: 1, ceiling: 1, quality: 1, avg: 1 / 60, slow: 0, fast: 0, changedAt: 0,
    // Frame times are not read before this time: shaders compile, a track has just been analysed.
    settleUntil: 0,
    // What a descent started from, to tell whether cutting pixels bought anything.
    at: 0, cost: 1 / 60, fromCost: 0, fromScale: 1, fromCeiling: 1, fromQuality: 1, capped: false,
    // Trying a larger picture again after a calm spell, less and less often while it keeps failing.
    probeWait: PROBE_WAIT, probedAt: 0, probeScale: 1, probeCeiling: 1,
  };

  const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 2);

  function applySize() {
    if (!venue) return;
    size.cssW = venue.canvas.clientWidth || window.innerWidth;
    size.cssH = venue.canvas.clientHeight || window.innerHeight;
    const k = pixelRatio() * size.scale;
    renderer.resize(Math.max(2, Math.round(size.cssW * k)), Math.max(2, Math.round(size.cssH * k)));
    // On a narrow (portrait) screen the room would look like a corridor: widen the vertical field
    // of view until enough of it is visible horizontally.
    const fovY = venue.camera().fovY;
    const aspect = size.cssW / Math.max(1, size.cssH);
    const needed = (2 * Math.atan(Math.tan((venue.wideFov * Math.PI) / 360) / aspect) * 180) / Math.PI;
    look.fitFov = clamp(Math.max(fovY, needed), fovY, venue.maxFov);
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
    forgetFrameTimes(2);
    if (renderer) renderer.setQuality(size.quality);
    applySize();
  }

  /** Starts the measure of the GPU afresh, after `settle` seconds in which frame times are not read. */
  function forgetFrameTimes(settle) {
    size.slow = 0;
    size.fast = 0;
    size.avg = 1 / 60;
    size.at = 0;
    size.fromCost = 0;
    size.capped = false;
    size.probeWait = PROBE_WAIT;
    size.probedAt = 0;
    if (settle) size.settleUntil = performance.now() / 1000 + settle;
  }

  function adaptResolution(dt, now) {
    if (TEST_MODE || document.hidden) return;
    // The analysis shares this thread: its long frames say nothing about the GPU.
    if (mode === 'loading') size.settleUntil = now + 1.5;
    if (now < size.settleUntil) {
      size.slow = 0;
      size.fast = 0;
      size.avg = 1 / 60;
      size.at = 0;
      return;
    }
    size.avg += (dt - size.avg) * 0.06;
    // Recent real frame time (dt is clamped at 0.1 s), to tell whether the cuts bought anything.
    size.cost += ((size.at ? Math.min(1, now - size.at) : dt) - size.cost) * 0.2;
    size.at = now;
    if (size.avg > 1 / 47) {
      size.slow += dt;
      size.fast = 0;
    } else if (size.avg < 1 / 56) {
      size.fast += dt;
      size.slow = 0;
      // Frames run fast: the cuts worked, or whatever capped the rate is gone.
      size.fromCost = 0;
      size.capped = false;
    } else {
      size.slow = 0;
      size.fast = 0;
    }
    if (now - size.changedAt < 1.5) return;
    if (size.slow > 0.75) {
      if (size.capped) return;
      if (size.probedAt && now - size.probedAt < PROBE_WINDOW) {
        // The larger picture that was just tried is too much for this GPU: back to what held,
        // and wait twice as long before asking again.
        size.scale = size.probeScale;
        size.ceiling = size.probeCeiling;
        size.probeWait = Math.min(600, size.probeWait * 2);
        size.probedAt = 0;
        size.changedAt = now;
        size.slow = 0;
        applySize();
        return;
      }
      if (!size.fromCost) {
        size.fromCost = size.cost;
        size.fromScale = size.scale;
        size.fromCeiling = size.ceiling;
        size.fromQuality = size.quality;
      }
      if (size.scale > MIN_SCALE + 0.001) {
        // Remember that this scale was too much, so we do not climb back to it and oscillate.
        size.ceiling = Math.min(size.ceiling, size.scale * 0.93);
        size.scale = Math.max(MIN_SCALE, size.scale * 0.8);
      } else if (settings.quality === 'auto' && size.quality > 0) {
        size.quality -= 1;
        renderer.setQuality(size.quality);
      } else if (size.cost > size.fromCost * 0.9) {
        // Everything was cut and frames are no faster: the rate is limited elsewhere (battery
        // saver, 30 Hz output). Give the picture back and stop until frames run fast again.
        size.scale = size.fromScale;
        size.ceiling = size.fromCeiling;
        if (size.quality !== size.fromQuality) renderer.setQuality((size.quality = size.fromQuality));
        size.capped = true;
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
    } else if (size.fast > size.probeWait && size.ceiling < 1) {
      // A long calm spell at the ceiling: the cut may have come from a passing hitch (another
      // program, a shader being compiled), not from the GPU. Allow one step more: the climb above
      // takes it, and a cut that follows at once undoes it.
      if (size.probedAt) size.probeWait = PROBE_WAIT; // the last try held
      size.probeScale = size.scale;
      size.probeCeiling = size.ceiling;
      size.ceiling = Math.min(1, size.ceiling * 1.15);
      size.probedAt = now;
      size.fast = 0;
    }
  }

  // ── Looking around ─────────────────────────────────────────────────────────────────────────

  const look = { yaw: 0, pitch: 0.02, targetYaw: 0, targetPitch: 0.02, zoom: 1, fitFov: LS.CAMERA.fovY, dragging: false, x: 0, y: 0, drift: 0 };

  // In the hall the music carries the viewer: forward while it plays, back as tension builds, and a
  // fast push through a portal when the drop lands. It stays behind the nearest row of moving
  // heads, whose crossing beams would otherwise fill the lens. In the dome the viewer stands still:
  // there it is the world on the screen that moves.
  const travel = { z: LS.CAMERA.z, x: 0 };

  function updateTravel(dt) {
    const cam = venue.camera();
    let z = cam.z;
    let x = 0;
    let rate = 0.7;
    if (venue.id === 'hall' && !settings.reducedMotion && music.playing) {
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
    view.x = cam.x + travel.x;
    view.y = cam.y;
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
    view.fovY = clamp(look.fitFov * look.zoom, 35, 104);
  }

  function bindLook() {
    VENUES.forEach((v) => bindLookOn(v.canvas));
  }

  function bindLookOn(stage) {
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
      look.targetPitch = clamp(look.targetPitch + (e.clientY - look.y) * radPerPx, venue.pitch[0], venue.pitch[1]);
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
      look.targetPitch = restPitch();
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
      // The system can take the output away (a call, the screen lock, headphones unplugged): show
      // the track as paused then, instead of a frozen show that still claims to play.
      ctx.addEventListener('statechange', () => {
        if (ctx.state !== 'running' && transport.playing) pause();
      });
    }
    return ctx;
  }

  /** iOS/Safari: 'playback' sounds even with the ring switch on silent, but forbids capture. */
  function sessionType(type) {
    try {
      if (navigator.audioSession) navigator.audioSession.type = type;
    } catch (e) {
      /* optional */
    }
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
    sessionType('playback');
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
    // The audio position, not the light clock, which runs late by the sync delay and the output latency:
    // resuming from the light clock would replay (or skip) that much music.
    transport.offset = clamp(transport.offset + Math.max(0, ctx.currentTime - transport.startedAt), 0, track.duration);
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
    if (!wasPlaying) return;
    if (t >= track.duration - 0.05) finish(); // play() would read this position as "start over"
    else play();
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
    $('timeline').tabIndex = next === 'live' ? -1 : 0;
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
    setTimeout(warmVenue, 40); // once the card is painted
  }

  function setProgress(fraction, label) {
    const p = clamp01(fraction);
    $('loading-bar').style.width = (p * 100).toFixed(1) + '%';
    // The label is a live region: only touch it when the stage of the work changes.
    if (label && $('loading-label').textContent !== label) $('loading-label').textContent = label;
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
    const resume = transport.playing; // a file that fails gives the current track back as it was
    pause();
    stopLive();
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
      if (resume) play();
      toast(
        file.size > 80 * 1024 * 1024
          ? "Ce fichier ne peut pas être lu ici. Si c'est un mix de plus d'une heure et demie, il est trop long : essaie un morceau seul. Les titres protégés (Apple Music, Spotify, Deezer) ne passent pas non plus."
          : "Ce fichier ne peut pas être lu. Les titres téléchargés depuis Apple Music, Spotify ou Deezer sont protégés : utilise un MP3, M4A, WAV ou FLAC que tu possèdes."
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
      if (resume) play();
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
      // No reset of the show: the sections are the same, and a reset would park every head on
      // each "10 ms" click, which hides whether the correction helped.
      track.sampler = analyser().createSampler(track.analysis);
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
        !!navigator.userAgentData && // only Chromium captures the sound of a tab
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
        sessionType('auto'); // WebKit refuses the microphone while the session is typed 'playback'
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
    syncShowOpts();
    direct(dt);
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

  const POPOVER_TRIGGER = { settings: 'btn-settings', tempo: 'chip-bpm' };

  function closePopovers() {
    $('settings').hidden = true;
    $('tempo').hidden = true;
    $('btn-settings').setAttribute('aria-expanded', 'false');
    $('chip-bpm').setAttribute('aria-expanded', 'false');
  }

  function togglePopover(id, byKeyboard) {
    const el = $(id);
    const open = el.hidden;
    closePopovers();
    layoutPopovers();
    el.hidden = !open;
    $(POPOVER_TRIGGER[id]).setAttribute('aria-expanded', String(open));
    // Someone who opened it from the keyboard continues inside it, not three stops further.
    if (open && byKeyboard) {
      const controls = el.querySelectorAll('input:not([disabled]), select:not([disabled]), button:not([disabled])');
      for (let i = 0; i < controls.length; i++) {
        if (!controls[i].getClientRects().length) continue; // inside a hidden field
        controls[i].focus();
        break;
      }
    }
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
        $('timeline').setAttribute('aria-valuetext', formatTime(t) + ' sur ' + formatTime(track.duration));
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
    let resumeAfter = false;
    let lastSeek = 0;
    let lastX = NaN; // where the last applied seek was asked
    const seekTo = (e, force) => {
      if (mode !== 'track' || !track) return;
      const now = performance.now();
      if (!force && now - lastSeek < 90) return; // each seek restarts the audio source
      if (Math.abs(e.clientX - lastX) < 1) return; // same place: do not restart the audio again
      lastSeek = now;
      lastX = e.clientX;
      const rect = canvas.getBoundingClientRect();
      seek(clamp01((e.clientX - rect.left) / Math.max(1, rect.width)) * track.duration);
      drawTimeline();
    };
    canvas.addEventListener('pointerdown', (e) => {
      wakeAudio();
      scrubbing = true;
      resumeAfter = transport.playing;
      lastX = NaN;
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
      // A scrub that ran past the end stopped the track: coming back from there resumes it.
      if (scrubbing && resumeAfter && track && !transport.playing && transport.offset < track.duration - 0.05) play();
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
    $('set-sync').value = String(settings.syncMs);
    $('out-sync').textContent = (settings.syncMs > 0 ? '+' : '') + settings.syncMs + ' ms';
    $('set-quality').value = settings.quality;
    const palette = $('set-palette');
    if (Array.prototype.some.call(palette.options, (o) => o.value === settings.palette)) palette.value = settings.palette;
    else {
      settings.palette = 'auto';
      palette.value = 'auto';
    }
    if (venue) $('set-venue').value = venue.id;
    const rooms = $('start-venue').querySelectorAll('[data-venue]');
    for (let i = 0; i < rooms.length; i++) {
      const room = VENUES.find((v) => v.id === rooms[i].dataset.venue);
      rooms[i].setAttribute('aria-pressed', String(room === venue));
      rooms[i].disabled = !!room.failed;
    }
  }

  /** The colour choices are those of the director of the room on screen. */
  function fillPalettes() {
    const select = $('set-palette');
    while (select.options.length > 1) select.remove(1);
    const palettes = (venue && venue.directors().PALETTES) || [];
    for (let i = 0; i < palettes.length; i++) {
      const option = document.createElement('option');
      option.value = palettes[i].id;
      option.textContent = palettes[i].label;
      select.appendChild(option);
    }
  }

  function bindSettings() {
    const select = $('set-palette');
    // Rooms: a pair of buttons on the start card and a list in the settings, when there is a choice.
    const rooms = usableVenues();
    $('start-venue').hidden = $('field-venue').hidden = rooms.length < 2;
    for (let i = 0; i < rooms.length; i++) {
      const option = document.createElement('option');
      option.value = rooms[i].id;
      option.textContent = rooms[i].label + ' — ' + rooms[i].detail;
      $('set-venue').appendChild(option);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'chip';
      button.dataset.venue = rooms[i].id;
      button.textContent = rooms[i].label;
      $('start-venue').appendChild(button);
    }
    $('set-venue').addEventListener('change', (e) => chooseVenue(e.target.value));
    $('start-venue').addEventListener('click', (e) => {
      const button = e.target.closest('[data-venue]');
      if (button) chooseVenue(button.dataset.venue);
    });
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
      if (settings.strobe) settings.reducedMotion = false; // the two exclude each other, in both directions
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
    // A click whose detail is 0 comes from the keyboard.
    $('btn-settings').addEventListener('click', (e) => togglePopover('settings', e.detail === 0));
    $('chip-bpm').addEventListener('click', (e) => mode === 'track' && togglePopover('tempo', e.detail === 0));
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

    // A button pressed with the mouse or a finger must not keep the focus: Space would press it
    // again instead of pausing. Keyboard activation (detail 0) keeps its place.
    document.addEventListener('click', (e) => {
      const button = e.detail > 0 && e.target.closest && e.target.closest('button');
      if (button) button.blur();
    });

    // Clicking the room closes an open popover.
    VENUES.forEach((v) => v.canvas.addEventListener('pointerdown', closePopovers));

    // A tap that wakes the faded chrome must not also press the button that was hidden under the
    // finger. Registered in the capture phase, to read the faded state before it is cleared below.
    let wakingTap = false;
    window.addEventListener(
      'pointerdown',
      () => {
        wakingTap = document.body.classList.contains('immersed');
      },
      true
    );
    window.addEventListener(
      'click',
      (e) => {
        if (wakingTap && e.detail > 0 && e.target.closest && e.target.closest('.chrome')) {
          e.preventDefault();
          e.stopPropagation();
        }
        wakingTap = false;
      },
      true
    );

    ['pointermove', 'pointerdown', 'keydown', 'touchstart'].forEach((type) =>
      window.addEventListener(type, noteActivity, { passive: true })
    );

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        // Closing from inside a popover hands the focus back to the button that opened it.
        const inside = document.activeElement && document.activeElement.closest('.popover');
        closePopovers();
        if (inside) $(POPOVER_TRIGGER[inside.id]).focus();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return; // browser and system shortcuts are not ours
      // Keys typed into a control belong to that control.
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === ' ' || e.key === 'k') {
        if (tag === 'BUTTON') return; // the button handles its own activation
        if (mode === 'track') {
          e.preventDefault();
          if (!e.repeat) togglePlay(); // a held key must not toggle thirty times a second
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
      forgetFrameTimes(0);
      applySize();
      drawTimeline();
      layoutPopovers();
    });
    document.addEventListener('visibilitychange', () => {
      // A hidden tab stops drawing; do not read the long gap as a slow GPU when it comes back.
      size.slow = 0;
      size.fast = 0;
      size.avg = 1 / 60;
      size.at = 0;
      // The browser drops the wake lock of a hidden tab: take it back, in live mode too.
      if (!document.hidden && (transport.playing || mode === 'live')) holdScreen(true);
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
    // A fresh director: reset() may keep clocks and phases, and a still must not depend on the past.
    venue.director = director = venue.directors().create({ seed: 1 });
    calm.state = null;
    view.yaw = 0;
    view.pitch = restPitch();
    view.fovY = look.fitFov;
    travel.z = venue.camera().z;
    travel.x = 0;
    if (mode === 'track' && track) {
      track.sampler.reset();
      for (let s = 0; s < t; s += step) {
        track.sampler.sample(s, music);
        music.playing = true;
        music.live = false;
        direct(step);
        updateTravel(step);
      }
      track.sampler.sample(t, music);
      music.playing = true;
      music.live = false;
    } else {
      music.playing = false;
      music.live = false;
      for (let s = 0; s < t; s += step) direct(step);
    }
    direct(step);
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
    if (!ok) {
      $('start').hidden = true; // nothing behind the message may be reached
      return;
    }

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
    view,
    /** The state the director writes for the room on screen (a RigState in the hall, a DomeState in the dome). */
    get rig() {
      return rig;
    },
    get venue() {
      return venue ? venue.id : '';
    },
    get venues() {
      return usableVenues().map((v) => v.id);
    },
    /** The canvas of the room on screen. */
    get canvas() {
      return venue ? venue.canvas : null;
    },
    get renderer() {
      return renderer;
    },
    setVenue: chooseVenue,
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
