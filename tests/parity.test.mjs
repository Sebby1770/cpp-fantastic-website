// One engine, two builds: every packet and every simulated world must match between native code and WebAssembly.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadEngine } from "../public/engine.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const probe = process.env.ASTER_PROBE || `${root}build/engine_probe`;
const wasm = process.env.ASTER_WASM || `${root}public/engine.wasm`;
const engine = await loadEngine(readFileSync(wasm));
const native = (lines) => execFileSync(probe, { input: `${lines.join("\n")}\n`, maxBuffer: 1 << 28 }).toString().split("\n");

const seeds = ["sebby", "", "a b", "%F0%9F%8C%8B lava", "%FF%C3", `x${"%C3%A9".repeat(50)}`, "%22%5C%0A%01", "seed-7", "%ED%A0%80"];
const modes = ["orbit", "bloom", "forge", "NIGHT", "pulse", "drift", "nope"];
const targets = [];
seeds.forEach((seed, i) => {
  modes.forEach((mode, k) => {
    const dials = `intensity=${(i * 13 + k * 7) % 111}&tempo=${(i * 29 + k) % 120 - 5}&density=${k * 17}`;
    targets.push(`/api/mission?seed=${seed}&mode=${mode}&${dials}`, `/api/share?seed=${seed}&mode=${mode}&${dials}`);
  });
  for (const n of ["", 1, 3, 7, 12, 40, 99, "x", "-4", "99999999999"]) {
    for (const [path, name] of [["sky", "layers"], ["orbit", "planets"], ["constellation", "points"], ["eclipse", "rays"],
      ["meteors", "count"], ["aurora", "bands"], ["rings", "count"], ["beacons", "count"]]) {
      targets.push(`/api/${path}?seed=${seed}&${name}=${n}`);
    }
  }
});
targets.push("/api/presets", "/api/catalog", "/api/nope", "/api/mission", "/api/mission?&&seed&=1&seed=late&seed=later");

test(`${targets.length} packets are byte-identical and valid JSON`, () => {
  const expected = native(targets.map((t) => `packet ${t}`));
  targets.forEach((target, i) => {
    const body = engine.packet(target);
    assert.equal(body ?? "-", expected[i], target);
    if (body !== null) JSON.parse(body);
  });
});

export function script(e, query, ticks) {
  e.start(query);
  for (let t = 0; t < ticks; t += 1) {
    if (t % 97 === 40) e.strike(Math.fround(Math.fround((t % 13) * Math.fround(0.1)) - Math.fround(0.6)), Math.fround(Math.fround((t % 7) * Math.fround(0.2)) - Math.fround(0.6)), 0.9);
    if (t % 211 === 60) e.grab(1, t % 19, 0.3, 1.1, -0.2);
    if (t % 211 === 150) e.grab(1, -1);
    e.step(1, false);
  }
  return e.hash();
}

const worlds = [["seed=sebby", 1], ["seed=sebby", 900], ["seed=bloom-signal&mode=bloom&intensity=100&tempo=100&density=100", 1500],
  ["seed=night-map&mode=night&intensity=1&tempo=1&density=1", 600], ["seed=%F0%9F%8C%8B&mode=forge", 700]];

test("simulated worlds hash the same after strikes, grabs and meteors", () => {
  const expected = native(worlds.map(([query, ticks]) => `sim ${ticks} ${query}`));
  worlds.forEach(([query, ticks], i) => assert.equal(script(engine, query, ticks), expected[i], `${query} @ ${ticks}`));
});

test("the shared world has the same size on both sides", () => {
  assert.equal(String(engine.state.length), native(["state"])[0]);
});

test("engine.wasm was built from these sources", () => {
  assert.equal(engine.source, execFileSync(`${root}tools/source_id.sh`).toString().trim(), "run tools/build_wasm.sh");
});
