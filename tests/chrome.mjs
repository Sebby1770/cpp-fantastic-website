// Drives a real Chrome over its debugging protocol. Nothing to install: Node brings the WebSocket.
// Set CHROME to a browser's path if yours is somewhere unusual.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "./lib.mjs";

export const chrome = [process.env.CHROME, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => p && existsSync(p));
const patience = process.env.CI ? 60000 : 15000;

export class Browser {
  async start() {
    this.dir = mkdtempSync(join(tmpdir(), "aster-chrome-"));
    this.child = spawn(chrome, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${this.dir}`, "--mute-audio", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--enable-unsafe-swiftshader", ...(process.env.CI ? ["--no-sandbox"] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    process.once("exit", () => this.child.kill("SIGKILL")); // even a run that is cut short must not leave a browser behind
    const url = await new Promise((resolve, reject) => {
      let log = "";
      this.child.stderr.on("data", (d) => { log += d; const m = /DevTools listening on (ws:\S+)/.exec(log); if (m) resolve(m[1]); });
      this.child.once("exit", () => reject(new Error(`the browser did not start: ${log.slice(-400)}`)));
    });
    this.waiting = new Map(); this.heard = new Map(); this.id = 0;
    this.socket = new WebSocket(url);
    this.socket.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.id) { const w = this.waiting.get(m.id); this.waiting.delete(m.id); m.error ? w.reject(new Error(`${w.method}: ${m.error.message}`)) : w.resolve(m.result); } else this.heard.get(m.sessionId)?.(m);
    };
    await new Promise((resolve, reject) => { this.socket.onopen = resolve; this.socket.onerror = reject; });
  }
  send(method, params = {}, sessionId) {
    const id = (this.id += 1);
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject, method }));
  }
  async stop() {
    const gone = new Promise((resolve) => this.child.once("exit", resolve));
    this.send("Browser.close").catch(() => {});
    await Promise.race([gone, sleep(4000).then(() => this.child.kill("SIGKILL"))]);
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  async open(url, { width = 1280, height = 720, mobile = false, first = "", ready = true } = {}) {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank", newWindow: true });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(this, sessionId, targetId);
    this.heard.set(sessionId, (m) => page.hear(m));
    await Promise.all(["Page", "Runtime", "Log", "Network"].map((d) => page.send(`${d}.enable`)));
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.size(width, height, mobile);
    if (first) await page.send("Page.addScriptToEvaluateOnNewDocument", { source: first });
    await page.send("Page.navigate", { url });
    if (ready) await page.until("document.documentElement.dataset.ready === 'yes'");
    return page;
  }
}

class Page {
  constructor(browser, session, target) { Object.assign(this, { browser, session, target, trouble: [] }); }
  send(method, params) { return this.browser.send(method, params, this.session); }
  hear({ method, params }) {
    if (method === "Runtime.exceptionThrown") this.trouble.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type)) this.trouble.push(params.args.map((a) => a.value ?? a.description).join(" "));
    // Chrome warns that software rendering will go away. That is about this machine, not the page.
    if (method === "Log.entryAdded" && ["error", "warning"].includes(params.entry.level) && !/SwiftShader|GPU stall|swiftshader/i.test(params.entry.text)) this.trouble.push(`${params.entry.text} ${params.entry.url ?? ""}`);
    if (method === "Network.responseReceived" && params.response.status >= 400) this.trouble.push(`${params.response.status} ${params.response.url}`);
  }
  async size(width, height, mobile = false) {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: mobile });
  }
  async run(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  // Runs with the page's own engine, scene and shared well in reach.
  inside(expression) { return this.run(`import('./app.js').then((app) => { const { engine, scene, live, world } = app; return ${expression} })`); }
  async until(expression, how = "run") {
    const end = Date.now() + patience;
    for (;;) {
      const value = await this[how](expression).catch((e) => { if (Date.now() > end) throw e; return false; });
      if (value) return value;
      if (Date.now() > end) throw new Error(`never came true: ${expression}\n${this.trouble.join("\n")}`);
      await sleep(60);
    }
  }
  async mouse(type, x, y, buttons = 0) { await this.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 }); }
  async click(selector) {
    const at = await this.run(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`);
    await this.mouse("mousePressed", ...at, 1);
    await this.mouse("mouseReleased", ...at);
  }
  async key(key, code = key) {
    const text = key.length === 1 ? key : undefined;
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, text, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code });
  }
  // How much of the picture glows like lava, read in the same frame it was drawn in.
  colors() {
    return this.run(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
      const small = Object.assign(document.createElement('canvas'), { width: 96, height: 54 }), pen = small.getContext('2d')
      pen.drawImage(document.getElementById('stage'), 0, 0, 96, 54)
      const d = pen.getImageData(0, 0, 96, 54).data; let hot = 0, dark = 0
      for (let i = 0; i < d.length; i += 4) { if (d[i] > 150 && d[i] > d[i + 2] * 2) hot += 1; if (d[i] + d[i + 1] + d[i + 2] < 150) dark += 1 }
      done({ hot: hot / (96 * 54), dark: dark / (96 * 54) })
    })))`);
  }
  close() { return this.browser.send("Target.closeTarget", { targetId: this.target }); }
}
