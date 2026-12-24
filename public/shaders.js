// Every shader in the scene. `COMMON` is pasted into the ones that light things by the lava.
const HEAD = `#version 300 es
precision highp float;
precision highp int;
`;

const COMMON = `
uniform sampler2D uLava, uNoise, uSky;
uniform mat4 uCamera;
uniform vec3 uEye;
uniform float uTime;
// The colour of hot things: cherry, orange, straw, white.
vec3 glow(float t) { t = max(t, 0.); return vec3(4.6 * pow(t, 2.2), 1.75 * pow(t, 4.), .6 * pow(t, 7.)); }
vec4 well(vec2 p, float lod) { return textureLod(uLava, p * .5 + .5, lod); }
vec3 sky(vec3 d) { return textureLod(uSky, vec2(atan(d.z, d.x) * .1591549 + .5, asin(clamp(d.y, -1., 1.)) * .3183099 + .5), 0.).rgb; }
// What a ray leaving \`o\` along \`d\` sees: molten rock, the stone around it, or sky.
vec3 look(vec3 o, vec3 d, float lod) {
  if (d.y > -.02) return sky(d);
  vec2 q = o.xz - d.xz * (o.y / d.y);
  float r = length(q);
  vec3 stone = vec3(.02, .022, .03) + sky(d) * .4;
  return mix(glow(well(q, lod).r * .92), stone, smoothstep(.9, 1.02, r));
}
`;

const FULL = `${HEAD}
out vec2 uv;
void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); uv = p; gl_Position = vec4(p * 2. - 1., 1., 1.); }`;

const HASH = `
vec3 hash(ivec3 c) {
  uvec3 v = uvec3(c) * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return vec3(v) / 4294967295.;
}`;

// Baked once: r distance to the nearest crack, g a random height per plate, b soft noise, a fine noise. All of it tiles.
const NOISE = [FULL, `${HEAD}${HASH}
in vec2 uv; out vec4 color;
float soft(vec2 p, int n, int seed) {
  p *= float(n); ivec2 c = ivec2(floor(p)); vec2 f = fract(p); f = f * f * (3. - 2. * f);
  #define V(a, b) hash(ivec3((c + ivec2(a, b)) % n, seed)).x
  return mix(mix(V(0, 0), V(1, 0), f.x), mix(V(0, 1), V(1, 1), f.x), f.y);
}
float fbm(vec2 p, int n, int seed) { float s = 0., a = .5; for (int i = 0; i < 5; i++) { s += a * soft(p, n, seed + i); n *= 2; a *= .5; } return s; }
void main() {
  const int n = 7;
  vec2 p = (uv + (vec2(fbm(uv, 6, 40), fbm(uv, 6, 50)) - .5) * .09) * float(n);
  ivec2 c = ivec2(floor(p));
  float a = 9., b = 9., id = 0.;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    ivec2 k = c + ivec2(x, y);
    vec3 h = hash(ivec3((k + n * 4) % n, 7));
    float d = length(vec2(k) + .15 + .7 * h.xy - p);
    if (d < a) { b = a; a = d; id = h.z; } else if (d < b) b = d;
  }
  color = vec4(b - a, id, fbm(uv, 4, 11), fbm(uv, 24, 23));
}`];

// Baked once per world: the nebula, wrapped around the whole sky.
const NEBULA = [FULL, `${HEAD}${HASH}
in vec2 uv; out vec4 color;
uniform vec4 uBlob[40]; uniform vec4 uTint[40]; uniform int uBlobs; uniform vec3 uShade;
float soft(vec3 p) {
  ivec3 c = ivec3(floor(p)) + 512; vec3 f = fract(p); f = f * f * (3. - 2. * f);
  #define N(a, b, d) hash(c + ivec3(a, b, d)).x
  return mix(mix(mix(N(0,0,0), N(1,0,0), f.x), mix(N(0,1,0), N(1,1,0), f.x), f.y), mix(mix(N(0,0,1), N(1,0,1), f.x), mix(N(0,1,1), N(1,1,1), f.x), f.y), f.z);
}
float fbm(vec3 p) { float s = 0., a = .5; for (int i = 0; i < 6; i++) { s += a * soft(p); p = p * 2.03 + 7.1; a *= .5; } return s; }
void main() {
  float az = (uv.x - .5) * 6.2831853, el = (uv.y - .5) * 3.14159265;
  vec3 d = vec3(cos(az) * cos(el), sin(el), sin(az) * cos(el));
  vec3 bend = d * 2.2 + 1.6 * vec3(fbm(d * 2.), fbm(d * 2. + 9.), fbm(d * 2. + 17.));
  float cloud = fbm(bend), dust = fbm(bend * 2.3 + 31.);
  vec3 c = mix(vec3(.0016, .0030, .0075), vec3(.0050, .0105, .0230), exp(-pow(d.y + .2, 2.) * 7.)) + uShade * .003;
  float wisps = pow(smoothstep(.30, .80, cloud), 2.2);
  for (int i = 0; i < uBlobs; i++) {
    float reach = 1. - dot(d, uBlob[i].xyz);
    c += uTint[i].rgb * uTint[i].a * exp(-reach / (uBlob[i].w * uBlob[i].w)) * wisps * .30;
  }
  color = vec4(c * mix(1., .22, smoothstep(.46, .70, dust)), 1.);
}`];

const SKY = [FULL, `${HEAD}
uniform sampler2D uSky, uNoise; uniform mat3 uBasis; uniform vec4 uLens; uniform float uTime; // uLens: half-widths, then where the middle sits
uniform vec4 uCurtain[12]; uniform vec3 uCurtainTint[12]; uniform int uCurtains;
in vec2 uv; out vec4 color;
void main() {
  vec2 n = uv * 2. - 1.;
  vec3 d = normalize(uBasis * vec3((n - uLens.zw) * uLens.xy, 1.));
  float az = atan(d.z, d.x), el = asin(d.y);
  vec3 c = textureLod(uSky, vec2(az * .1591549 + .5, el * .3183099 + .5), 0.).rgb;
  for (int i = 0; i < uCurtains; i++) {
    vec4 k = uCurtain[i]; // elevation, height, strength, drift
    float t = uTime * k.w * .16 + float(i) * 2.4;
    float foot = k.x + .075 * sin(az * 2. + t) + .035 * sin(az * 5. - t * 1.7) + .012 * sin(az * 13. + t * 2.3);
    float up = el - foot;
    float rays = textureLod(uNoise, vec2(az * 1.9098593 + t * .03, float(i) * .37 + t * .01), 0.).b * .9 + textureLod(uNoise, vec2(az * 5.0929582 - t * .02, float(i) * .53), 0.).b * .55;
    float body = smoothstep(-.02, .016, up) * exp(-max(up, 0.) / (k.y * (.5 + rays))) * rays * rays * rays;
    float gaps = smoothstep(.35, .65, textureLod(uNoise, vec2(az * .1591549 * 2. - t * .02, float(i) * .21), 0.).b);
    c += mix(uCurtainTint[i], uCurtainTint[i].brg, smoothstep(.0, k.y * 2.2, up) * .5) * k.z * body * gaps * .30;
  }
  color = vec4(c, 1.);
}`];

const LAVA = [`${HEAD}${COMMON}
layout(location = 0) in vec2 p;
out vec2 at;
void main() { at = p; gl_Position = uCamera * vec4(p.x, well(p, 0.).a * .11, p.y, 1.); }`, `${HEAD}${COMMON}
in vec2 at; out vec4 color;
uniform int uPlain;
// Steel shows how hot it is by the colour it turns: straw, bronze, violet, blue.
vec3 temper(float t) {
  vec3 c = mix(vec3(.016, .028, .045), vec3(.10, .22, .40), smoothstep(.0, .22, t));
  c = mix(c, vec3(.16, .09, .30), smoothstep(.22, .42, t));
  c = mix(c, vec3(.45, .16, .12), smoothstep(.42, .66, t));
  return mix(c, vec3(.86, .66, .30), smoothstep(.66, 1.05, t));
}
// What the C++ holds: one flat square per cell, a needle every eighth cell along the flow.
vec3 plain(vec2 p) {
  vec2 cell = (p * .5 + .5) * 128., wide = fwidth(cell);
  vec4 s = texelFetch(uLava, ivec2(cell), 0);
  vec2 f = abs(fract(cell) - .5);
  float lines = smoothstep(.5 - max(wide.x, .06), .5, f.x) + smoothstep(.5 - max(wide.y, .06), .5, f.y);
  vec3 c = temper(s.r) * (1. - .45 * min(lines, 1.) * smoothstep(.9, .3, max(wide.x, wide.y)));
  vec2 home = (floor(cell / 8.) + .5) * 8., run = texelFetch(uLava, ivec2(home), 0).yz * 26.;
  float len = max(length(run), .3); run *= min(len, 3.6) / len;
  vec2 off = cell - home; float along = clamp(dot(off, run) / max(dot(run, run), 1e-4), -.9, 1.);
  float thick = .5 * (1. - .75 * max(along, 0.)) + .16;
  return mix(c, vec3(.75, .88, .95), smoothstep(thick + .25, thick, length(off - run * along)) * .85);
}
// Plates of crust carried along by the flow. Two copies half a cycle apart hide each other's reset.
vec4 plates(vec2 p, vec2 flow, float size) {
  float t = uTime * .11, a = fract(t), b = fract(t + .5);
  vec4 u = texture(uNoise, p * size - flow * a * size + floor(t) * .37);
  vec4 v = texture(uNoise, p * size - flow * b * size + floor(t + .5) * .37 + .5);
  return mix(u, v, abs(a * 2. - 1.));
}
void main() {
  float r = length(at);
  if (r > 1.) discard;
  if (uPlain == 1) { color = vec4(plain(at), 1.); return; }
  vec4 s = well(at, 0.);
  vec2 flow = clamp(s.yz * 9., -1.4, 1.4);
  vec4 big = plates(at, flow, .43), small = plates(at + 3.1, flow, 1.27);
  float e = .0045;
  vec4 sx = plates(at + 3.1 + vec2(e, 0.), flow, 1.27), sy = plates(at + 3.1 + vec2(0., e), flow, 1.27);
  float heat = s.r * smoothstep(1.01, .80, r);
  float melt = smoothstep(.10, 1.0, heat);
  // How far this point is from open lava: big plates first, finer cracks where it is hotter.
  float crack = min(big.r * 1.1, mix(.5, small.r * 1.5 + .05, smoothstep(.12, .5, heat))) + (small.a - .5) * .16;
  float open = melt * .60 + .035 * smoothstep(.05, .2, heat);
  float crust = smoothstep(open, open + .07, crack) * smoothstep(1.55, .95, heat);
  float d = 1. / 128.;
  vec2 wave = vec2(well(at + vec2(d, 0.), 0.).a - well(at - vec2(d, 0.), 0.).a, well(at + vec2(0., d), 0.).a - well(at - vec2(0., d), 0.).a) * 4.5;
  vec2 grain = (vec2(sx.a + sx.r * .5, sy.a + sy.r * .5) - small.a - small.r * .5) / e * .055 * crust;
  vec3 n = normalize(vec3(-wave.x - grain.x, 1., -wave.y - grain.y));
  vec3 v = normalize(uEye - vec3(at.x, 0., at.y));
  float edge = pow(1. - max(dot(n, v), 0.), 4.);
  // Open lava: hottest at the vents and deep in the cracks, skinning over in streaks along the flow.
  float skin = smoothstep(.35, .75, big.b * .55 + small.a * .6) * smoothstep(1.35, .5, heat);
  float inside = .28 + .80 * (1. - exp(-heat * .9)) - skin * .16 + .10 * (small.b - .5);
  vec3 molten = glow(inside) * smoothstep(.02, .22, heat);
  vec3 rock = mix(vec3(.006, .006, .008), vec3(.026, .021, .021), small.a * (.4 + .6 * big.g));
  rock *= .5 + 1.6 * max(dot(n, normalize(vec3(-.5, .7, -.5))), 0.);
  rock += glow(.16 + heat * .34) * smoothstep(open + .30, open, crack) * melt * .8;   // heat soaking up beside a crack
  vec3 shine = sky(reflect(-v, n));
  color = vec4(mix(molten + shine * edge, rock + shine * (.10 + edge * 1.2), crust), 1.);
}`];

const STONE = [`${HEAD}${COMMON}
layout(location = 0) in vec4 p; // position, and how close to the lip
out vec3 at; out float lip;
void main() { at = p.xyz; lip = p.w; gl_Position = uCamera * vec4(at, 1.); }`, `${HEAD}${COMMON}
in vec3 at; in float lip; out vec4 color;
void main() {
  vec3 n = normalize(cross(dFdx(at), dFdy(at)));
  vec3 v = normalize(uEye - at);
  if (dot(n, v) < 0.) n = -n;
  float a = atan(at.z, at.x);
  vec4 g = texture(uNoise, vec2(a * .4774648, at.y * .55 + length(at.xz) * .35));
  n = normalize(n + (vec3(g.b, g.a, g.g) - .5) * .45);
  vec2 to = normalize(at.xz) * .82;
  float heat = well(to, 3.).r;                                       // the lava nearest this bit of stone
  vec3 l = normalize(vec3(to.x, -.02, to.y) * .75 - at);
  float near = 1. / (1. + 9. * pow(max(length(at.xz) - .9, 0.), 2.) + 3. * max(-at.y, 0.));
  vec3 warm = glow(heat * .8 + .12) * vec3(.13, .16, .2);
  vec3 c = mix(vec3(.018, .021, .028), vec3(.085, .088, .10), g.a) * (.10 + .55 * max(dot(n, normalize(vec3(-.45, .75, -.5))), 0.));
  c += warm * near * (max(dot(n, l), 0.) * 1.4 + .12) * (.5 + g.a);
  c += sky(reflect(-v, n)) * (.25 + 1.6 * pow(1. - max(dot(n, v), 0.), 5.));
  c += glow(heat * .85) * smoothstep(.055, .0, g.r) * smoothstep(.25, 1., lip) * .8; // veins near the lip
  c *= smoothstep(-.95, -.25, at.y) * .9 + .1;
  color = vec4(c, 1.);
}`];

// Crystals are instanced straight from the engine's memory. All four shapes are in one mesh; each instance keeps its own.
const CRYSTAL = [`${HEAD}${COMMON}
layout(location = 0) in vec4 p; layout(location = 1) in vec3 normal;
layout(location = 2) in vec4 body; layout(location = 3) in vec4 motion; layout(location = 4) in float phase; layout(location = 5) in ivec2 kind;
uniform vec3 uColor[7]; uniform float uHover;
out vec3 at, local; flat out vec3 n; flat out vec3 tint; flat out float lit; flat out mat3 turn;
void main() {
  if (int(p.w) != kind.x) { gl_Position = vec4(2., 2., 2., 1.); return; }
  float a = phase + uTime * (.12 + .1 * fract(phase * 3.7)), c = cos(a), s = sin(a);
  float lean = clamp(motion.x * 9., -.6, .6), roll = clamp(motion.z * 9., -.6, .6);
  turn = mat3(1., -lean, 0., lean, 1., roll, 0., -roll, 1.) * mat3(c, 0., -s, 0., 1., 0., s, 0., c);
  float chosen = float(gl_InstanceID == int(uHover));
  local = p.xyz; n = normal;
  at = body.xyz + turn * p.xyz * motion.w * (1. + .12 * chosen);
  tint = uColor[kind.y]; lit = body.w + chosen * .9;
  gl_Position = uCamera * vec4(at, 1.);
}`, `${HEAD}${COMMON}
in vec3 at, local; flat in vec3 n; flat in vec3 tint; flat in float lit; flat in mat3 turn; out vec4 color;
void main() {
  vec3 v = normalize(at - uEye), m = normalize(turn * n);
  float edge = pow(1. - max(dot(m, -v), 0.), 4.);
  // Follow the light into the gem, off the facets at its back, and out again. The back is always an octahedron: from
  // outside nobody can tell, and its eight faces can be tried in a loop.
  vec3 d = refract(normalize(v * turn), normalize(n), .62), from = local, k = vec3(1.05, .64, 1.05);
  float path = 0.;
  for (int bounce = 0; bounce < 2; bounce++) {
    float t = 9.; vec3 wall = vec3(0., 1., 0.);
    for (int i = 0; i < 8; i++) {
      vec3 f = k * vec3((i & 1) * 2 - 1, (i & 2) - 1, (i & 4) / 2 - 1);
      float close = dot(f, d);
      if (close > .001) { float hit = max((1. - dot(f, from)) / close, 0.); if (hit < t) { t = hit; wall = f; } }
    }
    from += d * t; path += t;
    vec3 out_ = refract(d, -normalize(wall), 1.5);
    if (dot(out_, out_) > 0. || bounce == 1) { d = dot(out_, out_) > 0. ? out_ : d; break; }
    d = reflect(d, -normalize(wall));
  }
  vec3 glass = exp(-path * (1.02 - min(tint * 1.15, 1.)) * 1.5);
  vec3 c = (look(at, normalize(turn * d), 1.) * 1.25 + .012) * glass;
  c += look(at, reflect(v, m), 2.) * (.05 + .85 * edge);
  c += tint * (.045 + .10 * edge) + tint * lit * (.16 + .34 * smoothstep(1.6, .2, length(from)) + .25 * edge);   // its own light, from the middle
  c += glow(well(at.xz, 4.).r * .66) * max(.25 - m.y, 0.) * .10 / (1. + at.y * at.y * 2.) * (tint + .3);
  c += vec3(1.1, 1., .85) * pow(max(dot(reflect(v, m), normalize(vec3(.32, .55, -.75))), 0.), 90.) * 1.6;
  color = vec4(c, 1.);
}`];

const LINK = [`${HEAD}${COMMON}
layout(location = 0) in vec2 q; layout(location = 1) in vec3 a; layout(location = 2) in vec3 b; layout(location = 3) in vec4 tint;
out float side, along; out vec4 shade;
void main() {
  side = q.y; along = q.x; shade = tint;
  vec3 p = mix(a, b, q.x);
  p.y -= .05 * q.x * (1. - q.x) * 4. * length(a - b);  // a little slack
  vec3 across = normalize(cross(b - a, uEye - p));
  p += across * q.y * .0017 * (1. + .25 * length(uEye - p)) * (shade.a < 0. ? 2.2 : 1.);
  gl_Position = uCamera * vec4(p, 1.);
}`, `${HEAD}
in float side, along; in vec4 shade; out vec4 color;
void main() {
  float body = shade.a < 0. ? along * along * along : .35 + .65 * abs(along * 2. - 1.); // below zero: a comet's tail
  color = vec4(shade.rgb * abs(shade.a) * (1. - side * side) * body, 1.);
}`];

// Soft round lights: embers, pulses, lamps, meteors, stars.
const SPARK = [`${HEAD}${COMMON}
layout(location = 0) in vec4 p; layout(location = 1) in vec4 tint;
uniform float uPixel; uniform int uKind; // 0 ember, 1 light, 2 star
out vec4 shade;
void main() {
  vec3 at = uKind == 2 ? uEye + p.xyz * 40. : p.xyz;
  gl_Position = uCamera * vec4(at, 1.);
  float px = uPixel / max(gl_Position.w, .05);
  if (uKind == 0) {
    float life = clamp(p.w, 0., 1.);
    shade = vec4(glow(.30 + life * .52) * smoothstep(0., .25, life) * 1.3, 1.);
    gl_PointSize = life <= 0. ? 0. : clamp(px * .0046 * (.5 + .5 * life), 1.1, 9.);
    if (life <= 0.) gl_Position = vec4(2., 2., 2., 1.);
  } else if (uKind == 1) {
    shade = tint; gl_PointSize = clamp(px * p.w, 2., 420.);
  } else {
    float blink = .75 + .25 * sin(uTime * (1. + 2. * fract(p.w * 91.7)) + p.w * 40.);
    shade = vec4(tint.rgb * blink, 1.); gl_PointSize = tint.a;
  }
}`, `${HEAD}
in vec4 shade; out vec4 color;
void main() { vec2 q = gl_PointCoord * 2. - 1.; float d = dot(q, q); if (d > 1.) discard; float k = 1. - d; color = vec4(shade.rgb * k * k * (.35 + 1.8 * exp(-d * 9.)), 1.); }`];

const LINE = [`${HEAD}${COMMON}
layout(location = 0) in vec3 p;
uniform float uFar; // above zero, p is a direction in the sky
void main() { gl_Position = uCamera * vec4(uFar > 0. ? uEye + p * uFar : p, 1.); }`, `${HEAD}
uniform vec3 uInk; out vec4 color; void main() { color = vec4(uInk, 1.); }`];

// Flat pictures hung in the sky or laid on the lava: an eclipse, a ringed planet, small planets, and rings that mark a spot.
const CARD = [`${HEAD}${COMMON}
uniform vec3 uAt, uRight, uUp; out vec2 q;
void main() { q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2. - 1.; gl_Position = uCamera * vec4(uAt + uRight * q.x + uUp * q.y, 1.); }`, `${HEAD}${COMMON}
in vec2 q; out vec4 color;
uniform int uKind; uniform vec4 uA; uniform vec3 uInk; uniform vec4 uRay[36]; uniform int uRays; uniform vec3 uRayTint[36]; uniform vec3 uLight;
void main() {
  float r = length(q), a = atan(q.y, q.x);
  if (r > 1.) discard;
  float fade = smoothstep(1., .55, r);
  if (uKind == 0) {                       // eclipse: a dark disc, its corona, and the last bead of light
    float disc = .27;
    vec3 c = vec3(0.);
    for (int i = 0; i < uRays; i++) {
      float d = abs(mod(a - uRay[i].x - uTime * .01 + 3.14159265, 6.2831853) - 3.14159265);
      c += uRayTint[i] * exp(-d * d / (uRay[i].z * uRay[i].z * 7.)) * exp(-max(r - disc, 0.) / (.05 + uRay[i].y * .34)) * .22;
    }
    c += vec3(1., .82, .6) * exp(-max(r - disc, 0.) * 19.) * .85;
    vec2 bead = disc * vec2(cos(uA.x), sin(uA.x));
    c += vec3(1., .93, .8) * 5. * exp(-dot(q - bead, q - bead) * 420.);
    color = vec4(c * smoothstep(disc - .006, disc + .006, r) * fade, smoothstep(disc + .006, disc - .006, r));
  } else if (uKind == 1) {                // a planet with rings; uA = tilt, size
    float size = uA.y, tilt = uA.x;
    vec2 s = q / size; float d = dot(s, s);
    vec3 n = vec3(s, sqrt(max(1. - d, 0.)));
    float day = max(dot(n, uLight), 0.);
    vec3 body = uInk * (.9 + .3 * sin(n.y * 14. + sin(n.x * 5.) * .6)) * (day * .55 + .012);
    float ball = smoothstep(1.02, .98, d);
    float ring = length(vec2(q.x, q.y / tilt));
    vec3 c = body * ball; float cover = ball;
    for (int i = 0; i < uRays; i++) {
      float w = uRay[i].y, band = smoothstep(w, w * .6, abs(ring - uRay[i].x));
      band *= .55 + .45 * texture(uNoise, vec2(ring * 5., .3)).b * 1.4;
      bool front = q.y < 0.;
      float shadow = smoothstep(.9, 1.1, length((vec2(q.x, q.y) + uLight.xy * .28) / size));
      float seen = band * (front ? 1. : 1. - ball);
      c = mix(c, uRayTint[i] * .3 * (.25 + .75 * shadow), seen); cover = max(cover, seen);
    }
    color = vec4(c * fade, cover * fade);
  } else if (uKind == 2) {                // a small planet, lit by the well below it
    vec3 n = vec3(q, sqrt(max(1. - r * r, 0.)));
    float warm = max(dot(n, uLight), 0.);
    vec3 c = uInk * (.05 + .3 * pow(1. - n.z, 2.)) + (uInk + .25) * glow(.72) * warm * .22;
    color = vec4(c, smoothstep(1., .94, r));
  } else {                                // a ring on the lava; uA = radius, thickness, strength, fill
    float line = smoothstep(uA.y, 0., abs(r - uA.x)) + uA.w * smoothstep(uA.x, uA.x * .2, r);
    color = vec4(uInk * line * uA.z, 0.);
  }
}`];

const DOWN = [FULL, `${HEAD}
uniform sampler2D uFrom; uniform vec2 uStep; uniform float uKnee; in vec2 uv; out vec4 color;
vec3 tap(vec2 o) { vec3 c = texture(uFrom, uv + o * uStep).rgb; return min(c, vec3(24.)); }
void main() {
  vec3 c = tap(vec2(0.)) * .125 + (tap(vec2(-2., -2.)) + tap(vec2(2., -2.)) + tap(vec2(-2., 2.)) + tap(vec2(2., 2.))) * .03125
    + (tap(vec2(0., -2.)) + tap(vec2(0., 2.)) + tap(vec2(-2., 0.)) + tap(vec2(2., 0.))) * .0625
    + (tap(vec2(-1., -1.)) + tap(vec2(1., -1.)) + tap(vec2(-1., 1.)) + tap(vec2(1., 1.))) * .125;
  float m = max(c.r, max(c.g, c.b));
  color = vec4(uKnee > 0. ? c * max(m - uKnee, 0.) / max(m, 1e-4) : c, 1.);
}`];

const UP = [FULL, `${HEAD}
uniform sampler2D uFrom; uniform vec2 uStep; in vec2 uv; out vec4 color;
vec3 tap(float x, float y) { return texture(uFrom, uv + vec2(x, y) * uStep).rgb; }
void main() { color = vec4((tap(0., 0.) * 4. + (tap(-1., 0.) + tap(1., 0.) + tap(0., -1.) + tap(0., 1.)) * 2. + tap(-1., -1.) + tap(1., -1.) + tap(-1., 1.) + tap(1., 1.)) / 16., 1.); }`];

const FINISH = [FULL, `${HEAD}
uniform sampler2D uFrom, uBloom, uNoise; uniform float uTime, uHaze; uniform vec4 uLens; in vec2 uv; out vec4 color;
vec3 film(vec3 x) { x *= .78; return clamp((x * (2.51 * x + .03)) / (x * (2.43 * x + .59) + .14), 0., 1.); }
void main() {
  // Hot air above the lava bends what is behind it.
  float hot = min(dot(texture(uBloom, uv - vec2(0., .05)).rgb, vec3(.5, .3, .2)), 1.);
  vec2 wobble = texture(uNoise, uv * vec2(2.6, 1.7) - vec2(0., uTime * .22)).ba - .5;
  vec2 at = uv + wobble * .0055 * hot * uHaze;
  vec3 c = texture(uFrom, at).rgb + texture(uBloom, at).rgb * .5;
  vec2 q = uv - .5 - uLens.zw * .5;
  c *= 1. - smoothstep(.25, 1.05, length(q)) * .55;
  c = pow(film(c), vec3(1. / 2.2));
  color = vec4(c + (texture(uNoise, uv * 7. + fract(uTime)).a - .5) / 160., 1.);
}`];

export default { NOISE, NEBULA, SKY, LAVA, STONE, CRYSTAL, LINK, SPARK, LINE, CARD, DOWN, UP, FINISH };
