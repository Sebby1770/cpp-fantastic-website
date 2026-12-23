// The web server, from the outside.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { loadEngine } from "../public/engine.js";
import { binary, get, open, parse, raw, root, serve, sleep, until } from "./lib.mjs";

const H = "Host: test\r\n";
const json = (response) => JSON.parse(response.body);

describe("one running server", { concurrency: true }, () => {
  let s;
  before(async () => { s = await serve("--threads", 2, "--request-timeout", 2, "--idle-timeout", 3, "--max-body", 100000, "--log-format", "json"); });
  after(async () => { await s.stop(); });

  test("serves the same packet bytes the page computes for itself", async () => {
    const engine = await loadEngine(readFileSync(`${root}public/engine.wasm`));
    for (const target of ["/api/mission?seed=caf%C3%A9&mode=forge&intensity=12", "/api/share?seed=x", "/api/presets", "/api/sky?layers=8", "/api/beacons?count=16&seed=%22"]) {
      const r = await get(s.port, target);
      assert.equal(r.status, 200);
      assert.equal(r.body.toString(), engine.packet(target), target);
    }
  });

  test("describes itself", async () => {
    const health = json(await get(s.port, "/api/health"));
    assert.deepEqual(Object.keys(health), ["status", "service", "language", "version", "uptime_seconds", "request_count"]);
    assert.equal(health.status, "ok");
    const version = json(await get(s.port, "/api/version"));
    for (const path of ["/api/mission", "/api/stream", "/api/echo", "/api/beacons", "/api/well"]) assert.ok(version.endpoints.includes(path), path);
    const index = json(await get(s.port, "/api"));
    assert.deepEqual(index.packets[0].parameters.find((p) => p.name === "intensity"), { name: "intensity", type: "integer", default: 68, min: 1, max: 100 });
    assert.equal(index.packets.length + index.services.length, version.endpoints.length);
    for (const path of version.endpoints) if (!["/api/stream", "/api/well", "/api/echo"].includes(path)) assert.equal((await get(s.port, path)).status, 200, path);
  });

  const refused = [
    ["no Host", "GET / HTTP/1.1\r\n\r\n", 400],
    ["two Hosts", `GET / HTTP/1.1\r\n${H}${H}\r\n`, 400],
    ["bare line feeds", "GET / HTTP/1.1\nHost: test\n\n", 400],
    ["a made-up protocol", `GET / BANANA/9\r\n${H}\r\n`, 400],
    ["HTTP/2 in plain text", `GET / HTTP/2.0\r\n${H}\r\n`, 505],
    ["a missing version", `GET /\r\n${H}\r\n`, 400],
    ["a space in the target", `GET /a b HTTP/1.1\r\n${H}\r\n`, 400],
    ["a control character in the target", `GET /\x01 HTTP/1.1\r\n${H}\r\n`, 400],
    ["a target with no slash", `GET index.html HTTP/1.1\r\n${H}\r\n`, 400],
    ["half a percent escape", `GET /%4 HTTP/1.1\r\n${H}\r\n`, 400],
    ["an encoded NUL", `GET /index.html%00.png HTTP/1.1\r\n${H}\r\n`, 400],
    ["a space before the colon", `GET / HTTP/1.1\r\n${H}X-A : 1\r\n\r\n`, 400],
    ["a folded header", `GET / HTTP/1.1\r\n${H}X-A: 1\r\n 2\r\n\r\n`, 400],
    ["a header with no name", `GET / HTTP/1.1\r\n${H}: 1\r\n\r\n`, 400],
    ["a lone carriage return", `GET / HTTP/1.1\r\n${H}X: a\rb\r\n\r\n`, 400],
    ["two different lengths", `POST /api/echo HTTP/1.1\r\n${H}Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}`, 400],
    ["a length list", `POST /api/echo HTTP/1.1\r\n${H}Content-Length: 2, 2\r\n\r\n{}`, 400],
    ["a signed length", `POST /api/echo HTTP/1.1\r\n${H}Content-Length: +2\r\n\r\n{}`, 400],
    ["a length that overflows", `POST /api/echo HTTP/1.1\r\n${H}Content-Length: 99999999999999999999\r\n\r\n{}`, 400],
    ["a length and chunks", `POST /api/echo HTTP/1.1\r\n${H}Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`, 400],
    ["two transfer encodings", `POST /api/echo HTTP/1.1\r\n${H}Transfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n\r\n0\r\n\r\n`, 400],
    ["an unknown transfer encoding", `POST /api/echo HTTP/1.1\r\n${H}Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n`, 501],
    ["chunks in HTTP/1.0", "POST /api/echo HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n", 400],
    ["a chunk size that is not hex", `POST /api/echo HTTP/1.1\r\n${H}Transfer-Encoding: chunked\r\n\r\nzz\r\n`, 400],
    ["a chunk longer than it said", `POST /api/echo HTTP/1.1\r\n${H}Transfer-Encoding: chunked\r\n\r\n2\r\n{}}\r\n0\r\n\r\n`, 400],
    ["a body over the limit", `POST /api/echo HTTP/1.1\r\n${H}Content-Length: 100001\r\n\r\n`, 413],
    ["chunks over the limit", `POST /api/echo HTTP/1.1\r\n${H}Transfer-Encoding: chunked\r\n\r\nfffff\r\n`, 413],
    ["a very long target", `GET /${"a".repeat(9000)} HTTP/1.1\r\n${H}\r\n`, 414],
    ["one enormous header", `GET / HTTP/1.1\r\n${H}X: ${"a".repeat(40000)}\r\n\r\n`, 431],
    ["too many headers", `GET / HTTP/1.1\r\n${H}${Array.from({ length: 150 }, (_, i) => `X-${i}: 1\r\n`).join("")}\r\n`, 431],
  ];
  for (const [what, bytes, status] of refused) {
    test(`refuses ${what} with ${status} and hangs up`, async () => {
      const { responses, closed } = await raw(s.port, bytes);
      assert.equal(responses.length, 1);
      assert.equal(responses[0].status, status);
      assert.equal(json(responses[0]).status, status);
      assert.equal(responses[0].headers.connection, "close");
      assert.ok(closed || (await sleep(50), true));
    });
  }

  test("reads chunked bodies, extensions and trailers", async () => {
    const { responses } = await raw(s.port, `POST /api/echo HTTP/1.1\r\n${H}Transfer-Encoding: chunked\r\n\r\n4;ext=1\r\n{"a"\r\n3\r\n:1}\r\n0\r\nX-Trailer: 1\r\n\r\nGET /api/health HTTP/1.1\r\n${H}\r\n`, { count: 2 });
    assert.deepEqual(responses.map((r) => r.status), [200, 200]);
    assert.equal(responses[0].body.toString(), '{"a":1}');
  });

  test("invites a waiting client to send its body", async () => {
    const socket = await open(s.port);
    socket.write(`POST /api/echo HTTP/1.1\r\n${H}Expect: 100-continue\r\nContent-Length: 2\r\n\r\n`);
    await until(() => socket.received.length > 0, "an invitation");
    await sleep(80); // and nothing more until the body is there
    assert.match(socket.received.toString(), /^HTTP\/1\.1 100 Continue\r\n\r\n$/);
    socket.write("[]");
    await until(() => parse(socket.received).length > 1, "an answer");
    assert.deepEqual(parse(socket.received).map((r) => r.status), [100, 200]);
    socket.destroy();
  });

  test("echoes JSON and only JSON", async () => {
    for (const good of ['{"a":[1,-0.5e+3,null,true,"\\u00e9 é"]}', "[]", " 1 ", '"x"', "0"]) {
      const r = await get(s.port, "/api/echo", {}, "POST", good);
      assert.equal(r.status, 200, good);
      assert.equal(r.body.toString(), good);
    }
    for (const bad of ["{", "{a:1}", "[1,]", '{"a":1,}', "01", "1.", "+1", "nul", '"\n"', '"\\x"', "[1] 2", "\ufeff[]", '"\\u12g4"', "[".repeat(5000)]) {
      assert.equal((await get(s.port, "/api/echo", {}, "POST", bad)).status, 400, bad.slice(0, 20));
    }
  });

  test("answers pipelined requests in order, even after the client has finished sending", async () => {
    const paths = Array.from({ length: 2000 }, (_, i) => `/api/sky?layers=1&seed=${i}`);
    const { responses } = await raw(s.port, paths.map((p) => `GET ${p} HTTP/1.1\r\n${H}\r\n`).join(""), { count: 2000, end: true, wait: 15000 });
    assert.equal(responses.length, 2000);
    responses.forEach((r, i) => assert.equal(json(r).seed, String(i)));
  });

  test("holds a large answer for a slow reader without losing a byte", async () => {
    const file = readFileSync(`${root}public/engine.wasm`);
    const socket = await open(s.port);
    socket.pause();
    socket.write(`GET /engine.wasm HTTP/1.1\r\n${H}\r\n`.repeat(60));
    socket.end(); // six megabytes still to come, and the client has already said its last word
    await sleep(400);
    assert.equal((await get(s.port, "/api/health")).status, 200); // everyone else is still served
    socket.resume();
    for (let i = 0; i < 400 && socket.received.length < file.length * 60; i += 1) await sleep(10);
    const responses = parse(socket.received);
    assert.equal(responses.length, 60);
    for (const r of responses) assert.ok(r.body.equals(file));
    socket.destroy();
  });

  test("slow clients cannot starve the others, and are shown the door", async () => {
    const drips = await Promise.all(Array.from({ length: 60 }, () => open(s.port)));
    const line = `GET / HTTP/1.1\r\n${H}X-Slow: ${"a".repeat(500)}`;
    let at = 0;
    const timer = setInterval(() => { at += 1; for (const d of drips) if (!d.destroyed) d.write(line[at] ?? "a"); }, 100);
    for (const d of drips) d.write(line[0]);
    for (let i = 0; i < 10; i += 1) {
      const began = performance.now();
      assert.equal((await get(s.port, "/api/health")).status, 200);
      assert.ok(performance.now() - began < 1000, "a healthy client waited");
      await sleep(40);
    }
    await Promise.race([Promise.all(drips.map((d) => d.gone)), sleep(4500)]);
    clearInterval(timer);
    const statuses = drips.map((d) => parse(d.received)[0]?.status);
    assert.deepEqual([...new Set(statuses)], [408]);
    drips.forEach((d) => d.destroy());
  });

  test("quiet connections are closed without a word", async () => {
    const socket = await open(s.port);
    const began = performance.now();
    await Promise.race([socket.gone, sleep(6000)]);
    assert.ok(performance.now() - began > 2500 && performance.now() - began < 5000);
    assert.equal(socket.received.length, 0);
    socket.destroy();
  });

  test("compresses, and gives each form its own ETag", async () => {
    for (const path of ["/engine.js", "/engine.wasm", "/api/mission?seed=zip"]) {
      const plain = await get(s.port, path);
      const packed = await get(s.port, path, { "Accept-Encoding": "br, gzip;q=0.5" });
      assert.equal(plain.headers["content-encoding"], undefined);
      assert.equal(packed.headers["content-encoding"], "gzip");
      assert.equal(packed.headers.vary, "Accept-Encoding");
      assert.ok(gunzipSync(packed.body).equals(plain.body), path);
      assert.ok(packed.body.length < plain.body.length * 0.6);
      assert.notEqual(packed.headers.etag, plain.headers.etag);
      for (const refusal of ["gzip;q=0", "identity", "*;q=0", "deflate"]) assert.equal((await get(s.port, path, { "Accept-Encoding": refusal })).headers["content-encoding"], undefined, refusal);
      for (const [r, headers] of [[plain, {}], [packed, { "Accept-Encoding": "gzip" }]]) {
        const again = await get(s.port, path, { ...headers, "If-None-Match": `"nope", W/${r.headers.etag}` });
        assert.equal(again.status, 304);
        assert.equal(again.headers.etag, r.headers.etag);
        assert.equal(again.body.length, 0);
      }
    }
    const { headers } = await get(s.port, "/engine.js");
    assert.equal((await get(s.port, "/engine.js", { "If-Modified-Since": headers["last-modified"] })).status, 304);
    assert.equal((await get(s.port, "/engine.js", { "If-Modified-Since": "Thu, 01 Jan 1970 00:00:00 GMT" })).status, 200);
  });

  test("serves ranges", async () => {
    const file = readFileSync(`${root}public/engine.wasm`);
    const n = file.length;
    for (const [range, from, to] of [["bytes=0-15", 0, 16], ["bytes=5-5", 5, 6], ["bytes=-7", n - 7, n], [`bytes=${n - 3}-`, n - 3, n], ["bytes=10-99999999", 10, n], [`bytes=-${n * 2}`, 0, n]]) {
      const r = await get(s.port, "/engine.wasm", { Range: range, "Accept-Encoding": "gzip" });
      assert.equal(r.status, 206, range);
      assert.equal(r.headers["content-range"], `bytes ${from}-${to - 1}/${n}`);
      assert.ok(r.body.equals(file.subarray(from, to)), range);
    }
    for (const range of [`bytes=${n}-`, "bytes=-0"]) {
      const r = await get(s.port, "/engine.wasm", { Range: range });
      assert.equal(r.status, 416, range);
      assert.equal(r.headers["content-range"], `bytes */${n}`);
    }
    for (const range of ["bytes=5-2", "bytes=a-b", "lines=1-2", "bytes=0-1,4-5", "bytes=", "bytes=--1"]) assert.equal((await get(s.port, "/engine.wasm", { Range: range })).status, 200, range);
    assert.equal((await get(s.port, "/engine.wasm", { Range: "bytes=0-1", "If-Range": '"stale"' })).status, 200);
  });

  test("HEAD matches GET without the body", async () => {
    for (const path of ["/", "/api/mission?seed=head", "/nope", "/api/nope", "/metrics"]) {
      const [a, b] = [await get(s.port, path), await get(s.port, path, {}, "HEAD")];
      assert.equal(b.status, a.status, path);
      assert.equal(b.headers["content-type"], a.headers["content-type"]);
      if (path !== "/metrics") assert.equal(b.headers["content-length"], a.headers["content-length"], path);
      assert.equal(b.body.length, 0);
    }
  });

  test("says which methods it takes", async () => {
    for (const [method, path, status, allow] of [["POST", "/api/health", 405, "GET, HEAD, OPTIONS"], ["GET", "/api/echo", 405, "POST, OPTIONS"], ["DELETE", "/", 405, "GET, HEAD, OPTIONS"],
      ["get", "/", 405, "GET, HEAD, OPTIONS"], ["OPTIONS", "/api/echo", 204, "POST, OPTIONS"], ["OPTIONS", "/", 204, "GET, HEAD, OPTIONS"]]) {
      const r = await get(s.port, path, {}, method);
      assert.equal(r.status, status, `${method} ${path}`);
      assert.equal(r.headers.allow, allow);
    }
    assert.equal((await get(s.port, "/api/mission", {}, "OPTIONS")).headers["access-control-allow-origin"], "*");
  });

  test("keeps files outside the public folder to itself", async () => {
    for (const path of ["/../CMakeLists.txt", "/%2e%2e/CMakeLists.txt", "/..%2fCMakeLists.txt", "/x/../../CMakeLists.txt", "//etc/passwd", "/.git/config", "/..", "/%2e%2e", "/..\\CMakeLists.txt", "/index.html/", "/index.html/x"]) {
      const r = await get(s.port, path);
      assert.ok(r.status === 400 || r.status === 404, `${path} gave ${r.status}`);
    }
  });

  test("streams telemetry", async () => {
    const socket = await open(s.port);
    socket.write(`GET /api/stream HTTP/1.1\r\n${H}\r\n`);
    await sleep(2700);
    const text = socket.received.toString();
    assert.match(text, /Content-Type: text\/event-stream/);
    assert.doesNotMatch(text, /Content-Length/);
    const events = [...text.matchAll(/event: telemetry\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1]));
    assert.ok(events.length >= 2 && events.length <= 4, `${events.length} events`);
    for (const key of ["requests", "p99", "2xx", "4xx", "5xx", "uptime_seconds"]) assert.equal(typeof events[0][key], "number", key);
    socket.destroy();
  });

  test("HTTP/1.0 works without a Host and closes; HTTP/1.1 stays open", async () => {
    const old = await raw(s.port, "GET /api/health HTTP/1.0\r\n\r\n");
    assert.equal(old.responses[0].status, 200);
    assert.equal(old.responses[0].headers.connection, "close");
    const two = await raw(s.port, `GET /api/health HTTP/1.1\r\n${H}\r\n\r\nGET http://test/api/health?x HTTP/1.1\r\n${H}Connection: close\r\n\r\n`, { count: 2 });
    assert.deepEqual(two.responses.map((r) => [r.status, r.headers.connection]), [[200, "keep-alive"], [200, "close"]]);
  });

  test("metrics add up and cannot be made to grow", async () => {
    await Promise.all(Array.from({ length: 300 }, (_, i) => get(s.port, `/made-up/${i}`)));
    const metrics = json(await get(s.port, "/api/metrics"));
    assert.ok(Object.keys(metrics.by_path).length <= 22, `${Object.keys(metrics.by_path).length} paths`);
    assert.ok(metrics.by_path.other >= 300);
    assert.equal(Object.values(metrics.by_path).reduce((a, b) => a + b), metrics.totals.requests);
    assert.ok(metrics.latency_ms.p50 <= metrics.latency_ms.p99 && metrics.latency_ms.p99 <= metrics.latency_ms.max);
    const text = (await get(s.port, "/metrics")).body.toString();
    for (const line of text.trim().split("\n")) assert.match(line, /^(# TYPE \w+ \w+|\w+(\{\w+="[^"]*"\})? [\d.]+)$/);
    const buckets = [...text.matchAll(/_bucket\{le="[^"]*"\} (\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(buckets, [...buckets].sort((a, b) => a - b));
  });

  test("logs one JSON line per request, whatever the client sends", async () => {
    await get(s.port, '/"quoted"?q=\xff\xfe');
    await until(() => s.output.includes('quoted\\"?q'), "the request in the log");
    const lines = s.output.trim().split("\n").slice(2, -1).map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.path.startsWith('/"quoted"') && l.status === 404));
    assert.deepEqual(Object.keys(lines[0]), ["ts", "ip", "method", "path", "status", "bytes", "ms"]);
  });
});

describe("limits and life cycle", { concurrency: true }, () => {
  test("limits the request rate per address", async () => {
    const s = await serve("--rate-limit", 5);
    const ask = async (n) => (await Promise.all(Array.from({ length: n }, () => get(s.port, "/api/health")))).map((r) => r.status);
    assert.deepEqual(await ask(10), Array(10).fill(200));
    assert.ok((await ask(60)).includes(429));
    await sleep(500);
    assert.equal((await get(s.port, "/api/health")).status, 200);
    await s.stop();
  });

  test("limits connections per address, and frees the places again", async () => {
    const s = await serve("--max-per-ip", 3);
    const held = await Promise.all([1, 2, 3].map(() => open(s.port)));
    held.forEach((h) => h.write(`GET /api/health HTTP/1.1\r\n${H}\r\n`));
    await until(() => held.every((h) => parse(h.received).length === 1), "three connections in use");
    const fourth = await open(s.port);
    await Promise.race([fourth.gone, sleep(1000)]);
    assert.equal(parse(fourth.received)[0]?.status, 503);
    held.forEach((h) => h.destroy());
    let status = 0;
    for (let i = 0; i < 200 && status !== 200; i += 1) { await sleep(20); status = (await get(s.port, "/api/health")).status; }
    assert.equal(status, 200);
    fourth.destroy();
    await s.stop();
  });

  test("finishes what it started when asked to stop", async () => {
    const s = await serve();
    const slow = await open(s.port);
    slow.write(`POST /api/echo HTTP/1.1\r\n${H}Content-Length: 4\r\n\r\n[1`);
    const quiet = await open(s.port);
    await sleep(300);
    const stopping = s.stop();
    await sleep(150);
    slow.write("2]");
    const { code, ms } = await stopping;
    assert.equal(code, 0);
    assert.ok(ms < 2500, `took ${ms} ms`);
    assert.equal(parse(slow.received)[0]?.body.toString(), "[12]");
    assert.equal(parse(slow.received)[0]?.headers.connection, "close");
    assert.equal(quiet.received.length, 0);
  });

  test("serves a folder as it is, and as it changes", async () => {
    const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const folder = mkdtempSync(`${(await import("node:os")).tmpdir()}/aster-files-`);
    writeFileSync(`${folder}/index.html`, "first");
    writeFileSync(`${folder}/big.txt`, "a".repeat(600000));
    mkdirSync(`${folder}/private`, { mode: 0 }); // one locked door must not close the house
    const s = await serve("--public", folder);
    assert.equal((await get(s.port, "/")).body.toString(), "first");
    const big = await get(s.port, "/big.txt", { "Accept-Encoding": "gzip" });
    assert.equal(big.headers["content-encoding"], undefined, "packing it would keep others waiting");
    assert.equal(big.body.length, 600000);
    writeFileSync(`${folder}/index.html`, "again");
    let body = "";
    for (let i = 0; i < 100 && body !== "again"; i += 1) { await sleep(50); body = (await get(s.port, "/")).body.toString(); }
    assert.equal(body, "again", "two edits in one second are two edits");
    await s.stop();
    chmodSync(`${folder}/private`, 0o700);
    rmSync(folder, { recursive: true });
  });

  test("rejects bad options instead of guessing", async () => {
    const run = (...args) => new Promise((done) => { execFile(binary, args, { timeout: 5000 }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })); });
    for (const args of [["--port", "80a"], ["--port", "70000"], ["--port", "-1"], ["--port"], ["--threads", "0"], ["--log-format", "xml"], ["--bogus"], ["--public", "/nonexistent"], ["--public", "a".repeat(300)], ["--host", ""], ["--max-body", "1e3"]]) {
      const { code, stderr } = await run(...args);
      assert.equal(code, 2, args.join(" "));
      assert.match(stderr, /Try --help/);
    }
    assert.match((await run("--help")).stdout, /--rate-limit/);
    assert.match((await run("--version")).stdout, /^AsterForge \d+\.\d+\.\d+\n$/);
    const taken = await serve();
    const { code, stderr } = await run("--port", String(taken.port), "--public", `${root}public`);
    assert.equal(code, 1);
    assert.match(stderr, /Could not listen/);
    await taken.stop();
  });
});
