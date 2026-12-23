// The shared well: the WebSocket on the wire, and worlds that stay identical on every machine watching.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { loadEngine } from "../public/engine.js";
import { LiveWell } from "../public/live.js";
import { get, open, parse, root, serve, sleep } from "./lib.mjs";

const wasm = readFileSync(process.env.ASTER_WASM || `${root}public/engine.wasm`);
const hello = (extra = "", path = "/api/well") => `GET ${path} HTTP/1.1\r\nHost: test\r\nConnection: keep-alive, Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`;

function frame(op, body = Buffer.alloc(0), { fin = true, mask = true, rsv = 0 } = {}) {
  const data = Buffer.from(body);
  const size = data.length < 126 ? [data.length] : data.length < 65536 ? [126, data.length >> 8, data.length & 255] : [127, 0, 0, 0, 0, ...[24, 16, 8, 0].map((s) => (data.length >> s) & 255)];
  size[0] |= mask ? 128 : 0;
  const key = mask ? randomBytes(4) : Buffer.alloc(0);
  if (mask) for (let i = 0; i < data.length; i += 1) data[i] ^= key[i % 4];
  return Buffer.concat([Buffer.from([(fin ? 128 : 0) | (rsv << 4) | op, ...size]), key, data]);
}
function frames(bytes) {
  const out = [];
  for (let at = 0; at + 2 <= bytes.length;) {
    let size = bytes[at + 1];
    let head = 2;
    if (size === 126) { size = bytes.readUInt16BE(at + 2); head = 4; } else if (size === 127) { size = Number(bytes.readBigUInt64BE(at + 2)); head = 10; }
    if (at + head + size > bytes.length) break;
    out.push({ op: bytes[at] & 15, body: bytes.subarray(at + head, at + head + size) });
    at += head + size;
  }
  return out;
}
const afterHello = (socket) => frames(socket.received.subarray(socket.received.indexOf("\r\n\r\n") + 4));

// A page without a screen: joins, replays, and remembers every check.
async function join(port, query) {
  const engine = await loadEngine(wasm);
  engine.start(query);
  const page = { engine, proofs: [], people: [], code: null };
  await new Promise((done, fail) => {
    page.live = new LiveWell(engine, `ws://127.0.0.1:${port}/api/well?${query}`, {
      open: done, people: (list) => { page.people = list; }, proof: (ok, tick) => page.proofs.push({ ok, tick }),
      close: (code) => { page.code = code; fail(new Error(`closed with ${code}`)); },
    });
  }).catch((error) => { page.error = error; });
  page.timer = setInterval(() => page.live.advance(16.7, false), 16);
  page.timer.unref(); // a failed test must not keep the process alive
  page.leave = async () => { clearInterval(page.timer); page.live.close(); await sleep(60); };
  return page;
}

describe("the shared well", { concurrency: true }, () => {
  let s;
  before(async () => { s = await serve("--threads", 3, "--log-format", "json"); });
  after(async () => { await s.stop(); });

  test("shakes hands as RFC 6455 says", async () => {
    const socket = await open(s.port);
    socket.write(hello());
    await sleep(100);
    const text = socket.received.toString("latin1");
    assert.match(text, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
    assert.match(text, /\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n/);
    assert.equal((text.match(/\r\nConnection:/g) || []).length, 1);
    socket.destroy();
  });

  for (const [what, headers, status] of [
    ["a plain request", {}, 426], ["an old version", { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "8", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" }, 426],
    ["a bad key", { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "short" }, 400],
    ["another site's page", { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", Origin: "https://elsewhere.example" }, 403],
    ["a page with no origin to speak of", { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", Origin: "null" }, 403],
  ]) test(`turns away ${what} with ${status}`, async () => { assert.equal((await get(s.port, "/api/well", headers)).status, status); });

  const strike = Buffer.alloc(16);
  strike[0] = 1;
  strike.writeFloatLE(0.5, 12);
  for (const [what, bytes, code] of [
    ["an unmasked frame", frame(2, strike, { mask: false }), 1002], ["reserved bits", frame(2, strike, { rsv: 4 }), 1002], ["an unknown opcode", frame(3, strike), 1002],
    ["text", frame(1, "hi"), 1003], ["a message over the limit", frame(2, Buffer.alloc(5000)), 1009], ["fragments over the limit", Buffer.concat([frame(2, Buffer.alloc(3000), { fin: false }), frame(0, Buffer.alloc(3000))]), 1009],
    ["a continuation of nothing", frame(0, strike), 1002], ["a new message inside another", Buffer.concat([frame(2, strike, { fin: false }), frame(2, strike)]), 1002],
    ["a fragmented ping", frame(9, "x", { fin: false }), 1002], ["an oversized ping", frame(9, Buffer.alloc(126)), 1002], ["a close code of 1005", frame(8, Buffer.from([1005 >> 8, 1005 & 255])), 1002],
    ["a message of the wrong size", frame(2, Buffer.from([1, 2, 3])), 1008], ["an empty message", frame(2), 1008], ["a normal goodbye", frame(8, Buffer.from([3, 232])), 1000],
  ]) test(`answers ${what} with close ${code}`, async () => {
    const socket = await open(s.port);
    socket.write(Buffer.concat([Buffer.from(hello()), bytes])); // straight behind the handshake, in one packet
    await Promise.race([socket.gone, sleep(8000)]); // a new room warms up first, which sanitizers make slow
    const last = afterHello(socket).at(-1);
    assert.equal(last?.op, 8);
    assert.equal(last.body.readUInt16BE(0), code);
    socket.destroy();
  });

  test("answers pings and joins fragments", async () => {
    const socket = await open(s.port);
    socket.write(Buffer.concat([Buffer.from(hello("", "/api/well?seed=fragments")), frame(2, strike.subarray(0, 5), { fin: false }), frame(9, "still there?"), frame(0, strike.subarray(5, 9), { fin: false }), frame(0, strike.subarray(9))]));
    let got = [];
    for (let i = 0; i < 400 && !got.some((f) => f.op === 2 && f.body[0] === 2); i += 1) { await sleep(20); got = afterHello(socket); }
    assert.equal(got.find((f) => f.op === 10)?.body.toString(), "still there?");
    const struck = got.filter((f) => f.op === 2 && f.body[0] === 2 && f.body.readUInt16LE(2) > 0);
    assert.equal(struck.length, 1);
    assert.equal(struck[0].body[8], 1);
    assert.equal(struck[0].body.readFloatLE(16), 0.5);
    socket.destroy();
  });

  test("everyone holds the same world, including someone who arrives late", async () => {
    const link = "seed=together&mode=forge&intensity=90&density=100";
    const [a, b] = await Promise.all([join(s.port, link), join(s.port, link)]);
    const poke = setInterval(() => {
      const t = performance.now() / 300;
      a.live.strike(Math.sin(t) * 0.6, Math.cos(t * 1.7) * 0.6, 1);
      b.live.grab(3, Math.sin(t), 1, Math.cos(t));
      b.live.point(Math.cos(t), Math.sin(t));
    }, 40);
    poke.unref();
    await sleep(1300);
    const c = await join(s.port, link);
    await sleep(2300);
    clearInterval(poke);
    for (const [name, page, least] of [["first", a, 3], ["second", b, 3], ["late", c, 2]]) {
      assert.ok(page.proofs.length >= least, `${name} checked ${page.proofs.length} times`);
      assert.deepEqual(page.proofs.filter((p) => !p.ok), [], `${name} drifted`);
      assert.deepEqual(page.people.map((p) => p.slot).sort(), [0, 1, 2]);
    }
    assert.ok(a.engine.strikes > 20, `only ${a.engine.strikes} strikes arrived`);
    assert.equal(new Set([a.live.slot, b.live.slot, c.live.slot]).size, 3);
    assert.ok(a.people.some((p) => p.pointing));
    await Promise.all([a.leave(), b.leave()]);
    await sleep(200);
    assert.equal(c.people.length, 1);
    await c.leave();
  });

  test("notices a world that has drifted and repairs it", async () => {
    const page = await join(s.port, "seed=drift-test");
    page.engine.strike(0.1, 0.1, 1); // something the server never heard about
    await sleep(2600);
    assert.equal(page.proofs[0].ok, false);
    assert.equal(page.proofs.at(-1).ok, true);
    assert.equal(page.live.drifted, 1);
    await page.leave();
  });

  test("ignores numbers that are not numbers", async () => {
    const page = await join(s.port, "seed=nan-test");
    for (const bad of [NaN, Infinity, -Infinity, 1e30]) { page.live.strike(bad, 0, 1); page.live.strike(0, 0, bad); page.live.grab(1, 0, bad, 0); page.live.point(bad, bad); }
    page.live.grab(9999, 0, 0, 0);
    await sleep(1300);
    assert.ok(page.proofs.length >= 1 && page.proofs.every((p) => p.ok));
    assert.equal(page.engine.strikes, 0);
    assert.ok(page.engine.lava.every(Number.isFinite) || (page.engine.pack(), page.engine.lava.every(Number.isFinite)));
    await page.leave();
  });

  test("the same world written two ways is one room; another world is another", async () => {
    const [a, b, c] = await Promise.all([join(s.port, "seed=caf%C3%A9&mode=ORBIT&intensity=68"), join(s.port, "mode=orbit&tempo=54&seed=café"), join(s.port, "seed=cafe")]);
    await sleep(200);
    assert.deepEqual([a.people.length, b.people.length, c.people.length], [2, 2, 1]);
    await Promise.all([a.leave(), b.leave(), c.leave()]);
  });
});

describe("a full house", { concurrency: true }, () => {
  test("eight fit in a well, eight wells fit in a server, and places come free again", async () => {
    const s = await serve("--threads", 2);
    const crowd = await Promise.all(Array.from({ length: 8 }, () => join(s.port, "seed=crowd")));
    assert.ok(crowd.every((p) => !p.error));
    assert.equal(new Set(crowd.map((p) => p.live.slot)).size, 8);
    const ninth = await join(s.port, "seed=crowd");
    assert.equal(ninth.code, 1013);
    const others = await Promise.all(Array.from({ length: 7 }, (_, i) => join(s.port, `seed=room-${i}`)));
    assert.ok(others.every((p) => !p.error));
    const extra = await join(s.port, "seed=one-too-many");
    assert.equal(extra.code, 1013);
    const metrics = JSON.parse((await get(s.port, "/api/metrics")).body);
    assert.deepEqual(metrics.wells, { rooms: 8, people: 15 });
    await Promise.all([...crowd, ...others].map((p) => p.leave()));
    clearInterval(ninth.timer); clearInterval(extra.timer);
    await sleep(250);
    assert.deepEqual(JSON.parse((await get(s.port, "/api/metrics")).body).wells, { rooms: 0, people: 0 });
    const back = await join(s.port, "seed=crowd");
    assert.ok(!back.error);
    await back.leave();
    await s.stop();
  });

  test("says goodbye when the server stops", async () => {
    const s = await serve();
    const page = await join(s.port, "seed=bye");
    const { code, ms } = await s.stop();
    await sleep(100);
    clearInterval(page.timer);
    assert.equal(code, 0);
    assert.ok(ms < 2500, `took ${ms} ms`);
    assert.equal(page.code, 1001);
  });
});
