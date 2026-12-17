/*
 * Voir la musique — dome-screen.js
 * The content of the screen of « le Dôme »: a library of scenes drawn into the DOME MAP (see
 * dome-core.js), one fragment shader per scene, closed-form geometry, no textures, no meshes.
 *
 *   LS.domeScreen.create(gl, {quality}) → screen
 *       gl       a WebGL2 context owned by the caller (the venue renderer).
 *       quality  0 | 1 | 2 → a map of 1024 × 256 | 2048 × 512 | 4096 × 1024 texels. Default 1.
 *       Throws an Error whose message starts with "shader-failed" (driver log included) when the code
 *       shared by all scenes cannot compile.
 *
 *   screen.texture, screen.width, screen.height
 *       The dome map. They CHANGE when the quality changes (and after a lost context): read them
 *       every frame.
 *   screen.render(dome) → boolean
 *       Draws the picture of the screen fields of a DomeState and regenerates the mipmaps. Does not
 *       apply screenGain. Returns false when nothing could be drawn (disposed, context lost).
 *   screen.setQuality(q) → boolean
 *   screen.warmUp()      compiles every scene now.
 *   screen.dispose()
 *   screen.info          {quality, width, height, scenes, compiled, failed, lastError, contextLost}
 *
 * MILESTONE 1: framework, test card, and the scenes brume, anneaux, polyedres, soleil. The other
 * scenes fall back to one of those until they are written.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});

  const SIZES = [
    [1024, 256],
    [2048, 512],
    [4096, 1024],
  ];
  // beat, bar and travel reach the shaders as (integer part modulo WRAP, fraction): floats stay
  // exact for hours, and anything a scene derives from the integer part repeats after WRAP units.
  const WRAP = 4096;
  // sceneTime reaches the shaders as a phase 0 … 1 of this many seconds. Scenes only use it through
  // cyc(n), a clock that runs a whole number of times per period, so the wrap is seamless.
  const TIME_PERIOD = 1024;
  const SPECTRUM = 32;

  const UNIFORMS = ['uRes', 'uGeom', 'uKey', 'uSecond', 'uAccent', 'uTime', 'uBeat', 'uTravel', 'uEnv', 'uMood', 'uSeed', 'uSeedI', 'uSpec'];

  const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

  // ── GLSL shared by every scene ───────────────────────────────────────────────────────────────

  const COMMON = `#version 300 es
precision highp float;
precision highp int;

#define PI 3.141592653589793
#define TAU 6.283185307179586
#define HALF_PI 1.5707963267948966
#define WRAP ${WRAP}.0

uniform vec2 uRes;      // size of the dome map in texels
uniform vec4 uGeom;     // radius of the dome, eye height, angular size of a texel (radians), quality
uniform vec3 uKey;      // the three colours of the scene, linear RGB
uniform vec3 uSecond;
uniform vec3 uAccent;
uniform float uTime;    // sceneTime as a phase 0 … 1 of TIME_PERIOD seconds
uniform vec4 uBeat;     // beat: integer part mod WRAP, fraction; bar: integer part mod WRAP, fraction
uniform vec2 uTravel;   // travel: integer part mod WRAP, fraction
uniform vec4 uEnv;      // kick, snare, hat, hit
uniform vec4 uMood;     // level, energy, build, 0
uniform vec4 uSeed;     // four independent numbers 0 … 1 drawn from the seed
uniform float uSeedI;   // the seed modulo WRAP
uniform float uSpec[${SPECTRUM}];

out vec4 outColor;

#define PIX uGeom.z
#define KICK uEnv.x
#define SNARE uEnv.y
#define HAT uEnv.z
#define HIT uEnv.w
#define LEVEL uMood.x
#define ENERGY uMood.y
#define BUILD uMood.z

float sat(float x) { return clamp(x, 0.0, 1.0); }
float ease(float x) { x = sat(x); return x * x * (3.0 - 2.0 * x); }
mat2 rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }

// Clocks. Each returns a phase 0 … 1.
// cyc(n): n whole turns per TIME_PERIOD seconds of sceneTime (n MUST be an integer).
float cyc(float n) { return fract(uTime * n); }
// beats(n), bars(n): one turn every n beats / bars (n MUST be a power of two).
float beats(float n) { return (mod(uBeat.x, n) + uBeat.y) / n; }
float bars(float n) { return (mod(uBeat.z, n) + uBeat.w) / n; }

// Integer hashes: exact, identical on every GPU.
uint mixBits(uint n) {
  n ^= n >> 16; n *= 0x7feb352du; n ^= n >> 15; n *= 0x846ca68bu; n ^= n >> 16;
  return n;
}
float toUnit(uint n) { return float(n >> 8) * (1.0 / 16777216.0); }
float hash1(float x) { return toUnit(mixBits(uint(int(x)) * 0x9e3779b9u + 0x7f4a7c15u)); }
float hash2(float x, float y) { return toUnit(mixBits(uint(int(x)) * 0x9e3779b9u ^ mixBits(uint(int(y)) + 0x632be5abu))); }
float hash3i(ivec3 p) {
  return toUnit(mixBits(uint(p.x) * 0x27d4eb2du ^ mixBits(uint(p.y) * 0x85ebca6bu ^ mixBits(uint(p.z) + 0x9e3779b9u))));
}
vec3 hash13(float x) {
  uint n = mixBits(uint(int(x)) * 0x9e3779b9u + 0x165667b1u);
  return vec3(toUnit(n), toUnit(mixBits(n + 0x68bc21ebu)), toUnit(mixBits(n ^ 0x02e5be93u)));
}

// Smooth value noise, about one feature per unit, 0 … 1.
float vnoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  ivec3 c = ivec3(i);
  float a = mix(hash3i(c), hash3i(c + ivec3(1, 0, 0)), f.x);
  float b = mix(hash3i(c + ivec3(0, 1, 0)), hash3i(c + ivec3(1, 1, 0)), f.x);
  float e = mix(hash3i(c + ivec3(0, 0, 1)), hash3i(c + ivec3(1, 0, 1)), f.x);
  float g = mix(hash3i(c + ivec3(0, 1, 1)), hash3i(c + ivec3(1, 1, 1)), f.x);
  return mix(mix(a, b, f.y), mix(e, g, f.y), f.z);
}

// Cyclic gradient key → second → accent → key.
vec3 pal(float x) {
  x = fract(x) * 3.0;
  float f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  if (x < 1.0) return mix(uKey, uSecond, f);
  if (x < 2.0) return mix(uSecond, uAccent, f);
  return mix(uAccent, uKey, f);
}

// Coverage of a line of angular half-width hw at angular distance a from its axis (radians).
// Never drawn thinner than 1.5 texels: a thinner line keeps that width and fades instead.
float line(float a, float hw) {
  float m = max(hw, 0.75 * PIX);
  return sat((m - a) / PIX + 0.5) * (hw / m);
}
// Coverage of a filled shape from the signed angular distance to its edge (positive inside).
float fill(float a) { return sat(a / PIX + 0.5); }

// Closest approach of the ray (origin o, unit direction r) to the segment a–b:
// x = angular distance seen from o, y = distance along the ray.
vec2 segment(vec3 o, vec3 r, vec3 a, vec3 b) {
  a -= o;
  vec3 v = b - o - a;
  float vv = dot(v, v), rv = dot(r, v), ra = dot(r, a), av = dot(a, v);
  float s = clamp((rv * ra - av) / max(vv - rv * rv, 1e-6), 0.0, 1.0);
  vec3 c = a + s * v;
  float t = dot(r, c);
  if (t < 1e-3) return vec2(1e3, 1e-3);
  return vec2(length(c - r * t) / t, t);
}
`;

  // The picture of a scene is scene(rd): the light seen along the unit ray rd from the sweet spot
  // (rd.y ≥ 0). main() turns the texel into that ray, adds the burst of a hit and writes the colour.
  const MAIN = `
vec3 scene(vec3 rd);

// Where the burst of a hit starts from. Scenes may #define FOCUS to move it.
#ifndef FOCUS
#define FOCUS vec3(0.0, 0.2079, -0.9781)
#endif

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec3 d;
  bool top = gl_FragCoord.y > uRes.y - 1.0;
  if (top) {
    // The whole top row is the zenith itself: it has to be one colour.
    d = vec3(0.0, 1.0, 0.0);
  } else {
    float az = (uv.x - 0.5) * TAU;
    float el = uv.y * HALF_PI;
    float ce = cos(el);
    d = vec3(sin(az) * ce, sin(el), -cos(az) * ce);
  }
  // The ray from the sweet spot through this point of the screen.
  vec3 rd = normalize(uGeom.x * d - vec3(0.0, uGeom.y, 0.0));
  // The foot of the screen is a little below eye level: that strip shows the world mirrored and fading out.
  float under = sat(1.0 + rd.y * uGeom.x / uGeom.y);
  rd.y = abs(rd.y);
  vec3 col = max(scene(rd), 0.0) * under * under;

  // The burst of a hit: a bloom of the whole picture and a shockwave leaving the focus.
  float h = HIT;
  if (h > 0.0) {
    float ang = acos(clamp(dot(rd, FOCUS), -1.0, 1.0));
    float p = 1.0 - h;
    float front = PI * p * sqrt(p);
    float x = front - ang;
    float lead = max(0.012 + 0.03 * p, 2.0 * PIX);
    float trail = 0.05 + 0.35 * p;
    float ring = x > 0.0 ? exp(-x / trail) : exp(x / lead);
    vec3 hot = mix(uAccent, vec3(1.0), 0.5 + 0.5 * h);
    col *= 1.0 + 1.5 * h;
    col += hot * (ring * sqrt(h) * 0.8 + h * h * (0.12 + 0.5 * exp(-ang * 1.3))) * under;
  }

  // Soft shoulder above 0.75 so that hot cores go white instead of clipping flat.
  vec3 over = max(col - 0.75, 0.0);
  col = min(col, 0.75) + 0.25 * (1.0 - exp(-4.0 * over));
  // One static grain of dither against banding in the dark gradients (none on the zenith row).
  if (!top) {
    float n = toUnit(mixBits(uint(gl_FragCoord.x) * 0x9e3779b9u ^ mixBits(uint(gl_FragCoord.y) + 0x85ebca6bu)));
    col += (n - 0.5) * (2.2 / 255.0) * sqrt(col);
  }
  outColor = vec4(col, 1.0);
}
`;

  // ── The test card (scene −1): pins the orientation of the map ────────────────────────────────

  const TEST_CARD = `
float disc(vec3 d, float azDeg, float elDeg) {
  float az = radians(azDeg), el = radians(elDeg);
  vec3 c = vec3(sin(az) * cos(el), sin(el), -cos(az) * cos(el));
  return fill(radians(4.0) - acos(clamp(dot(d, c), -1.0, 1.0)));
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  bool top = gl_FragCoord.y > uRes.y - 1.0;
  float az = (uv.x - 0.5) * TAU;
  float el = top ? HALF_PI : uv.y * HALF_PI;
  float ce = cos(el);
  vec3 d = top ? vec3(0.0, 1.0, 0.0) : vec3(sin(az) * ce, sin(el), -cos(az) * ce);
  float step15 = radians(15.0);
  // Meridians and parallels every 15°, at least two texels wide.
  float hw = max(radians(0.12), PIX);
  float m = abs(az - step15 * floor(az / step15 + 0.5)) * ce;
  float p = abs(el - step15 * floor(el / step15 + 0.5));
  float grid = max(line(m, hw), line(p, hw));
  vec3 col = vec3(0.1) * grid;
  col = mix(col, vec3(0.0, 1.0, 0.0), disc(d, 0.0, 20.0));
  col = mix(col, vec3(1.0, 0.0, 0.0), disc(d, 90.0, 20.0));
  col = mix(col, vec3(0.0, 0.0, 1.0), disc(d, -90.0, 20.0));
  col = mix(col, vec3(1.0, 1.0, 0.0), disc(d, 180.0, 20.0));
  col = mix(col, vec3(1.0), disc(d, 0.0, 90.0));
  outColor = vec4(col, 1.0);
}
`;

  // ── Scenes ───────────────────────────────────────────────────────────────────────────────────

  const SCENES = {};

  // Slow luminous bands of mist around the horizon.
  SCENES.brume = `
float fbm(vec3 p) {
  return 0.5 * vnoise(p) + 0.3 * vnoise(p * 2.03 + 7.1) + 0.2 * vnoise(p * 4.1 + 3.7);
}

vec3 scene(vec3 rd) {
  vec3 col = vec3(0.0);
  float rh = max(length(rd.xz), 1e-3);
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float R = 140.0 * pow(2.4, fi);
    vec3 p = rd * (R / rh);
    float h = p.y / R;
    p.xz = rot2(TAU * (cyc(1.0 + fi) * (i == 1 ? -1.0 : 1.0) + uSeed.x)) * p.xz;
    float a = TAU * cyc(3.0);
    vec3 q = vec3(p.x, p.y * 4.0, p.z) / (R * 0.3) + 2.0 * vec3(cos(a), sin(a), 0.0) + fi * 13.0;
    float n = fbm(q);
    float lift = 0.12 + 0.1 * ENERGY + 0.2 * BUILD;
    float band = exp(-h / lift) * smoothstep(0.0, 0.02, h + 0.02);
    float dens = smoothstep(0.38, 0.75, n) * band;
    vec3 c = mix(uKey, uSecond, sat(fi * 0.5 + 0.6 * (n - 0.5)));
    col += c * dens * (0.5 + 0.25 * fi) * (0.6 + 0.4 * LEVEL + 0.5 * KICK);
  }
  col += uAccent * 0.25 * exp(-rd.y / 0.03) * (0.5 + 0.5 * ENERGY);
  return col;
}
`;

  // A tunnel of arches rushing over the viewer, one per unit of travel.
  SCENES.anneaux = `
#define FOCUS vec3(0.0, 0.0, -1.0)
vec3 scene(vec3 rd) {
  float A = 70.0 * (1.0 - 0.3 * BUILD);
  const float S = 50.0;
  float fwd = -rd.z;
  float sr = max(length(rd.xy), 1e-4);
  float psi = atan(sr, fwd);
  float q = (fwd / sr) * (A / S) + uTravel.y;
  float qi = floor(q + 0.5);
  vec3 col = vec3(0.0);
  float spacing = (S / A) * sr * sr;
  float resolved = smoothstep(1.5, 4.0, spacing / PIX);
  for (int k = -1; k <= 1; k++) {
    float i = qi + float(k);
    float z = (i - uTravel.y) * S;
    float dist = sqrt(A * A + z * z);
    float a = abs(psi - atan(A, z));
    float id = mod(uTravel.x + i, WRAP);
    vec3 c = mod(id, 2.0) < 0.5 ? uKey : uSecond;
    if (mod(id, 4.0) < 0.5) c = mix(c, uAccent, 0.7);
    float near = exp(-abs(z) / S);
    float fog = exp(-dist / 500.0);
    float w = 1.3 * (1.0 + 0.8 * KICK * near);
    float core = line(a, w / dist);
    float halo = exp(-a * dist / 9.0) * 0.25;
    col += c * (core + halo) * fog * resolved * (0.6 + 0.4 * ENERGY + 1.2 * KICK * near);
  }
  // the light at the end of the tunnel
  float end = exp(-psi / (0.05 + 0.1 * BUILD));
  col += mix(uAccent, vec3(1.0), 0.4) * end * (0.5 + 0.5 * ENERGY + BUILD);
  return col;
}
`;

  // Rotating wireframe solids floating at many depths.
  SCENES.polyedres = `
mat3 spin(vec3 ax, float a) {
  float c = cos(a), s = sin(a), k = 1.0 - c;
  return mat3(
    k * ax.x * ax.x + c, k * ax.x * ax.y + s * ax.z, k * ax.x * ax.z - s * ax.y,
    k * ax.x * ax.y - s * ax.z, k * ax.y * ax.y + c, k * ax.y * ax.z + s * ax.x,
    k * ax.x * ax.z + s * ax.y, k * ax.y * ax.z - s * ax.x, k * ax.z * ax.z + c);
}

// Light of one wireframe solid: kind 0 … 4, centre c, radius rad, orientation m, tube radius w.
float solid(vec3 rd, int kind, vec3 c, float rad, mat3 m, float w) {
  float tc = dot(rd, c);
  float d2 = dot(c, c) - tc * tc;
  float reach = rad * 1.25;
  if (tc < 0.0 || d2 > reach * reach) return 0.0;
  vec3 o = (-c) * m / rad;
  vec3 r = rd * m;
  float best = 0.0;
  float nearest = 1e3;
  float dist = 1.0;
  for (int e = SOLID_E0[kind]; e < SOLID_E0[kind + 1]; e++) {
    vec2 s = segment(o, r, SOLID_V[SOLID_E[e].x], SOLID_V[SOLID_E[e].y]);
    float t = s.y * rad;
    best = max(best, line(s.x, w / t));
    if (s.x < nearest) { nearest = s.x; dist = t; }
  }
  return best + 0.3 * exp(-nearest * dist / (6.0 * w));
}

vec3 scene(vec3 rd) {
  vec3 col = vec3(0.0);
  float pump = 1.0 + 0.07 * KICK;
  // the colossus far ahead
  {
    int kind = 3 + int(uSeed.x * 1.999);
    vec3 c = vec3(0.0, 230.0, -700.0);
    mat3 m = spin(normalize(vec3(0.3, 1.0, 0.2)), TAU * cyc(16.0)) * spin(vec3(1.0, 0.0, 0.0), 0.4 + TAU * 0.125 * (floor(bars(8.0) * 8.0) + ease(fract(bars(8.0) * 8.0) * 2.0)));
    float l = solid(rd, kind, c, 260.0 * pump * (1.0 + 0.3 * BUILD), m, 2.6);
    col += mix(uKey, vec3(1.0), 0.25 * l) * l * (0.7 + 0.3 * ENERGY + 0.6 * KICK);
  }
  // the smaller ones we fly through, one per unit of travel
  const float S = 34.0;
  for (int k = -3; k <= 8; k++) {
    float i = float(k);
    float id = mod(uTravel.x + i, WRAP);
    vec3 h = hash13(id + uSeedI * 7.0);
    float side = mod(id, 2.0) < 0.5 ? -1.0 : 1.0;
    float z = (i - uTravel.y) * S;
    vec3 c = vec3(side * (22.0 + 50.0 * h.x) * (1.0 - 0.4 * BUILD), 12.0 + 60.0 * h.y, -z);
    int kind = int(h.z * 2.999);
    float rad = (7.0 + 9.0 * h.z) * pump;
    vec3 ax = normalize(h - 0.5 + vec3(0.0, 0.3, 0.0));
    float turn = TAU * (cyc(24.0 + floor(h.x * 16.0)) + 0.25 * (floor(beats(4.0) * 4.0) + ease(fract(beats(4.0) * 4.0) * 2.5)));
    float l = solid(rd, kind, c, rad, spin(ax, turn), 0.22);
    float fog = exp(-abs(z) / 180.0) * smoothstep(-3.5, -2.0, i) * (1.0 - smoothstep(7.0, 8.5, i - uTravel.y));
    col += pal(h.y + 0.15 * id) * l * fog * (0.6 + 0.4 * ENERGY + 0.8 * KICK);
  }
  return col;
}
`;

  // A giant disc rising on the horizon, growing with the build.
  SCENES.soleil = `
vec3 scene(vec3 rd) {
  float R = radians(mix(13.0, 34.0, BUILD)) * (1.0 + 0.03 * KICK);
  float e0 = radians(mix(1.5, 13.0, BUILD));
  vec3 c = vec3(0.0, sin(e0), -cos(e0));
  float ang = acos(clamp(dot(rd, c), -1.0, 1.0));
  vec3 up = normalize(vec3(0.0, 1.0, 0.0) - c * c.y);
  vec3 right = cross(c, up);
  float phi = atan(dot(rd, right), dot(rd, up));
  vec3 col = vec3(0.0);
  // the disc: hot at the centre, concentric waves leaving it on the beat
  float inside = fill(R - ang);
  float x = ang / R;
  float wave = 0.5 + 0.5 * cos(TAU * (x * 3.0 - uBeat.y));
  vec3 body = mix(uAccent, uKey, sat(x * x)) * (0.35 + 0.4 * wave * (0.4 + 0.6 * ENERGY) + 0.5 * KICK);
  col += body * inside;
  // rim
  col += mix(uAccent, vec3(1.0), 0.5) * line(abs(ang - R), radians(0.25)) * 0.9;
  // corona and rays
  float out1 = max(ang - R, 0.0);
  float rays = pow(0.5 + 0.5 * cos(phi * 18.0 + TAU * cyc(8.0)), 3.0) * (0.5 + 0.5 * cos(phi * 7.0 - TAU * cyc(5.0)));
  col += uSecond * (1.0 - inside) * (exp(-out1 / 0.09) * 0.5 + rays * exp(-out1 / (0.35 + 0.5 * BUILD)) * (0.25 + 0.5 * BUILD + 0.3 * KICK));
  // halo rings
  for (int k = 1; k <= 3; k++) {
    float rr = R * (1.0 + 0.55 * float(k));
    col += uKey * line(abs(ang - rr), radians(0.1)) * 0.35 / float(k);
  }
  return col;
}
`;

  // ── Regular solids for the wireframes: vertices on the unit sphere and edges, as GLSL tables ──

  function solidTables() {
    const phi = (1 + Math.sqrt(5)) / 2;
    const signs = [-1, 1];
    const tetra = [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]];
    const cube = [];
    for (const x of signs) for (const y of signs) for (const z of signs) cube.push([x, y, z]);
    const octa = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    const icosa = [];
    for (const a of signs) for (const b of signs) icosa.push([0, a, b * phi], [a, b * phi, 0], [b * phi, 0, a]);
    const dodeca = cube.slice();
    for (const a of signs) for (const b of signs) dodeca.push([0, a / phi, b * phi], [a / phi, b * phi, 0], [b * phi, 0, a / phi]);
    const vertices = [];
    const edges = [];
    const first = [0];
    for (const solid of [tetra, cube, octa, icosa, dodeca]) {
      const base = vertices.length;
      const unit = solid.map((v) => {
        const len = Math.hypot(v[0], v[1], v[2]);
        return [v[0] / len, v[1] / len, v[2] / len];
      });
      // edges join the closest pairs of vertices
      let shortest = Infinity;
      const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      for (let i = 0; i < unit.length; i++) for (let j = i + 1; j < unit.length; j++) shortest = Math.min(shortest, dist(unit[i], unit[j]));
      for (let i = 0; i < unit.length; i++) {
        for (let j = i + 1; j < unit.length; j++) if (dist(unit[i], unit[j]) < shortest * 1.01) edges.push([base + i, base + j]);
      }
      for (const v of unit) vertices.push(v);
      first.push(edges.length);
    }
    const f = (x) => x.toFixed(7);
    return (
      'const vec3 SOLID_V[' + vertices.length + '] = vec3[' + vertices.length + '](' +
      vertices.map((v) => 'vec3(' + f(v[0]) + ', ' + f(v[1]) + ', ' + f(v[2]) + ')').join(', ') + ');\n' +
      'const ivec2 SOLID_E[' + edges.length + '] = ivec2[' + edges.length + '](' +
      edges.map((e) => 'ivec2(' + e[0] + ', ' + e[1] + ')').join(', ') + ');\n' +
      'const int SOLID_E0[' + first.length + '] = int[' + first.length + '](' + first.join(', ') + ');\n'
    );
  }

  const SOLIDS = solidTables();

  /** Fragment source of scene `id` (an id of LS.DOME_SCENES), or of the test card when id is null. */
  function fragmentSource(id) {
    if (id === null) return COMMON + TEST_CARD;
    // Milestone 1: scenes that are not written yet borrow one that is.
    const FALLBACK = { horizon: 'anneaux', colonnes: 'anneaux', ondes: 'brume', egaliseur: 'brume', eclats: 'polyedres', vortex: 'anneaux', cubes: 'polyedres', constellation: 'polyedres' };
    const body = SCENES[id] || SCENES[FALLBACK[id]] || SCENES.brume;
    return COMMON + SOLIDS + body + MAIN;
  }

  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  /** v if it is a finite number, else the fallback. */
  const num = (v, fallback) => (typeof v === 'number' && v - v === 0 ? v : fallback);
  const unit = (v) => clamp(num(v, 0), 0, 1);
  const wrapInt = (x, period) => {
    const i = Math.floor(x) % period;
    return i < 0 ? i + period : i;
  };

  /**
   * @param {WebGL2RenderingContext} gl  context owned by the caller
   * @param {{quality?: number, breakScene?: string}} [opts]  breakScene: id of a scene whose shader is
   *        broken on purpose (for the tests of the fallback to the test card).
   */
  function create(gl, opts) {
    opts = opts || {};
    if (!LS.DOME || !LS.DOME_SCENES || !LS.math) throw new Error('dome-screen: core.js and dome-core.js must be loaded first');
    const DOME = LS.DOME;
    const LIST = LS.DOME_SCENES;
    const radius = DOME.radius;
    const eyeHeight = DOME.eyeHeight;

    const info = {
      quality: -1,
      width: 0,
      height: 0,
      scenes: LIST.length,
      compiled: 0,
      failed: [],
      lastError: '',
      contextLost: false,
    };

    // Per-frame scratch.
    const colors = new Float32Array(9);
    const spectrum = new Float32Array(SPECTRUM);

    let texture = null;
    let fbo = null;
    let vao = null;
    let vs = null;
    let card = null; // {program, uniforms}
    let programs = []; // per scene: null | {program, uniforms, state: 'pending' | 'ready' | 'failed', fs}
    let disposed = false;
    let lost = false;

    function compileShader(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    }

    /** Starts compiling and linking; nothing is queried, so the driver may work in the background. */
    function start(source) {
      const fs = compileShader(gl.FRAGMENT_SHADER, source);
      const program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      return { program, fs, uniforms: null, state: 'pending', error: '' };
    }

    /** Waits for the link, looks the uniforms up. entry.state becomes 'ready' or 'failed'. */
    function finish(entry) {
      if (entry.state !== 'pending') return entry;
      if (!gl.getProgramParameter(entry.program, gl.LINK_STATUS)) {
        entry.error = 'link: ' + (gl.getProgramInfoLog(entry.program) || '') + '\nfragment: ' + (gl.getShaderInfoLog(entry.fs) || '') + '\nvertex: ' + (gl.getShaderInfoLog(vs) || '');
        entry.state = 'failed';
        gl.deleteProgram(entry.program);
        gl.deleteShader(entry.fs);
        entry.program = entry.fs = null;
        return entry;
      }
      const u = {};
      for (let i = 0; i < UNIFORMS.length; i++) u[UNIFORMS[i]] = gl.getUniformLocation(entry.program, UNIFORMS[i]);
      entry.uniforms = u;
      gl.detachShader(entry.program, entry.fs);
      gl.deleteShader(entry.fs);
      entry.fs = null;
      entry.state = 'ready';
      return entry;
    }

    function sceneSource(index) {
      const id = LIST[index].id;
      let source = fragmentSource(id);
      if (opts.breakScene === id) source += '\nthis scene is broken on purpose;\n';
      return source;
    }

    /** The program of scene `index`, compiled now if needed; the test card when it cannot be had. */
    function programOf(index) {
      if (index < 0) return card;
      let entry = programs[index];
      if (!entry) entry = programs[index] = start(sceneSource(index));
      if (entry.state === 'pending') {
        finish(entry);
        if (entry.state === 'ready') info.compiled++;
        else {
          info.lastError = 'shader-failed (scene ' + LIST[index].id + ')\n' + entry.error;
          info.failed.push(LIST[index].id);
        }
      }
      return entry.state === 'ready' ? entry : card;
    }

    function allocate(quality) {
      const size = SIZES[quality];
      if (texture) gl.deleteTexture(texture);
      texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(size[0], size[1]))) + 1, gl.SRGB8_ALPHA8, size[0], size[1]);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (!fbo) fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      // Black and opaque until the first render, mipmaps included.
      gl.viewport(0, 0, size[0], size[1]);
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.generateMipmap(gl.TEXTURE_2D);
      info.quality = quality;
      info.width = screen.width = size[0];
      info.height = screen.height = size[1];
      screen.texture = texture;
    }

    function init(quality) {
      vs = compileShader(gl.VERTEX_SHADER, VERTEX);
      vao = gl.createVertexArray();
      fbo = null;
      texture = null;
      programs = [];
      for (let i = 0; i < LIST.length; i++) programs.push(null);
      info.compiled = 0;
      info.failed.length = 0;
      // The test card stands in for any scene that fails, so it is compiled first and must work.
      card = finish(start(fragmentSource(null)));
      if (card.state !== 'ready') {
        const message = 'shader-failed (dome screen)\n' + card.error;
        info.lastError = message;
        throw new Error(message);
      }
      allocate(quality);
    }

    function setUniforms(entry, dome) {
      const u = entry.uniforms;
      gl.useProgram(entry.program);
      gl.uniform2f(u.uRes, screen.width, screen.height);
      gl.uniform4f(u.uGeom, radius, eyeHeight, Math.PI / 2 / screen.height, info.quality);
      gl.uniform3f(u.uKey, colors[0], colors[1], colors[2]);
      gl.uniform3f(u.uSecond, colors[3], colors[4], colors[5]);
      gl.uniform3f(u.uAccent, colors[6], colors[7], colors[8]);
      const time = num(dome.sceneTime, 0) / TIME_PERIOD;
      gl.uniform1f(u.uTime, time - Math.floor(time));
      const beat = num(dome.beat, 0);
      const bar = num(dome.bar, 0);
      const travel = num(dome.travel, 0);
      gl.uniform4f(u.uBeat, wrapInt(beat, WRAP), beat - Math.floor(beat), wrapInt(bar, WRAP), bar - Math.floor(bar));
      gl.uniform2f(u.uTravel, wrapInt(travel, WRAP), travel - Math.floor(travel));
      gl.uniform4f(u.uEnv, unit(dome.kick), unit(dome.snare), unit(dome.hat), unit(dome.hit));
      gl.uniform4f(u.uMood, unit(dome.level), unit(dome.energy), unit(dome.build), 0);
      const seed = Math.floor(num(dome.seed, 0));
      const hash = LS.math.hash;
      gl.uniform4f(u.uSeed, hash(seed, 1, 77), hash(seed, 2, 77), hash(seed, 3, 77), hash(seed, 4, 77));
      gl.uniform1f(u.uSeedI, wrapInt(seed, WRAP));
      gl.uniform1fv(u.uSpec, spectrum);
    }

    function sceneIndex(n) {
      return typeof n === 'number' && n === Math.floor(n) && n >= 0 && n < LIST.length ? n : -1;
    }

    /**
     * Draws the screen fields of `dome` into the dome map and regenerates its mipmaps.
     * Leaves the framebuffer binding at null; see the header for the rest of the state it leaves.
     * @param {DomeState} dome
     * @returns {boolean} false when nothing could be drawn
     */
    function render(dome) {
      if (disposed || !dome) return false;
      if (gl.isContextLost()) {
        lost = true;
        info.contextLost = true;
        return false;
      }
      if (lost) {
        // The context came back: every GL object has to be made again.
        lost = false;
        info.contextLost = false;
        try {
          init(info.quality < 0 ? 1 : info.quality);
        } catch (e) {
          return false;
        }
      }
      const sc = dome.screenColor;
      for (let i = 0; i < 9; i++) colors[i] = sc ? unit(sc[i]) : 0;
      const sp = dome.spectrum;
      for (let i = 0; i < SPECTRUM; i++) spectrum[i] = sp ? unit(sp[i]) : 0;

      const mix = unit(dome.sceneMix);
      const a = sceneIndex(dome.sceneA);
      const b = sceneIndex(dome.sceneB);
      const first = mix >= 1 ? b : a;
      const second = mix > 0 && mix < 1 && a !== b ? b : -2;
      const entryA = programOf(first);
      const entryB = second === -2 ? null : programOf(second);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, screen.width, screen.height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.DITHER);
      gl.disable(gl.RASTERIZER_DISCARD);
      gl.disable(gl.BLEND);
      gl.colorMask(true, true, true, true);
      gl.bindVertexArray(vao);
      setUniforms(entryA, dome);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (entryB && entryB !== entryA) {
        // Linear crossfade: the framebuffer is sRGB, so the blend happens in linear light.
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendColor(0, 0, 0, mix);
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
        setUniforms(entryB, dome);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);
      }
      gl.bindVertexArray(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.generateMipmap(gl.TEXTURE_2D);
      return true;
    }

    /** 0 | 1 | 2 → 1024 × 256 | 2048 × 512 | 4096 × 1024. The texture object changes. */
    function setQuality(q) {
      if (disposed) return false;
      const quality = clamp(Math.round(num(q, 1)), 0, SIZES.length - 1);
      if (quality === info.quality) return true;
      if (lost || gl.isContextLost()) {
        info.quality = quality;
        info.width = screen.width = SIZES[quality][0];
        info.height = screen.height = SIZES[quality][1];
        return true;
      }
      allocate(quality);
      return true;
    }

    /** Compiles every scene now, so that no change of scene hitches later. */
    function warmUp() {
      if (disposed || lost || gl.isContextLost()) return;
      // Start them all before waiting for any: the driver may then compile them in parallel.
      for (let i = 0; i < LIST.length; i++) if (!programs[i]) programs[i] = start(sceneSource(i));
      for (let i = 0; i < LIST.length; i++) programOf(i);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (!gl.isContextLost()) {
        for (let i = 0; i < programs.length; i++) {
          const entry = programs[i];
          if (entry && entry.program) gl.deleteProgram(entry.program);
          if (entry && entry.fs) gl.deleteShader(entry.fs);
        }
        if (card && card.program) gl.deleteProgram(card.program);
        if (vs) gl.deleteShader(vs);
        if (vao) gl.deleteVertexArray(vao);
        if (fbo) gl.deleteFramebuffer(fbo);
        if (texture) gl.deleteTexture(texture);
      }
      programs = [];
      card = vs = vao = fbo = texture = null;
      screen.texture = null;
    }

    const screen = { texture: null, width: 0, height: 0, render, setQuality, warmUp, dispose, info };
    init(clamp(Math.round(num(opts.quality, 1)), 0, SIZES.length - 1));
    return screen;
  }

  LS.domeScreen = { create, SIZES, WRAP, TIME_PERIOD };

  if (typeof module === 'object' && module.exports) module.exports = LS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
