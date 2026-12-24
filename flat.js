// The well without WebGL2: the same simulation, seen from straight above on a plain canvas.
import { linear } from "./scene.js";

export class Flat {
  constructor(canvas) {
    this.canvas = canvas;
    this.pen = canvas.getContext("2d");
    if (!this.pen) throw new Error("This browser cannot draw on a canvas");
    this.show = { links: true, embers: true };
    this.camera = { yaw: 0, pitch: 1, zoom: 1 };
    this.free = { x: 0, y: 0, w: 1, h: 1 };
    this.quality = 1;
    this.hover = -1;
    this.marks = [];
    this.small = document.createElement("canvas");
    this.small.width = this.small.height = 128;
    this.pixels = new ImageData(128, 128);
  }

  load(engine, world) { this.engine = engine; this.palette = world.palette; this.ink = world.palette.map(linear); }
  resize(w, h) { if (this.canvas.width !== w) this.canvas.width = w; if (this.canvas.height !== h) this.canvas.height = h; }

  // The circle the well fills, in canvas pixels.
  get ring() {
    const { width, height } = this.canvas, { x, y, w, h } = this.free;
    const beside = w * width > h * height * 1.5 ? 0.6 : 0.5; // where there is room, stand clear of the name
    return { cx: (x + w * beside) * width, cy: (y + h / 2) * height, r: (Math.min(w * width, h * height) * 0.42) / this.camera.zoom };
  }
  spot(fx, fy) { const { cx, cy, r } = this.ring; return { x: (fx * this.canvas.width - cx) / r, z: (fy * this.canvas.height - cy) / r }; }
  project([x, , z]) { const { cx, cy, r } = this.ring; return { x: (cx + x * r) / this.canvas.width, y: (cy + z * r) / this.canvas.height, depth: 1 }; }
  drag(fx, fy, at) { const { x, z } = this.spot(fx, fy); return [x, at[1], z]; }

  pick(fx, fy, slack = 0.02) {
    const { x, z } = this.spot(fx, fy), { bodies, bodyStride, bodyCount } = this.engine;
    const lava = x * x + z * z < 0.9 ? { x, z } : null;
    let best = null;
    for (let i = 0; i < bodyCount; i += 1) {
      const at = (i * bodyStride) / 4, miss = Math.hypot(bodies[at] - x, bodies[at + 2] - z) - bodies[at + 7] * 1.2;
      if (miss < slack && miss < (best?.miss ?? Infinity)) best = { body: i, miss, at: [bodies[at], bodies[at + 1], bodies[at + 2]] };
    }
    return best ? { ...best, lava } : lava ? { lava } : null;
  }

  draw() {
    const { pen, engine, canvas, pixels, small } = this, { cx, cy, r } = this.ring;
    for (let i = 0; i < 128 * 128; i += 1) {
      const t = 0.28 + 0.8 * (1 - Math.exp(-engine.lava[i * 4] * 0.9)), hot = Math.min(1, engine.lava[i * 4] * 4);
      const light = (v) => 255 * Math.min(1, v * hot + 0.006) ** 0.4545;
      pixels.data[i * 4] = light(4.6 * t ** 2.2 * 0.6);
      pixels.data[i * 4 + 1] = light(1.75 * t ** 4 * 0.6);
      pixels.data[i * 4 + 2] = light(0.6 * t ** 7 * 0.6);
      pixels.data[i * 4 + 3] = 255;
    }
    small.getContext("2d").putImageData(pixels, 0, 0);
    pen.fillStyle = "#0a1219";
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.save();
    pen.beginPath();
    pen.arc(cx, cy, r * 0.95, 0, Math.PI * 2);
    pen.lineWidth = r * 0.1;
    pen.strokeStyle = "#2e4353";
    pen.stroke();
    pen.clip();
    pen.imageSmoothingQuality = "high";
    pen.drawImage(small, cx - r, cy - r, r * 2, r * 2);
    pen.restore();
    const { bodies, bodyInts, bodyStride, bodyCount, bondInts, bondCount } = engine, step = bodyStride / 4;
    const x = (i) => cx + bodies[i * step] * r, y = (i) => cy + bodies[i * step + 2] * r;
    if (this.show.links) {
      pen.strokeStyle = "rgb(230 238 243 / .4)";
      pen.lineWidth = Math.max(1, r * 0.004);
      pen.beginPath();
      for (let i = 0; i < bondCount; i += 1) { pen.moveTo(x(bondInts[i * 4]), y(bondInts[i * 4])); pen.lineTo(x(bondInts[i * 4 + 1]), y(bondInts[i * 4 + 1])); }
      pen.stroke();
    }
    for (let i = 0; i < bodyCount; i += 1) {
      const size = bodies[i * step + 7] * r * (i === this.hover ? 1.5 : 1.1);
      pen.fillStyle = this.palette[bodyInts[i * step + 13]];
      pen.strokeStyle = "#0a1219";
      pen.beginPath();
      pen.moveTo(x(i), y(i) - size); pen.lineTo(x(i) + size, y(i)); pen.lineTo(x(i), y(i) + size); pen.lineTo(x(i) - size, y(i));
      pen.closePath();
      pen.fill();
      pen.stroke();
    }
    for (const m of this.marks) {
      pen.strokeStyle = "#e6eef3";
      pen.lineWidth = Math.max(1.5, r * 0.006);
      pen.beginPath();
      pen.arc(cx + m.x * r, cy + m.z * r, m.radius * r, 0, Math.PI * 2);
      pen.stroke();
    }
  }

  picture(w, h) {
    const { free } = this;
    this.free = { x: 0, y: 0, w: 1, h: 1 };
    this.resize(w, h);
    this.draw();
    this.free = free;
    return new Promise((done) => this.canvas.toBlob(done, "image/png"));
  }
}
