// The hand-written gzip and SHA-1, checked against Node's zlib and OpenSSL rather than against themselves.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

const root = fileURLToPath(new URL("..", import.meta.url));
const probe = process.env.ASTER_CODEC_PROBE || `${root}build/codec_probe`;

function run(jobs) {
  const input = Buffer.concat(jobs.flatMap(({ verb, number, data }) => [Buffer.from(`${verb} ${number} ${data.length}\n`), data]));
  const out = execFileSync(probe, { input, maxBuffer: 1 << 28 });
  let at = 0;
  return jobs.map(() => {
    const eol = out.indexOf(10, at);
    const size = Number(out.toString("latin1", at, eol));
    at = eol + 1 + size;
    return out.subarray(eol + 1, at);
  });
}

// mulberry32: small, seeded, and random enough that its output does not compress.
let state = 20250;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const bytes = (n, fn) => Buffer.from(Uint8Array.from({ length: n }, fn)); // Buffer.from alone ignores fn
const noise = (n) => bytes(n, () => random() * 256);

const inputs = new Map([["empty", Buffer.alloc(0)], ["one", Buffer.from("a")], ["two", Buffer.from("ab")], ["three", Buffer.from("aaa")]]);
for (const n of [4, 5, 257, 258, 259, 260, 516, 32767, 32768, 32769, 65535, 65536, 65537, 140000]) {
  inputs.set(`zeros-${n}`, Buffer.alloc(n));
  inputs.set(`random-${n}`, noise(n));
  inputs.set(`skewed-${n}`, bytes(n, () => Math.min(255, -Math.log(1 - random()) * 3)));
  inputs.set(`letters-${n}`, bytes(n, () => "ACGT".charCodeAt(random() * 4)));
}
{ // Fibonacci weights grow the deepest Huffman trees, which makes the 15-bit limit act.
  const out = [];
  for (let s = 0, a = 1, b = 1; s < 24; s += 1, [a, b] = [b, a + b]) for (let i = 0; i < a; i += 1) out.push(s * 7 + 1);
  for (let i = out.length - 1; i > 0; i -= 1) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  inputs.set("fibonacci", Buffer.from(out));
}
for (const gap of [32400, 32466, 32467, 32468, 32469, 32768, 33000]) { // the same bytes again, either side of the 32 KB window
  const chunk = noise(300);
  inputs.set(`far-${gap}`, Buffer.concat([chunk, noise(gap), chunk]));
}
inputs.set("mixed", Buffer.concat([noise(70000), Buffer.alloc(70000, "molten "), noise(5000)]));
const files = ["public/engine.js", "public/engine.wasm", "src/core/packets.hpp", "src/core/sim.hpp", "README.md"];
for (const file of files) inputs.set(file, readFileSync(root + file));

for (const chain of [4, 32, 1024]) {
  // More effort only means longer searches through the same code, so the slowest setting skips the largest synthetic inputs.
  const names = [...inputs.keys()].filter((name) => chain < 1024 || files.includes(name) || inputs.get(name).length < 33000);
  test(`gzip at effort ${chain}: ${names.length} inputs come back unchanged`, () => {
    const packed = run(names.map((name) => ({ verb: "gzip", number: chain, data: inputs.get(name) })));
    names.forEach((name, i) => {
      const data = inputs.get(name);
      assert.ok(gunzipSync(packed[i]).equals(data), name);
      assert.ok(packed[i].length <= data.length + 64 + (data.length >> 12), `${name} grew to ${packed[i].length}`);
      if (name.startsWith("random") && data.length > 1000) assert.ok(packed[i].length >= data.length, `${name} is not random`);
      if (chain === 1024 && files.includes(name)) {
        const zlib = gzipSync(data, { level: 9 }).length;
        assert.ok(packed[i].length < zlib * 1.02, `${name}: ${packed[i].length} against zlib's ${zlib}`);
      }
    });
  });
}

test("SHA-1 and base64 match OpenSSL around every padding edge", () => {
  const data = [0, 1, 2, 3, 54, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000].map(noise);
  run(data.map((d) => ({ verb: "sha1", number: 0, data: d }))).forEach((got, i) => {
    assert.equal(got.toString(), createHash("sha1").update(data[i]).digest("base64"), `${data[i].length} bytes`);
  });
});
