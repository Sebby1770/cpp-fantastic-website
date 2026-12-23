// Starts real servers and talks to them over raw sockets, so the tests see exactly what goes over the wire.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const binary = process.env.ASTER_SERVER || `${root}build/cpp_fantastic_website`;
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Waits for something to become true, however slow the machine. `what` may be a function, asked only on failure.
export async function until(check, what, ms = 30000) {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`gave up waiting: ${typeof what === "function" ? what() : what}`);
    await sleep(10);
  }
}

// Resolves once the server prints its address. `stop()` ends it and returns { code, ms, output }.
export async function serve(...args) {
  const child = spawn(binary, ["--port", "0", "--rate-limit", "0", "--public", `${root}public`, ...args.map(String)]);
  let output = "";
  let errors = "";
  child.stderr.on("data", (d) => { errors += d; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => {
      output += d;
      const found = /on http:\/\/\S+:(\d+)\n/.exec(output);
      if (found) resolve(Number(found[1]));
    });
    child.on("exit", (code) => reject(new Error(`server exited with ${code}: ${errors}`)));
  });
  return {
    port, child, base: `http://127.0.0.1:${port}`,
    get output() { return output; },
    async stop(signal = "SIGTERM") {
      if (child.exitCode !== null) return { code: child.exitCode, ms: 0, output, errors };
      const began = performance.now();
      const gone = once(child, "exit");
      child.kill(signal);
      const [code] = await gone;
      return { code, ms: performance.now() - began, output, errors };
    },
  };
}

export async function open(port) {
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  await once(socket, "connect");
  socket.on("error", () => {});
  socket.received = Buffer.alloc(0);
  socket.on("data", (d) => { socket.received = Buffer.concat([socket.received, d]); });
  socket.gone = new Promise((done) => { socket.on("end", done); socket.on("close", done); });
  return socket;
}

// Splits a byte stream into HTTP responses. `methods[i]` says whether response i answers a HEAD.
export function parse(bytes, methods = []) {
  const responses = [];
  let at = 0;
  while (at < bytes.length) {
    const end = bytes.indexOf("\r\n\r\n", at);
    if (end < 0) break;
    const [line, ...rest] = bytes.toString("latin1", at, end).split("\r\n");
    const headers = {};
    for (const h of rest) { const colon = h.indexOf(":"); headers[h.slice(0, colon).toLowerCase()] = h.slice(colon + 1).trim(); }
    const status = Number(line.split(" ")[1]);
    const none = status < 200 || status === 204 || status === 304 || methods[responses.length] === "HEAD";
    const size = none ? 0 : Number(headers["content-length"] ?? bytes.length - end - 4);
    if (end + 4 + size > bytes.length) break;
    responses.push({ line, status, headers, body: bytes.subarray(end + 4, end + 4 + size) });
    at = end + 4 + size;
  }
  return responses;
}

// Sends bytes, then waits for the server to close or for `count` responses.
export async function raw(port, bytes, { count = 1, methods = [], wait = 4000, end = false } = {}) {
  const socket = await open(port);
  socket.write(bytes);
  if (end) socket.end();
  const until = performance.now() + wait;
  let closed = false;
  socket.gone.then(() => { closed = true; });
  let responses = [];
  while (performance.now() < until) {
    responses = parse(socket.received, methods);
    if (closed || responses.length >= count) break;
    await sleep(5);
  }
  if (!closed) await Promise.race([socket.gone, sleep(30)]);
  const result = { responses: parse(socket.received, methods), closed, bytes: socket.received };
  socket.destroy();
  return result;
}

export async function get(port, path, headers = {}, method = "GET", body = "") {
  const extra = Object.entries({ Host: "test", Connection: "close", ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}), ...headers });
  const text = `${method} ${path} HTTP/1.1\r\n${extra.map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${body}`;
  const { responses } = await raw(port, text, { methods: [method] });
  if (!responses[0]) throw new Error(`no answer to ${method} ${path}`);
  return responses[0];
}
