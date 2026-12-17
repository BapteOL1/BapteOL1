/*
 * Voir la musique — dome-renderer.js
 * Draws « le Dôme » and every fixture of a DomeState with WebGL2: one full-screen fragment shader
 * (dome-shaders.js), closed-form geometry, no meshes. Like the renderer of the first venue it is
 * deliberately dumb: it shows whatever the DomeState says and contains no show logic.
 *
 *   LS.domeRenderer.create(canvas, opts) → renderer
 *       opts.quality                0 | 1 | 2, default 1.
 *       opts.preserveDrawingBuffer  default false (set it to read the canvas back outside a frame).
 *       opts.minHorizontalFov       degrees, default 50; 0 disables. See render().
 *       opts.debugNaN               default false. Diagnostic build of the shader: a pixel whose light
 *                                   came out NaN, infinite or negative is painted pure magenta
 *                                   (255, 0, 255) instead of being silently dropped.
 *       Throws an Error whose message starts with "webgl2-unavailable" when there is no WebGL2
 *       context, and an Error whose message starts with "shader-failed" and contains the driver log
 *       when one of its own shaders fails to compile or link.
 *
 *   renderer.resize(widthPx, heightPx)
 *       Drawing-buffer size in device pixels. The caller owns the CSS size and the pixel ratio.
 *   renderer.setQuality(q) → boolean
 *       0 = low (phones), 1 = medium, 2 = high. Variants are compiled on first use and kept; where the
 *       browser compiles in the background the switch happens a few frames later and the previous
 *       variant keeps drawing meanwhile (info.quality is the variant on screen, info.requestedQuality
 *       the one asked for). Forwarded to the screen at once. Returns false (and stays on the previous
 *       variant, log in info.lastError) if the variant is known not to compile.
 *   renderer.warmUp()
 *       Compiles every shader now: the three variants of the venue, and the scenes of the screen
 *       (screen.warmUp()). Meant to be called while a track loads.
 *   renderer.render(dome, view, timeSec) → boolean (false when nothing could be drawn: context lost)
 *       view = {x, y, z, yaw, pitch, roll, fovY}; missing or non-finite fields fall back to
 *       LS.DOME.camera (yaw 0, roll 0). Forward = (sin(yaw)·cos(pitch), sin(pitch), −cos(yaw)·cos(pitch));
 *       positive roll tilts the camera clockwise. fovY is in degrees and is multiplied by dome.camFov.
 *       On a viewport so narrow that the horizontal field of view would drop below
 *       opts.minHorizontalFov, the vertical one is widened to keep that minimum.
 *       timeSec drives the haze drift, the grain and the camera shake; the frame is a pure function of
 *       (dome, view, timeSec, size, quality).
 *   renderer.dispose()
 *   renderer.info
 *       {vendor, renderer, version, quality, requestedQuality, width, height, contextLost,
 *        parallelCompile, compileMs[3], lastError, debugNaN, litBeams, litLasers, litBlinders,
 *        screen, screenError, mapWidth, mapHeight}
 *       screen is "module" when LS.domeScreen draws the dome map, "test-card" when the renderer
 *       draws the test card of the contract itself: because LS.domeScreen is not loaded, threw at
 *       creation or failed in render (screenError then holds the message).
 *
 * Per frame, in JS: everything that does not depend on the pixel. Dark fixtures are dropped and the
 * lit ones compacted, so the shader loops only over what is on. Nothing is allocated in render().
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});

  const NOISE_SIZE = 64;
  const DEG = Math.PI / 180;
  const TAU = Math.PI * 2;
  // The haze drifts with speeds that are multiples of 0.001 texture periods per second, so wrapping
  // the clock at 1000 s is seamless and keeps the shader's float precision for hours-long sessions.
  const TIME_WRAP = 1000;
  // The crowd's motion has periods of 1, 2, 4 … beats: wrapping the beat counter here is seamless.
  const BEAT_WRAP = 1024;
  /** Size of the dome map per quality level (the contract). */
  const MAP_SIZES = [
    [1024, 256],
    [2048, 512],
    [4096, 1024],
  ];

  const UNIFORMS = [
    'uRes', 'uCamPos', 'uCamRight', 'uCamUp', 'uCamFwd', 'uPixAngle', 'uTime', 'uHaze', 'uExposure',
    'uAmbientHaze', 'uMap', 'uProbe', 'uMapPrm', 'uCrowd', 'uBeamCount', 'uBeamPos', 'uBeamDir', 'uBeamCol',
    'uLaserCount', 'uLaserPos', 'uLaserD', 'uLaserS', 'uLaserN', 'uLaserCol', 'uLaserPrm',
    'uBlinderCount', 'uBlinder', 'uBlinderCol', 'uFlash', 'uNoiseTex',
  ];

  let noiseCache = null; // shared by every renderer: the volume is deterministic

  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  /** v if it is a finite number, else the fallback. */
  const num = (v, fallback) => (typeof v === 'number' && v - v === 0 ? v : fallback);
  /** A light level: finite, non-negative, capped (NaN and negatives become 0). */
  const level = (v, cap) => (v > 0 ? (v < cap ? v : cap) : 0);
  // Stands in for any array missing from a state: every read then yields "dark" or the default.
  const EMPTY = new Float32Array(0);
  const message = (e) => String((e && e.message) || e);

  function create(canvas, opts) {
    opts = opts || {};
    const DOME = LS.DOME;
    const CAMERA = DOME.camera;
    const shaders = LS.domeShaders;

    const NB = DOME.beams.length;
    const NL = DOME.lasers.length;
    const NBL = DOME.blinders.length;
    const minHFov = clamp(num(opts.minHorizontalFov, 50), 0, 120);
    const shaderOptions = { debugNaN: !!opts.debugNaN };
    const PROBE = shaders.PROBE_SIZE;

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: !!opts.preserveDrawingBuffer,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('webgl2-unavailable: this browser or device cannot create a WebGL2 context');

    // ── Per-frame scratch (allocated once) ────────────────────────────────────────────────────
    const beamPos = new Float32Array(NB * 4);
    const beamDir = new Float32Array(NB * 3);
    const beamCol = new Float32Array(NB * 3);
    const laserPos = new Float32Array(NL * 3);
    const laserD = new Float32Array(NL * 3);
    const laserS = new Float32Array(NL * 3);
    const laserN = new Float32Array(NL * 3);
    const laserCol = new Float32Array(NL * 3);
    const laserPrm = new Float32Array(NL * 4);
    const blinder = new Float32Array(NBL * 4);
    const ambient = new Float32Array(3);
    const darkDome = LS.createDomeState();

    const info = {
      vendor: '',
      renderer: '',
      version: '',
      quality: -1,
      requestedQuality: clamp(Math.round(num(opts.quality, 1)), 0, shaders.QUALITIES - 1),
      width: canvas.width,
      height: canvas.height,
      contextLost: false,
      parallelCompile: false,
      compileMs: [0, 0, 0],
      lastError: '',
      debugNaN: shaderOptions.debugNaN,
      litBeams: 0,
      litLasers: 0,
      litBlinders: 0,
      screen: 'test-card',
      screenError: '',
      mapWidth: 0,
      mapHeight: 0,
    };

    // ── GL objects (rebuilt after a context loss) ─────────────────────────────────────────────
    let programs = [null, null, null]; // per quality: {program, vs, fs, state, uniforms, startedAt}
    let probeProgram = null; // {program, uniforms}
    let cardProgram = null;
    let noiseTex = null;
    let probeTex = null;
    let probeFbo = null;
    let cardTex = null; // the renderer's own dome map (test card), created when first needed
    let cardFbo = null;
    let cardQuality = -1;
    let mapSampler = null;
    let probeSampler = null;
    let vao = null;
    let parallelExt = null;
    let maxDim = 4096;
    let maxTex = 4096;
    let lost = false;
    let disposed = false;

    // ── The screen ────────────────────────────────────────────────────────────────────────────
    let screen = null; // the LS.domeScreen instance, or null: the renderer then shows its test card
    let checkedTex = null; // the screen texture whose mip chain was last inspected …
    let checkedLods = 0; // … its last mip level …
    let ownMips = false; // … and whether the renderer has to build the chain itself

    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

    function compile(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    }

    function startProgram(quality) {
      const src = shaders.build(DOME, quality, shaderOptions);
      const vs = compile(gl.VERTEX_SHADER, src.vertex);
      const fs = compile(gl.FRAGMENT_SHADER, src.fragment);
      const program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      // No status query here: it would block until the driver is done.
      return { program, vs, fs, state: 'pending', uniforms: null, startedAt: now(), quality, error: '' };
    }

    /** Wait for the link if needed, check it, look the uniforms up. Sets entry.state to 'ready' or 'failed'. */
    function finishProgram(entry) {
      if (!gl.getProgramParameter(entry.program, gl.LINK_STATUS) && !gl.isContextLost()) {
        entry.error =
          'shader-failed (quality ' + entry.quality + ')\n' +
          'link: ' + (gl.getProgramInfoLog(entry.program) || '') + '\n' +
          'vertex: ' + (gl.getShaderInfoLog(entry.vs) || '') + '\n' +
          'fragment: ' + (gl.getShaderInfoLog(entry.fs) || '');
        entry.state = 'failed';
        gl.deleteProgram(entry.program);
        gl.deleteShader(entry.vs);
        gl.deleteShader(entry.fs);
        entry.program = entry.vs = entry.fs = null;
        info.lastError = entry.error;
        return;
      }
      const u = {};
      for (let i = 0; i < UNIFORMS.length; i++) u[UNIFORMS[i]] = gl.getUniformLocation(entry.program, UNIFORMS[i]);
      entry.uniforms = u;
      gl.useProgram(entry.program);
      gl.uniform1i(u.uMap, 0);
      gl.uniform1i(u.uProbe, 1);
      gl.uniform1i(u.uNoiseTex, 2);
      gl.detachShader(entry.program, entry.vs);
      gl.detachShader(entry.program, entry.fs);
      gl.deleteShader(entry.vs);
      gl.deleteShader(entry.fs);
      entry.vs = entry.fs = null;
      entry.state = 'ready';
      info.compileMs[entry.quality] = Math.round(now() - entry.startedAt);
    }

    /** The program of a quality level, compiling it if needed. `blocking` waits for the driver. */
    function program(quality, blocking) {
      let entry = programs[quality];
      if (!entry) entry = programs[quality] = startProgram(quality);
      if (entry.state === 'pending') {
        if (blocking || !parallelExt || gl.getProgramParameter(entry.program, parallelExt.COMPLETION_STATUS_KHR)) {
          finishProgram(entry);
        }
      }
      return entry;
    }

    /** A small helper program (probe, test card), compiled at once. Throws "shader-failed". */
    function smallProgram(name, src, uniformNames) {
      const vs = compile(gl.VERTEX_SHADER, src.vertex);
      const fs = compile(gl.FRAGMENT_SHADER, src.fragment);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
        const log =
          'shader-failed (' + name + ')\n' +
          'link: ' + (gl.getProgramInfoLog(prog) || '') + '\n' +
          'vertex: ' + (gl.getShaderInfoLog(vs) || '') + '\n' +
          'fragment: ' + (gl.getShaderInfoLog(fs) || '');
        gl.deleteProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        info.lastError = log;
        throw new Error(log);
      }
      gl.detachShader(prog, vs);
      gl.detachShader(prog, fs);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      const uniforms = {};
      for (let i = 0; i < uniformNames.length; i++) uniforms[uniformNames[i]] = gl.getUniformLocation(prog, uniformNames[i]);
      return { program: prog, uniforms };
    }

    const mipLevels = (width, height) => Math.floor(Math.log2(Math.max(width, height))) + 1;

    /** An sRGB texture with its whole mip chain, and a framebuffer that draws into its first level. */
    function makeTarget(width, height) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, mipLevels(width, height), gl.SRGB8_ALPHA8, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { tex, fbo };
    }

    function makeSampler(wrapS) {
      const s = gl.createSampler();
      gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrapS);
      gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return s;
    }

    /**
     * Everything the renderer relies on, set from scratch: the screen module shares the context and
     * may leave any of it changed.
     */
    function applyState() {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(vao);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.RASTERIZER_DISCARD);
      gl.disable(gl.SAMPLE_COVERAGE);
      gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.colorMask(true, true, true, true);
      gl.depthMask(false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    }

    /** Leave the context as a guest would: no sampler object, vertex array or program of ours bound. */
    function releaseState() {
      gl.bindSampler(0, null);
      gl.bindSampler(1, null);
      gl.bindSampler(2, null);
      gl.bindVertexArray(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
    }

    function initGL() {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      info.vendor = String(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) || '');
      info.renderer = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
      info.version = String(gl.getParameter(gl.VERSION) || '');
      parallelExt = gl.getExtension('KHR_parallel_shader_compile');
      info.parallelCompile = !!parallelExt;
      const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
      maxDim = Math.min(dims ? Math.min(dims[0], dims[1]) : 4096, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 4096);
      maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;

      vao = gl.createVertexArray();
      applyState();

      if (!noiseCache) noiseCache = shaders.buildNoise(NOISE_SIZE);
      noiseTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, noiseTex);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RG8, NOISE_SIZE, NOISE_SIZE, NOISE_SIZE, 0, gl.RG, gl.UNSIGNED_BYTE, noiseCache);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);

      const probe = makeTarget(PROBE, PROBE);
      probeTex = probe.tex;
      probeFbo = probe.fbo;
      mapSampler = makeSampler(gl.REPEAT);
      probeSampler = makeSampler(gl.CLAMP_TO_EDGE);

      programs = [null, null, null];
      probeProgram = cardProgram = null;
      cardTex = cardFbo = null;
      cardQuality = -1;
      checkedTex = null;
      info.quality = -1;
    }

    /** The helper programs. Throws "shader-failed". */
    function initHelpers() {
      probeProgram = smallProgram('probe', shaders.buildProbe(), ['uMap', 'uLod']);
      cardProgram = smallProgram('test card', shaders.buildCard(), ['uSize']);
    }

    function createScreen() {
      screen = null;
      checkedTex = null;
      info.screen = 'test-card';
      if (!LS.domeScreen || typeof LS.domeScreen.create !== 'function') {
        info.screenError = 'LS.domeScreen is not loaded';
        return;
      }
      try {
        const s = LS.domeScreen.create(gl, { quality: info.requestedQuality });
        if (!s || typeof s.render !== 'function') throw new Error('LS.domeScreen.create returned no screen');
        screen = s;
        info.screen = 'module';
        info.screenError = '';
      } catch (e) {
        info.screenError = message(e) || 'LS.domeScreen.create failed';
      }
    }

    /** The screen module failed: drop it for good and show the test card instead. */
    function failScreen(e) {
      const failed = screen;
      screen = null;
      checkedTex = null;
      info.screen = 'test-card';
      info.screenError = message(e) || 'LS.domeScreen failed';
      try {
        if (failed && typeof failed.dispose === 'function') failed.dispose();
      } catch (err) {
        /* nothing left to free */
      }
    }

    /** The renderer's own dome map: the test card, at the size of the requested quality. */
    function ensureCard() {
      const q = info.requestedQuality;
      if (cardTex && cardQuality === q) return;
      if (cardTex) {
        gl.deleteTexture(cardTex);
        gl.deleteFramebuffer(cardFbo);
      }
      const width = Math.min(MAP_SIZES[q][0], maxTex);
      const height = Math.min(MAP_SIZES[q][1], maxTex);
      gl.activeTexture(gl.TEXTURE0);
      const target = makeTarget(width, height);
      cardTex = target.tex;
      cardFbo = target.fbo;
      cardQuality = q;
      cardTex.__w = width;
      cardTex.__h = height;
      gl.bindFramebuffer(gl.FRAMEBUFFER, cardFbo);
      gl.viewport(0, 0, width, height);
      gl.useProgram(cardProgram.program);
      gl.uniform2f(cardProgram.uniforms.uSize, width, height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, cardTex);
      gl.generateMipmap(gl.TEXTURE_2D);
    }

    /**
     * How many mip levels the screen's texture really has. The contract says the screen rebuilds
     * the whole chain after every render; a texture allocated without one (or one whose storage
     * cannot be inspected) must not turn the venue black, so the renderer builds it in that case.
     */
    function inspectMap(tex, width, height) {
      checkedTex = tex;
      const full = mipLevels(width, height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const immutable = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_IMMUTABLE_LEVELS) | 0;
      if (immutable > 0) {
        checkedLods = immutable - 1;
        ownMips = false;
      } else {
        checkedLods = full - 1;
        ownMips = true;
      }
    }

    // ── Context loss ──────────────────────────────────────────────────────────────────────────
    function onContextLost(event) {
      event.preventDefault(); // tells the browser we want the context back
      lost = true;
      info.contextLost = true;
      programs = [null, null, null];
      probeProgram = cardProgram = null;
      noiseTex = probeTex = probeFbo = cardTex = cardFbo = mapSampler = probeSampler = vao = null;
      cardQuality = -1;
      screen = null; // its GL objects died with the context
      checkedTex = null;
      info.quality = -1;
    }

    function onContextRestored() {
      if (disposed) return;
      lost = false;
      info.contextLost = false;
      try {
        initGL();
        initHelpers();
        const entry = program(info.requestedQuality, true);
        if (entry.state === 'ready') info.quality = info.requestedQuality;
        createScreen();
        applyState();
        releaseState();
      } catch (e) {
        info.lastError = message(e);
      }
    }

    canvas.addEventListener('webglcontextlost', onContextLost, false);
    canvas.addEventListener('webglcontextrestored', onContextRestored, false);

    // ── First program: blocking, so that a broken shader is reported by create() ──────────────
    try {
      initGL();
      initHelpers();
      const entry = program(info.requestedQuality, true);
      if (entry.state !== 'ready') throw new Error(entry.error || 'shader-failed');
      info.quality = info.requestedQuality;
    } catch (e) {
      canvas.removeEventListener('webglcontextlost', onContextLost, false);
      canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
      throw e;
    }
    createScreen();
    applyState();
    releaseState();

    // ── Public API ────────────────────────────────────────────────────────────────────────────
    function resize(widthPx, heightPx) {
      if (disposed) return;
      const w = clamp(Math.round(num(widthPx, canvas.width)), 1, maxDim);
      const h = clamp(Math.round(num(heightPx, canvas.height)), 1, maxDim);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      info.width = w;
      info.height = h;
    }

    function setQuality(q) {
      if (disposed) return false;
      const quality = clamp(Math.round(num(q, 1)), 0, shaders.QUALITIES - 1);
      if (lost) {
        info.requestedQuality = quality; // compiled when the context comes back
        return true;
      }
      const entry = program(quality, false);
      if (entry.state === 'failed') return false;
      info.requestedQuality = quality;
      if (entry.state === 'ready') info.quality = quality;
      if (screen && typeof screen.setQuality === 'function') {
        try {
          screen.setQuality(quality);
        } catch (e) {
          failScreen(e);
        }
        applyState();
        releaseState();
      }
      return true;
    }

    function warmUp() {
      if (disposed || lost || gl.isContextLost()) return;
      // The variant on screen first, then the others: where the browser compiles in the background
      // they are simply started; elsewhere they are compiled here and now.
      program(info.requestedQuality, true);
      for (let q = 0; q < shaders.QUALITIES; q++) program(q, !parallelExt);
      if (screen && typeof screen.warmUp === 'function') {
        try {
          screen.warmUp();
        } catch (e) {
          failScreen(e);
        }
      }
      applyState();
      releaseState();
    }

    /** Fills the camera uniforms of the program in use. */
    function setCamera(u, dome, view, t, width, height) {
      let x = num(view && view.x, CAMERA.x);
      let y = num(view && view.y, CAMERA.y);
      let z = num(view && view.z, CAMERA.z);
      let yaw = num(view && view.yaw, 0);
      let pitch = num(view && view.pitch, num(CAMERA.pitch, 0));
      let roll = num(view && view.roll, 0);
      const fovY = clamp(num(view && view.fovY, CAMERA.fovY) * num(dome.camFov, 1), 5, 150);

      // Shake: a few incommensurate sines. Smooth, never visibly periodic, deterministic in t.
      const shake = clamp(num(dome.camShake, 0), 0, 1);
      if (shake > 0) {
        yaw += shake * 0.0055 * (Math.sin(t * 37.1) + 0.6 * Math.sin(t * 59.3 + 1.7));
        pitch += shake * 0.0045 * (Math.sin(t * 43.7 + 0.5) + 0.6 * Math.sin(t * 67.9 + 2.9));
        roll += shake * 0.0075 * (Math.sin(t * 29.3 + 4.1) + 0.5 * Math.sin(t * 53.1 + 0.3));
        x += shake * 0.012 * Math.sin(t * 31.7 + 2.2);
        y += shake * 0.012 * Math.sin(t * 41.3 + 5.1);
      }

      // The model assumes an eye inside the dome and above the floor.
      y = Math.max(y, 0.05);
      const reach = DOME.radius - 0.5;
      const dist = Math.sqrt(x * x + y * y + z * z);
      if (dist > reach) {
        const k = reach / dist;
        x *= k;
        y = Math.max(y * k, 0.05);
        z *= k;
      }

      const aspect = width / height;
      let tanY = Math.tan(fovY * 0.5 * DEG);
      if (minHFov > 0) {
        const tanMin = Math.tan(minHFov * 0.5 * DEG);
        if (tanY * aspect < tanMin) tanY = Math.min(tanMin / aspect, Math.tan(75 * DEG));
      }
      const tanX = tanY * aspect;

      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      const cr = Math.cos(roll);
      const sr = Math.sin(roll);
      // forward, and the unrolled right / up vectors
      const fx = sy * cp;
      const fy = sp;
      const fz = -cy * cp;
      const rx = cy;
      const rz = sy;
      const ux = -sy * sp;
      const uy = cp;
      const uz = cy * sp;

      gl.uniform3f(u.uCamPos, x, y, z);
      gl.uniform3f(u.uCamFwd, fx, fy, fz);
      gl.uniform3f(u.uCamRight, (rx * cr - ux * sr) * tanX, -uy * sr * tanX, (rz * cr - uz * sr) * tanX);
      gl.uniform3f(u.uCamUp, (rx * sr + ux * cr) * tanY, uy * cr * tanY, (rz * sr + uz * cr) * tanY);
      gl.uniform1f(u.uPixAngle, (2 * tanY) / height);
    }

    function render(domeIn, view, timeSec) {
      if (disposed || lost || gl.isContextLost()) return false;
      const dome = domeIn || darkDome;
      const t = num(timeSec, 0);

      // Program: switch to the requested quality as soon as it is compiled.
      let entry = null;
      if (info.requestedQuality !== info.quality) {
        entry = program(info.requestedQuality, false);
        if (entry.state === 'ready') info.quality = info.requestedQuality;
        else if (entry.state === 'failed') info.requestedQuality = info.quality;
      }
      entry = info.quality >= 0 ? programs[info.quality] : null;
      if (!entry || entry.state !== 'ready') return false;
      const u = entry.uniforms;

      // 1. The content of the screen: the module's dome map, or our own test card.
      let mapTex = null;
      let mapW = 0;
      let mapH = 0;
      if (screen) {
        try {
          screen.render(dome);
          mapTex = screen.texture;
          mapW = screen.width | 0;
          mapH = screen.height | 0;
          if (!mapTex || !(mapW > 0) || !(mapH > 0)) throw new Error('LS.domeScreen gave no texture');
        } catch (e) {
          failScreen(e);
          mapTex = null;
        }
      }
      applyState();
      let mapLods = 0;
      if (mapTex) {
        if (mapTex !== checkedTex) inspectMap(mapTex, mapW, mapH);
        mapLods = checkedLods;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, mapTex);
        if (ownMips) gl.generateMipmap(gl.TEXTURE_2D);
      } else {
        ensureCard();
        mapTex = cardTex;
        mapW = cardTex.__w;
        mapH = cardTex.__h;
        mapLods = mipLevels(mapW, mapH) - 1;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, mapTex);
      }
      info.mapWidth = mapW;
      info.mapHeight = mapH;
      const texelsPerRadian = mapH / (Math.PI / 2);

      // 2. The fisheye probe: every blurred lookup of the screen reads its mips.
      gl.bindSampler(0, mapSampler);
      gl.bindFramebuffer(gl.FRAMEBUFFER, probeFbo);
      gl.viewport(0, 0, PROBE, PROBE);
      gl.useProgram(probeProgram.program);
      gl.uniform1i(probeProgram.uniforms.uMap, 0);
      const probeTexel = Math.PI / (shaders.PROBE_SCALE * PROBE); // radians per probe texel
      gl.uniform1f(probeProgram.uniforms.uLod, clamp(Math.log2(Math.max(probeTexel * texelsPerRadian * 0.5, 1)), 0, mapLods));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, probeTex);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindSampler(1, probeSampler);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_3D, noiseTex);
      gl.bindSampler(2, null);

      // 3. The venue.
      const width = gl.drawingBufferWidth;
      const height = gl.drawingBufferHeight;
      info.width = width;
      info.height = height;

      gl.useProgram(entry.program);
      gl.viewport(0, 0, width, height);
      gl.uniform2f(u.uRes, width, height);
      setCamera(u, dome, view, t, width, height);
      gl.uniform1f(u.uTime, t - Math.floor(t / TIME_WRAP) * TIME_WRAP);
      gl.uniform1f(u.uHaze, clamp(num(dome.haze, 0.6), 0, 2));
      gl.uniform1f(u.uExposure, clamp(num(dome.exposure, 1), 0, 16));
      gl.uniform4f(u.uMapPrm, texelsPerRadian, mapLods, level(dome.screenGain, 16), 0);
      const beat = num(dome.beat, 0);
      gl.uniform2f(u.uCrowd, clamp(num(dome.crowd, 0), 0, 1), beat - Math.floor(beat / BEAT_WRAP) * BEAT_WRAP);

      let ambR = 0;
      let ambG = 0;
      let ambB = 0;

      // Beams: lit ones only.
      let nb = 0;
      const bc = dome.beamColor || EMPTY;
      const bd = dome.beamDir || EMPTY;
      const bs = dome.beamSpread || EMPTY;
      for (let i = 0; i < NB; i++) {
        const o = i * 3;
        const r = level(bc[o], 64);
        const g = level(bc[o + 1], 64);
        const b = level(bc[o + 2], 64);
        if (!(r + g + b > 1e-4)) continue;
        const fixture = DOME.beams[i];
        let dx = num(bd[o], 0);
        let dy = num(bd[o + 1], 0);
        let dz = num(bd[o + 2], 0);
        let len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (!(len > 1e-6)) {
          // no direction given: the parked one
          dx = 0;
          dy = fixture.group === 'floor' ? 1 : -1;
          dz = 0;
          len = 1;
        }
        beamPos[nb * 4] = fixture.x;
        beamPos[nb * 4 + 1] = fixture.y;
        beamPos[nb * 4 + 2] = fixture.z;
        beamPos[nb * 4 + 3] = Math.tan(clamp(num(bs[i], 0.03), 0.003, 0.6));
        beamDir[nb * 3] = dx / len;
        beamDir[nb * 3 + 1] = dy / len;
        beamDir[nb * 3 + 2] = dz / len;
        beamCol[nb * 3] = r;
        beamCol[nb * 3 + 1] = g;
        beamCol[nb * 3 + 2] = b;
        ambR += r * 0.0008;
        ambG += g * 0.0008;
        ambB += b * 0.0008;
        nb++;
      }
      info.litBeams = nb;
      gl.uniform1i(u.uBeamCount, nb);
      if (nb > 0) {
        gl.uniform4fv(u.uBeamPos, beamPos);
        gl.uniform3fv(u.uBeamDir, beamDir);
        gl.uniform3fv(u.uBeamCol, beamCol);
      }

      // Laser fans: lit ones only, with the frame of their plane.
      let nl = 0;
      const lc = dome.laserColor || EMPTY;
      const ld = dome.laserDir || EMPTY;
      const lRoll = dome.laserRoll || EMPTY;
      const lSpread = dome.laserSpread || EMPTY;
      const lCount = dome.laserCount || EMPTY;
      const lPhase = dome.laserPhase || EMPTY;
      for (let i = 0; i < NL; i++) {
        const o = i * 3;
        const r = level(lc[o], 64);
        const g = level(lc[o + 1], 64);
        const b = level(lc[o + 2], 64);
        if (!(r + g + b > 1e-4)) continue;
        let dx = num(ld[o], 0);
        let dy = num(ld[o + 1], 0);
        let dz = num(ld[o + 2], 0);
        let len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (!(len > 1e-6)) {
          dx = 0;
          dy = 0;
          dz = 1;
          len = 1;
        }
        dx /= len;
        dy /= len;
        dz /= len;
        // s0: horizontal, perpendicular to the centre line (up × d). n0 = d × s0.
        let sx = dz;
        let sz = -dx;
        let sl = Math.sqrt(sx * sx + sz * sz);
        if (sl < 1e-5) {
          sx = 1;
          sz = 0;
          sl = 1;
        }
        sx /= sl;
        sz /= sl;
        const n0x = dy * sz;
        const n0y = dz * sx - dx * sz;
        const n0z = -dy * sx;
        const roll = num(lRoll[i], 0);
        const cr = Math.cos(roll);
        const sr = Math.sin(roll);
        const emitter = DOME.lasers[i];
        laserPos[nl * 3] = emitter.x;
        laserPos[nl * 3 + 1] = emitter.y;
        laserPos[nl * 3 + 2] = emitter.z;
        laserD[nl * 3] = dx;
        laserD[nl * 3 + 1] = dy;
        laserD[nl * 3 + 2] = dz;
        laserS[nl * 3] = sx * cr + n0x * sr;
        laserS[nl * 3 + 1] = n0y * sr;
        laserS[nl * 3 + 2] = sz * cr + n0z * sr;
        laserN[nl * 3] = -sx * sr + n0x * cr;
        laserN[nl * 3 + 1] = n0y * cr;
        laserN[nl * 3 + 2] = -sz * sr + n0z * cr;
        laserCol[nl * 3] = r;
        laserCol[nl * 3 + 1] = g;
        laserCol[nl * 3 + 2] = b;
        const count = level(lCount[i], 256);
        const turns = num(lPhase[i], 0) / TAU;
        laserPrm[nl * 4] = clamp(num(lSpread[i], 0.4), 0.005, 1.5);
        laserPrm[nl * 4 + 1] = count < 0.5 ? 0 : count;
        laserPrm[nl * 4 + 2] = turns - Math.floor(turns);
        laserPrm[nl * 4 + 3] = 0;
        ambR += r * 0.001;
        ambG += g * 0.001;
        ambB += b * 0.001;
        nl++;
      }
      info.litLasers = nl;
      gl.uniform1i(u.uLaserCount, nl);
      if (nl > 0) {
        gl.uniform3fv(u.uLaserPos, laserPos);
        gl.uniform3fv(u.uLaserD, laserD);
        gl.uniform3fv(u.uLaserS, laserS);
        gl.uniform3fv(u.uLaserN, laserN);
        gl.uniform3fv(u.uLaserCol, laserCol);
        gl.uniform4fv(u.uLaserPrm, laserPrm);
      }

      // Blinders: lit ones only.
      let nbl = 0;
      const blc = dome.blinderColor || EMPTY;
      const blv = dome.blinder || EMPTY;
      const tintR = level(blc[0], 16);
      const tintG = level(blc[1], 16);
      const tintB = level(blc[2], 16);
      for (let i = 0; i < NBL; i++) {
        const v = level(blv[i], 16);
        if (!(v > 1e-4)) continue;
        const lamp = DOME.blinders[i];
        blinder[nbl * 4] = lamp.x;
        blinder[nbl * 4 + 1] = lamp.y;
        blinder[nbl * 4 + 2] = lamp.z;
        blinder[nbl * 4 + 3] = v;
        ambR += v * tintR * 0.004;
        ambG += v * tintG * 0.004;
        ambB += v * tintB * 0.004;
        nbl++;
      }
      if (tintR + tintG + tintB <= 0) nbl = 0;
      info.litBlinders = nbl;
      gl.uniform1i(u.uBlinderCount, nbl);
      if (nbl > 0) {
        gl.uniform4fv(u.uBlinder, blinder);
        gl.uniform3f(u.uBlinderCol, tintR, tintG, tintB);
      }

      const fl = dome.flash || EMPTY;
      gl.uniform3f(u.uFlash, level(fl[0], 64), level(fl[1], 64), level(fl[2], 64));

      ambient[0] = ambR;
      ambient[1] = ambG;
      ambient[2] = ambB;
      gl.uniform3fv(u.uAmbientHaze, ambient);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
      releaseState();
      return true;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('webglcontextlost', onContextLost, false);
      canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
      if (screen) {
        try {
          if (typeof screen.dispose === 'function') screen.dispose();
        } catch (e) {
          /* nothing left to free */
        }
      }
      screen = null;
      if (!lost && !gl.isContextLost()) {
        for (let q = 0; q < programs.length; q++) {
          const entry = programs[q];
          if (!entry) continue;
          if (entry.program) gl.deleteProgram(entry.program);
          if (entry.vs) gl.deleteShader(entry.vs);
          if (entry.fs) gl.deleteShader(entry.fs);
        }
        if (probeProgram) gl.deleteProgram(probeProgram.program);
        if (cardProgram) gl.deleteProgram(cardProgram.program);
        gl.deleteTexture(noiseTex);
        gl.deleteTexture(probeTex);
        gl.deleteFramebuffer(probeFbo);
        if (cardTex) gl.deleteTexture(cardTex);
        if (cardFbo) gl.deleteFramebuffer(cardFbo);
        gl.deleteSampler(mapSampler);
        gl.deleteSampler(probeSampler);
        gl.deleteVertexArray(vao);
      }
      programs = [null, null, null];
      probeProgram = cardProgram = null;
      noiseTex = probeTex = probeFbo = cardTex = cardFbo = mapSampler = probeSampler = vao = null;
      info.quality = -1;
    }

    return { resize, setQuality, render, warmUp, dispose, info };
  }

  LS.domeRenderer = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
