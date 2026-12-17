/*
 * Voir la musique — shaders.js
 * GLSL ES 3.00 sources of the renderer, and the tiling noise volume the haze is sampled from.
 *
 *   LS.shaders.build(layout, quality) → {vertex, fragment}
 *       layout   {room: LS.ROOM, rig: LS.RIG}; the static geometry is baked into the source as constants.
 *       quality  0 (phones) | 1 (default) | 2 (high): selects a compile-time variant.
 *   LS.shaders.buildNoise(size) → Uint8Array(size³ × 2)   two independent smooth noise fields (R, G), tiling.
 *   LS.shaders.QUALITIES → 3
 *
 * The whole picture is one fragment shader and closed-form geometry (no ray marching, no meshes):
 *   1. the primary ray is intersected with the room box from the inside;
 *   2. inscatter() adds the light the haze sends toward the eye along that segment: beams (analytic
 *      integral of a Gaussian cone), lens glows, LED portals, laser fans, the laser tunnel, blinders,
 *      the glow in front of the LED wall and the strobe flash;
 *   3. shade() lights the surface that was hit: beam pools, portal light, washes, LED wall, blinders,
 *      flash, laser impact lines;
 *   4. on the polished floor the same two steps run a second time along the mirrored ray;
 *   5. exposure, a hue-preserving filmic tone map, vignette, gamma, dithering.
 *
 * Every light is filtered with the footprint of the ray (radius = fpBase + fpSlope · t): one pixel for
 * the primary ray, a wider cone for the floor reflection. That is what keeps thin tubes, LED dots and
 * lasers clean in the distance, and what blurs the reflection in place of a rough mirror.
 *
 * Pure string building: loads in Node (require) as well as in the browser.
 */
(function (root) {
  'use strict';

  const LS = (root.LS = root.LS || {});

  /** GLSL float literal. */
  function f(x) {
    let s = String(+x);
    if (!/[.e]/.test(s)) s += '.0';
    return s.charAt(0) === '-' ? '(' + s + ')' : s;
  }

  // ── Vertex shader: one triangle covering the viewport, no vertex buffer ──────────────────────

  const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

  // ── Fragment shader ──────────────────────────────────────────────────────────────────────────

  function header(layout, quality) {
    const room = layout.room;
    const rig = layout.rig;
    const portals = rig.portals;
    const wall = rig.wall;
    const pw = room.halfWidth - portals.inset;
    const ph = room.height - portals.inset;
    // The LED path climbs the left leg, crosses the bar, descends the right leg: pixels are shared
    // in proportion to the lengths (16 / 32 / 16 with the stock layout).
    const legPx = Math.round((portals.pixels * ph) / (2 * ph + 2 * pw));
    const barPx = portals.pixels - 2 * legPx;
    const lines = [
      '#version 300 es',
      'precision highp float;',
      'precision highp int;',
      'precision highp sampler2D;',
      'precision highp sampler3D;',
      '#define QUALITY ' + (quality | 0),
      '#define ROOM_HW ' + f(room.halfWidth),
      '#define ROOM_H ' + f(room.height),
      '#define ROOM_ZFAR ' + f(room.zFar),
      '#define ROOM_ZNEAR ' + f(room.zNear),
      '#define MAX_BEAMS ' + rig.beams.length,
      '#define NUM_PORTALS ' + portals.count,
      '#define PORTAL_PX ' + f(portals.pixels),
      '#define PORTAL_LEG_PX ' + f(legPx),
      '#define PORTAL_BAR_PX ' + f(barPx),
      '#define PORTAL_W ' + f(pw),
      '#define PORTAL_H ' + f(ph),
      '#define WALL_COLS ' + f(wall.cols),
      '#define WALL_ROWS ' + f(wall.rows),
      '#define WALL_MIN vec2(' + f(wall.x0) + ', ' + f(wall.y0) + ')',
      '#define WALL_SIZE vec2(' + f(wall.x1 - wall.x0) + ', ' + f(wall.y1 - wall.y0) + ')',
      '#define MAX_LASERS ' + rig.lasers.length,
      '#define MAX_BLINDERS ' + rig.blinders.length,
      '#define TUNNEL_POS vec3(' + f(rig.tunnel.x) + ', ' + f(rig.tunnel.y) + ', ' + f(rig.tunnel.z) + ')',
      // taps along the height when the LED wall is seen in the floor (see ledWall)
      '#define WALL_TAPS ' + (quality >= 2 ? 7 : 3),
      '#define WALL_TAP_STEP ' + (quality >= 2 ? '0.36' : '0.7'),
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
uniform float uTime;          // seconds, wrapped by the renderer (see TIME_WRAP in renderer.js)
uniform float uHaze;          // 0 … 1
uniform float uExposure;
uniform vec3 uAmbientHaze;    // faint veil: all the light of the room bouncing around in the haze

uniform int uBeamCount;                 // lit beams only, compacted by the renderer
uniform vec4 uBeamPos[MAX_BEAMS];       // xyz = lens position, w = tan(half-angle)
uniform vec3 uBeamDir[MAX_BEAMS];       // unit direction the light travels
uniform vec3 uBeamCol[MAX_BEAMS];       // linear RGB × intensity

uniform vec4 uPortal[NUM_PORTALS];      // x = plane z, y = gain (0 = dark frame), z = texture row (v)
uniform sampler2D uPortalTex;           // PORTAL_PX × NUM_PORTALS, sRGB (sampled linear)
uniform sampler2D uPortalBlurTex;       // the same, averaged four pixels at a time: light on surfaces

uniform sampler2D uWallTex;             // WALL_COLS × WALL_ROWS, sRGB, mip-mapped
uniform float uWallGain;                // 0 = dark wall

uniform int uLaserCount;                // lit fans only
uniform vec3 uLaserPos[MAX_LASERS];
uniform vec3 uLaserD[MAX_LASERS];       // centre line of the fan
uniform vec3 uLaserS[MAX_LASERS];       // in-plane direction across the fan
uniform vec3 uLaserN[MAX_LASERS];       // normal of the fan's plane
uniform vec3 uLaserCol[MAX_LASERS];
uniform vec4 uLaserPrm[MAX_LASERS];     // x = half-angle, y = ray count (0 = sheet), z = phase in turns

uniform vec3 uTunnelCol;
uniform vec4 uTunnelPrm;                // x = cos(angle), y = sin(angle), z = stripe count, w = phase (radians)

uniform int uBlinderCount;              // lit blinders only
uniform vec4 uBlinder[MAX_BLINDERS];    // xyz = position, w = intensity
uniform vec3 uBlinderCol;

uniform vec3 uFlash;
uniform vec3 uWash[5];                  // floor, ceiling, left, right, far

uniform sampler3D uNoiseTex;            // tiling smooth noise, two independent fields in R and G

out vec4 fragColor;

// ───────────────────────────────────────── constants ────────────────────────────────────────

const float PI = 3.14159265;
const float SQRT_PI = 1.7724539;

const int S_FLOOR = 0;
const int S_CEIL = 1;
const int S_LEFT = 2;
const int S_RIGHT = 3;
const int S_FAR = 4;
const int S_NEAR = 5;

// Beams
const float BEAM_R0 = 0.07;         // lens radius, metres
const float BEAM_GAIN = 7.5;        // haze brightness of a beam of colour 1
const float BEAM_SKIRT = 1.7;       // the soft edge of a beam ends at this many nominal radii
const float BEAM_NEAR = 5.0;        // a beam section closer than this many radii counts as "huge"
const float BEAM_NEAR_ATT = 0.3;    // extra dimming of such sections
const float POOL_GAIN = 26.0;       // brightness of the pool a beam lands in
const float LENS_DISC = 5.0;        // brightness of the lens itself
const float LENS_HALO = 0.55;       // glare around it
const float LENS_REACH2 = 0.20;     // squared angular reach of the glare

// Portals
const float TUBE_R = 0.03;          // radius of the LED tube, metres
const float TUBE_GAIN = 4.5;        // brightness of the tube itself
const float TUBE_HALO = 0.30;       // glow around the tube
const float TUBE_REACH = 0.6;       // metres: the glow is windowed to zero there
const float TUBE_GAP = 0.05;        // dark gap at each end of an LED segment, in segments
const float TUBE_STANDBY = 0.011;   // unlit tubes stay barely visible
const float PORTAL_LIGHT = 0.5;     // light the frames throw on the surfaces
const float PORTAL_REACH = 3.5;     // metres along the hall

// LED wall
const float WALL_GAIN = 3.2;        // brightness of a lit dot
const float WALL_DOT = 0.30;        // dot radius, in cells
const float WALL_FILL = 0.36;       // mean brightness of a cell relative to the dot (dot area + glow)
const float WALL_SPILL = 2.2;       // light thrown on floor, ceiling and side walls
const float WALL_HAZE = 0.045;      // glow of the haze in front of the wall

// Lasers
const float LASER_SHEET = 0.012;    // thickness of a continuous sheet, metres
const float LASER_SHEET_GAIN = 9.0;
const float LASER_SHEET_MAX = 3.0;  // metres: soft cap of the path through a sheet seen edge-on
const float LASER_W0 = 0.003;       // radius of one ray at the emitter, metres
const float LASER_DIV = 0.00012;    // growth of that radius per metre
const float LASER_RAY_GAIN = 330.0;
const float LASER_RAY_MAX = 0.12;   // metres: soft cap of the path along a ray seen end-on
const float LASER_MARK = 9.0;       // brightness of the line where a fan meets a surface

// Blinders, flash, ambient
const float BLINDER_R = 0.15;
const float BLINDER_DISC = 8.0;
const float BLINDER_HALO = 2.0;
const float BLINDER_AIR = 0.012;
const float BLINDER_LIGHT = 60.0;
const float FLASH_SURF = 5.0;
const float FLASH_HAZE = 0.55;
const vec3 AMBIENT = vec3(0.100, 0.115, 0.140);   // what is left when everything is off
const float BOUNCE = 2.5;           // surfaces lit by the overall glow of the room

// Floor
const float FLOOR_F0 = 0.06;        // reflectance looking straight down
const float FLOOR_ROUGH = 0.025;    // half-angle of the reflection cone in the plane of incidence
const float FLOOR_WOBBLE = 0.003;   // unevenness of the slab (slope)

// A ray segment and the footprint of the cone around it.
struct Ray {
  vec3 ro;
  vec3 rd;
  float tMax;     // distance to the surface the ray ends on
  vec2 fp0;       // footprint radius at the origin: x across, y in the vertical plane of the ray
  vec2 fp1;       // growth of the footprint per metre
  vec3 h;         // unit vectors spanning the plane perpendicular to rd: h is horizontal,
  vec3 v;         //   v lies in the vertical plane that contains the ray
};

// ───────────────────────────────────────── helpers ──────────────────────────────────────────

float saturate(float x) { return clamp(x, 0.0, 1.0); }

// 1 / v with |v| kept away from zero and the sign preserved.
float safeInv(float v) {
  return 1.0 / (abs(v) > 1e-6 ? v : (v < 0.0 ? -1e-6 : 1e-6));
}

vec2 footprint(Ray ray, float t) { return ray.fp0 + ray.fp1 * t; }

// Completes a ray with the two axes its footprint is measured along.
void setAxes(inout Ray ray) {
  vec3 v = vec3(0.0, 1.0, 0.0) - ray.rd * ray.rd.y;
  float l2 = dot(v, v);
  ray.v = l2 > 1e-8 ? v * inversesqrt(l2) : vec3(1.0, 0.0, 0.0);   // looking straight up or down
  ray.h = cross(ray.rd, ray.v);
}

// erf by a rational approximation (Abramowitz & Stegun 7.1.27, |error| < 5e-4). It is smooth, so the
// difference of two values stays well behaved even when they are close.
float erfApprox(float x) {
  float a = min(abs(x), 4.0);
  float d = 1.0 + a * (0.278393 + a * (0.230389 + a * (0.000972 + a * 0.078108)));
  d *= d;
  d *= d;
  return (x < 0.0 ? -1.0 : 1.0) * (1.0 - 1.0 / d);
}

// atan by a rational approximation, |error| < 0.005 rad: plenty for a glow.
float atanApprox(float x) {
  float a = abs(x);
  float r = a < 1.0 ? a / (1.0 + 0.28 * a * a) : 1.5707963 - a / (a * a + 0.28);
  return x < 0.0 ? -r : r;
}

// ∫ exp(−(h0 + t·dn)² / s²) dt over [0, tMax]: the path of a ray through a sheet of light with a
// Gaussian profile of width s, h being the distance to the sheet. One formula covers the ray that
// crosses the sheet, the one that starts inside it and the one that skims along it.
float sheetCrossing(float h0, float dn, float tMax, float s) {
  float adn = max(abs(dn), 1e-4);
  float a = (dn < 0.0 ? -h0 : h0) / s;
  return 0.5 * SQRT_PI * s / adn * (erfApprox(a + tMax * adn / s) - erfApprox(a));
}

// Haze scatters more light forward than sideways (Henyey-Greenstein, g = 0.25, scaled to 1 at 90°):
// a beam swinging toward the eye flares up, one pointing away dims.
// c = cos of the angle between the direction the light travels and the view ray.
float phase(float c) {
  float x = 1.0625 / (1.0625 + 0.5 * c);
  return x * sqrt(x);
}

// Smoke density around 1: two noise fields of different size drifting in different directions.
// (Drift speeds are multiples of 0.001 so that the wrapped clock is seamless.)
float hazeNoise(vec3 p) {
  vec3 q1 = p * 0.085 + uTime * vec3(0.010, -0.004, 0.014);
  float n = textureLod(uNoiseTex, q1, 0.0).r;
#if QUALITY > 0
  vec3 q2 = p.yzx * 0.27 + uTime * vec3(-0.021, 0.017, 0.009);
  n = mix(n, textureLod(uNoiseTex, q2, 0.0).g, 0.4);
#endif
  return 0.35 + 1.3 * n;
}

// Finer, wispier smoke for the laser sheets ("liquid sky"): the fine field is warped by the coarse
// one, and the ridges of the result are kept, which draws filaments instead of blobs.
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

// Gentle smoke for the discrete laser rays: they flicker as wisps drift through, no more.
float rayNoise(vec3 p) {
  return 0.55 + 0.9 * textureLod(uNoiseTex, p * 0.21 + uTime * vec3(0.016, -0.007, 0.022), 0.0).r;
}

// ───────────────────────────────────────── the room ─────────────────────────────────────────

// Distance to the box along the ray, from the inside; surface id and inward normal of the hit.
float hitRoom(vec3 ro, vec3 rd, out int surf, out vec3 n) {
  float tx = ((rd.x > 0.0 ? ROOM_HW : -ROOM_HW) - ro.x) * safeInv(rd.x);
  float ty = ((rd.y > 0.0 ? ROOM_H : 0.0) - ro.y) * safeInv(rd.y);
  float tz = ((rd.z > 0.0 ? ROOM_ZNEAR : ROOM_ZFAR) - ro.z) * safeInv(rd.z);
  float t;
  if (tx < ty && tx < tz) {
    t = tx;
    surf = rd.x > 0.0 ? S_RIGHT : S_LEFT;
    n = vec3(rd.x > 0.0 ? -1.0 : 1.0, 0.0, 0.0);
  } else if (ty < tz) {
    t = ty;
    surf = rd.y > 0.0 ? S_CEIL : S_FLOOR;
    n = vec3(0.0, rd.y > 0.0 ? -1.0 : 1.0, 0.0);
  } else {
    t = tz;
    surf = rd.z > 0.0 ? S_NEAR : S_FAR;
    n = vec3(0.0, 0.0, rd.z > 0.0 ? -1.0 : 1.0);
  }
  return max(t, 1e-3);
}

// ───────────────────────────────────────── beams ────────────────────────────────────────────

// Radial profile of a beam. u = (distance to the axis / nominal radius)²; the light reaches zero at
// BEAM_SKIRT radii. A narrow beam is a crisp shaft with a flat core and a soft shoulder, a wide one
// (wide = 1) is a soft bell.
float beamProfile(float u, float wide) {
  float x = saturate(1.0 - u / (BEAM_SKIRT * BEAM_SKIRT));
  return mix(smoothstep(0.0, 0.8, x), x * x, wide);
}

// Brightness of the haze lit by a beam at parameter t of the view ray. The squared distance from the
// ray to the beam axis is the quadratic A·t² + 2·B·t + C, the radius of the cone is Rw + m·t, and F2
// is the footprint of the ray (squared), which widens the beam and dims it by as much.
float beamAt(float t, float A, float B, float C, float Rw, float m, float F2, float wide) {
  float R = max(Rw + m * t, BEAM_R0);
  float R2 = R * R + F2;
  float u = ((A * t + 2.0 * B) * t + C) / R2;
  // Physically the density falls as (R0/R)²; the softer (R0/R)^1.5 keeps a beam readable over 30 m.
  // Where the beam is huge on screen (it passes right by the camera, or the camera stands inside it)
  // the physical law takes over and then some, or a single beam would fog the whole picture.
  float q = BEAM_R0 / R;
  float sq = sqrt(q);
  float kr = BEAM_NEAR * R;
  float big = kr * kr / (t * t + kr * kr);
  return beamProfile(u, wide) * (R * R / R2) * q * sq * mix(1.0, BEAM_NEAR_ATT * sq, big);
}

// Haze lit by the moving heads, plus the glow of their lenses.
//
// A beam is a cone leaving the lens a along b with radius R(s) = R0 + s·tan(θ). The part of the view
// ray that lies inside the cone is an interval whose ends are the roots of a quadratic (exact, also
// when the camera stands inside the beam or looks along it). Over that interval the light is
// integrated with Simpson's rule: three evaluations of the radial profile × density. Seen from the
// side this gives a shaft with a flat core and soft edges; seen from inside, a soft wall of light.
vec3 beams(Ray ray) {
  vec3 haze = vec3(0.0);
  vec3 glow = vec3(0.0);
  const float K2 = BEAM_SKIRT * BEAM_SKIRT;
  for (int i = 0; i < MAX_BEAMS; i++) {
    if (i >= uBeamCount) break;
    vec3 b = uBeamDir[i];
    vec3 w = ray.ro - uBeamPos[i].xyz;
    float tanT = uBeamPos[i].w;
    float wb = dot(w, b);
    float c = dot(ray.rd, b);
    vec3 wp = w - wb * b;                 // ray origin relative to the axis, perpendicular part
    vec3 rp = ray.rd - c * b;             // ray direction, perpendicular part
    float A = max(dot(rp, rp), 1e-6);
    float B = dot(wp, rp);
    float C = dot(wp, wp);

    // Keep the part of the ray in front of the lens (axis coordinate s = wb + t·c ≥ 0). The far end
    // needs no clipping: the room is convex, so the ray leaves the light where it hits a surface.
    float t0 = 0.0;
    float t1 = ray.tMax;
    float tz = -wb * safeInv(c);
    if (c > 0.0) t0 = max(t0, tz); else t1 = min(t1, tz);

    if (t1 > t0) {
      float Rw = BEAM_R0 + wb * tanT;     // radius of the cone abreast of the ray origin
      float m = c * tanT;                 // its growth per metre of ray
      // Footprint of the ray across the beam, taken where the ray passes closest to the axis.
      float tc = clamp(-B / A, t0, t1);
      vec2 fp = footprint(ray, tc);
      float bh = dot(b, ray.h);
      float bv = dot(b, ray.v);
      float F2 = (fp.x * fp.x * bv * bv + fp.y * fp.y * bh * bh) / A;

      // Inside the skirt of the cone: A·t² + 2·B·t + C < K2·((Rw + m·t)² + F2).
      float qa = A - K2 * m * m;
      float qb = B - K2 * m * Rw;
      float qc = C - K2 * (Rw * Rw + F2);
      float disc = qb * qb - qa * qc;
      float lo = t0;
      float hi = t1;
      bool hit = true;
      if (disc > 0.0) {
        // Numerically stable pair of roots: it survives qa → 0 (ray parallel to the cone's side).
        float qq = -(qb + (qb < 0.0 ? -1.0 : 1.0) * sqrt(disc));
        float r1 = qq * safeInv(qa);
        float r2 = qc * safeInv(qq);
        lo = min(r1, r2);
        hi = max(r1, r2);
        if (qa < 0.0) {
          // The ray is less inclined than the cone's side: once inside, it stays inside. Of the two
          // half-lines, keep the one on the real cone (the other is its mirror image behind the lens).
          if (m > 0.0) { lo = hi; hi = t1; } else { hi = lo; lo = t0; }
        }
      } else {
        hit = qc < 0.0;                   // no crossing: inside all the way, or outside
      }
      float ta = max(lo, t0);
      float tb = min(hi, t1);
      if (hit && tb > ta) {
        float wide = smoothstep(0.06, 0.16, tanT);
        float tmid = 0.5 * (ta + tb);
        float len = tb - ta;
        float sum3 = beamAt(ta, A, B, C, Rw, m, F2, wide)
          + 4.0 * beamAt(tmid, A, B, C, Rw, m, F2, wide)
          + beamAt(tb, A, B, C, Rw, m, F2, wide);
        // Smoke texture, sampled in the middle of the lit stretch. A long path through the beam
        // averages the smoke out: without this, looking along a beam shows rings.
        float n = mix(1.0, hazeNoise(ray.ro + ray.rd * tmid), 1.0 / (1.0 + len * 0.25));
        haze += uBeamCol[i] * (sum3 * len * (1.0 / 6.0) * phase(c) * n);
      }
    }

    // Lens: a hot disc with a halo. Blinding when the beam points at the eye, a glint from the side.
    float dl2 = max(dot(w, w), 1e-4);
    float tl = -dot(w, ray.rd);
    if (tl > 0.0) {
      vec3 perp = w + ray.rd * tl;        // from the lens to the closest point of the ray
      float d2 = dot(perp, perp);
      float ang2 = d2 / dl2;              // squared angular distance (small angles)
      if (ang2 < LENS_REACH2) {
        float cosF = wb * inversesqrt(dl2);
        float cone2 = tanT * tanT + BEAM_R0 * BEAM_R0 / dl2 + 4e-4;
        float inBeam = cosF > 0.0 ? exp(-(1.0 - cosF * cosF) / cone2) : 0.0;
        float front = max(cosF, 0.0);
        front *= front;
        float toward = 0.14 + 0.25 * front * front + 9.0 * inBeam;
        // the disc, stretched by the footprint (a streak in the rough floor)
        vec2 fp = footprint(ray, tl);
        float ph = dot(perp, ray.h);
        float pv = dot(perp, ray.v);
        float rr = BEAM_R0 * BEAM_R0 * 0.6;
        float sh = rr + fp.x * fp.x;
        float sv = rr + fp.y * fp.y;
        float disc = exp(-(ph * ph / sh + pv * pv / sv)) * rr * inversesqrt(sh * sv);
        float win = 1.0 - ang2 / LENS_REACH2;
        float halo = win * win / (1.0 + ang2 * 16000.0);
#if QUALITY > 0
        halo += inBeam * win * win * 0.05 / (1.0 + ang2 * 60.0);   // veiling glare
#endif
        glow += uBeamCol[i] * (toward * (LENS_DISC * disc + LENS_HALO * halo));
      }
    }
  }
  return haze * (BEAM_GAIN * uHaze) + glow;
}

// Pools of light where the beams land: the same Gaussian cone evaluated on the surface.
vec3 beamPools(vec3 p, vec3 n) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < MAX_BEAMS; i++) {
    if (i >= uBeamCount) break;
    vec3 b = uBeamDir[i];
    vec3 v = p - uBeamPos[i].xyz;
    float s = dot(v, b);
    if (s <= 0.0) continue;
    vec3 perp = v - s * b;
    float R = BEAM_R0 + s * uBeamPos[i].w;
    float e = dot(perp, perp) / (R * R);
    if (e > 9.0) continue;
    float q = BEAM_R0 / R;
    sum += uBeamCol[i] * (exp(-e) * q * sqrt(q) * max(-dot(n, b), 0.0));
  }
  return sum * POOL_GAIN;
}

// ───────────────────────────────────────── portals ──────────────────────────────────────────

// Position along the LED path (in pixels) of the point of the U nearest to q, given which part is
// nearest. The path climbs the left leg, crosses the bar from left to right, descends the right leg.
float portalPath(vec2 q, bool onLeg) {
  if (onLeg) {
    float u = min(q.y, PORTAL_H) * (PORTAL_LEG_PX / PORTAL_H);
    return q.x < 0.0 ? u : PORTAL_PX - u;
  }
  return PORTAL_LEG_PX + (clamp(q.x, -PORTAL_W, PORTAL_W) + PORTAL_W) * (PORTAL_BAR_PX / (2.0 * PORTAL_W));
}

// The LED frames seen through the haze: segmented tubes with a hot core and a glow.
// One ray-plane intersection per frame, then the distance to the U in that plane. Multiplying the
// in-plane distance by |rd.z| / |rd projected across the tube| gives the true distance between the
// ray and the tube, which keeps the tubes thin when they are seen at a slant.
vec3 portals(Ray ray) {
  vec3 sum = vec3(0.0);
  vec3 rd = ray.rd;
  float iz = safeInv(rd.z);
  float az = abs(rd.z);
  float kLeg = az * inversesqrt(rd.x * rd.x + rd.z * rd.z + 1e-9);
  float kBar = az * inversesqrt(rd.y * rd.y + rd.z * rd.z + 1e-9);
  // How the footprint (h, v) maps across a vertical tube and across a horizontal one.
  float iy = 1.0 / max(1.0 - rd.y * rd.y, 1e-4);
  float ix = 1.0 / max(1.0 - rd.x * rd.x, 1e-4);
  vec2 legW = vec2(ray.v.y * ray.v.y, ray.h.y * ray.h.y) * iy;
  vec2 barW = vec2(ray.v.x * ray.v.x, ray.h.x * ray.h.x) * ix;
  const float PX_PER_M = PORTAL_BAR_PX / (2.0 * PORTAL_W);

  for (int k = 0; k < NUM_PORTALS; k++) {
    vec4 pk = uPortal[k];
    float t = (pk.x - ray.ro.z) * iz;
    if (t <= 0.0 || t >= ray.tMax) continue;
    vec2 q = ray.ro.xy + rd.xy * t;
    float ax = abs(q.x);
    float dLeg = length(vec2(ax - PORTAL_W, max(q.y - PORTAL_H, 0.0))) * kLeg;
    float dBar = length(vec2(max(ax - PORTAL_W, 0.0), q.y - PORTAL_H)) * kBar;
    bool onLeg = dLeg < dBar;
    float d = onLeg ? dLeg : dBar;
    vec2 fp = footprint(ray, t);
    vec2 fp2 = fp * fp;
    float core2 = TUBE_R * TUBE_R + dot(fp2, onLeg ? legW : barW);
    bool lit = pk.y > 0.0;
    if (d > (lit ? TUBE_REACH : 3.0 * sqrt(core2))) continue;

    float core = exp(-d * d / core2) * (TUBE_R * inversesqrt(core2));
    if (!lit) {
      sum += vec3(TUBE_STANDBY) * core;
      continue;
    }

    // Colour of the nearest LED segment. Linear filtering, sharpened to one footprint, gives a crisp
    // but anti-aliased step between segments; away from the core the glow blends neighbours.
    float u = portalPath(q, onLeg);
    float fpAlong = (onLeg ? fp.y : fp.x) * PX_PER_M;       // footprint along the tube, in segments
    float cell = floor(u);
    float fr = u - cell;
    float fs = clamp((fr - 0.5) / max(fpAlong + d * PX_PER_M, 1e-3), -0.5, 0.5) + 0.5;
    vec3 led = textureLod(uPortalTex, vec2((cell + fs) / PORTAL_PX, pk.z), 0.0).rgb;

    // Dark gap between segments, fading into the mean as segments shrink below a pixel.
    float aa = max(fpAlong, 0.012);
    float gap = smoothstep(TUBE_GAP - aa, TUBE_GAP + aa, min(fr, 1.0 - fr));
    gap = mix(gap, 1.0 - 2.0 * TUBE_GAP, smoothstep(0.08, 0.4, fpAlong));

    float win = 1.0 - d / TUBE_REACH;
    float halo = win * win * (0.03 / (d + 0.03)) * (0.4 + uHaze);
    sum += led * (pk.y * (TUBE_GAIN * core * gap + TUBE_HALO * halo));
  }
  return sum;
}

// Light the frames throw on the surfaces: distance to each frame, colour of its nearest pixels.
vec3 portalLight(vec3 p, vec3 n) {
  // Nearest point of the U in the cross-section: it is the same for every frame.
  float ax = abs(p.x);
  vec2 toLeg = vec2(PORTAL_W - ax, min(p.y, PORTAL_H) - p.y);
  vec2 toBar = vec2(min(ax, PORTAL_W) - ax, PORTAL_H - p.y);
  bool onLeg = dot(toLeg, toLeg) < dot(toBar, toBar);
  vec2 to = onLeg ? toLeg : toBar;
  float d2xy = dot(to, to);
  if (p.x < 0.0) to.x = -to.x;
  float u = portalPath(p.xy, onLeg) / PORTAL_PX;

  vec3 sum = vec3(0.0);
  for (int k = 0; k < NUM_PORTALS; k++) {
    vec4 pk = uPortal[k];
    float dz = pk.x - p.z;
    float az = abs(dz);
    if (pk.y <= 0.0 || az > PORTAL_REACH) continue;
    float d2 = d2xy + dz * dz;
    // A tube is a line of light, not a point: wrap the cosine so surfaces along it still receive.
    float ndl = 0.5 + 0.5 * dot(n, vec3(to, dz)) * inversesqrt(d2 + 1e-4);
    float win = 1.0 - az / PORTAL_REACH;
    vec3 led = textureLod(uPortalBlurTex, vec2(u, pk.z), 0.0).rgb;
    sum += led * (pk.y * ndl * win * win / (d2 + 0.25));
  }
  return sum * PORTAL_LIGHT;
}

// ───────────────────────────────────────── LED wall ─────────────────────────────────────────

// Round LED dots on the far wall. As dots shrink below a few pixels the pattern fades into the plain
// (mip-filtered) picture, so the wall never turns into moiré. fp is the footprint along x and y.
vec3 ledWall(vec3 p, vec2 fp) {
  vec2 cells = vec2(WALL_COLS, WALL_ROWS);
  vec2 g = (p.xy - WALL_MIN) / WALL_SIZE;
  vec2 gc = g * cells;
  vec2 fpc = fp * (cells / WALL_SIZE);                 // footprint in cells
  // soft outer edge of the matrix
  vec2 inside = min(gc, cells - gc) / max(fpc, vec2(0.02)) + 0.5;
  float mask = saturate(min(inside.x, inside.y));
  if (mask <= 0.0) return vec3(0.0);

  float fpMax = max(fpc.x, fpc.y);
  float blend = smoothstep(0.22, 0.6, fpMax);
  vec3 col = vec3(0.0);
  if (blend < 1.0) {
    vec2 cell = clamp(floor(gc), vec2(0.0), cells - 1.0);
    float r = length(gc - cell - 0.5);
    float aa = max(fpMax * 0.75, 0.03);
    float dots = 1.0 - smoothstep(WALL_DOT - aa, WALL_DOT + aa, r);
    dots += 0.22 * exp(-r * r * 9.0);
    col = texelFetch(uWallTex, ivec2(cell), 0).rgb * (dots * (1.0 - blend));
  }
  if (blend > 0.0) {
    vec3 plain;
#if QUALITY > 0
    if (fpc.y > 2.0 * fpc.x) {
      // The floor's reflection cone is much taller than wide: a few taps along the height keep the
      // columns apart while the rows smear into streaks.
      float lod = log2(max(max(fpc.x * 1.5, fpc.y * WALL_TAP_STEP), 1.0));
      float dv = fpc.y * WALL_TAP_STEP / WALL_ROWS;
      plain = vec3(0.0);
      float wsum = 0.0;
      for (int i = 0; i < WALL_TAPS; i++) {
        float o = float(i) - 0.5 * float(WALL_TAPS - 1);
        float v = g.y + o * dv;
        float wgt = exp(-o * o * WALL_TAP_STEP * WALL_TAP_STEP) * step(abs(v - 0.5), 0.5);
        plain += textureLod(uWallTex, vec2(g.x, v), lod).rgb * wgt;
        wsum += exp(-o * o * WALL_TAP_STEP * WALL_TAP_STEP);
      }
      plain /= wsum;
    } else
#endif
    {
      plain = textureLod(uWallTex, g, log2(max(sqrt(fpc.x * fpc.y) * 1.5, 1.0))).rgb;
    }
    col += plain * (WALL_FILL * blend);
  }
  return col * (uWallGain * WALL_GAIN * mask);
}

// Light of the LED wall on the floor, the ceiling and the side walls near the far end.
vec3 wallSpill(vec3 p, int surf) {
  float dz = p.z - ROOM_ZFAR;
  if (uWallGain <= 0.0 || dz > 16.0 || surf >= S_FAR) return vec3(0.0);
  vec2 g = clamp((p.xy - WALL_MIN) / WALL_SIZE, 0.0, 1.0);
  g = mix(g, vec2(0.5), 0.25 + 0.5 * saturate(dz / 12.0));   // farther away, more of the wall contributes
  vec3 c = textureLod(uWallTex, g, 1.5 + log2(1.0 + dz)).rgb;
  float ff = 0.5 * (1.0 - dz * inversesqrt(dz * dz + 20.0));  // form factor of a tall strip
  float win = 1.0 - dz / 16.0;
  return c * (uWallGain * WALL_SPILL * WALL_FILL * ff * win * win);
}

// Haze glowing in front of the LED wall. The glow density falls off exponentially with the distance
// to the wall, which integrates in closed form along the ray.
vec3 wallHaze(Ray ray) {
  if (uWallGain <= 0.0) return vec3(0.0);
  const float H = 3.5;
  float z0 = (ray.ro.z - ROOM_ZFAR) / H;
  float z1 = z0 + ray.rd.z * ray.tMax / H;
  float zmin = min(z0, z1);
  if (zmin > 6.0) return vec3(0.0);
  float dz = abs(z1 - z0);
  float mean = dz > 1e-3 ? (1.0 - exp(-dz)) / dz : 1.0 - 0.5 * dz;
  float integral = ray.tMax * exp(-zmin) * mean;
  vec3 end = ray.ro + ray.rd * ray.tMax;
  vec2 g = clamp((end.xy - WALL_MIN) / WALL_SIZE, 0.0, 1.0);
  vec3 c = textureLod(uWallTex, g, 3.0).rgb;
  return c * (uWallGain * WALL_HAZE * WALL_FILL * WALL_GAIN * uHaze * integral);
}

// ───────────────────────────────────────── lasers ───────────────────────────────────────────

// Brightness of the discrete rays of a sheet, relative to a continuous sheet of the same Gaussian
// width sg, for a view ray that crosses it.
//   xn       offset to the nearest ray, in units of the ray spacing (−0.5 … 0.5)
//   spacing  distance between neighbouring rays at the crossing, metres
//   wr       radius of one ray; sg ≥ wr is that radius widened by the footprint
//   adn      |cos| between the view ray and the sheet normal (clamped away from 0)
//   sinPhi   sine of the angle between the view ray and the laser rays
// While the view ray crosses the sheet it also slides across the rays, which smears them by
// sinPhi / adn. When they smear into one another (sheet seen edge-on, or far away) the sum tends to
// the continuous sheet of the same power: no moiré, no popping.
float rayPattern(float xn, float spacing, float wr, float sg, float adn, float sinPhi) {
  float sp = max(sinPhi, adn);
  float s = sg * sp / (adn * spacing);
  float one = exp(-xn * xn / (s * s));
  return (wr * wr / (sg * sg)) * (adn / sp) * mix(one, SQRT_PI * s, smoothstep(0.3, 0.75, s));
}

// A small hot point at position a (a laser aperture), with a tight halo.
float glint(Ray ray, vec3 a) {
  vec3 w = ray.ro - a;
  float tl = -dot(w, ray.rd);
  if (tl <= 0.0) return 0.0;
  vec3 perp = w + ray.rd * tl;
  float d2 = dot(perp, perp);
  vec2 fp = footprint(ray, tl);
  float r2 = 0.0005 + fp.x * fp.y;
  float ang2 = d2 / max(dot(w, w), 1e-4);
  return 3.0 * exp(-d2 / r2) * (0.0005 / r2) + 0.25 * saturate(1.0 - ang2 * 400.0) / (1.0 + ang2 * 60000.0);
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
    // Point of the segment nearest to the plane: the crossing, or one of the two ends.
    float tc = clamp(-h0 * safeInv(dn), 0.0, ray.tMax);
    vec3 q = w + ray.rd * tc;
    float hc = dot(q, nrm);
    q -= nrm * hc;
    float along = dot(q, uLaserD[i]);
    float side = dot(q, uLaserS[i]);
    float r = sqrt(along * along + side * side);
    if (r < 0.05) continue;
    vec4 prm = uLaserPrm[i];
    vec2 fpv = footprint(ray, tc);
    float fp = sqrt(fpv.x * fpv.y);
    float alpha = atan(side, along);
    float aa = fp / r + 0.003;
    float edge = 1.0 - smoothstep(prm.x - aa, prm.x + aa, abs(alpha));
    if (edge <= 0.0) continue;

    float path;
    if (prm.y > 0.5) {
      float wr = LASER_W0 + r * LASER_DIV;
      vec3 qd = q / r;
      float cosPhi = dot(ray.rd, qd);
      float sin2 = max(1.0 - cosPhi * cosPhi, 1e-4);
      // footprint across the laser ray, as for the beams
      float bh = dot(qd, ray.h);
      float bv = dot(qd, ray.v);
      float sg = sqrt(wr * wr + (fpv.x * fpv.x * bv * bv + fpv.y * fpv.y * bh * bh) / sin2);
      if (abs(hc) > 3.5 * sg) continue;
      float xn = fract((alpha / (2.0 * prm.x) + 0.5) * prm.y - prm.z) - 0.5;
      path = sheetCrossing(h0, dn, ray.tMax, sg)
        * rayPattern(xn, 2.0 * prm.x / prm.y * r, wr, sg, max(abs(dn), 1e-4), sqrt(sin2));
      path = path / (1.0 + path / LASER_RAY_MAX) * (LASER_RAY_GAIN * rayNoise(ray.ro + ray.rd * tc));
    } else {
      float sg = sqrt(LASER_SHEET * LASER_SHEET + fp * fp);
      if (abs(hc) > 3.5 * sg) continue;
      path = sheetCrossing(h0, dn, ray.tMax, sg) * (LASER_SHEET / sg);
      path = path / (1.0 + path / LASER_SHEET_MAX) * (LASER_SHEET_GAIN * sheetNoise(ray.ro + ray.rd * tc));
    }
    sum += uLaserCol[i] * (path * edge / (1.0 + r * 0.05));
  }
  return sum * uHaze;
}

// The apertures of the lit lasers: small hot points.
vec3 laserGlints(Ray ray) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < MAX_LASERS; i++) {
    if (i >= uLaserCount) break;
    sum += uLaserCol[i] * glint(ray, uLaserPos[i]);
  }
  if (uTunnelCol.r + uTunnelCol.g + uTunnelCol.b > 0.0) sum += uTunnelCol * glint(ray, TUNNEL_POS);
  return sum;
}

// Laser tunnel: a conical sheet, apex TUNNEL_POS, axis +Z. Both roots of the ray-cone equation count;
// around each one the cone is treated as a plane with a Gaussian profile, as for the fans.
vec3 tunnel(Ray ray) {
  if (uTunnelCol.r + uTunnelCol.g + uTunnelCol.b <= 0.0) return vec3(0.0);
  vec3 v = ray.ro - TUNNEL_POS;
  vec3 rd = ray.rd;
  float cosT = uTunnelPrm.x;
  float sinT = uTunnelPrm.y;
  float c2 = cosT * cosT;
  float a = rd.z * rd.z - c2;
  float b = v.z * rd.z - c2 * dot(v, rd);
  float c = v.z * v.z - c2 * dot(v, v);
  float disc = b * b - a * c;
  if (disc < 0.0) return vec3(0.0);
  // Numerically stable roots: the pair (q / a, c / q) survives a → 0 (ray parallel to the cone).
  float qq = -(b + (b < 0.0 ? -1.0 : 1.0) * sqrt(disc));
  float total = 0.0;
  for (int j = 0; j < 2; j++) {
    float tr = j == 0 ? qq * safeInv(a) : c * safeInv(qq);
    if (tr <= -1.0 || tr >= ray.tMax + 1.0) continue;
    vec3 q = v + rd * tr;
    if (q.z <= 0.05) continue;                       // the mirror cone behind the apex
    float rho = max(length(q.xy), 1e-4);
    float r = length(q);
    vec3 nrm = vec3(q.xy / rho * cosT, -sinT);
    float adn = max(abs(dot(rd, nrm)), 1e-4);
    vec2 fpv = footprint(ray, clamp(tr, 0.0, ray.tMax));
    float fp = sqrt(fpv.x * fpv.y);
    float path;
    if (uTunnelPrm.z > 0.5) {
      float wr = LASER_W0 + r * LASER_DIV;
      float sg = sqrt(wr * wr + fp * fp);
      float k = adn / sg;
      float cross_ = 0.5 * SQRT_PI / k * (erfApprox((ray.tMax - tr) * k) + erfApprox(tr * k));
      float psi = atan(q.y, q.x);
      float xn = fract((psi - uTunnelPrm.w) * uTunnelPrm.z / (2.0 * PI) + 0.5) - 0.5;
      float cosPhi = dot(rd, q) / r;
      float sinPhi = sqrt(max(1.0 - cosPhi * cosPhi, 0.0));
      path = cross_ * rayPattern(xn, 2.0 * PI * rho / uTunnelPrm.z, wr, sg, adn, sinPhi);
      path = path / (1.0 + path / LASER_RAY_MAX) * (LASER_RAY_GAIN * rayNoise(ray.ro + rd * tr));
    } else {
      float sg = sqrt(LASER_SHEET * LASER_SHEET + fp * fp);
      float k = adn / sg;
      path = 0.5 * SQRT_PI / k * (erfApprox((ray.tMax - tr) * k) + erfApprox(tr * k)) * (LASER_SHEET / sg);
      path = path / (1.0 + path / LASER_SHEET_MAX) * (LASER_SHEET_GAIN * sheetNoise(ray.ro + rd * tr));
    }
    total += path / (1.0 + r * 0.05);
  }
  return uTunnelCol * (total * uHaze);
}

// Lines (or dots) where the fans and the tunnel meet a surface.
vec3 laserMarks(vec3 p, float fp) {
  vec3 sum = vec3(0.0);
  float w2 = 0.00015 + fp * fp;
  float amp = 0.0122 * inversesqrt(w2);
  for (int i = 0; i < MAX_LASERS; i++) {
    if (i >= uLaserCount) break;
    vec3 q = p - uLaserPos[i];
    float h = dot(q, uLaserN[i]);
    float line = h * h / w2;
    if (line > 9.0) continue;
    float along = dot(q, uLaserD[i]);
    float side = dot(q, uLaserS[i]);
    float r = sqrt(along * along + side * side);
    if (r < 0.05) continue;
    vec4 prm = uLaserPrm[i];
    float alpha = atan(side, along);
    float aa = fp / r + 0.003;
    float edge = 1.0 - smoothstep(prm.x - aa, prm.x + aa, abs(alpha));
    float pat = 0.35;
    if (prm.y > 0.5) {
      float xn = fract((alpha / (2.0 * prm.x) + 0.5) * prm.y - prm.z) - 0.5;
      float s = sqrt(w2) * prm.y / (2.0 * prm.x * r);       // dot radius in units of the spacing
      pat = mix(exp(-xn * xn / (s * s)), SQRT_PI * s, smoothstep(0.3, 0.75, s));
    }
    sum += uLaserCol[i] * (exp(-line) * amp * edge * pat / (1.0 + r * 0.05));
  }
  if (uTunnelCol.r + uTunnelCol.g + uTunnelCol.b > 0.0) {
    vec3 q = p - TUNNEL_POS;
    float rho = max(length(q.xy), 1e-4);
    float h = rho * uTunnelPrm.x - q.z * uTunnelPrm.y;      // distance from p to the cone
    float line = h * h / w2;
    if (line < 9.0 && q.z > 0.05) {
      float pat = 0.35;
      if (uTunnelPrm.z > 0.5) {
        float psi = atan(q.y, q.x);
        float xn = fract((psi - uTunnelPrm.w) * uTunnelPrm.z / (2.0 * PI) + 0.5) - 0.5;
        float s = sqrt(w2) * uTunnelPrm.z / (2.0 * PI * rho);
        pat = mix(exp(-xn * xn / (s * s)), SQRT_PI * s, smoothstep(0.3, 0.75, s));
      }
      sum += uTunnelCol * (exp(-line) * amp * pat / (1.0 + length(q) * 0.05));
    }
  }
  return sum * LASER_MARK;
}

// ───────────────────────────────────────── blinders ─────────────────────────────────────────

// Blinders: hot lamps with large halos, and the haze they light (closed-form point-light integral).
vec3 blinders(Ray ray) {
  float sum = 0.0;
  for (int i = 0; i < MAX_BLINDERS; i++) {
    if (i >= uBlinderCount) break;
    vec3 w = ray.ro - uBlinder[i].xyz;
    float dl2 = max(dot(w, w), 1e-4);
    float tl = -dot(w, ray.rd);
    vec3 perp = w + ray.rd * tl;
    float d2 = dot(perp, perp);
    float amount = 0.0;

    if (tl > 0.0) {
      // The lamps face the hall (+Z): full strength in front, nothing from behind.
      float facing = saturate(w.z * inversesqrt(dl2) * 1.5);
      vec2 fp = footprint(ray, tl);
      float ph = dot(perp, ray.h);
      float pv = dot(perp, ray.v);
      float rr = BLINDER_R * BLINDER_R * 0.6;
      float sh = rr + fp.x * fp.x;
      float sv = rr + fp.y * fp.y;
      float disc = exp(-(ph * ph / sh + pv * pv / sv)) * rr * inversesqrt(sh * sv);
      float ang2 = d2 / dl2;
      float win = saturate(1.0 - ang2 / 0.5);
      float halo = win * win * (1.0 / (1.0 + ang2 * 1200.0) + 0.08 / (1.0 + ang2 * 60.0));
      amount += facing * (BLINDER_DISC * disc + BLINDER_HALO * halo);
    }

    // Haze: ∫ dt / (h² + (t − tl)²) over the ray, h = distance from the ray to the lamp.
    float h = sqrt(d2 + 0.02);
    float air = (atanApprox((ray.tMax - tl) / h) + atanApprox(tl / h)) / h;
    vec3 mid = w + ray.rd * clamp(tl, 0.0, ray.tMax);
    float lobe = saturate(0.25 + 0.75 * mid.z * inversesqrt(dot(mid, mid) + 0.01));
    amount += BLINDER_AIR * uHaze * air * lobe;

    sum += amount * uBlinder[i].w;
  }
  return sum * uBlinderCol;
}

// Light the blinders throw down the hall.
vec3 blinderLight(vec3 p, vec3 n) {
  float sum = 0.0;
  for (int i = 0; i < MAX_BLINDERS; i++) {
    if (i >= uBlinderCount) break;
    vec3 l = uBlinder[i].xyz - p;
    float d2 = dot(l, l);
    float inv = inversesqrt(d2 + 0.01);
    float ndl = max(dot(n, l) * inv, 0.0);
    float lobe = saturate(0.3 - 0.7 * l.z * inv);
    sum += uBlinder[i].w * ndl * lobe / (d2 + 4.0);
  }
  return uBlinderCol * (sum * BLINDER_LIGHT);
}

// ───────────────────────────────────────── surfaces ─────────────────────────────────────────

// Dark matte materials: albedo with a slow mottling and faint panel joints, so light reveals a real
// surface instead of a flat colour. fpS is the footprint measured on the surface.
float surfaceAlbedo(vec3 p, int surf, float fpS) {
#if QUALITY > 0
  float mottle = textureLod(uNoiseTex, p * 0.045 + 0.31, 0.0).g;
#else
  float mottle = 0.5;
#endif
  if (surf == S_FLOOR) return 0.028 + 0.022 * mottle;
  float a = surf == S_CEIL ? 0.045 + 0.025 * mottle : 0.062 + 0.034 * mottle;
  // joints between wall and ceiling panels
  float along = surf == S_FAR || surf == S_NEAR ? p.x : p.z;
  float g = abs(fract(along / 1.75 + 0.5) - 0.5) * 1.75;
  const float JW = 0.012;
  float joint = 1.0 - smoothstep(JW, JW + max(fpS, 0.004), g);
  return a * (1.0 - 0.4 * joint * JW / (JW + fpS));
}

// Corners receive less light: a cheap stand-in for ambient occlusion in a box.
float cornerShade(vec3 p, int surf) {
  float dx = ROOM_HW - abs(p.x);
  float dy = min(p.y, ROOM_H - p.y);
  float dz = min(p.z - ROOM_ZFAR, ROOM_ZNEAR - p.z);
  float d;
  if (surf == S_FLOOR || surf == S_CEIL) d = min(dx, dz);
  else if (surf == S_LEFT || surf == S_RIGHT) d = min(dy, dz);
  else d = min(dx, dy);
  return 0.5 + 0.5 * smoothstep(0.0, 1.5, d);
}

// Washes: walls are lit from their base by a row of battens and fall off upward, floor and ceiling
// take an even tint, the far wall glows behind the LED dots.
vec3 washLight(vec3 p, int surf, float fpS) {
  if (surf == S_FLOOR) {
    // the wall washes spill on the floor next to the walls
    return uWash[0] * 0.75
      + uWash[2] * (0.6 * exp(-(p.x + ROOM_HW) * 1.1))
      + uWash[3] * (0.6 * exp(-(ROOM_HW - p.x) * 1.1));
  }
  if (surf == S_CEIL) return uWash[1] * 0.75;
  if (surf == S_FAR) return uWash[4] * (0.5 + 0.5 * exp(-p.y * 0.45));
  if (surf == S_NEAR) return vec3(0.0);
  // one batten between each pair of joints: scallops near the base, merging higher up
  float scallop = 1.0 + 0.5 * cos(p.z * (2.0 * PI / 1.75)) * exp(-p.y * 0.9) / (1.0 + fpS * fpS * 30.0);
  float up = 0.08 + 1.25 * exp(-p.y * 0.75) * scallop;
  return (surf == S_LEFT ? uWash[2] : uWash[3]) * up;
}

// Everything a surface point reflects or emits toward the eye.
//   fp     footprint of the ray at the hit (x across, y in the vertical plane of the ray)
//   cosN   |cos| between the ray and the surface normal
//   full   false: only the cheap terms (low quality reflection)
vec3 shade(vec3 p, vec3 n, int surf, vec2 fp, float cosN, bool full) {
  float fpS = max(fp.x, fp.y) / max(cosN, 0.03);
  float albedo = surfaceAlbedo(p, surf, fpS);
  vec3 E = (AMBIENT + uFlash * FLASH_SURF) * cornerShade(p, surf);
  E += uAmbientHaze * BOUNCE;
  E += washLight(p, surf, fpS) * 6.0;
  if (full) {
    E += portalLight(p, n);
    E += beamPools(p, n);
    E += blinderLight(p, n);
    E += wallSpill(p, surf);
  }
  vec3 col = E * albedo;
  if (surf == S_FAR && uWallGain > 0.0) col += ledWall(p, fp);
  if (full) col += laserMarks(p, fpS);
  return col;
}

// Everything the haze sends toward the eye along a ray segment.
vec3 inscatter(Ray ray, bool full) {
  vec3 L = portals(ray);
  L += blinders(ray);
  L += wallHaze(ray);
  // strobe flash and the faint overall veil: uniform emission along the ray
  L += (uFlash * FLASH_HAZE + uAmbientHaze) * (uHaze * (1.0 - exp(-ray.tMax * 0.06)));
  if (full) {
    L += beams(ray);
    L += lasers(ray);
    L += tunnel(ray);
    L += laserGlints(ray);
  }
  return L;
}

// ───────────────────────────────────────── output ───────────────────────────────────────────

// Filmic curve (ACES fit) applied to the brightest channel: hue and saturation survive, a red beam
// at three times the intensity is a brighter, hotter red instead of white. Only very bright light
// bleeds toward white, the way a sensor clips.
vec3 tonemap(vec3 c) {
  float peak = max(max(c.r, c.g), max(c.b, 1e-6));
  float m = peak * (2.51 * peak + 0.03) / (peak * (2.43 * peak + 0.59) + 0.14);
  float hot = 1.0 - exp(-max(peak - 0.8, 0.0) * 0.12);
  return min(m, 1.0) * mix(c / peak, vec3(1.0), hot);
}

vec3 toSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// Interleaved gradient noise: a cheap, well distributed per-pixel value in [0, 1).
float ign(vec2 px) {
  return fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec2 ndc = gl_FragCoord.xy / uRes * 2.0 - 1.0;
  Ray ray;
  ray.ro = uCamPos;
  ray.rd = normalize(uCamFwd + ndc.x * uCamRight + ndc.y * uCamUp);
  ray.fp0 = vec2(0.0);
  ray.fp1 = vec2(uPixAngle);

  vec3 color = vec3(0.0);
  float weight = 1.0;          // 1 for the view ray, then the floor's reflectance

  // Iteration 0 is the view ray; iteration 1 follows its mirror image in the polished floor. A loop
  // (instead of two calls) keeps a single copy of the lighting code in the compiled shader.
  for (int bounce = 0; bounce < 2; bounce++) {
#if QUALITY > 0
    bool full = true;
#else
    bool full = bounce == 0;   // low quality: the floor mirrors only portals, LED wall and blinders
#endif
    int surf;
    vec3 n;
    ray.tMax = hitRoom(ray.ro, ray.rd, surf, n);
    setAxes(ray);
    vec3 p = ray.ro + ray.rd * ray.tMax;
    vec2 fp = footprint(ray, ray.tMax);

    vec3 L = inscatter(ray, full);
    L += shade(p, n, surf, fp, abs(dot(ray.rd, n)), full);
    color += weight * L;

    if (bounce == 1 || surf != S_FLOOR) break;

    // Fresnel-weighted mirror. The slab is not perfectly flat: a slow wobble of the normal breaks
    // the image up; it fades in the distance, where it would alias.
    float cosI = saturate(-ray.rd.y);
    float fr = 1.0 - cosI;
    float fr2 = fr * fr;
    weight = FLOOR_F0 + (1.0 - FLOOR_F0) * fr2 * fr2 * fr;
    float fpFloor = fp.x / max(cosI, 0.03);
    vec2 wob = textureLod(uNoiseTex, vec3(p.xz * 0.21, 0.37), 0.0).rg - 0.5;
#if QUALITY > 0
    wob += (textureLod(uNoiseTex, vec3(p.xz * 0.83, 0.71), 0.0).gr - 0.5) * 0.5;
#endif
    wob *= FLOOR_WOBBLE / (1.0 + fpFloor * fpFloor * 3.0);
    vec3 rd = reflect(ray.rd, normalize(vec3(wob.x, 1.0, wob.y)));
    rd.y = max(rd.y, 2e-3);
    rd = normalize(rd);
    // A rough mirror smears the image along the plane of incidence much more than across it (by
    // 1 / sin(elevation)): reflections become vertical streaks. The footprint carries that blur.
    ray.ro = p;
    ray.rd = rd;
    ray.fp0 = fp;
    ray.fp1 = uPixAngle + FLOOR_ROUGH * vec2(clamp(rd.y * 1.5, 0.08, 1.0), 1.0);
  }

  color = tonemap(color * uExposure);

  // slight vignette
  vec2 vq = ndc * vec2(min(uRes.x / uRes.y, 1.0), min(uRes.y / uRes.x, 1.0));
  color *= 1.0 - 0.22 * dot(vq, vq);

  color = toSrgb(color);
  // Triangular dither of ±1 code value: the picture is mostly dark gradients and would band.
  float d = ign(gl_FragCoord.xy) + ign(gl_FragCoord.xy + vec2(37.0, 17.0)) - 1.0;
  fragColor = vec4(color + d / 255.0, 1.0);
}
`;

  function build(layout, quality) {
    return { vertex: VERTEX, fragment: header(layout, quality) + BODY };
  }

  // ── Noise volume ─────────────────────────────────────────────────────────────────────────────

  /**
   * Two independent tiling noise fields (R and G channels), each the sum of two octaves of smoothly
   * interpolated lattice noise, stretched to the full 0 … 255 range. Deterministic.
   */
  function buildNoise(size) {
    const n = size | 0;
    const out = new Uint8Array(n * n * n * 2);
    // Local mulberry32, so this file does not depend on core.js being loaded.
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

  LS.shaders = { build, buildNoise, QUALITIES: 3 };

  if (typeof module === 'object' && module.exports) module.exports = LS.shaders;
})(typeof globalThis !== 'undefined' ? globalThis : this);
