// The page's side of the C++ engine: loads engine.wasm and gives its exports ordinary JavaScript shapes.
// Works in browsers, workers and Node, so the parity tests load the very file the site ships.

const text = new TextDecoder();
const bytes = new TextEncoder();

export async function loadEngine(source) {
  const module = source instanceof Response || source instanceof Promise
    ? await instantiateStreaming(source)
    : await WebAssembly.instantiate(source, {});
  return new Engine(module.instance.exports);
}

async function instantiateStreaming(source) {
  const response = await source;
  if (!response.ok) throw new Error(`engine.wasm: HTTP ${response.status}`);
  return WebAssembly.instantiate(await response.arrayBuffer(), {});
}

export class Engine {
  constructor(exports) {
    this.x = exports;
    this.memory = exports.memory;
    const [version, source] = this.#text(exports.about()).split(" ");
    this.version = version;
    this.source = source;
    this.grid = exports.grid_size();
    this.flightTicks = exports.meteor_flight();
  }

  // The same call the server makes for GET <target>. Returns the JSON text, or null for an unknown path.
  packet(target) {
    const n = this.x.packet(this.#write(target));
    return n ? this.#text(n) : null;
  }

  json(path, params) {
    const query = params ? `?${new URLSearchParams(params)}` : "";
    const body = this.packet(path + query);
    if (body === null) throw new Error(`no packet at ${path}`);
    return JSON.parse(body);
  }

  start(params, embers = 0) {
    this.x.world_init(this.#write(`?${typeof params === "string" ? params : new URLSearchParams(params)}`), embers);
    // Memory never grows, so these views stay valid until the next start().
    const { x, memory: { buffer } } = this;
    this.lava = new Float32Array(buffer, x.lava(), this.grid * this.grid * 4);
    this.stats = new Float32Array(buffer, x.stats(), 6);
    this.bodyCount = x.body_count();
    this.bodyStride = x.body_stride();
    this.bodies = new Float32Array(buffer, x.bodies(), (this.bodyCount * this.bodyStride) / 4);
    this.bodyInts = new Int32Array(buffer, x.bodies(), (this.bodyCount * this.bodyStride) / 4);
    this.bondCount = x.bond_count();
    this.bondInts = new Int32Array(buffer, x.bonds(), this.bondCount * 4);
    this.pulseCount = x.pulse_count();
    this.pulses = new Float32Array(buffer, x.pulses(), this.pulseCount * 4);
    this.pulseInts = new Int32Array(buffer, x.pulses(), this.pulseCount * 4);
    this.meteor = new Float32Array(buffer, x.meteor(), 8);
    this.meteorInts = new Int32Array(buffer, x.meteor(), 2);
    this.embers = new Float32Array(buffer, x.embers(), x.ember_count() * 4);
  }

  step(ticks = 1, embers = true) { this.x.world_step(ticks, embers ? 1 : 0); }
  pack() { this.x.world_pack(); }
  strike(x, z, power) { this.x.world_strike(x, z, power); }
  grab(slot, body, x = 0, y = 0, z = 0) { this.x.world_grab(slot, body, x, y, z); }
  heat(x, z) { return this.x.world_heat(x, z); }
  hash() { return this.#text(this.x.world_hash()); }
  get tick() { return this.x.world_tick(); }
  get strikes() { return this.x.strike_count(); }

  // The whole shared world as bytes: what a late joiner receives.
  get state() { return new Uint8Array(this.memory.buffer, this.x.world_state(), this.x.world_state_size()); }

  #write(value) {
    const { written, read } = bytes.encodeInto(value, new Uint8Array(this.memory.buffer, this.x.input(), this.x.input_size()));
    if (read < value.length) throw new RangeError("request is longer than the engine accepts");
    return written;
  }
  #text(n) { return text.decode(new Uint8Array(this.memory.buffer, this.x.output(), n)); }
}
