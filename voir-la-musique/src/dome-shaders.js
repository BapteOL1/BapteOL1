/*
 * Voir la musique — dome-shaders.js
 * GLSL ES 3.00 sources of the renderer of « le Dôme », and the tiling noise volume its haze is
 * sampled from.
 *
 *   LS.domeShaders.build(layout, quality, options) → {vertex, fragment}
 *       layout   LS.DOME; the static geometry is baked into the source as constants.
 *       quality  0 (phones) | 1 (default) | 2 (high): selects a compile-time variant.
 *       options  optional. {debugNaN: true} builds the diagnostic variant: a pixel whose light came out
 *                NaN, infinite or negative is painted pure magenta instead of being dropped.
 *   LS.domeShaders.buildProbe() → {vertex, fragment}   the dome map resampled as a fisheye (see below)
 *   LS.domeShaders.buildCard()  → {vertex, fragment}   the test card of the contract, as a dome map
 *   LS.domeShaders.buildNoise(size) → Uint8Array(size³ × 2)   two tiling smooth noise fields (R, G)
 *   LS.domeShaders.QUALITIES → 3
 *   LS.domeShaders.PROBE_SIZE, PROBE_SCALE   size of the fisheye probe and radius of its horizon
 *
 * The venue is one fragment shader and closed-form geometry, like the first venue's.
 *
 * Pure string building: loads in Node (require) as well as in the browser.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});

  /** Side of the fisheye probe, texels, and the radius of its horizon circle in texture space × 2. */
  const PROBE_SIZE = 256;
  const PROBE_SCALE = 0.8;

  /** GLSL float literal. */
  function f(x) {
    let s = String(+x);
    if (!/[.e]/.test(s)) s += '.0';
    return s.charAt(0) === '-' ? '(' + s + ')' : s;
  }

  const vec3 = (p) => 'vec3(' + f(p.x) + ', ' + f(p.y) + ', ' + f(p.z) + ')';

  // ── Vertex shader: one triangle covering the viewport, no vertex buffer ──────────────────────

  const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

  // ── The dome map as a fisheye: blurred lookups without a seam or a pole ──────────────────────
  //
  // The coarse mip levels of an equirectangular map are useless near the zenith (one texel of the
  // top row covers a whole sector, so a glow sampled there turns into a pinwheel). Every blurred
  // lookup therefore goes through this copy: an azimuthal equidistant picture of the hemisphere,
  // zenith in the middle, horizon on a circle of radius PROBE_SCALE / 2, the horizon ring repeated
  // outside it. Its own mip chain then gives isotropic blurs anywhere on the dome.

  const PROBE_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uMap;
uniform float uLod;           // level of the map that matches one texel of the probe
out vec4 fragColor;
const float PI = 3.14159265;
vec3 tap(vec2 px) {
  vec2 c = (px / ${f(PROBE_SIZE)} - 0.5) * (2.0 / ${f(PROBE_SCALE)});
  float r = length(c);
  float az = r > 1e-6 ? atan(c.x, -c.y) : 0.0;
  return textureLod(uMap, vec2(az / (2.0 * PI) + 0.5, clamp(1.0 - r, 0.0, 1.0)), uLod).rgb;
}
void main() {
  // four taps per texel: the probe is the source of every glow, it must not shimmer
  vec2 px = gl_FragCoord.xy;
  vec3 c = tap(px + vec2(-0.25, -0.25)) + tap(px + vec2(0.25, -0.25))
    + tap(px + vec2(-0.25, 0.25)) + tap(px + vec2(0.25, 0.25));
  fragColor = vec4(c * 0.25, 1.0);
}
`;

  // ── The test card of the contract, drawn as a dome map ───────────────────────────────────────

  const CARD_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uSize;           // size of the map, texels
out vec4 fragColor;
const float PI = 3.14159265;
const float DEG = PI / 180.0;
vec3 dirOf(float azDeg, float elDeg) {
  float a = azDeg * DEG;
  float e = elDeg * DEG;
  return vec3(sin(a) * cos(e), sin(e), -cos(a) * cos(e));
}
// 1 inside a disc of 4° around c, 0 outside, one texel of soft edge
float disc(vec3 d, vec3 c, float aa) {
  float ang = acos(clamp(dot(d, c), -1.0, 1.0));
  return 1.0 - smoothstep(4.0 * DEG - aa, 4.0 * DEG + aa, ang);
}
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float az = (uv.x - 0.5) * 2.0 * PI;
  float el = uv.y * 0.5 * PI;
  vec3 d = vec3(sin(az) * cos(el), sin(el), -cos(az) * cos(el));
  float texel = 0.5 * PI / uSize.y;
  // dim grey lines every 15° of azimuth and of elevation, 0.25° wide
  float hw = max(0.125 * DEG, 0.75 * texel);
  float dEl = abs(fract(el / (15.0 * DEG) + 0.5) - 0.5) * 15.0 * DEG;
  float dAz = abs(fract(az / (15.0 * DEG) + 0.5) - 0.5) * 15.0 * DEG * cos(el);
  float line = 1.0 - smoothstep(hw - texel, hw + texel, min(dEl, dAz));
  vec3 col = vec3(0.07) * line;
  col = mix(col, vec3(0.0, 1.0, 0.0), disc(d, dirOf(0.0, 20.0), texel));
  col = mix(col, vec3(1.0, 0.0, 0.0), disc(d, dirOf(90.0, 20.0), texel));
  col = mix(col, vec3(0.0, 0.0, 1.0), disc(d, dirOf(-90.0, 20.0), texel));
  col = mix(col, vec3(1.0, 1.0, 0.0), disc(d, dirOf(180.0, 20.0), texel));
  col = mix(col, vec3(1.0), disc(d, vec3(0.0, 1.0, 0.0), texel));
  fragColor = vec4(col, 1.0);
}
`;

  // ── Fragment shader of the venue ─────────────────────────────────────────────────────────────

  function header(layout, quality, options) {
    const beams = layout.beams;
    const DEG = Math.PI / 180;
    const lines = [
      '#version 300 es',
      'precision highp float;',
      'precision highp int;',
      'precision highp sampler2D;',
      'precision highp sampler3D;',
      '#define QUALITY ' + (quality | 0),
      options && options.debugNaN ? '#define DEBUG_NAN 1' : '',
      '#define DOME_R ' + f(layout.radius),
      '#define EYE_H ' + f(layout.eyeHeight),
      '#define MAX_BEAMS ' + beams.length,
      '#define MAX_LASERS ' + layout.lasers.length,
      '#define MAX_BLINDERS ' + layout.blinders.length,
      '#define TRUSS_R ' + f(layout.truss.radius),
      '#define TRUSS_Y ' + f(layout.truss.y),
      '#define TRUSS_A0 ' + f(layout.truss.from * DEG),
      '#define TRUSS_A1 ' + f(layout.truss.to * DEG),
      '#define CROWD_NEAR ' + f(layout.crowd.near),
      '#define CROWD_FAR ' + f(layout.crowd.far),
      '#define CROWD_HW ' + f(layout.crowd.halfWidth),
      '#define PROBE_K ' + f(PROBE_SCALE),
      'const vec3 HEAD_POS[MAX_BEAMS] = vec3[MAX_BEAMS](' + beams.map(vec3).join(', ') + ');',
      'const vec3 LASER_POS[MAX_LASERS] = vec3[MAX_LASERS](' + layout.lasers.map(vec3).join(', ') + ');',
      'const vec3 BLINDER_POS[MAX_BLINDERS] = vec3[MAX_BLINDERS](' + layout.blinders.map(vec3).join(', ') + ');',
      '',
    ];
    return lines.join('\n');
  }

  const BODY = `
// ───────────────────────────────────────── uniforms ─────────────────────────────────────────

uniform vec2 uRes;            // drawing-buffer size, pixels
uniform vec3 uCamPos;
uniform vec3 uCamRight;       // scaled by tan(fovX / 2)
uniform vec3 uCamUp;          // scaled by tan(fovY / 2)
uniform vec3 uCamFwd;
uniform float uPixAngle;      // angle subtended by one pixel, radians
uniform float uTime;          // seconds, wrapped by the renderer
uniform float uHaze;          // haze density: 0.6 nominal, 0 … 2
uniform float uExposure;
uniform vec3 uAmbientHaze;    // faint veil: the light of the fixtures bouncing around in the haze

uniform sampler2D uMap;       // the dome map: equirectangular upper hemisphere, linear when sampled
uniform sampler2D uProbe;     // the same picture as a fisheye; its mips are the blurred lookups
uniform vec4 uMapPrm;         // x = texels per radian along v, y = last mip level, z = screen gain
uniform vec2 uCrowd;          // x = how much the crowd moves (0 … 1), y = beat position (wrapped)

uniform int uBeamCount;                 // lit beams only, compacted by the renderer
uniform vec4 uBeamPos[MAX_BEAMS];       // xyz = lens position, w = tan(half-angle)
uniform vec3 uBeamDir[MAX_BEAMS];       // unit direction the light travels
uniform vec3 uBeamCol[MAX_BEAMS];       // linear RGB × intensity

uniform int uLaserCount;                // lit fans only
uniform vec3 uLaserPos[MAX_LASERS];
uniform vec3 uLaserD[MAX_LASERS];       // centre line of the fan
uniform vec3 uLaserS[MAX_LASERS];       // in-plane direction across the fan
uniform vec3 uLaserN[MAX_LASERS];       // normal of the fan's plane
uniform vec3 uLaserCol[MAX_LASERS];
uniform vec4 uLaserPrm[MAX_LASERS];     // x = half-angle, y = ray count (0 = sheet), z = phase in turns

uniform int uBlinderCount;              // lit blinders only
uniform vec4 uBlinder[MAX_BLINDERS];    // xyz = position, w = intensity
uniform vec3 uBlinderCol;

uniform vec3 uFlash;

uniform sampler3D uNoiseTex;            // tiling smooth noise, two independent fields in R and G

out vec4 fragColor;

// ───────────────────────────────────────── constants ────────────────────────────────────────

const float PI = 3.14159265;
const float SQRT_PI = 1.7724539;

// Screen
const float SCREEN_EMIT = 1.0;      // radiance of a texel of value 1 at gain 1
const float SCREEN_ALBEDO = 0.03;   // what the black face of the panels reflects
const float LED_RINGS = 40.0;       // rings of panels from the horizon to the zenith
const float LED_PER_PANEL = 12.0;   // LEDs along the side of a panel
const float LED_HORIZON = 160.0;    // panels around the horizon
const float LED_CONTRAST = 0.55;    // depth of the dot structure where it is resolved
const float SEAM_HALF = 0.007;      // half-width of the gap between panels, metres
const float SEAM_DARK = 0.85;

// Haze lit by the screen
const float VEIL_REACH = 0.03;      // 1 / metres: how fast the veil builds up along a ray
const float VEIL_ISO = 0.07;        // the room glowing with the mean colour of the screen
const float VEIL_FWD = 0.10;        // glow around the bright areas (forward scattering)

// Beams
const float BEAM_R0 = 0.10;         // lens radius, metres
const float BEAM_GAIN = 6.5;        // haze brightness of a beam of colour 1
const float BEAM_CORE = 1.3;        // the bright core of a beam ends at this many nominal radii…
const float BEAM_SKIRT = 2.2;       // …and the faint glow around it at this many
const float BEAM_GLOW = 0.14;       // strength of that glow
const float BEAM_BELL = 1.3;        // a wide beam has no core: this much "glow", and nothing else
const float BEAM_NEAR = 5.0;        // a beam section closer than this many radii counts as "huge"
const float BEAM_NEAR_ATT = 0.25;   // dimming of such sections
const float BEAM_SMOKE_AT = 0.3;    // metres into a long lit stretch where the smoke is sampled
const float BEAM_SMOKE_BLUR = 0.02; // blur radius of the smoke per squared metre of lit stretch
const float POOL_GAIN = 34.0;       // brightness of the pool a beam lands in
const float LENS_DISC = 5.0;        // brightness of the lens itself
const float LENS_HALO = 0.55;       // glare around it
const float LENS_REACH2 = 0.20;     // squared angular reach of the glare for an eye inside the beam…
const float LENS_GLINT2 = 0.01;     // …and of the glint seen from the side

// Lasers
const float LASER_SHEET = 0.012;    // thickness of a continuous sheet, metres
const float LASER_SHEET_GAIN = 9.0;
const float LASER_SHEET_MAX = 3.0;  // metres: soft cap of the path through a sheet seen edge-on
const float LASER_W0 = 0.004;       // radius of one ray at the emitter, metres
const float LASER_DIV = 0.00012;    // growth of that radius per metre
const float LASER_RAY_GAIN = 330.0;
const float LASER_RAY_MAX = 0.12;   // metres: soft cap of the path along a ray seen end-on
const float LASER_MARK = 9.0;       // brightness of the line where a fan meets a surface
const float LASER_DOT = 0.03;       // radius of the dot a ray makes on a surface, metres

// Blinders, flash, ambient
const vec3 AUDIENCE = vec3(0.0, 1.7, 2.0);   // what the blinders are aimed at
const float BLINDER_R = 0.2;        // radius of a lamp, metres
const float BLINDER_DISC = 30.0;    // brightness of the lamp itself
const float BLINDER_HALO = 3.0;     // glare around it
const float BLINDER_AIR = 0.007;    // haze lit by the lamp
const float BLINDER_LIGHT = 60.0;
const float FLASH_SURF = 5.0;
const float FLASH_HAZE = 0.55;
const vec3 AMBIENT = vec3(0.045, 0.052, 0.065);   // what is left when everything is off

// Floor
const float FLOOR_F0 = 0.05;        // reflectance looking straight down
const float FLOOR_FMAX = 0.55;      // reflectance at grazing angles

struct Ray {
  vec3 ro;
  vec3 rd;
  float tMax;     // distance to the solid surface the ray ends on
};

// Things that stand between the eye and the background (crowd, hardware): up to three layers, each
// at a distance and covering a fraction of the pixel. Light scattered behind a layer is hidden by it.
float gLayT1 = 1e9;
float gLayA1 = 0.0;
float gLayT2 = 1e9;
float gLayA2 = 0.0;
float gLayT3 = 1e9;
float gLayA3 = 0.0;

float vis(float t) {
  return (t > gLayT1 ? 1.0 - gLayA1 : 1.0) * (t > gLayT2 ? 1.0 - gLayA2 : 1.0) * (t > gLayT3 ? 1.0 - gLayA3 : 1.0);
}

// ───────────────────────────────────────── helpers ──────────────────────────────────────────

float saturate(float x) { return clamp(x, 0.0, 1.0); }

// 1 / v with |v| kept away from zero. Zero counts as positive.
float safeInv(float v) {
  return 1.0 / (v >= 0.0 ? max(v, 1e-6) : min(v, -1e-6));
}

// atan(v.y, v.x), which is undefined at the origin: 0 there.
float angleOf(vec2 v) {
  return abs(v.x) + abs(v.y) > 1e-9 ? atan(v.y, v.x) : 0.0;
}

float erfApprox(float x) {
  float a = min(abs(x), 4.0);
  float d = 1.0 + a * (0.278393 + a * (0.230389 + a * (0.000972 + a * 0.078108)));
  d *= d;
  d *= d;
  return (x < 0.0 ? -1.0 : 1.0) * (1.0 - 1.0 / d);
}

float atanApprox(float x) {
  float a = abs(x);
  float r = a < 1.0 ? a / (1.0 + 0.28 * a * a) : 1.5707963 - a / (a * a + 0.28);
  return x < 0.0 ? -r : r;
}

// Glare around a point light: a peak 1 / (1 + (distance / width)²) seen through a pixel of radius fp.
float glare(float d2, float w2, float fp) {
  float w = w2 + fp * fp;
  return w2 / w / (1.0 + d2 / w);
}

float sheetCrossing(float h0, float dn, float tMax, float s) {
  float adn = max(abs(dn), 1e-4);
  float a = (dn < 0.0 ? -h0 : h0) / s;
  return 0.5 * SQRT_PI * s / adn * (erfApprox(a + tMax * adn / s) - erfApprox(a));
}

// Henyey-Greenstein, g = 0.25, scaled to 1 at 90°.
float phase(float c) {
  float x = 1.0625 / (1.0625 + 0.5 * c);
  return x * sqrt(x);
}

float hazeNoise(vec3 p, float fp) {
  vec2 n1 = textureLod(uNoiseTex, p * 0.085 + uTime * vec3(0.010, -0.004, 0.014), 0.0).rg;
#if QUALITY > 0
  float fp2 = fp * fp;
  vec3 q2 = p.yzx * 0.29 + uTime * vec3(-0.021, 0.017, 0.009) + vec3(n1.g, n1.r, n1.g) * 0.3;
  float n2 = textureLod(uNoiseTex, q2, 0.0).g;
  float n = mix(n1.r, n2, 0.5 / (1.0 + fp2 * 8.0));
  return 2.0 * smoothstep(0.03, 0.97, n);
#else
  return 0.3 + 1.4 * smoothstep(0.1, 0.9, n1.r);
#endif
}

float sheetNoise(vec3 p) {
  vec3 q1 = p * 0.12 + uTime * vec3(0.016, -0.007, 0.022);
  vec2 n1 = textureLod(uNoiseTex, q1, 0.0).rg;
#if QUALITY > 0
  vec3 q2 = p.zxy * 0.41 + uTime * vec3(-0.036, 0.021, 0.013) + vec3(n1 - 0.5, 0.0) * 0.22;
  float n2 = textureLod(uNoiseTex, q2, 0.0).g;
  float ridge = 1.0 - abs(2.0 * n2 - 1.0);
  return 0.10 + 2.6 * n1.x * n1.x * (0.35 + ridge * ridge);
#else
  return 0.15 + 3.0 * n1.x * n1.x;
#endif
}

float rayNoise(vec3 p) {
  return 0.55 + 0.9 * textureLod(uNoiseTex, p * 0.21 + uTime * vec3(0.016, -0.007, 0.022), 0.0).r;
}

// ───────────────────────────────────────── the screen ───────────────────────────────────────

// Blurred colour of the screen around direction d (from the centre of the dome). Level 0 is a blur
// of about one degree, each level doubles it. Directions below the horizon read the horizon.
vec3 probe(vec3 d, float lod) {
  float c = clamp(d.y, -0.3, 1.0);
  float s = sqrt(max(1.0 - c * c, 1e-8));
  float l = max(length(d.xz), 1e-6);
  vec2 q = d.xz * (acos(c) * PROBE_K / (PI * l));
  return textureLod(uProbe, 0.5 + q, lod).rgb;
}

// Mean colour of the whole screen.
vec3 screenMean() {
  return textureLod(uMap, vec2(0.5), uMapPrm.y).rgb;
}

// Width, as a fraction of the pixel, of a line of half-width h at distance d from the pixel centre.
float lineCover(float d, float h, float px) {
  return max(min(d + 0.5 * px, h) - max(d - 0.5 * px, -h), 0.0) / px;
}

// Light the screen sends toward the eye from the point DOME_R·d. px is the size of the pixel there,
// metres; cosI the cosine between the view ray and the normal. Also returns how much of the surface
// around is seam (it reflects less).
vec3 screenEmission(vec3 d, float px, float cosI, out float seam) {
  float el = asin(clamp(d.y, 0.0, 1.0));
  float v = el / (0.5 * PI);
  float u = angleOf(vec2(-d.z, d.x)) / (2.0 * PI) + 0.5;

  // Panels: rings of equal height, each with as many panels as keeps them about square.
  float pv = v * LED_RINGS;
  float ring = min(floor(pv), LED_RINGS - 1.0);
  float panels = max(floor(LED_HORIZON * cos((ring + 0.5) * (0.5 * PI / LED_RINGS)) + 0.5), 3.0);
  float pu = u * panels;
  float panelH = DOME_R * 0.5 * PI / LED_RINGS;
  float panelW = 2.0 * PI * DOME_R * max(cos(el), 1e-3) / panels;
  float fu = fract(pu);
  float fv = pv - ring;
  float su = lineCover(min(fu, 1.0 - fu) * panelW, SEAM_HALF, px);
  float sv = lineCover(min(fv, 1.0 - fv) * panelH, SEAM_HALF, px);
  seam = 1.0 - (1.0 - su) * (1.0 - sv);

  // LED dots: visible where a dot spans a few pixels, gone before they could alias.
  float ledW = panelW / LED_PER_PANEL;
  float ledH = panelH / LED_PER_PANEL;
  float cu = LED_CONTRAST * smoothstep(2.4, 6.0, ledW / px);
  float cv = LED_CONTRAST * smoothstep(2.4, 6.0, ledH / px);
  float dots = (1.0 + cu * cos(2.0 * PI * pu * LED_PER_PANEL)) * (1.0 + cv * cos(2.0 * PI * pv * LED_PER_PANEL));

  float lod = log2(max(px / DOME_R * uMapPrm.x, 1.0));
  vec3 c = textureLod(uMap, vec2(u, v), lod).rgb;
  float falloff = mix(1.0, cosI, 0.35);
  return c * (uMapPrm.z * SCREEN_EMIT * dots * falloff * (1.0 - SEAM_DARK * seam));
}

// ───────────────────────────────────────── beams ────────────────────────────────────────────

float beamProfile(float u, float wide) {
  float x = saturate(1.0 - u / (BEAM_SKIRT * BEAM_SKIRT));
  float y = saturate(1.0 - u / (BEAM_CORE * BEAM_CORE));
  return (1.0 - wide) * y * (2.0 - y) + mix(BEAM_GLOW, BEAM_BELL, wide) * x * x;
}

// The stretch [ta, tb] of the view ray, within [t0, t1], closer to the axis of a beam than k nominal
// radii (K2 = k²). q = (A, B, C): squared distance from the ray to the axis is A·t² + 2·B·t + C;
// r = (Rw, m, F2): nominal radius Rw + m·t, F2 the squared footprint of the ray.
bool coneStretch(vec3 q, vec3 r, float K2, float t0, float t1, out float ta, out float tb) {
  ta = t0;
  tb = t0;
  float qa = q.x - K2 * r.y * r.y;
  float qb = q.y - K2 * r.y * r.x;
  float qc = q.z - K2 * (r.x * r.x + r.z);
  float disc = qb * qb - qa * qc;
  float lo = t0;
  float hi = t1;
  if (disc > 0.0) {
    float qq = -(qb + (qb < 0.0 ? -1.0 : 1.0) * sqrt(disc));
    float r1 = qq * safeInv(qa);
    float r2 = qc * safeInv(qq);
    lo = min(r1, r2);
    hi = max(r1, r2);
    if (qa < 0.0) {
      if (r.y > 0.0) { lo = hi; hi = t1; } else { hi = lo; lo = t0; }
    }
  } else if (qc >= 0.0) {
    return false;
  }
  ta = max(lo, t0);
  tb = min(hi, t1);
  return tb > ta;
}

float beamAt(float t, vec3 q, vec3 r, float boost, float invK2, float shape) {
  float R = max(r.x + r.y * t, BEAM_R0);
  float invR2 = 1.0 / (R * R + r.z);
  float x = saturate(1.0 - ((q.x * t + 2.0 * q.y) * t + q.z) * invR2 * invK2);
  float kr = BEAM_NEAR * R;
  float big = kr * kr / (t * t + kr * kr);
  return x * mix(x, 2.0 - x, shape) * (BEAM_R0 * BEAM_R0 * invR2) * mix(boost, BEAM_NEAR_ATT, big) * vis(t);
}

float beamStretch(float ta, float tb, vec3 q, vec3 r, float invK2, float shape) {
  float mid = 0.5 * (ta + tb);
  float hl = 0.5 * (tb - ta);
  float off = 0.7745967 * hl;
  float boost = sqrt(sqrt(max(r.x + r.y * mid, BEAM_R0) * (1.0 / BEAM_R0)));
  float ends = beamAt(mid - off, q, r, boost, invK2, shape) + beamAt(mid + off, q, r, boost, invK2, shape);
  return hl * (0.5555556 * ends + 0.8888889 * beamAt(mid, q, r, boost, invK2, shape));
}

// Haze lit by the moving heads, plus the glow of their lenses.
vec3 beams(Ray ray) {
  vec3 haze = vec3(0.0);
  vec3 glow = vec3(0.0);
  for (int i = 0; i < MAX_BEAMS; i++) {
    if (i >= uBeamCount) break;
    vec3 b = uBeamDir[i];
    vec3 w = ray.ro - uBeamPos[i].xyz;
    float tanT = uBeamPos[i].w;
    float wb = dot(w, b);
    float c = dot(ray.rd, b);
    vec3 wp = w - wb * b;
    vec3 rp = ray.rd - c * b;
    float A = max(dot(rp, rp), 1e-6);
    float B = dot(wp, rp);
    float C = dot(wp, wp);

    float t0 = 0.0;
    float t1 = ray.tMax;
    float tz = -wb * safeInv(c);
    if (c >= 0.0) t0 = max(t0, tz); else t1 = min(t1, tz);

    if (t1 > t0) {
      float Rw = BEAM_R0 + wb * tanT;
      float m = c * tanT;
      float tc = clamp(-B / A, t0, t1);
      float fp = uPixAngle * tc;
      vec3 q = vec3(A, B, C);
      vec3 r = vec3(Rw, m, fp * fp);
      float ta;
      float tb;
      if (coneStretch(q, r, BEAM_SKIRT * BEAM_SKIRT, t0, t1, ta, tb)) {
        float wide = smoothstep(0.06, 0.16, tanT);
        float light = mix(BEAM_GLOW, BEAM_BELL, wide)
          * beamStretch(ta, tb, q, r, 1.0 / (BEAM_SKIRT * BEAM_SKIRT), 0.0);
        if (wide < 1.0) {
          float ca;
          float cb;
          if (coneStretch(q, r, BEAM_CORE * BEAM_CORE, t0, t1, ca, cb)) {
            light += (1.0 - wide) * beamStretch(ca, cb, q, r, 1.0 / (BEAM_CORE * BEAM_CORE), 1.0);
          }
        }
        float len = tb - ta;
        float tn = ta + min(0.5 * len, BEAM_SMOKE_AT);
        float blur = max(uPixAngle * tn, BEAM_SMOKE_BLUR * len * len);
        float n = mix(1.0, hazeNoise(ray.ro + ray.rd * tn, blur), 1.0 / (1.0 + len * 0.25));
        haze += uBeamCol[i] * (light * phase(c) * n);
      }
    }

    // Lens: a hot disc with a halo. Blinding when the beam points at the eye, a glint from the side.
    float dl2 = max(dot(w, w), 1e-4);
    float tl = -dot(w, ray.rd);
    if (tl > 0.0 && tl < ray.tMax) {
      vec3 perp = w + ray.rd * tl;
      float d2 = dot(perp, perp);
      float ang2 = d2 / dl2;
      if (ang2 < LENS_REACH2) {
        float cosF = wb * inversesqrt(dl2);
        float cone2 = tanT * tanT + BEAM_R0 * BEAM_R0 / dl2 + 4e-4;
        float inBeam = cosF > 0.0 ? exp(-(1.0 - cosF * cosF) / cone2) : 0.0;
        float reach2 = mix(LENS_GLINT2, LENS_REACH2, min(inBeam * 20.0, 1.0));
        if (ang2 < reach2) {
          float front = max(cosF, 0.0);
          front *= front;
          float toward = 0.14 + 0.25 * front * front + 9.0 * inBeam;
          float fp = uPixAngle * tl;
          float rr = BEAM_R0 * BEAM_R0 * 0.6;
          float sr = rr + fp * fp;
          float disc = exp(-d2 / sr) * rr / sr;
          float win = 1.0 - ang2 / reach2;
          float halo = win * win * glare(d2, dl2 * (1.0 / 16000.0), fp);
#if QUALITY > 0
          halo += inBeam * win * win * 0.05 / (1.0 + ang2 * 60.0);
#endif
          glow += uBeamCol[i] * (toward * (LENS_DISC * disc + LENS_HALO * halo) * vis(tl));
        }
      }
    }
  }
  return haze * (BEAM_GAIN * uHaze) + glow;
}

// Pools of light where the beams land: the cross-section of the same cones on the surface.
vec3 beamPools(vec3 p, vec3 n) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < MAX_BEAMS; i++) {
    if (i >= uBeamCount) break;
    vec3 b = uBeamDir[i];
    vec3 v = p - uBeamPos[i].xyz;
    float s = dot(v, b);
    if (s <= 0.0) continue;
    vec3 perp = v - s * b;
    float tanT = uBeamPos[i].w;
    float R = BEAM_R0 + s * tanT;
    float u = dot(perp, perp) / (R * R);
    if (u > BEAM_SKIRT * BEAM_SKIRT) continue;
    float q = BEAM_R0 / R;
    float falloff = q * q * inversesqrt(sqrt(q));
    sum += uBeamCol[i] * (beamProfile(u, smoothstep(0.06, 0.16, tanT)) * falloff * max(-dot(n, b), 0.0));
  }
  return sum * POOL_GAIN;
}

// ───────────────────────────────────────── lasers ───────────────────────────────────────────

float rayPattern(float xn, float spacing, float wr, float wn, float ws2, float ds, float adn) {
  float slide = wn * ds / adn;
  float s = sqrt(ws2 + slide * slide) / spacing;
  return (wr * wr / (wn * spacing)) * mix(exp(-xn * xn / (s * s)) / s, SQRT_PI, smoothstep(0.3, 0.75, s));
}

// A small hot point at position a (a laser aperture), with a tight halo.
float glint(Ray ray, vec3 a) {
  vec3 w = ray.ro - a;
  float tl = -dot(w, ray.rd);
  if (tl <= 0.0 || tl >= ray.tMax) return 0.0;
  vec3 perp = w + ray.rd * tl;
  float d2 = dot(perp, perp);
  float dl2 = max(dot(w, w), 1e-4);
  float fp = uPixAngle * tl;
  float r2 = 0.0005 + fp * fp;
  return (3.0 * exp(-d2 / r2) * (0.0005 / r2)
    + 0.25 * saturate(1.0 - d2 / (dl2 * 0.0025)) * glare(d2, dl2 * (1.0 / 60000.0), fp)) * vis(tl);
}

// Laser fans: thin planar sheets through the emitters, cut into discrete rays or left continuous.
vec3 lasers(Ray ray) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < MAX_LASERS; i++) {
    if (i >= uLaserCount) break;
    vec3 nrm = uLaserN[i];
    vec3 w = ray.ro - uLaserPos[i];
    float dn = dot(ray.rd, nrm);
    float h0 = dot(w, nrm);
    float tc = clamp(-h0 * safeInv(dn), 0.0, ray.tMax);
    vec3 q = w + ray.rd * tc;
    float hc = dot(q, nrm);
    q -= nrm * hc;
    float along = dot(q, uLaserD[i]);
    float side = dot(q, uLaserS[i]);
    float r = sqrt(along * along + side * side);
    if (r < 1e-3) continue;
    float alpha = angleOf(vec2(along, side));
    vec3 qd = q / r;
    r = max(r, 0.05);
    vec4 prm = uLaserPrm[i];
    float fp = uPixAngle * tc;
    float fp2 = fp * fp;
    float fn2 = fp2 * (1.0 - dn * dn);
    vec3 sd = cross(nrm, qd);
    float ds = dot(ray.rd, sd);
    float fs2 = fp2 * (1.0 - ds * ds);
    float adn = max(abs(dn), 1e-3);
    float travel2 = fn2 * min(1.0 / (adn * adn), 400.0);
    float across2 = fs2 + travel2 * ds * ds;
    float dq = dot(ray.rd, qd);
    float all2 = across2 + fp2 * (1.0 - dq * dq) + travel2 * dq * dq;
    float aa = sqrt(across2) / r + all2 / (r * r) + 0.003;
    float edge = 1.0 - smoothstep(prm.x - aa, prm.x + aa, abs(alpha));
    if (edge <= 0.0) continue;

    float path;
    if (prm.y > 0.5) {
      float wr = LASER_W0 + r * LASER_DIV;
      float wn = sqrt(wr * wr + fn2);
      if (abs(hc) > 3.5 * wn) continue;
      float xn = fract((alpha / (2.0 * prm.x) + 0.5) * prm.y - prm.z) - 0.5;
      path = sheetCrossing(h0, dn, ray.tMax, wn)
        * rayPattern(xn, 2.0 * prm.x / prm.y * r, wr, wn, wr * wr + fs2, ds, adn);
      path = path / (1.0 + path / LASER_RAY_MAX) * (LASER_RAY_GAIN * rayNoise(ray.ro + ray.rd * tc));
    } else {
      float wn = sqrt(LASER_SHEET * LASER_SHEET + fn2);
      if (abs(hc) > 3.5 * wn) continue;
      path = sheetCrossing(h0, dn, ray.tMax, wn) * (LASER_SHEET / wn);
      path = path / (1.0 + path / LASER_SHEET_MAX) * (LASER_SHEET_GAIN * sheetNoise(ray.ro + ray.rd * tc));
    }
    sum += uLaserCol[i] * (path * edge * vis(tc) / (1.0 + r * 0.05));
  }
  return sum * uHaze;
}

vec3 laserGlints(Ray ray) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < MAX_LASERS; i++) {
    if (i >= uLaserCount) break;
    sum += uLaserCol[i] * glint(ray, uLaserPos[i]);
  }
  return sum;
}

// Lines (or dots) where the fans meet a surface.
vec3 laserMarks(vec3 p, float fp) {
  vec3 sum = vec3(0.0);
  float w2 = LASER_DOT * LASER_DOT + fp * fp;
  float amp = LASER_DOT * inversesqrt(w2);
  for (int i = 0; i < MAX_LASERS; i++) {
    if (i >= uLaserCount) break;
    vec3 q = p - uLaserPos[i];
    float h = dot(q, uLaserN[i]);
    float line = h * h / w2;
    if (line > 9.0) continue;
    float along = dot(q, uLaserD[i]);
    float side = dot(q, uLaserS[i]);
    float r = sqrt(along * along + side * side);
    if (r < 1e-3) continue;
    vec4 prm = uLaserPrm[i];
    float alpha = angleOf(vec2(along, side));
    r = max(r, 0.05);
    float aa = fp / r + 0.003;
    float edge = 1.0 - smoothstep(prm.x - aa, prm.x + aa, abs(alpha));
    float pat = 0.35;
    if (prm.y > 0.5) {
      float xn = fract((alpha / (2.0 * prm.x) + 0.5) * prm.y - prm.z) - 0.5;
      float s = sqrt(w2) * prm.y / (2.0 * prm.x * r);
      pat = amp * mix(exp(-xn * xn / (s * s)), SQRT_PI * s, smoothstep(0.3, 0.75, s));
    }
    sum += uLaserCol[i] * (exp(-line) * amp * edge * pat / (1.0 + r * 0.05));
  }
  return sum * LASER_MARK;
}

// ───────────────────────────────────────── blinders ─────────────────────────────────────────

// Blinders: hot lamps with large halos, and the haze they light (closed-form point-light integral).
vec3 blinders(Ray ray) {
  float sum = 0.0;
  for (int i = 0; i < MAX_BLINDERS; i++) {
    if (i >= uBlinderCount) break;
    vec3 pos = uBlinder[i].xyz;
    vec3 aim = normalize(AUDIENCE - pos);
    vec3 w = ray.ro - pos;
    float dl2 = max(dot(w, w), 1e-4);
    float tl = -dot(w, ray.rd);
    vec3 perp = w + ray.rd * tl;
    float d2 = dot(perp, perp);
    float amount = 0.0;

    if (tl > 0.0 && tl < ray.tMax) {
      // The lamps face the audience: full strength in front, nothing from behind.
      float facing = saturate(dot(w, aim) * inversesqrt(dl2) * 1.5);
      float fp = uPixAngle * tl;
      float rr = BLINDER_R * BLINDER_R * 0.6;
      float sr = rr + fp * fp;
      float disc = exp(-d2 / sr) * rr / sr;
      float win = saturate(1.0 - d2 / (dl2 * 0.5));
      float halo = win * win * (glare(d2, dl2 * (1.0 / 5000.0), fp) + 0.06 * glare(d2, dl2 * (1.0 / 60.0), fp));
      amount += facing * (BLINDER_DISC * disc + BLINDER_HALO * halo) * vis(tl);
    }

    // Haze: ∫ dt / (h² + (t − tl)²) over the ray, h = distance from the ray to the lamp.
    float h = sqrt(d2 + 0.02);
    float air = (atanApprox((ray.tMax - tl) / h) + atanApprox(tl / h)) / h;
    float tm = clamp(tl, 0.0, ray.tMax);
    vec3 mid = w + ray.rd * tm;
    float lobe = saturate(0.25 + 0.75 * dot(mid, aim) * inversesqrt(dot(mid, mid) + 0.01));
    amount += BLINDER_AIR * uHaze * air * lobe * vis(tm);

    sum += amount * uBlinder[i].w;
  }
  return sum * uBlinderCol;
}

// Light the blinders throw on a surface.
vec3 blinderLight(vec3 p, vec3 n) {
  float sum = 0.0;
  for (int i = 0; i < MAX_BLINDERS; i++) {
    if (i >= uBlinderCount) break;
    vec3 pos = uBlinder[i].xyz;
    vec3 aim = normalize(AUDIENCE - pos);
    vec3 l = pos - p;
    float d2 = dot(l, l);
    float inv = inversesqrt(d2 + 0.01);
    float ndl = max(dot(n, l) * inv, 0.0);
    float lobe = saturate(0.3 - 0.7 * dot(l, aim) * inv);
    sum += uBlinder[i].w * ndl * lobe / (d2 + 4.0);
  }
  return uBlinderCol * (sum * BLINDER_LIGHT);
}

// ───────────────────────────────────────── output ───────────────────────────────────────────

// Filmic curve (ACES fit) applied to the brightest channel: hue and saturation survive.
vec3 tonemap(vec3 c) {
  float peak = max(max(c.r, c.g), max(c.b, 1e-6));
  vec3 hue = c / peak;
  peak = min(peak, 1e4);
  float m = peak * (2.51 * peak + 0.03) / (peak * (2.43 * peak + 0.59) + 0.14);
  float hot = 1.0 - exp(-max(peak - 0.8, 0.0) * 0.12);
  return min(m, 1.0) * mix(hue, vec3(1.0), hot);
}

vec3 toSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

float ign(vec2 px) {
  return fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec2 ndc = gl_FragCoord.xy / uRes * 2.0 - 1.0;
  Ray ray;
  ray.ro = uCamPos;
  ray.rd = normalize(uCamFwd + ndc.x * uCamRight + ndc.y * uCamUp);

  // The background: the dome, or the floor under it.
  float bq = dot(ray.ro, ray.rd);
  float tDome = -bq + sqrt(max(bq * bq - dot(ray.ro, ray.ro) + DOME_R * DOME_R, 0.0));
  float tFloor = ray.rd.y < 0.0 ? -ray.ro.y * safeInv(ray.rd.y) : 1e9;
  bool onFloor = tFloor < tDome;
  ray.tMax = max(min(tDome, tFloor), 1e-3);
  vec3 p = ray.ro + ray.rd * ray.tMax;
  float px = uPixAngle * ray.tMax;

  vec3 mean = screenMean() * (uMapPrm.z * SCREEN_EMIT);
  vec3 dView = normalize(ray.ro + ray.rd * tDome);
  vec3 glow = probe(dView, 2.0) * (uMapPrm.z * SCREEN_EMIT);

  // Light scattered toward the eye along the ray.
  vec3 color = beams(ray) + lasers(ray) + laserGlints(ray) + blinders(ray);
  vec3 veil = (mean * VEIL_ISO + glow * VEIL_FWD + uFlash * FLASH_HAZE + uAmbientHaze) * uHaze;
  color += veil * (1.0 - exp(-ray.tMax * VEIL_REACH));

  // The surface the ray ends on.
  vec3 surf;
  if (onFloor) {
    vec3 n = vec3(0.0, 1.0, 0.0);
    float cosI = max(-ray.rd.y, 0.0);
    vec3 up = probe(normalize(vec3(p.x, DOME_R, p.z)), 5.0) * (uMapPrm.z * SCREEN_EMIT);
    vec3 E = AMBIENT + uFlash * FLASH_SURF + up * 2.0 + beamPools(p, n) + blinderLight(p, n);
    surf = E * 0.04;
    // the screen mirrored in the floor
    vec3 rr = vec3(ray.rd.x, -ray.rd.y, ray.rd.z);
    float br = dot(p, rr);
    vec3 pr = p + rr * (-br + sqrt(max(br * br - dot(p, p) + DOME_R * DOME_R, 0.0)));
    float fr = 1.0 - cosI;
    float fr2 = fr * fr;
    float fresnel = FLOOR_F0 + (FLOOR_FMAX - FLOOR_F0) * fr2 * fr2 * fr;
    surf += probe(pr / DOME_R, 1.5) * (uMapPrm.z * SCREEN_EMIT * fresnel);
    surf += laserMarks(p, px / max(cosI, 0.05));
  } else {
    vec3 d = p / DOME_R;
    vec3 n = -d;
    float cosI = max(dot(ray.rd, d), 0.0);
    float seam;
    surf = screenEmission(d, px / max(cosI, 0.2), cosI, seam);
    vec3 E = AMBIENT + uFlash * FLASH_SURF + mean * 0.3 + beamPools(p, n) + blinderLight(p, n);
    surf += E * (SCREEN_ALBEDO * (1.0 - 0.7 * seam));
    surf += laserMarks(p, px / max(cosI, 0.05)) * 0.5;
  }
  color += surf;

#ifdef DEBUG_NAN
  if (any(isnan(color)) || any(isinf(color)) || any(lessThan(color, vec3(0.0)))) {
    fragColor = vec4(1.0, 0.0, 1.0, 1.0);
    return;
  }
#else
  if (any(isnan(color)) || any(isinf(color))) color = vec3(0.0);
  color = max(color, vec3(0.0));
#endif

  color = tonemap(color * uExposure);

  vec2 vq = ndc * vec2(min(uRes.x / uRes.y, 1.0), min(uRes.y / uRes.x, 1.0));
  color *= 1.0 - 0.22 * dot(vq, vq);

  color = toSrgb(color);
  float dth = ign(gl_FragCoord.xy) + ign(gl_FragCoord.xy + vec2(37.0, 17.0)) - 1.0;
  fragColor = vec4(color + dth / 255.0, 1.0);
}
`;

  function build(layout, quality, options) {
    return { vertex: VERTEX, fragment: header(layout, quality, options) + BODY };
  }

  function buildProbe() {
    return { vertex: VERTEX, fragment: PROBE_FRAGMENT };
  }

  function buildCard() {
    return { vertex: VERTEX, fragment: CARD_FRAGMENT };
  }

  // ── Noise volume ─────────────────────────────────────────────────────────────────────────────

  /**
   * Two independent tiling noise fields (R and G channels), each the sum of two octaves of smoothly
   * interpolated lattice noise, stretched to the full 0 … 255 range. Deterministic.
   */
  function buildNoise(size) {
    const n = size | 0;
    const out = new Uint8Array(n * n * n * 2);
    let seed = 0x51ce5eed;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const field = new Float32Array(n * n * n);
    const octaves = [
      { cells: n >> 3, amp: 0.65 },
      { cells: n >> 2, amp: 0.35 },
    ];
    const smooth = (t) => t * t * (3 - 2 * t);

    for (let channel = 0; channel < 2; channel++) {
      field.fill(0);
      for (let o = 0; o < octaves.length; o++) {
        const cells = octaves[o].cells;
        const amp = octaves[o].amp;
        const step = n / cells;
        const lattice = new Float32Array(cells * cells * cells);
        for (let i = 0; i < lattice.length; i++) lattice[i] = rnd();
        for (let z = 0; z < n; z++) {
          const fz = z / step;
          const z0 = Math.floor(fz) % cells;
          const z1 = (z0 + 1) % cells;
          const wz = smooth(fz - Math.floor(fz));
          for (let y = 0; y < n; y++) {
            const fy = y / step;
            const y0 = Math.floor(fy) % cells;
            const y1 = (y0 + 1) % cells;
            const wy = smooth(fy - Math.floor(fy));
            const r00 = (z0 * cells + y0) * cells;
            const r01 = (z0 * cells + y1) * cells;
            const r10 = (z1 * cells + y0) * cells;
            const r11 = (z1 * cells + y1) * cells;
            let idx = (z * n + y) * n;
            for (let x = 0; x < n; x++, idx++) {
              const fx = x / step;
              const x0 = Math.floor(fx) % cells;
              const x1 = (x0 + 1) % cells;
              const wx = smooth(fx - Math.floor(fx));
              const a = lattice[r00 + x0] + (lattice[r00 + x1] - lattice[r00 + x0]) * wx;
              const b = lattice[r01 + x0] + (lattice[r01 + x1] - lattice[r01 + x0]) * wx;
              const c = lattice[r10 + x0] + (lattice[r10 + x1] - lattice[r10 + x0]) * wx;
              const d = lattice[r11 + x0] + (lattice[r11 + x1] - lattice[r11 + x0]) * wx;
              const ab = a + (b - a) * wy;
              const cd = c + (d - c) * wy;
              field[idx] += (ab + (cd - ab) * wz) * amp;
            }
          }
        }
      }
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < field.length; i++) {
        if (field[i] < lo) lo = field[i];
        if (field[i] > hi) hi = field[i];
      }
      const scale = 255 / (hi - lo || 1);
      for (let i = 0; i < field.length; i++) out[i * 2 + channel] = Math.round((field[i] - lo) * scale);
    }
    return out;
  }

  LS.domeShaders = { build, buildProbe, buildCard, buildNoise, QUALITIES: 3, PROBE_SIZE, PROBE_SCALE };

  if (typeof module === 'object' && module.exports) module.exports = LS.domeShaders;
})(typeof globalThis !== 'undefined' ? globalThis : this);
