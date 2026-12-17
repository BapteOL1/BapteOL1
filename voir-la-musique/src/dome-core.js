/*
 * Voir la musique — dome-core.js
 * The second venue, « le Dôme »: a domed arena whose whole inner surface is one LED screen, a light
 * rig hanging in front of it and a crowd on the floor. The viewer stands in that crowd; the screen
 * fills the view in front, on the sides and overhead, and shows abstract geometry that moves with
 * the music. This file is the contract of the venue: its geometry and rig (LS.DOME), the scenes the
 * screen can show (LS.DOME_SCENES), the per-frame state the director writes and the renderer reads
 * (DomeState), and the interfaces of the three modules built against it.
 *
 * Conventions are those of core.js: metres, seconds, radians; +X right, +Y up, the viewer looks
 * toward −Z, the floor is y = 0; float colours are LINEAR RGB and may exceed 1; per-frame state is
 * allocated once and mutated in place; nothing in a per-frame path allocates.
 *
 * Data flow each animation frame
 *   sampler.sample(t, music) ─► domeDirector.update(music, dt, dome, opts) ─► domeRenderer.render(dome, view, t)
 *                                                                              └ draws the screen content with domeScreen
 *
 * Module APIs (each file documents its own details; these signatures are the contract)
 *
 *   LS.domeScreen.create(gl, {quality}) → {texture, width, height, render(dome), setQuality(q), warmUp(), dispose(), info}
 *       Draws the content of the screen into `texture` (the DOME MAP, see below) from the screen
 *       fields of a DomeState. Lives in the WebGL2 context it is given: the renderer creates it.
 *   LS.domeRenderer.create(canvas, opts) → {resize(wPx, hPx), setQuality(q), render(dome, view, timeSec), warmUp(), dispose(), info}
 *       Same shape as LS.renderer of the first venue. view = {x, y, z, yaw, pitch, roll, fovY}, with
 *       forward = (sin(yaw)·cos(pitch), sin(pitch), −cos(yaw)·cos(pitch)); fovY in degrees.
 *       warmUp() compiles every shader now (the screen's scenes included), so that the page can do it
 *       while a track loads instead of hitching on the first change of scene.
 *   LS.domeDirector.create({seed}) → {update(music, dt, dome, opts), reset()}
 *       opts: {intensity: 0..1, strobe: boolean, palette: 'auto' | id, reducedMotion: boolean}
 *   LS.domeDirector.PALETTES → [{id, label}]
 *
 * The DOME MAP: the screen as a texture
 *   An equirectangular picture of the upper hemisphere, as seen from the centre of the dome.
 *   A direction d (unit vector from the centre, d.y ≥ 0) maps to
 *       u = atan2(d.x, −d.z) / 2π + 0.5        u = 0.5 straight ahead (−Z), growing to the viewer's right
 *       v = asin(d.y) / (π / 2)                v = 0 on the horizon, 1 at the zenith
 *   (LS.dome.dirToUv and LS.dome.uvToDir are the same maps in JS.) The texture wraps in u and clamps
 *   in v. Its internal format is SRGB8_ALPHA8: the scene shaders write LINEAR colour in 0 … 1 and
 *   whoever samples it reads linear colour back; brightness beyond 1 comes from DomeState.screenGain,
 *   applied by the renderer. Mipmaps are regenerated after every render: the renderer uses the
 *   coarse levels for the glow of the screen, its reflection on the floor and the light it throws
 *   on the crowd. Sizes: 1024 × 256 (quality 0), 2048 × 512 (1), 4096 × 1024 (2).
 *
 * Scenes
 *   A scene is a pure function of the screen fields of DomeState: no wall clock, no hidden state.
 *   The director owns every motion (sceneTime, beat, travel) and every large change of brightness
 *   (kick, hit, screenGain), which is what lets it keep flashes within safe limits. A scene on its
 *   own, with constant inputs, never flickers.
 *   Scenes treat the dome as a window onto a 3D world seen from the SWEET SPOT, the centre of the
 *   dome at eye height (0, DOME.eyeHeight, 0): shapes are drawn with real perspective and depth, so
 *   that motion through that world is felt as motion of the room itself. The colour of the texel in
 *   direction d is what that world shows along the ray from the sweet spot through the point
 *   DOME.radius · d of the screen.
 *   The screen only covers what is above the horizon: a ground plane under the viewer's feet would
 *   be invisible. Scenes are made of what rises from the horizon, hangs overhead or flies past.
 *
 * The test card
 *   Scene number LS.DOME_TEST_CARD (−1) is accepted wherever a scene number is. It pins the
 *   orientation of the map for the screen and for the renderer: black, dim grey lines every 15° of
 *   azimuth and of elevation, and five discs of 4° angular radius — GREEN (0,1,0) straight ahead at
 *   20° of elevation, RED (1,0,0) to the right (azimuth +90°) at 20°, BLUE (0,0,1) to the left (−90°)
 *   at 20°, YELLOW (1,1,0) behind (180°) at 20°, WHITE (1,1,1) at the zenith.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});
  if (!LS.math && typeof require === 'function') require('./core.js');

  // ── Geometry and rig ─────────────────────────────────────────────────────────────────────────

  const DEG = Math.PI / 180;

  /** Point on a horizontal circle around the dome's axis: azimuth 0 is straight ahead (−Z), positive to the right. */
  function onCircle(radius, azimuthDeg, y) {
    const a = azimuthDeg * DEG;
    return { x: +(radius * Math.sin(a)).toFixed(3), y, z: +(-radius * Math.cos(a)).toFixed(3) };
  }

  const beams = [];
  // Twelve moving heads on a truss arc in front of the viewer, left to right …
  for (let i = 0; i < 12; i++) {
    const azimuth = -66 + 12 * i;
    beams.push(Object.assign(onCircle(22, azimuth, 13), { group: 'truss', azimuth, index: i }));
  }
  // … and six on the floor behind the crowd, at the foot of the screen, left to right.
  for (let i = 0; i < 6; i++) {
    const azimuth = -50 + 20 * i;
    beams.push(Object.assign(onCircle(28, azimuth, 0.5), { group: 'floor', azimuth, index: 12 + i }));
  }

  const blinders = [];
  for (let i = 0; i < 8; i++) blinders.push(onCircle(22, -60 + (120 * i) / 7, 13.7));

  /**
   * Layout of the venue. A renderer may fine-tune numbers here for the look, never counts or structure:
   * the director aims fixtures from these positions.
   */
  LS.DOME = {
    /** Inner surface of the screen: the half y ≥ 0 of a sphere of this radius centred on the origin. */
    radius: 36,
    /** Height of the eyes of someone standing on the floor; the scenes' sweet spot is (0, eyeHeight, 0). */
    eyeHeight: 1.7,
    /** Default viewpoint: in the crowd, a little behind the centre, looking ahead and slightly up. */
    camera: { x: 0, y: 1.7, z: 6, fovY: 66, pitch: 0.24 },
    /** 18 moving heads: {x, y, z, group: 'truss' | 'floor', azimuth (degrees), index}. Indices 0 … 11 truss, 12 … 17 floor. */
    beams,
    /** Three laser projectors under the middle of the truss. */
    lasers: [
      { x: -5, y: 12.2, z: -21.4 },
      { x: 0, y: 12.5, z: -22 },
      { x: 5, y: 12.2, z: -21.4 },
    ],
    /** Eight audience blinders along the truss, left to right. */
    blinders,
    /** The truss itself, for drawing: an arc of this radius and height between these azimuths (degrees). */
    truss: { radius: 22, y: 13.4, from: -72, to: 72 },
    /** The crowd stands in front of the viewer between these depths (z), this far to each side. */
    crowd: { near: 4.2, far: -19, halfWidth: 24 },
  };

  /**
   * The scenes of the screen. The index in this array is the scene number used in DomeState.
   * Tags say where a scene belongs in a track: 'calm' (intro, outro, at rest), 'groove', 'build',
   * 'drop', 'break'. A director picks by tag; a screen implements every one of them, in this order,
   * and may append more.
   */
  LS.DOME_SCENES = [
    { id: 'brume', label: 'Brume', tags: ['calm'] }, // slow luminous bands of mist around the horizon; no hard shape
    { id: 'horizon', label: 'Horizon', tags: ['calm', 'groove'] }, // a lattice of light overhead running to a glowing horizon, gliding forward
    { id: 'anneaux', label: 'Anneaux', tags: ['groove', 'drop'] }, // a tunnel of arches rushing over the viewer, one per unit of travel
    { id: 'polyedres', label: 'Polyèdres', tags: ['groove', 'break'] }, // rotating wireframe solids floating at many depths
    { id: 'colonnes', label: 'Colonnes', tags: ['groove', 'build'] }, // colossal pillars passing by on both sides
    { id: 'ondes', label: 'Ondes', tags: ['break', 'calm'] }, // ripples spreading over the whole dome, born on kicks
    { id: 'egaliseur', label: 'Égaliseur', tags: ['groove'] }, // the spectrum as a ring of towers around the horizon
    { id: 'soleil', label: 'Soleil', tags: ['build'] }, // a giant disc rising on the horizon, growing with `build`
    { id: 'eclats', label: 'Éclats', tags: ['drop'] }, // shards thrown outward from a point ahead
    { id: 'vortex', label: 'Vortex', tags: ['drop', 'build'] }, // a spiralling tunnel of light streaks
    { id: 'cubes', label: 'Cubes', tags: ['drop', 'groove'] }, // an endless lattice of cubes one travels through
    { id: 'constellation', label: 'Constellation', tags: ['break', 'calm'] }, // points joined by lines, turning slowly
  ];

  /** Scene number of the test card. */
  LS.DOME_TEST_CARD = -1;

  // ── DomeState: everything the venue shows in one frame (director writes, renderer reads) ─────

  /**
   * @typedef {Object} DomeState
   *
   * Screen
   * @property {number}       sceneA      Scene number (index in LS.DOME_SCENES, or LS.DOME_TEST_CARD) shown when sceneMix is 0.
   * @property {number}       sceneB      Scene number shown when sceneMix is 1.
   * @property {number}       sceneMix    0 … 1 crossfade from A to B. Exactly 0 or 1 most of the time (one scene costs half as much as two).
   * @property {number}       screenGain  Brightness of the screen: 0 = black, 1 = nominal, up to about 2 for a hit.
   * @property {Float32Array} screenColor 3×3 linear RGB in 0 … 1: key colour, second colour, accent. Scenes use these (and white for sparks) and nothing else.
   * @property {number}       sceneTime   Seconds of scene life, monotonic. Every slow motion of a scene (drift, rotation) is a function of it. The director runs it slower when motion is reduced.
   * @property {number}       beat        Continuous beat position: integer part = beat number, fraction = phase. Always advancing, even without music (the director then runs a clock of its own).
   * @property {number}       bar         Continuous bar position (four beats to the bar), same idea.
   * @property {number}       travel      Distance travelled into the scene, monotonic, smooth. Scenes with forward motion put one gate (ring, pillar, row) per unit, so at one unit per beat they pass on the beat.
   * @property {number}       kick        0 … 1 envelope: jumps on a kick, decays in about 0.25 s. Smooth, not an edge trigger.
   * @property {number}       snare       Same for snares and claps.
   * @property {number}       hat         Same for hats, shorter.
   * @property {number}       level       0 … 1 fast loudness.
   * @property {number}       energy      0 … 1 slow loudness: how intense the passage is.
   * @property {number}       build       0 … 1 tension ramp of a build-up (0 outside one).
   * @property {number}       hit         1 at the instant of a drop, decaying to 0 in about a second: scenes may burst on it.
   * @property {number}       seed        Integer that changes with every phrase: scenes derive their layout variations from it.
   * @property {Float32Array} spectrum    LS.SPECTRUM_BINS values 0 … 1, low to high frequencies.
   *
   * Rig (same meanings as the first venue's RigState)
   * @property {Float32Array} beamDir     NB×3 unit vectors: the direction the light travels, out of each fixture of LS.DOME.beams.
   * @property {Float32Array} beamColor   NB×3 linear RGB × intensity. (1,1,1) = full white; up to about 4.
   * @property {Float32Array} beamSpread  NB half-angles in radians. 0.012 = pencil beam … 0.2 = wide wash.
   * @property {Float32Array} laserDir    NL×3 unit vectors: the centre line of each fan.
   * @property {Float32Array} laserRoll   NL rotation of the fan's plane about its centre line. 0 = the fan spreads horizontally.
   * @property {Float32Array} laserColor  NL×3 linear RGB × intensity. Zero = off.
   * @property {Float32Array} laserSpread NL half-angle of the fan in radians.
   * @property {Float32Array} laserCount  NL number of discrete rays across the fan. 0 = one continuous sheet.
   * @property {Float32Array} laserPhase  NL phase in radians: slides the rays across the fan.
   * @property {Float32Array} blinder     NBL intensities, 0 … about 4.
   * @property {Float32Array} blinderColor 3 linear RGB tint of the blinders.
   * @property {Float32Array} flash       3 linear RGB: a flash that lights the whole venue. Zero = off.
   * @property {number}       haze        0 … 1 density of the haze (how visible beams and lasers are). 0.6 nominal.
   * @property {number}       exposure    Camera exposure multiplier. 1 nominal.
   * @property {number}       camFov      Multiplier on the view's vertical field of view. 1 = neutral.
   * @property {number}       camShake    0 … 1 amount of camera shake.
   * @property {number}       crowd       0 … 1 how much the crowd moves: 0 stands still, 1 jumps on every beat (it follows `beat`).
   */

  /** @returns {DomeState} a dark venue with every array allocated at its final size. */
  function createDomeState() {
    const nb = LS.DOME.beams.length;
    const nl = LS.DOME.lasers.length;
    const state = {
      sceneA: 0,
      sceneB: 0,
      sceneMix: 0,
      screenGain: 0,
      screenColor: new Float32Array(9),
      sceneTime: 0,
      beat: 0,
      bar: 0,
      travel: 0,
      kick: 0,
      snare: 0,
      hat: 0,
      level: 0,
      energy: 0,
      build: 0,
      hit: 0,
      seed: 0,
      spectrum: new Float32Array(LS.SPECTRUM_BINS),
      beamDir: new Float32Array(nb * 3),
      beamColor: new Float32Array(nb * 3),
      beamSpread: new Float32Array(nb).fill(0.03),
      laserDir: new Float32Array(nl * 3),
      laserRoll: new Float32Array(nl),
      laserColor: new Float32Array(nl * 3),
      laserSpread: new Float32Array(nl).fill(0.4),
      laserCount: new Float32Array(nl),
      laserPhase: new Float32Array(nl),
      blinder: new Float32Array(LS.DOME.blinders.length),
      blinderColor: new Float32Array([1, 0.86, 0.66]),
      flash: new Float32Array(3),
      haze: 0.6,
      exposure: 1,
      camFov: 1,
      camShake: 0,
      crowd: 0,
    };
    // Truss heads point straight down, floor heads straight up, lasers toward the viewer.
    for (let i = 0; i < nb; i++) state.beamDir[i * 3 + 1] = LS.DOME.beams[i].group === 'floor' ? 1 : -1;
    for (let i = 0; i < nl; i++) state.laserDir[i * 3 + 2] = 1;
    return state;
  }

  /** Switch every light of the rig off (beams, lasers, blinders, flash). The screen fields are left as they are. */
  function blackout(state) {
    state.beamColor.fill(0);
    state.laserColor.fill(0);
    state.blinder.fill(0);
    state.flash.fill(0);
  }

  /** Aim moving head `i` at the point (tx, ty, tz). */
  function aimBeam(state, i, tx, ty, tz) {
    const f = LS.DOME.beams[i];
    let dx = tx - f.x;
    let dy = ty - f.y;
    let dz = tz - f.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-6) {
      dx = 0;
      dy = f.group === 'floor' ? 1 : -1;
      dz = 0;
    } else {
      dx /= len;
      dy /= len;
      dz /= len;
    }
    state.beamDir[i * 3] = dx;
    state.beamDir[i * 3 + 1] = dy;
    state.beamDir[i * 3 + 2] = dz;
  }

  /** Direction from the centre of the dome → dome-map coordinates. `out` receives [u, v]. */
  function dirToUv(x, y, z, out) {
    const len = Math.sqrt(x * x + y * y + z * z) || 1;
    const sy = y / len;
    out[0] = Math.atan2(x, -z) / (2 * Math.PI) + 0.5;
    out[1] = Math.asin(sy < -1 ? -1 : sy > 1 ? 1 : sy) / (Math.PI / 2);
    return out;
  }

  /** Dome-map coordinates → unit direction from the centre of the dome. `out` receives [x, y, z]. */
  function uvToDir(u, v, out) {
    const azimuth = (u - 0.5) * 2 * Math.PI;
    const elevation = v * (Math.PI / 2);
    const c = Math.cos(elevation);
    out[0] = Math.sin(azimuth) * c;
    out[1] = Math.sin(elevation);
    out[2] = -Math.cos(azimuth) * c;
    return out;
  }

  LS.createDomeState = createDomeState;
  LS.dome = { blackout, aimBeam, dirToUv, uvToDir };

  if (typeof module === 'object' && module.exports) module.exports = LS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
