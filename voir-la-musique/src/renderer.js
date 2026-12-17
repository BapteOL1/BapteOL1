/*
 * Voir la musique — renderer.js
 * Draws the hall and every fixture of a RigState with WebGL2: one full-screen fragment shader
 * (shaders.js), closed-form geometry, no meshes. The renderer is deliberately dumb: it shows
 * whatever the RigState says and contains no show logic.
 *
 *   LS.renderer.create(canvas, opts) → renderer
 *       opts.quality                0 | 1 | 2, default 1.
 *       opts.preserveDrawingBuffer  default false (set it to read the canvas back outside a frame).
 *       opts.minHorizontalFov       degrees, default 50; 0 disables. See render().
 *       Throws an Error whose message starts with "webgl2-unavailable" when there is no WebGL2
 *       context, and an Error whose message starts with "shader-failed" and contains the driver log
 *       when a shader fails to compile or link.
 *
 *   renderer.resize(widthPx, heightPx)
 *       Drawing-buffer size in device pixels. The caller owns the CSS size, the device pixel ratio
 *       and any dynamic resolution; this only sets canvas.width / height.
 *   renderer.setQuality(q) → boolean
 *       0 = low (phones), 1 = medium, 2 = high. Variants are compiled on first use and kept. Where the
 *       browser can compile in the background (KHR_parallel_shader_compile) the switch happens a few
 *       frames later without a hitch, and the previous variant keeps drawing meanwhile: info.quality
 *       is the variant on screen, info.requestedQuality the one asked for. Returns false (and stays on
 *       the previous variant, log in info.lastError) if the variant is known not to compile.
 *   renderer.render(rig, view, timeSec) → boolean (false when nothing could be drawn: context lost)
 *       view = {x, y, z, yaw, pitch, roll, fovY}; missing or non-finite fields fall back to LS.CAMERA.
 *       Forward = (sin(yaw)·cos(pitch), sin(pitch), −cos(yaw)·cos(pitch)); positive roll tilts the
 *       camera clockwise (the horizon turns counter-clockwise on screen). fovY is in degrees and is
 *       multiplied by rig.camFov. On a viewport so narrow that the horizontal field of view would drop
 *       below opts.minHorizontalFov, the vertical one is widened to keep that minimum, so that a phone
 *       held upright still sees the walls of the hall.
 *       timeSec drives the haze drift and the camera shake; the frame is a pure function of
 *       (rig, view, timeSec, size, quality).
 *   renderer.dispose()
 *   renderer.info
 *       {vendor, renderer, version, quality, requestedQuality, width, height, contextLost,
 *        parallelCompile, compileMs[3], lastError, litBeams, litPortals, litLasers, litBlinders}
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

  const UNIFORMS = [
    'uRes', 'uCamPos', 'uCamRight', 'uCamUp', 'uCamFwd', 'uPixAngle', 'uTime', 'uHaze', 'uExposure',
    'uAmbientHaze', 'uBeamCount', 'uBeamPos', 'uBeamDir', 'uBeamCol', 'uPortal', 'uPortalTex',
    'uPortalBlurTex', 'uWallTex', 'uWallGain', 'uLaserCount', 'uLaserPos', 'uLaserD', 'uLaserS', 'uLaserN', 'uLaserCol',
    'uLaserPrm', 'uTunnelCol', 'uTunnelPrm', 'uBlinderCount', 'uBlinder', 'uBlinderCol', 'uFlash',
    'uWash', 'uNoiseTex',
  ];

  // sRGB byte → linear float, for the per-frame statistics of the LED textures.
  const LINEAR = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  // linear float → sRGB byte (LS.color.linearToByte when core.js provides it)
  const toByte =
    (LS.color && LS.color.linearToByte) ||
    ((x) => Math.round(255 * (x <= 0 ? 0 : x >= 1 ? 1 : x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055)));

  let noiseCache = null; // shared by every renderer: the volume is deterministic

  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  /** v if it is a finite number, else the fallback. */
  const num = (v, fallback) => (typeof v === 'number' && v - v === 0 ? v : fallback);
  /** A light level: finite, non-negative, capped (NaN and negatives become 0). */
  const level = (v, cap) => (v > 0 ? (v < cap ? v : cap) : 0);

  function create(canvas, opts) {
    opts = opts || {};
    const ROOM = LS.ROOM;
    const RIG = LS.RIG;
    const CAMERA = LS.CAMERA;
    const layout = { room: ROOM, rig: RIG };

    const NB = RIG.beams.length;
    const NP = RIG.portals.count;
    const PPX = RIG.portals.pixels;
    const NL = RIG.lasers.length;
    const NBL = RIG.blinders.length;
    const COLS = RIG.wall.cols;
    const ROWS = RIG.wall.rows;
    const minHFov = clamp(num(opts.minHorizontalFov, 50), 0, 120);
    // The light the portals throw on the walls comes from a blurred copy of their pixels:
    // BLUR_PX pixels of the LED path are averaged into each texel.
    const BLUR_PX = 4;
    const BLUR_W = Math.max(1, Math.floor(PPX / BLUR_PX));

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
    const portal = new Float32Array(NP * 4);
    const portalBlur = new Uint8Array(NP * BLUR_W * 4);
    const laserPos = new Float32Array(NL * 3);
    const laserD = new Float32Array(NL * 3);
    const laserS = new Float32Array(NL * 3);
    const laserN = new Float32Array(NL * 3);
    const laserCol = new Float32Array(NL * 3);
    const laserPrm = new Float32Array(NL * 4);
    const blinder = new Float32Array(NBL * 4);
    const wash = new Float32Array(15);
    const ambient = new Float32Array(3);
    const darkRig = LS.createRigState();

    const info = {
      vendor: '',
      renderer: '',
      version: '',
      quality: -1,
      requestedQuality: clamp(Math.round(num(opts.quality, 1)), 0, LS.shaders.QUALITIES - 1),
      width: canvas.width,
      height: canvas.height,
      contextLost: false,
      parallelCompile: false,
      compileMs: [0, 0, 0],
      lastError: '',
      litBeams: 0,
      litPortals: 0,
      litLasers: 0,
      litBlinders: 0,
    };

    // ── GL objects (rebuilt after a context loss) ─────────────────────────────────────────────
    let programs = [null, null, null]; // per quality: {program, vs, fs, state, uniforms, startedAt}
    let portalTex = null;
    let portalBlurTex = null;
    let wallTex = null;
    let noiseTex = null;
    let parallelExt = null;
    let maxDim = 4096;
    let lost = false;
    let disposed = false;

    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

    function startProgram(quality) {
      const src = LS.shaders.build(layout, quality);
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, src.vertex);
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, src.fragment);
      gl.compileShader(fs);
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
      gl.uniform1i(u.uPortalTex, 0);
      gl.uniform1i(u.uWallTex, 1);
      gl.uniform1i(u.uNoiseTex, 2);
      gl.uniform1i(u.uPortalBlurTex, 3);
      // The shader objects are no longer needed once the program is linked.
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

    function makeTexture2D(width, height, mipmapped) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const levels = mipmapped ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
      // sRGB storage: the GPU decodes the gamma-encoded bytes of the rig and filters in linear light.
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.SRGB8_ALPHA8, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmapped ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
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

      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

      portalTex = makeTexture2D(PPX, NP, false);
      portalBlurTex = makeTexture2D(BLUR_W, NP, false);
      wallTex = makeTexture2D(COLS, ROWS, true);

      if (!noiseCache) noiseCache = LS.shaders.buildNoise(NOISE_SIZE);
      noiseTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, noiseTex);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RG8, NOISE_SIZE, NOISE_SIZE, NOISE_SIZE, 0, gl.RG, gl.UNSIGNED_BYTE, noiseCache);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);

      programs = [null, null, null];
      info.quality = -1;
    }

    // ── Context loss ──────────────────────────────────────────────────────────────────────────
    function onContextLost(event) {
      event.preventDefault(); // tells the browser we want the context back
      lost = true;
      info.contextLost = true;
      programs = [null, null, null];
      portalTex = portalBlurTex = wallTex = noiseTex = null;
      info.quality = -1;
    }

    function onContextRestored() {
      if (disposed) return;
      lost = false;
      info.contextLost = false;
      initGL();
      const entry = program(info.requestedQuality, true);
      if (entry.state === 'ready') info.quality = info.requestedQuality;
    }

    canvas.addEventListener('webglcontextlost', onContextLost, false);
    canvas.addEventListener('webglcontextrestored', onContextRestored, false);

    // ── First program: blocking, so that a broken shader is reported by create() ──────────────
    initGL();
    {
      const entry = program(info.requestedQuality, true);
      if (entry.state !== 'ready') {
        canvas.removeEventListener('webglcontextlost', onContextLost, false);
        canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
        throw new Error(entry.error || 'shader-failed');
      }
      info.quality = info.requestedQuality;
    }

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
      const quality = clamp(Math.round(num(q, 1)), 0, LS.shaders.QUALITIES - 1);
      if (lost) {
        info.requestedQuality = quality; // compiled when the context comes back
        return true;
      }
      const entry = program(quality, false);
      if (entry.state === 'failed') return false;
      info.requestedQuality = quality;
      if (entry.state === 'ready') info.quality = quality;
      return true;
    }

    /** Fills the camera uniforms. Returns nothing; writes straight to the program. */
    function setCamera(u, rig, view, t, width, height) {
      let x = num(view && view.x, CAMERA.x);
      let y = num(view && view.y, CAMERA.y);
      let z = num(view && view.z, CAMERA.z);
      let yaw = num(view && view.yaw, 0);
      let pitch = num(view && view.pitch, 0);
      let roll = num(view && view.roll, 0);
      const fovY = clamp(num(view && view.fovY, CAMERA.fovY) * num(rig.camFov, 1), 5, 150);

      // Shake: a few incommensurate sines. Smooth, never visibly periodic, deterministic in t.
      const shake = clamp(num(rig.camShake, 0), 0, 1);
      if (shake > 0) {
        yaw += shake * 0.0055 * (Math.sin(t * 37.1) + 0.6 * Math.sin(t * 59.3 + 1.7));
        pitch += shake * 0.0045 * (Math.sin(t * 43.7 + 0.5) + 0.6 * Math.sin(t * 67.9 + 2.9));
        roll += shake * 0.0075 * (Math.sin(t * 29.3 + 4.1) + 0.5 * Math.sin(t * 53.1 + 0.3));
        x += shake * 0.012 * Math.sin(t * 31.7 + 2.2);
        y += shake * 0.012 * Math.sin(t * 41.3 + 5.1);
      }

      // The model assumes an eye inside the hall.
      const m = 0.05;
      x = clamp(x, -ROOM.halfWidth + m, ROOM.halfWidth - m);
      y = clamp(y, m, ROOM.height - m);
      z = clamp(z, ROOM.zFar + m, ROOM.zNear - m);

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

    function render(rigIn, view, timeSec) {
      if (disposed || lost || gl.isContextLost()) return false;
      const rig = rigIn || darkRig;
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

      const width = gl.drawingBufferWidth;
      const height = gl.drawingBufferHeight;
      info.width = width;
      info.height = height;

      gl.useProgram(entry.program);
      gl.viewport(0, 0, width, height);
      gl.uniform2f(u.uRes, width, height);
      setCamera(u, rig, view, t, width, height);
      gl.uniform1f(u.uTime, t - Math.floor(t / TIME_WRAP) * TIME_WRAP);
      gl.uniform1f(u.uHaze, clamp(num(rig.haze, 0.6), 0, 2));
      gl.uniform1f(u.uExposure, clamp(num(rig.exposure, 1), 0, 16));

      let ambR = 0;
      let ambG = 0;
      let ambB = 0;

      // Beams: lit ones only.
      let nb = 0;
      const bc = rig.beamColor;
      const bd = rig.beamDir;
      for (let i = 0; i < NB; i++) {
        const o = i * 3;
        const r = level(bc[o], 64);
        const g = level(bc[o + 1], 64);
        const b = level(bc[o + 2], 64);
        if (!(r + g + b > 1e-4)) continue;
        const fixture = RIG.beams[i];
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
        beamPos[nb * 4 + 3] = Math.tan(clamp(num(rig.beamSpread[i], 0.03), 0.003, 0.6));
        beamDir[nb * 3] = dx / len;
        beamDir[nb * 3 + 1] = dy / len;
        beamDir[nb * 3 + 2] = dz / len;
        beamCol[nb * 3] = r;
        beamCol[nb * 3 + 1] = g;
        beamCol[nb * 3 + 2] = b;
        ambR += r * 0.0012;
        ambG += g * 0.0012;
        ambB += b * 0.0012;
        nb++;
      }
      info.litBeams = nb;
      gl.uniform1i(u.uBeamCount, nb);
      if (nb > 0) {
        gl.uniform4fv(u.uBeamPos, beamPos);
        gl.uniform3fv(u.uBeamDir, beamDir);
        gl.uniform3fv(u.uBeamCol, beamCol);
      }

      // Portals: a frame is dark when its gain is zero or all its pixels are black.
      const ppx = rig.portalPx;
      const portalsOk = !!ppx && ppx.length >= NP * PPX * 4;
      let litPortals = 0;
      for (let k = 0; k < NP; k++) {
        let gain = portalsOk ? level(rig.portalGain[k], 16) : 0;
        if (gain > 0) {
          let r = 0;
          let g = 0;
          let b = 0;
          // Average BLUR_PX pixels at a time, in linear light, into the blurred copy.
          for (let j = 0; j < BLUR_W; j++) {
            let br = 0;
            let bg = 0;
            let bb = 0;
            const start = (k * PPX + j * BLUR_PX) * 4;
            for (let o = start; o < start + BLUR_PX * 4; o += 4) {
              br += LINEAR[ppx[o]];
              bg += LINEAR[ppx[o + 1]];
              bb += LINEAR[ppx[o + 2]];
            }
            const bo = (k * BLUR_W + j) * 4;
            portalBlur[bo] = toByte(br / BLUR_PX);
            portalBlur[bo + 1] = toByte(bg / BLUR_PX);
            portalBlur[bo + 2] = toByte(bb / BLUR_PX);
            portalBlur[bo + 3] = 255;
            r += br;
            g += bg;
            b += bb;
          }
          if (r + g + b > 0) {
            const w = (gain * 0.005) / (BLUR_W * BLUR_PX);
            ambR += r * w;
            ambG += g * w;
            ambB += b * w;
            litPortals++;
          } else {
            gain = 0;
          }
        }
        portal[k * 4] = RIG.portals.z[k];
        portal[k * 4 + 1] = gain;
        portal[k * 4 + 2] = (k + 0.5) / NP;
        portal[k * 4 + 3] = 0;
      }
      info.litPortals = litPortals;
      gl.uniform4fv(u.uPortal, portal);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, portalTex);
      if (litPortals > 0) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PPX, NP, gl.RGBA, gl.UNSIGNED_BYTE, ppx);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, portalBlurTex);
      if (litPortals > 0) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, BLUR_W, NP, gl.RGBA, gl.UNSIGNED_BYTE, portalBlur);

      // LED wall.
      const wpx = rig.wallPx;
      let wallGain = wpx && wpx.length >= COLS * ROWS * 4 ? level(rig.wallGain, 16) : 0;
      if (wallGain > 0) {
        let r = 0;
        let g = 0;
        let b = 0;
        const end = COLS * ROWS * 4;
        for (let o = 0; o < end; o += 4) {
          r += LINEAR[wpx[o]];
          g += LINEAR[wpx[o + 1]];
          b += LINEAR[wpx[o + 2]];
        }
        if (r + g + b > 0) {
          const w = (wallGain * 0.015) / (COLS * ROWS);
          ambR += r * w;
          ambG += g * w;
          ambB += b * w;
        } else {
          wallGain = 0;
        }
      }
      gl.uniform1f(u.uWallGain, wallGain);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, wallTex);
      if (wallGain > 0) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, COLS, ROWS, gl.RGBA, gl.UNSIGNED_BYTE, wpx);
        gl.generateMipmap(gl.TEXTURE_2D);
      }

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_3D, noiseTex);

      // Laser fans: lit ones only, with the frame of their plane.
      let nl = 0;
      const lc = rig.laserColor;
      const ld = rig.laserDir;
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
        const roll = num(rig.laserRoll[i], 0);
        const cr = Math.cos(roll);
        const sr = Math.sin(roll);
        const emitter = RIG.lasers[i];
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
        const count = level(rig.laserCount[i], 256);
        const turns = num(rig.laserPhase[i], 0) / TAU;
        laserPrm[nl * 4] = clamp(num(rig.laserSpread[i], 0.5), 0.005, 1.5);
        laserPrm[nl * 4 + 1] = count < 0.5 ? 0 : count;
        laserPrm[nl * 4 + 2] = turns - Math.floor(turns);
        laserPrm[nl * 4 + 3] = 0;
        ambR += r * 0.0015;
        ambG += g * 0.0015;
        ambB += b * 0.0015;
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

      // Laser tunnel.
      {
        const tc = rig.tunnelColor;
        const r = level(tc[0], 64);
        const g = level(tc[1], 64);
        const b = level(tc[2], 64);
        const on = r + g + b > 1e-4;
        gl.uniform3f(u.uTunnelCol, on ? r : 0, on ? g : 0, on ? b : 0);
        if (on) {
          const angle = clamp(num(rig.tunnelAngle, 0.22), 0.02, 1.2);
          const count = level(rig.tunnelCount, 512);
          const phase = num(rig.tunnelPhase, 0);
          gl.uniform4f(u.uTunnelPrm, Math.cos(angle), Math.sin(angle), count < 0.5 ? 0 : count, phase - Math.floor(phase / TAU) * TAU);
          ambR += r * 0.0015;
          ambG += g * 0.0015;
          ambB += b * 0.0015;
        }
      }

      // Blinders: lit ones only.
      let nbl = 0;
      const tintR = level(rig.blinderColor[0], 16);
      const tintG = level(rig.blinderColor[1], 16);
      const tintB = level(rig.blinderColor[2], 16);
      for (let i = 0; i < NBL; i++) {
        const v = level(rig.blinder[i], 16);
        if (!(v > 1e-4)) continue;
        const lamp = RIG.blinders[i];
        blinder[nbl * 4] = lamp.x;
        blinder[nbl * 4 + 1] = lamp.y;
        blinder[nbl * 4 + 2] = lamp.z;
        blinder[nbl * 4 + 3] = v;
        ambR += v * tintR * 0.006;
        ambG += v * tintG * 0.006;
        ambB += v * tintB * 0.006;
        nbl++;
      }
      if (tintR + tintG + tintB <= 0) nbl = 0;
      info.litBlinders = nbl;
      gl.uniform1i(u.uBlinderCount, nbl);
      if (nbl > 0) {
        gl.uniform4fv(u.uBlinder, blinder);
        gl.uniform3f(u.uBlinderCol, tintR, tintG, tintB);
      }

      // Flash and washes.
      gl.uniform3f(u.uFlash, level(rig.flash[0], 64), level(rig.flash[1], 64), level(rig.flash[2], 64));
      for (let i = 0; i < 15; i++) {
        const v = level(rig.wash[i], 64);
        wash[i] = v;
        if (i % 3 === 0) ambR += v * 0.002;
        else if (i % 3 === 1) ambG += v * 0.002;
        else ambB += v * 0.002;
      }
      gl.uniform3fv(u.uWash, wash);

      ambient[0] = ambR;
      ambient[1] = ambG;
      ambient[2] = ambB;
      gl.uniform3fv(u.uAmbientHaze, ambient);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return true;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('webglcontextlost', onContextLost, false);
      canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
      if (!lost && !gl.isContextLost()) {
        for (let q = 0; q < programs.length; q++) {
          const entry = programs[q];
          if (!entry) continue;
          if (entry.program) gl.deleteProgram(entry.program);
          if (entry.vs) gl.deleteShader(entry.vs);
          if (entry.fs) gl.deleteShader(entry.fs);
        }
        gl.deleteTexture(portalTex);
        gl.deleteTexture(portalBlurTex);
        gl.deleteTexture(wallTex);
        gl.deleteTexture(noiseTex);
      }
      programs = [null, null, null];
      portalTex = portalBlurTex = wallTex = noiseTex = null;
      info.quality = -1;
    }

    return { resize, setQuality, render, dispose, info };
  }

  LS.renderer = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
