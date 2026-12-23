// Draws the well with WebGL2. It is told what to show and shows it; the controls live in app.js.
import shaders from "./shaders.js";

const TAU = Math.PI * 2;
const UNITS = { uLava: 0, uNoise: 1, uSky: 2, uFrom: 3, uBloom: 4 };
const LEVELS = 6;
const SAG = 0.05 * 4;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const unit = (a) => scale(a, 1 / (Math.hypot(...a) || 1));
const mix = (a, b, t) => a + (b - a) * t;
const toward = (azimuth, elevation) => [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), -Math.cos(azimuth) * Math.cos(elevation)];

export const linear = (hex) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);
const tint = (hue, light = 1, wash = 0.12) => [0, 8, 4].map((n) => {
  const k = (n + hue / 30) % 12;
  return light * mix(Math.max(0, Math.min(1, 0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1)))) ** 2.2, 1, wash);
});

// Mulberry32. Only for scenery that no two machines need to agree on.
export const dice = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export class Scene {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" });
    if (!this.gl) throw new Error("This browser has no WebGL2");
    this.show = { links: true, embers: true, planets: true, eclipse: true, meteors: true, aurora: true, rings: true, beacons: true, stars: true, haze: true, plain: false };
    this.camera = { yaw: 0, pitch: 0.42, zoom: 1, seen: { yaw: 0, pitch: 0.42, zoom: 1.25 } };
    this.free = { x: 0, y: 0, w: 1, h: 1 };   // the part of the canvas no panel covers, as fractions
    this.shift = [0, 0, 1, 1];
    const info = this.gl.getExtension("WEBGL_debug_renderer_info");
    // No graphics card, as in many virtual machines: the processor does the drawing, so ask much less of it.
    this.soft = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(String(this.gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : this.gl.RENDERER)));
    this.quality = this.soft ? 0.4 : 1;       // pixels drawn per screen pixel, along each side
    this.hover = -1;
    this.marks = [];                          // rings on the lava: { x, z, radius, ink, strength, fill }
    this.time = 0;
    this.lost = false;
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener("webglcontextrestored", () => { // nothing made before is of any use now
      const { size } = this;
      this.build();
      if (size) this.resize(size.w, size.h);
      if (this.world) this.load(this.engine, this.world);
      this.lost = false;
    });
    this.build();
  }

  build() {
    const { gl } = this;
    this.hdr = Boolean(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
    this.format = this.hdr ? gl.RGBA16F : gl.SRGB8_ALPHA8;
    this.samples = this.soft ? 0 : Math.min(4, gl.getInternalformatParameter(gl.RENDERBUFFER, this.format, gl.SAMPLES)?.[0] ?? 0);
    // Start every compile before asking about any, so the driver can work on them side by side.
    const made = Object.entries(shaders).map(([name, sources]) => {
      const handle = gl.createProgram();
      const parts = sources.map((source, i) => {
        const shader = gl.createShader(i === 0 ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(handle, shader);
        return shader;
      });
      gl.linkProgram(handle);
      return { name, handle, parts };
    });
    this.programs = Object.fromEntries(made.map(({ name, handle, parts }) => {
      if (!gl.getProgramParameter(handle, gl.LINK_STATUS) && !gl.isContextLost()) {
        throw new Error(`${name}: ${parts.map((s) => gl.getShaderInfoLog(s)).join("\n")}${gl.getProgramInfoLog(handle)}`);
      }
      return [name, { handle, slots: this.slots(handle) }];
    }));
    this.nothing = gl.createVertexArray();
    this.lava = this.texture(gl.RGBA16F, 128, 128, { mips: this.hdr, type: gl.FLOAT });
    this.size = this.rock = this.stars = this.lines = this.paths = null;
    this.bake();
    this.meshes();
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  slots(handle) {
    const { gl } = this;
    const slots = {};
    gl.useProgram(handle);
    for (let i = 0; i < gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS); i += 1) {
      const { name, type, size } = gl.getActiveUniform(handle, i);
      const key = name.replace("[0]", "");
      const at = gl.getUniformLocation(handle, name);
      if (type === gl.SAMPLER_2D) gl.uniform1i(at, UNITS[key]);
      else if (type === gl.INT) slots[key] = (v) => gl.uniform1i(at, v);
      else if (type === gl.FLOAT) slots[key] = size > 1 ? (v) => gl.uniform1fv(at, v) : (v) => gl.uniform1f(at, v);
      else if (type === gl.FLOAT_VEC2) slots[key] = (v) => gl.uniform2fv(at, v);
      else if (type === gl.FLOAT_VEC3) slots[key] = (v) => gl.uniform3fv(at, v);
      else if (type === gl.FLOAT_VEC4) slots[key] = (v) => gl.uniform4fv(at, v);
      else if (type === gl.FLOAT_MAT3) slots[key] = (v) => gl.uniformMatrix3fv(at, false, v);
      else if (type === gl.FLOAT_MAT4) slots[key] = (v) => gl.uniformMatrix4fv(at, false, v);
    }
    return slots;
  }

  use(name, values = {}) {
    const { handle, slots } = this.programs[name];
    this.gl.useProgram(handle);
    if (this.view) for (const key in this.view) slots[key]?.(this.view[key]);
    for (const key in values) slots[key]?.(values[key]);
  }

  texture(format, w, h, { mips = false, repeat = false, type } = {}) {
    const { gl } = this;
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, mips ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1, format, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, repeat === true ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    return { tex, w, h, mips, type };
  }

  target(format, w, h, options) {
    const { gl } = this;
    const made = this.texture(format, w, h, options);
    made.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, made.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, made.tex, 0);
    return made;
  }

  bind(unit, { tex }) {
    this.gl.activeTexture(this.gl.TEXTURE0 + unit);
    this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
  }

  // Runs a full-screen shader into `to`, or onto the page.
  fill(name, to, values) {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to?.fbo ?? null);
    gl.viewport(0, 0, to?.w ?? this.canvas.width, to?.h ?? this.canvas.height);
    gl.bindVertexArray(this.nothing);
    this.use(name, values);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  bake() {
    const { gl } = this;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    const fine = this.soft ? 256 : 1024;
    this.noise = this.target(gl.RGBA8, fine, fine, { mips: true, repeat: true });
    this.fill("NOISE", this.noise);
    gl.bindTexture(gl.TEXTURE_2D, this.noise.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    const wide = gl.getExtension("EXT_texture_filter_anisotropic");
    if (wide) gl.texParameteri(gl.TEXTURE_2D, wide.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(wide.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    this.sky = this.target(this.format, fine, fine / 2, { repeat: "across" });
  }

  // A vertex array from interleaved floats. `layout` lists the size of each attribute in order.
  mesh(data, layout, { usage = this.gl.STATIC_DRAW, each = 0, onto } = {}) {
    const { gl } = this;
    const vao = onto?.vao ?? gl.createVertexArray();
    const buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    const width = layout.reduce((a, b) => a + b, 0);
    let at = 0;
    let slot = onto?.slots ?? 0;
    for (const size of layout) {
      gl.enableVertexAttribArray(slot);
      gl.vertexAttribPointer(slot, size, gl.FLOAT, false, width * 4, at * 4);
      gl.vertexAttribDivisor(slot, each);
      at += size;
      slot += 1;
    }
    return { vao, buffer, slots: slot, count: data.length / width };
  }

  meshes() {
    const { gl } = this;
    // The surface of the well, as rings, finer toward the rim.
    const rings = 56, around = 128, disc = [];
    const point = (i, j) => { const r = (i / rings) ** 0.8, a = (j / around) * TAU; disc.push(r * Math.cos(a), r * Math.sin(a)); };
    for (let i = 0; i < rings; i += 1) for (let j = 0; j < around; j += 1) {
      point(i, j); point(i + 1, j); point(i + 1, j + 1);
      if (i > 0) { point(i, j); point(i + 1, j + 1); point(i, j + 1); }
    }
    this.surface = this.mesh(new Float32Array(disc), [2]);

    // Four crystals in one mesh. Each vertex says which it belongs to.
    const cut = [];
    const face = (kind, ...p) => {
      const n = unit(cross(sub(p[1], p[0]), sub(p[2], p[0])));
      const out = dot(n, p[0]) < 0 ? scale(n, -1) : n;
      for (let i = 1; i + 1 < p.length; i += 1) for (const v of [p[0], p[i], p[i + 1]]) cut.push(...v, kind, ...out);
    };
    const ring = (n, r, y, turn = 0) => Array.from({ length: n }, (_, i) => [r * Math.cos((i / n) * TAU + turn), y, r * Math.sin((i / n) * TAU + turn)]);
    const spindle = (kind, n, r, top, bottom, high, low) => {
      const up = ring(n, r, high), down = ring(n, r * 0.92, low);
      for (let i = 0; i < n; i += 1) {
        const k = (i + 1) % n;
        face(kind, [0, top, 0], up[i], up[k]);
        face(kind, [0, bottom, 0], down[i], down[k]);
        if (high !== low) face(kind, up[i], up[k], down[k], down[i]);
      }
    };
    spindle(0, 4, 0.92, 1.5, -1.5, 0, 0);          // octahedron
    spindle(1, 6, 0.66, 1.75, -1.35, 0.95, -0.75); // quartz point
    spindle(2, 5, 1.05, 0.9, -1.45, 0.28, 0.1);    // cut gem
    spindle(3, 3, 0.74, 1.95, -1.55, 0.25, 0.25);  // shard
    this.crystal = this.mesh(new Float32Array(cut), [4, 3]);
    this.bodies = gl.createBuffer();

    const strip = [];
    for (let i = 0; i <= 14; i += 1) strip.push(i / 14, -1, i / 14, 1);
    this.ribbon = this.mesh(new Float32Array(strip), [2]);
    this.strands = this.mesh(new Float32Array(10), [3, 3, 4], { usage: gl.DYNAMIC_DRAW, each: 1, onto: this.ribbon });
    this.lights = this.mesh(new Float32Array(8), [4, 4], { usage: gl.DYNAMIC_DRAW });
    this.embers = this.mesh(new Float32Array(4), [4], { usage: gl.DYNAMIC_DRAW });
  }

  // The stone the well sits in: a bowl broken out of something bigger, and the pieces that came with it.
  stone(random) {
    const rows = [[0.92, -0.07, 1], [0.965, 0.02, 1], [1.02, 0.085, 0.95], [1.1, 0.1, 0.7], [1.2, 0.05, 0.4], [1.27, -0.06, 0.2], [1.24, -0.2, 0], [1.12, -0.36, 0], [0.96, -0.52, 0], [0.74, -0.72, 0], [0.5, -0.95, 0], [0.27, -1.18, 0], [0.09, -1.4, 0], [0, -1.5, 0]];
    const around = 84;
    const waves = [2, 3, 5, 9].map((n) => [n, random() * TAU, 0.09 / Math.sqrt(n)]);
    const grid = rows.map(([r, y, lip], i) => Array.from({ length: around }, (_, j) => {
      const loose = Math.min(1, i / 4);
      const a = ((j + (random() - 0.5) * 0.7 * loose) / around) * TAU;
      const bulge = waves.reduce((s, [n, p, k]) => s + Math.sin(a * n + p) * k, 0) * loose;
      const far = r * (1 + bulge + (random() - 0.5) * 0.09 * loose);
      return [far * Math.cos(a), y + (random() - 0.5) * (0.03 + 0.09 * loose) * (i > 0 ? 1 : 0) + bulge * 0.25, far * Math.sin(a), lip];
    }));
    const out = [];
    for (let i = 0; i + 1 < rows.length; i += 1) for (let j = 0; j < around; j += 1) {
      const k = (j + 1) % around;
      out.push(...grid[i][j], ...grid[i + 1][j], ...grid[i + 1][k], ...grid[i][j], ...grid[i + 1][k], ...grid[i][k]);
    }
    for (let n = 0; n < 46; n += 1) {
      const a = random() * TAU, far = 1.45 + random() ** 1.6 * 1.7, size = 0.015 + random() ** 3 * 0.085;
      const middle = [far * Math.cos(a), -0.5 + random() * 0.75 - (far - 1.4) * 0.2, far * Math.sin(a)];
      const top = [0, 1.1, 0], bottom = [0, -1.2, 0], belt = Array.from({ length: 5 }, (_, i) => [Math.cos((i / 5) * TAU) * (0.7 + random() * 0.6), (random() - 0.5) * 0.8, Math.sin((i / 5) * TAU) * (0.7 + random() * 0.6)]);
      for (let i = 0; i < 5; i += 1) for (const tri of [[top, belt[i], belt[(i + 1) % 5]], [bottom, belt[i], belt[(i + 1) % 5]]]) for (const v of tri) out.push(...add(middle, v, size), 0);
    }
    return new Float32Array(out);
  }

  // Everything that depends on the seed but does not move with the simulation.
  load(engine, world) {
    const { gl } = this;
    this.engine = engine;
    this.world = world;
    const random = dice(parseInt(world.id, 16));
    this.colors = new Float32Array(world.palette.flatMap(linear));
    for (const old of [this.rock, this.stars, this.lines, this.paths]) if (old) { gl.deleteVertexArray(old.vao); gl.deleteBuffer(old.buffer); }
    this.rock = this.mesh(this.stone(random), [4]);

    const blobs = [], tints = [];
    for (const layer of world.sky.layers) for (const b of layer.blobs) {
      const d = toward(mix(-1.5, 1.5, b.x) + layer.id * 0.5, mix(-0.75, 0.55, b.y));
      blobs.push(...d, 0.24 + b.r * 1.5);
      tints.push(...linear(layer.color), layer.alpha * (0.5 + b.e) * 1.5);
    }
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    this.fill("NEBULA", this.sky, { uBlob: blobs.slice(0, 160), uTint: tints.slice(0, 160), uBlobs: Math.min(40, blobs.length / 4), uShade: linear(world.palette[0]) });

    const stars = [];
    for (let i = 0; i < 2200; i += 1) {
      const y = random() * 2 - 1, a = random() * TAU, r = Math.sqrt(1 - y * y), bright = 0.10 + random() ** 14 * 3.2, warm = random();
      stars.push(r * Math.cos(a), y, r * Math.sin(a), random(), bright * mix(0.75, 1.2, warm), bright * 0.95, bright * mix(1.35, 0.7, warm), 1.1 + bright * 1.1);
    }
    const spots = world.constellation.points.map((p) => toward(mix(0.72, 1.55, p.x), mix(-0.22, 0.20, p.y)));
    world.constellation.points.forEach((p, i) => stars.push(...spots[i], random(), 0.8 + p.mag, 0.9 + p.mag, 1.2 + p.mag, 2.4 + p.mag * 2.2));
    this.stars = this.mesh(new Float32Array(stars), [4, 4]);
    this.lines = this.mesh(new Float32Array(world.constellation.edges.flatMap(([a, b]) => {
      const gap = sub(spots[b], spots[a]), k = Math.min(0.3, 0.02 / Math.hypot(...gap)); // stop short of the stars
      return [...add(spots[a], gap, k), ...add(spots[b], gap, -k)];
    })), [3]);

    this.planets = world.orbit.planets.map((p) => {
      const far = 1.55 + p.orbit * 1.75, lean = 0.10 + p.inclination * 6;
      const node = random() * TAU;
      const place = (t) => { const x = Math.cos(t) * far, z = Math.sin(t) * far; return [x, 0.12 + Math.sin(t + node) * far * Math.sin(lean), z]; };
      return { ...p, ink: linear(p.color), size: p.radius * 1.55, pace: TAU / (p.period * 6), start: random() * TAU, place };
    });
    this.paths = this.mesh(new Float32Array(this.planets.flatMap((p) => Array.from({ length: 96 }, (_, i) => [...p.place((i / 96) * TAU), ...p.place(((i + 0.62) / 96) * TAU)]).flat())), [3]);

    this.curtains = world.aurora.curtains.slice(0, 12);
    const corona = world.eclipse.corona.slice(0, 36);
    this.eclipse = {
      at: toward(0.33 + (world.eclipse.phase - 0.5) * 0.16, -0.20 + world.eclipse.umbra * 0.2),
      rays: corona.flatMap((c) => [c.angle * TAU, c.length, c.width * 2.2, 0]), tints: corona.flatMap((c) => tint(c.hue, 0.9, 0.35)), count: corona.length, bead: world.eclipse.phase * TAU,
    };
    this.ringed = {
      at: toward(-0.44 + (world.rings.spin - 0.5) * 0.10, -0.33),
      rays: world.rings.rings.flatMap((r) => [0.42 + r.radius * 0.95, 0.018 + r.width * 2.1, 0, 0]), tints: world.rings.rings.flatMap((r) => tint(r.hue, 1, 0.35)), count: world.rings.rings.length,
      lean: 0.22 + (world.rings.rings[0]?.tilt ?? 0.5) * 0.22, ink: linear(world.palette[5]),
    };
    this.lamps = world.beacons.beacons.map((b) => {
      const a = b.x * TAU, far = 1.12;
      return { at: [Math.cos(a) * far, 0.2 + b.y * 0.16, Math.sin(a) * far], ink: tint(b.hue, 1, 0.1), mag: b.mag, beat: b.y * TAU };
    });

    gl.bindVertexArray(this.crystal.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bodies);
    gl.bufferData(gl.ARRAY_BUFFER, engine.bodies.byteLength, gl.DYNAMIC_DRAW);
    const stride = engine.bodyStride;
    [[2, 4, 0], [3, 4, 16], [4, 1, 44]].forEach(([slot, size, at]) => {
      gl.enableVertexAttribArray(slot);
      gl.vertexAttribPointer(slot, size, gl.FLOAT, false, stride, at);
      gl.vertexAttribDivisor(slot, 1);
    });
    gl.enableVertexAttribArray(5);
    gl.vertexAttribIPointer(5, 2, gl.INT, stride, 48);
    gl.vertexAttribDivisor(5, 1);
    this.strandData = new Float32Array((engine.bondCount + 24) * 10);
    this.lightData = new Float32Array((engine.pulseCount + 40) * 8);
  }

  resize(w, h) {
    const { gl, canvas } = this;
    if (this.size?.w === w && this.size?.h === h) return;
    canvas.width = w;
    canvas.height = h;
    if (this.size) {
      for (const t of [this.size.image, ...this.size.bloom]) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); }
      gl.deleteRenderbuffer(this.size.color); gl.deleteRenderbuffer(this.size.depth); gl.deleteFramebuffer(this.size.fbo);
    }
    const store = (format) => {
      const buffer = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, format, w, h);
      return buffer;
    };
    const color = store(this.format), depth = store(gl.DEPTH_COMPONENT24), fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    this.size = { w, h, color, depth, fbo, image: this.target(this.format, w, h), bloom: Array.from({ length: LEVELS }, (_, i) => this.target(this.format, Math.max(2, w >> (i + 1)), Math.max(2, h >> (i + 1)))) };
  }

  // Where the eye is and what it sees. Eases toward what was asked for.
  aim(ms) {
    const { camera, canvas, shift } = this;
    const ease = 1 - Math.exp(-ms / 110), slow = 1 - Math.exp(-ms / 170);
    for (const key of ["yaw", "pitch", "zoom"]) camera.seen[key] = mix(camera.seen[key], camera[key], ease);
    const { free } = this;
    [(free.x + free.w / 2) * 2 - 1, 1 - (free.y + free.h / 2) * 2, free.w, free.h].forEach((v, i) => { shift[i] = mix(shift[i], v, this.settled ? slow : 1); });
    this.settled = true;
    const aspect = canvas.width / canvas.height;
    const tall = Math.min(1, aspect / 1.3);
    const half = Math.tan(mix(0.46, 0.335, tall));
    const { yaw, pitch, zoom } = camera.seen;
    // Far enough for the whole rim to fit in the free part, whatever its shape.
    const far = (Math.max(1.55 / (aspect * shift[2]), 1.38 / shift[3]) / half) * zoom;
    const middle = [0, 0.33, 0];
    const back = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
    const eye = add(middle, back, far);
    const forward = scale(back, -1), right = unit(cross(forward, [0, 1, 0])), up = cross(right, forward);
    const near = 0.05, end = 90;
    const lens = [half * aspect, half, shift[0], shift[1] - 0.07 * shift[3]];
    const m = new Float32Array(16);
    for (let c = 0; c < 3; c += 1) {
      m[c * 4] = right[c] / lens[0] + lens[2] * forward[c];
      m[c * 4 + 1] = up[c] / lens[1] + lens[3] * forward[c];
      m[c * 4 + 2] = ((end + near) / (end - near)) * forward[c];
      m[c * 4 + 3] = forward[c];
    }
    const e = [dot(right, eye), dot(up, eye), dot(forward, eye)];
    m[12] = -e[0] / lens[0] - lens[2] * e[2];
    m[13] = -e[1] / lens[1] - lens[3] * e[2];
    m[14] = -((end + near) / (end - near)) * e[2] - (2 * end * near) / (end - near);
    m[15] = -e[2];
    this.eye = { at: eye, right, up, forward, lens, far };
    this.view = { uCamera: m, uEye: eye, uTime: this.time, uLens: lens };
  }

  // The ray under a point of the page, given as fractions of the canvas.
  ray(fx, fy) {
    const { at, right, up, forward, lens } = this.eye;
    const x = (fx * 2 - 1 - lens[2]) * lens[0], y = (1 - fy * 2 - lens[3]) * lens[1];
    return { from: at, along: unit([0, 1, 2].map((i) => right[i] * x + up[i] * y + forward[i])) };
  }

  // Where a point of the world lands on the page, as fractions of the canvas.
  project(p) {
    const m = this.view.uCamera;
    const [x, y, , w] = [0, 1, 2, 3].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
    return { x: (x / w + 1) / 2, y: (1 - y / w) / 2, depth: w };
  }

  // What is under a point of the page: a crystal, the lava, or neither.
  pick(fx, fy, slack = 0.012) {
    const { from, along } = this.ray(fx, fy);
    const { bodies, bodyCount, bodyStride } = this.engine;
    const down = along[1] < -0.001 ? -from[1] / along[1] : Infinity;
    const x = from[0] + along[0] * down, z = from[2] + along[2] * down;
    const lava = Number.isFinite(down) && x * x + z * z < 0.9 ? { x, z } : null;
    let best = null;
    for (let i = 0; i < bodyCount; i += 1) {
      const at = (i * bodyStride) / 4, p = [bodies[at], bodies[at + 1], bodies[at + 2]];
      const to = sub(p, from), t = dot(to, along);
      const miss = Math.hypot(...sub(to, scale(along, t))) - bodies[at + 7] * 1.25;
      if (miss < slack * t * 0.5 && t < (best?.t ?? Infinity) && (!lava || t < down)) best = { body: i, t, at: p };
    }
    return best ? { ...best, lava } : lava ? { lava } : null;
  }

  // Follows the pointer in the plane through `at` that faces the eye.
  drag(fx, fy, at) {
    const { from, along } = this.ray(fx, fy), { forward } = this.eye;
    return add(from, along, dot(sub(at, from), forward) / dot(along, forward));
  }

  light(data, n, at, size, ink, power = 1) {
    data.set([at[0], at[1], at[2], size, ink[0] * power, ink[1] * power, ink[2] * power, 0], n * 8);
    return n + 1;
  }

  draw(ms, { moving = true } = {}) {
    const { gl, engine, show, world } = this;
    if (this.lost || !world) return;
    if (moving) this.time += Math.min(ms, 100) / 1000;
    this.aim(ms);
    const { size, eye, time } = this;

    this.bind(0, this.lava);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 128, 128, gl.RGBA, gl.FLOAT, engine.lava);
    if (this.lava.mips) gl.generateMipmap(gl.TEXTURE_2D);
    this.bind(1, this.noise);
    this.bind(2, this.sky);

    gl.bindFramebuffer(gl.FRAMEBUFFER, size.fbo);
    gl.viewport(0, 0, size.w, size.h);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    const mesh = (name, m, mode, values, first = 0, count = m.count) => { gl.bindVertexArray(m.vao); this.use(name, values); gl.drawArrays(mode, first, count); };
    gl.bindVertexArray(this.crystal.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bodies);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, engine.bodies);
    this.use("CRYSTAL", { uColor: this.colors, uHover: this.hover });
    gl.drawArraysInstanced(gl.TRIANGLES, 0, this.crystal.count, engine.bodyCount);
    mesh("LAVA", this.surface, gl.TRIANGLES, { uPlain: show.plain ? 1 : 0 });
    mesh("STONE", this.rock, gl.TRIANGLES);

    // Sky, only where nothing solid covers it.
    const drift = [], inks = [];
    if (show.aurora) for (const c of this.curtains) {
      drift.push(-0.27 + c.y * 0.12, 0.05 + c.height * 0.55, c.alpha * (0.35 + world.aurora.glow * 0.55), (c.drift - 0.5) * 2);
      inks.push(...tint(c.hue, 1, 0.05));
    }
    gl.depthMask(false);
    gl.bindVertexArray(this.nothing);
    this.use("SKY", { uBasis: [...eye.right, ...eye.up, ...eye.forward], uCurtain: drift.length ? drift : [0, 0, 0, 0], uCurtainTint: inks.length ? inks : [0, 0, 0], uCurtains: drift.length / 4 });
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    const pixel = size.h / eye.lens[1] / 2;
    if (show.stars) {
      mesh("SPARK", this.stars, gl.POINTS, { uKind: 2, uPixel: size.h / 900 });
      mesh("LINE", this.lines, gl.LINES, { uFar: 40, uInk: [0.018, 0.026, 0.040] });
    }

    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const hang = (at, wide, values) => {
      const right = unit(cross(at, [0, 1, 0])), up = cross(right, at);
      gl.bindVertexArray(this.nothing);
      this.use("CARD", { uAt: add(eye.at, at, 40), uRight: scale(right, 40 * wide), uUp: scale(up, 40 * wide), ...values });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return { right, up };
    };
    if (show.eclipse) hang(this.eclipse.at, 0.15, { uKind: 0, uA: [this.eclipse.bead, 0, 0, 0], uRay: this.eclipse.rays, uRayTint: this.eclipse.tints, uRays: this.eclipse.count });
    if (show.rings) {
      const at = this.ringed.at, right = unit(cross(at, [0, 1, 0])), up = cross(right, at), sun = unit(add(this.eclipse.at, at, -0.55));
      hang(at, 0.105, { uKind: 1, uA: [this.ringed.lean, 0.36, 0, 0], uInk: this.ringed.ink, uRay: this.ringed.rays, uRayTint: this.ringed.tints, uRays: this.ringed.count, uLight: [dot(sun, right), dot(sun, up), -dot(sun, at)] });
    }

    let n = 0;
    const lights = this.lightData, strands = this.strandData;
    if (show.planets) {
      gl.blendFunc(gl.ONE, gl.ONE);
      mesh("LINE", this.paths, gl.LINES, { uFar: 0, uInk: [0.012, 0.017, 0.024] });
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindVertexArray(this.nothing);
      for (const p of this.planets) {
        const at = p.place(p.start + time * p.pace), glow = unit(scale(at, -1));
        this.use("CARD", { uAt: at, uRight: scale(eye.right, p.size), uUp: scale(eye.up, p.size), uKind: 2, uInk: p.ink, uLight: [dot(glow, eye.right), dot(glow, eye.up), -dot(glow, eye.forward)] });
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        p.moons.forEach((m, i) => {
          if (n >= 24) return;
          const t = (time * TAU) / (m.period * 4) + i * 2.4;
          n = this.light(lights, n, add(add(at, [Math.cos(t), Math.sin(t) * 0.3, Math.sin(t)], p.size + m.orbit * 1.4), eye.forward, 0), 0.012, linear(m.color), 0.5);
        });
      }
    }
    gl.blendFunc(gl.ONE, gl.ONE);

    // Links, and the pulses that run along them.
    const { bodies, bodyStride, bondInts, bondCount, pulses, pulseInts, pulseCount, meteor, meteorInts, flightTicks } = engine;
    const place = (i) => { const at = (i * bodyStride) / 4; return [bodies[at], bodies[at + 1], bodies[at + 2]]; };
    const colorOf = (i) => { const c = engine.bodyInts[(i * bodyStride) / 4 + 13] * 3; return this.colors.subarray(c, c + 3); };
    let s = 0;
    const strand = (a, b, ink, power) => { strands.set([...a, ...b, ink[0], ink[1], ink[2], power], s * 10); s += 1; };
    if (show.links) {
      for (let i = 0; i < bondCount; i += 1) {
        const a = bondInts[i * 4], b = bondInts[i * 4 + 1], ca = colorOf(a), cb = colorOf(b);
        const lit = bodies[(a * bodyStride) / 4 + 3] + bodies[(b * bodyStride) / 4 + 3];
        const chosen = this.hover === a || this.hover === b ? 0.9 : 0;
        strand(place(a), place(b), [0, 1, 2].map((k) => (ca[k] + cb[k]) / 2 + 0.06), 0.10 + lit * 0.16 + chosen);
      }
      for (let i = 0; i < pulseCount; i += 1) {
        const bond = pulseInts[i * 4], forward = pulseInts[i * 4 + 1] !== 0;
        const from = place(bondInts[bond * 4 + (forward ? 0 : 1)]), to = place(bondInts[bond * 4 + (forward ? 1 : 0)]);
        const t = pulses[i * 4 + 2], ink = colorOf(bondInts[bond * 4 + (forward ? 1 : 0)]);
        const at = [0, 1, 2].map((k) => mix(from[k], to[k], t));
        at[1] -= SAG * t * (1 - t) * Math.hypot(...sub(to, from));
        n = this.light(lights, n, at, 0.034, [ink[0] + 0.35, ink[1] + 0.35, ink[2] + 0.35], 1.1);
      }
    }
    if (meteorInts[1] > 0) {
      const t = 1 - meteorInts[1] / flightTicks, start = [meteor[2], meteor[4 - 1], meteor[4]], end = [meteor[5], 0, meteor[6]];
      const at = [0, 1, 2].map((k) => mix(start[k], end[k], t)), tail = [0, 1, 2].map((k) => mix(start[k], end[k], Math.max(0, t - 0.22)));
      strand(tail, at, [2.6, 1.5, 0.7], -2.2);
      n = this.light(lights, n, at, 0.11, [2.8, 1.5, 0.65], 1.6);
    }
    if (show.meteors) world.meteors.meteors.forEach((m, i) => {
      const t = ((time * (0.05 + m.speed * 0.03) + i / 16) % 1) * 14; // each shows for a fourteenth of its round
      if (t > 1 || s >= bondCount + 20) return;
      const from = toward(mix(-1.1, 1.1, m.x), mix(-0.12, 0.35, m.y)), slope = -0.35 - m.angle * 0.7, side = m.x > 0.5 ? -1 : 1;
      const run = (k) => add(eye.at, unit(add(from, [Math.cos(slope) * side, Math.sin(slope) * 0.6, 0], k)), 36);
      strand(run(Math.max(0, t - 0.35) * 0.5), run(t * 0.5), tint(m.hue, 1, 0.6), -1.3 * Math.sin(t * Math.PI));
    });
    if (show.beacons) for (const lamp of this.lamps) {
      const beat = 0.45 + 0.55 * Math.max(0, Math.sin(time * (0.8 + world.beacons.pulse) + lamp.beat)) ** 3;
      n = this.light(lights, n, lamp.at, 0.07 + lamp.mag * 0.04, lamp.ink, beat * 1.5);
      strand(add(lamp.at, [0, 0.22 + lamp.mag * 0.25, 0]), lamp.at, lamp.ink, -0.9 * beat);
    }

    gl.bindVertexArray(this.nothing);
    for (const m of this.marks) {
      this.use("CARD", { uAt: [m.x, 0.035, m.z], uRight: [m.radius * 1.3, 0, 0], uUp: [0, 0, m.radius * 1.3], uKind: 3, uInk: m.ink, uA: [0.72, m.line ?? 0.06, m.strength, m.fill ?? 0] });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    if (s > 0) {
      gl.bindVertexArray(this.ribbon.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.strands.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, strands, gl.DYNAMIC_DRAW, 0, s * 10);
      this.use("LINK");
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, this.ribbon.count, s);
    }
    if (n > 0) {
      gl.bindVertexArray(this.lights.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lights.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, lights, gl.DYNAMIC_DRAW, 0, n * 8);
      this.use("SPARK", { uKind: 1, uPixel: pixel });
      gl.drawArrays(gl.POINTS, 0, n);
    }
    if (show.embers && engine.embers.length > 0) {
      gl.bindVertexArray(this.embers.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.embers.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, engine.embers, gl.DYNAMIC_DRAW);
      this.use("SPARK", { uKind: 0, uPixel: pixel });
      gl.drawArrays(gl.POINTS, 0, engine.embers.length / 4);
    }
    this.finish();
  }

  // Spreads the light of bright things, then turns light into colours a screen can show.
  finish() {
    const { gl, size } = this;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, size.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, size.image.fbo);
    gl.blitFramebuffer(0, 0, size.w, size.h, 0, 0, size.w, size.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    let from = size.image;
    for (const to of size.bloom) {
      this.bind(3, from);
      this.fill("DOWN", to, { uStep: [1 / from.w, 1 / from.h], uKnee: from === size.image ? (this.hdr ? 0.9 : 0.6) : 0 });
      from = to;
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE);
    gl.blendColor(0, 0, 0, 0.72);
    for (let i = LEVELS - 2; i >= 0; i -= 1) {
      this.bind(3, size.bloom[i + 1]);
      this.fill("UP", size.bloom[i], { uStep: [1 / size.bloom[i + 1].w, 1 / size.bloom[i + 1].h] });
    }
    gl.disable(gl.BLEND);
    this.bind(3, size.image);
    this.bind(4, size.bloom[0]);
    this.fill("FINISH", null, { uHaze: this.show.haze ? 1 : 0 });
  }
  // One frame at any size, without the panels' offset.
  picture(w, h) {
    const { free, marks, hover } = this;
    Object.assign(this, { free: { x: 0, y: 0, w: 1, h: 1 }, marks: [], hover: -1, settled: false });
    this.resize(w, h);
    this.draw(0, { moving: false });
    const made = new Promise((done) => this.canvas.toBlob(done, "image/png")); // must be asked for before the page repaints
    Object.assign(this, { free, marks, hover, settled: false });
    return made;
  }
}
