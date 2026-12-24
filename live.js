// Joins a shared well. The server owns the clock and sends only what people did and on which tick; this replays it on
// the page's own copy of the engine, and once a second checks its world against the server's hash.
const WELCOME = 1;
const STEPS = 2;
const PEOPLE = 3;
const HASH = 4;
const TICK_MS = 1000 / 60;
const TOO_FAR = 600; // ticks behind, ten seconds: cheaper to ask for the world again than to replay it
export const OTHER_ENGINE = 4001; // the close code for a server whose worlds do not fit this page's engine

export class LiveWell {
  // `engine` must already be started on the same world. `on` may hold: open(slot), people(list), proof(ok, tick), close(code)
  constructor(engine, url, on = {}, tooFar = TOO_FAR) {
    this.engine = engine;
    this.on = on;
    this.tooFar = tooFar;
    this.slot = -1;
    this.people = [];
    this.batches = [];
    this.proofs = new Map();
    this.checked = 0;
    this.drifted = 0;
    this.debt = 0;
    this.stale = false;  // slept too long; ask for the world when next looked at
    this.asked = false;  // and now waiting for it
    this.socket = new WebSocket(url);
    this.socket.binaryType = "arraybuffer";
    this.socket.onmessage = ({ data }) => this.read(new DataView(data), new Uint8Array(data));
    this.socket.onclose = ({ code }) => { this.slot = -1; this.on.close?.(code); };
  }

  get ready() { return this.slot >= 0; }

  read(view, bytes) {
    const kind = bytes[0];
    if (kind === WELCOME) {
      if (bytes.length - 4 !== this.engine.state.length) return this.socket.close(OTHER_ENGINE);
      const fresh = !this.ready;
      this.engine.state.set(bytes.subarray(4)); // the whole world, as it stands
      this.slot = bytes[1];
      this.batches.length = 0;
      this.proofs.clear();
      this.debt = 0;
      this.stale = this.asked = false;
      if (fresh) this.on.open?.(this.slot);
    } else if ((kind === STEPS || kind === HASH) && (!this.ready || this.stale || this.asked)) {
      return; // about to be replaced
    } else if (kind === STEPS) {
      const inputs = [];
      for (let i = 0, at = 8; i < view.getUint16(2, true); i += 1, at += 16) {
        inputs.push({ kind: bytes[at], slot: bytes[at + 1], body: view.getInt16(at + 2, true), x: view.getFloat32(at + 4, true), y: view.getFloat32(at + 8, true), z: view.getFloat32(at + 12, true) });
      }
      this.batches.push({ left: bytes[1], inputs });
      if (this.batches.reduce((n, b) => n + b.left, 0) > this.tooFar) { this.stale = true; this.batches.length = 0; this.proofs.clear(); }
    } else if (kind === HASH) {
      this.proofs.set(view.getUint32(4, true), view.getBigUint64(8, true).toString(16).padStart(16, "0"));
    } else if (kind === PEOPLE) {
      this.people = Array.from({ length: bytes[1] }, (_, i) => {
        const at = 4 + i * 12;
        return { slot: bytes[at], pointing: bytes[at + 1] === 1, x: view.getFloat32(at + 4, true), z: view.getFloat32(at + 8, true) };
      });
      this.on.people?.(this.people);
    }
  }

  // Runs whatever is due after `ms` of real time, staying about 100 ms behind the server so that late packets do not show.
  advance(ms, embers = true) {
    if (this.stale) { this.stale = false; this.asked = true; this.send(new Uint8Array([4])); }
    const waiting = this.batches.reduce((n, b) => n + b.left, 0);
    this.debt += (ms / TICK_MS) * (waiting > 9 ? 1.25 : waiting < 4 ? 0.9 : 1);
    let run = waiting > 60 ? waiting - 6 : Math.min(Math.floor(this.debt), waiting); // far behind, say after a hidden tab: jump
    this.debt = run === waiting || waiting > 60 ? 0 : this.debt - run;
    const ran = run;
    while (run > 0) { run -= 1; this.tick(embers && run < 3); }
    return ran;
  }

  tick(embers) {
    const batch = this.batches[0];
    for (const i of batch.inputs) {
      if (i.kind === 1) this.engine.strike(i.x, i.z, i.y); else this.engine.grab(i.slot, i.body, i.x, i.y, i.z);
    }
    batch.inputs = [];
    this.engine.step(1, embers);
    batch.left -= 1;
    if (batch.left === 0) this.batches.shift();
    const proof = this.proofs.get(this.engine.tick);
    if (proof === undefined) return;
    this.proofs.delete(this.engine.tick);
    const ok = this.engine.hash() === proof;
    this.checked += 1;
    if (!ok) { this.drifted += 1; this.send(new Uint8Array([4])); } // ask for the world again
    this.on.proof?.(ok, this.engine.tick);
  }

  send(bytes) { if (this.socket.readyState === 1) this.socket.send(bytes); }
  say(verb, body, ...floats) {
    const view = new DataView(new ArrayBuffer(4 + floats.length * 4));
    view.setUint8(0, verb);
    if (verb === 3) view.setUint8(1, body); else view.setInt16(2, body, true);
    floats.forEach((f, i) => view.setFloat32(4 + i * 4, f, true));
    this.send(view.buffer);
  }
  strike(x, z, power) { this.say(1, 0, x, z, power); }
  grab(body, x, y, z) { this.say(2, body, x, y, z); }
  release() { this.say(2, -1, 0, 0, 0); }
  point(x, z, on = true) { this.say(3, on ? 1 : 0, x, z); }
  close() { // and not another word from it
    const { socket } = this;
    this.on = {};
    socket.onmessage = socket.onclose = null;
    if (socket.readyState === 0) socket.onopen = () => socket.close(1000); // browsers complain when a door is shut half open
    else socket.close(1000);
  }
}
