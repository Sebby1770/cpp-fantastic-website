// The page in a real browser. See chrome.mjs for how it is driven.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { extname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, chrome } from "./chrome.mjs";
import { root, serve, sleep } from "./lib.mjs";

describe("the page", { skip: chrome ? false : "no Chrome found; set CHROME to its path", concurrency: process.env.CI ? 2 : 4, timeout: 240000 }, () => {
  const browser = new Browser();
  let server, site;
  before(async () => { [server] = await Promise.all([serve(), browser.start()]); site = `http://127.0.0.1:${server.port}`; });
  after(async () => { await browser.stop(); await server.stop(); });

  test("opens the world in the link, draws it, and has nothing to complain about", async () => {
    const page = await browser.open(`${site}/?seed=h%C3%A9llo&mode=forge&intensity=80&tempo=30&density=20`);
    const there = await (await fetch(`${site}/api/mission?seed=h%C3%A9llo&mode=forge&intensity=80&tempo=30&density=20`)).json();
    assert.equal(await page.run("document.getElementById('name').textContent"), there.missionName);
    assert.deepEqual(await page.inside("({ ...world })"), { seed: "héllo", mode: "forge", intensity: 80, tempo: 30, density: 20 });
    await page.until("engine.stats[0] > 0.8 && engine.tick > 150", "inside");
    const { hot, dark } = await page.colors();
    assert.ok(hot > 0.02 && hot < 0.5, `${(hot * 100).toFixed(1)}% of the picture glows`);
    assert.ok(dark > 0.3, `${(dark * 100).toFixed(1)}% of the picture is dark`);
    await page.click("[data-tab=engine]");
    await page.until("document.getElementById('proofNote').textContent.includes('every byte matched')");
    assert.equal(await page.run("[...document.querySelectorAll('#proof td:last-child')].filter((c) => c.textContent === 'identical').length"), 12);
    assert.deepEqual(page.trouble, []);
    await page.close();
  });

  test("answers a click on the lava, a pull on a crystal and the keyboard", async () => {
    const page = await browser.open(`${site}/?seed=hands`);
    await page.until("engine.tick > 60", "inside");
    const [x, y] = await page.inside("(() => { for (let z = 0.75; z > -0.8; z -= 0.05) { const p = scene.project([0, 0, z]); if (scene.pick(p.x, p.y)?.body === undefined) return [p.x * innerWidth, p.y * innerHeight] } })()");
    await page.mouse("mouseMoved", x, y);
    await page.mouse("mousePressed", x, y, 1);
    await page.mouse("mouseReleased", x, y);
    await page.until("engine.strikes > 0", "inside");

    const found = await page.inside(`(() => { for (let i = 0; i < engine.bodyCount; i++) { const a = i * engine.bodyStride / 4, p = scene.project([...engine.bodies.subarray(a, a + 3)]); if (scene.pick(p.x, p.y)?.body === i) return [i, p.x * innerWidth, p.y * innerHeight, engine.bodies[a]] } })()`);
    await page.mouse("mouseMoved", found[1], found[2]);
    await page.until("!document.getElementById('tag').hidden");
    const now = await page.inside(`(() => { const a = scene.hover * engine.bodyStride / 4, p = scene.project([...engine.bodies.subarray(a, a + 3)]); return [scene.hover, p.x * innerWidth, p.y * innerHeight, engine.bodies[a]] })()`);
    await page.mouse("mousePressed", now[1], now[2], 1);
    for (let i = 1; i <= 8; i += 1) await page.mouse("mouseMoved", now[1] + i * 25, now[2], 1);
    await page.until(`Math.abs(engine.bodies[${now[0]} * engine.bodyStride / 4] - ${now[3]}) > 0.1`, "inside");
    await page.mouse("mouseReleased", now[1] + 200, now[2]);

    const old = await page.run("location.search");
    await page.key("r", "KeyR");
    await page.until(`location.search !== ${JSON.stringify(old)}`);
    await page.run("history.back()");
    await page.until("document.getElementById('seed').value === 'hands'");
    await page.key("4", "Digit4");
    await page.until("location.search.includes('mode=night')");
    await page.key("g", "KeyG");
    assert.equal(await page.inside("scene.show.plain"), true);
    await page.key("p", "KeyP");
    assert.equal(await page.run("document.getElementById('pause').textContent"), "Play");
    const tick = await page.inside("engine.tick");
    for (let i = 0; i < 12; i += 1) { await page.mouse("mouseMoved", x + i, y); await sleep(25); }
    assert.equal(await page.inside("engine.tick"), tick, "looking is not touching");
    await page.key(" ", "Space");
    await page.until(`engine.tick > ${tick + 30}`, "inside");
    assert.deepEqual(page.trouble, []);
    await page.close();
  });

  test("typing a seed, saving and reopening it", async () => {
    const page = await browser.open(`${site}/?seed=one`);
    await page.run("document.getElementById('seed').focus(); document.getElementById('seed').select()");
    await page.send("Input.insertText", { text: "<b>two</b> r" });
    await page.until("new URLSearchParams(location.search).get('seed') === '<b>two</b> r'");
    await page.click("[data-tab=saved]");
    await page.click("#save");
    await page.until("document.querySelector('#shelf .open span')?.textContent.startsWith('<b>two</b> r')");
    await page.click("#presets li:nth-child(4) .open");
    await page.until("location.search.includes('seed=night-map')");
    await page.click("#shelf .open");
    await page.until("document.getElementById('seed').value === '<b>two</b> r'");
    await page.click("#shelf li button:last-child");
    await page.until("document.querySelector('#shelf .empty')");
    assert.deepEqual(page.trouble, []);
    await page.close();
  });

  test("two people melt one world together", async () => {
    const link = `${site}/?seed=together&live=1`;
    const [a, b] = await Promise.all([browser.open(link), browser.open(link)]);
    await a.until("document.getElementById('liveState').textContent.includes('You and one other person')");
    await b.until("live.ready && engine.tick > 240", "inside");
    const before = await b.inside("engine.strikes");
    const at = await a.inside("(() => { const p = scene.project([0, 0, 0.7]); return [p.x * innerWidth, p.y * innerHeight] })()");
    await a.mouse("mousePressed", ...at, 1);
    await a.mouse("mouseReleased", ...at);
    await b.until(`engine.strikes > ${before}`, "inside");
    const seen = await Promise.all([a, b].map((p) => p.inside("live.checked")));
    await Promise.all([a, b].map((p, i) => p.until(`live.checked > ${seen[i] + 1}`, "inside")));
    assert.deepEqual(await Promise.all([a, b].map((p) => p.inside("live.drifted"))), [0, 0]);
    assert.match(await a.run("document.getElementById('liveState').textContent"), /In step with the server/);
    await b.close();
    await a.until("document.getElementById('liveState').textContent.includes('Only you so far')");
    await a.click("[data-tab=share]");
    await a.click("#live");
    await a.until("!location.search.includes('live')");
    assert.deepEqual(a.trouble, []);
    await a.close();
  });

  test("keeps its story straight when people change their minds", async () => {
    const page = await browser.open(`${site}/?seed=first`);
    const seed = () => page.run("new URLSearchParams(location.search).get('seed')");
    await page.key("r", "KeyR");
    await page.until("!location.search.includes('seed=first')");
    await page.click("[data-tab=share]");
    await page.click("#live");
    await page.until("live?.ready", "inside");
    await page.run("history.back()"); // out of a shared well, to another world
    await page.until("document.getElementById('seed').value === 'first'");
    assert.equal(await seed(), "first");
    assert.equal(await page.inside("live"), null);
    await page.run("for (let i = 0; i < 5; i += 1) document.getElementById('live').click()"); // in, out, in, out, in
    await page.until("live?.checked > 1", "inside");
    assert.match(await page.run("document.getElementById('liveState').textContent"), /Only you so far.*In step/);
    await page.click("#live");
    await page.run("document.getElementById('seed').focus(); document.getElementById('seed').select()");
    await page.send("Input.insertText", { text: "x".repeat(9000) });
    await page.until("new URLSearchParams(location.search).get('seed').startsWith('xxxx')");
    await page.run("document.getElementById('seed').select()");
    await page.send("Input.insertText", { text: "é".repeat(64) });
    await page.run("document.getElementById('seed').blur()");
    assert.equal(await page.run("document.getElementById('seed').value"), "é".repeat(32), "the field shows what the engine keeps");
    await page.send("Page.navigate", { url: `${site}/?seed=${"y".repeat(5000)}&mode=nope&intensity=-7&palette=nope` });
    await page.until("document.documentElement.dataset.ready === 'yes' && location.search.includes('yyyy')");
    assert.deepEqual(page.trouble, []);
    await page.close();
  });

  test("comes back when the graphics card has let go of it", async () => {
    const page = await browser.open(`${site}/?seed=card`);
    await page.until("engine.tick > 60", "inside");
    await page.inside("(window.card = scene.gl.getExtension('WEBGL_lose_context')).loseContext()");
    await page.until("scene.lost", "inside");
    await page.key("2", "Digit2"); // another world in the meantime
    await page.until("!location.search.includes('mode=orbit')");
    page.trouble.length = 0; // Chrome itself reports the loss
    await page.run("window.card.restoreContext()");
    await page.until("!scene.lost && engine.tick > 150", "inside");
    const { hot } = await page.colors();
    assert.ok(hot > 0.02, `${(hot * 100).toFixed(1)}% of the picture glows`);
    assert.deepEqual(page.trouble, []);
    await page.close();
  });

  test("fits every screen, with the whole well in view and nothing covered", async () => {
    const page = await browser.open(`${site}/?seed=fit`);
    for (const [width, height, mobile] of [[320, 568, true], [390, 664, true], [390, 844, true], [844, 390, true], [568, 320, true], [768, 1024, true], [1024, 768, false], [1280, 600, false], [1280, 720, false], [1920, 1080, false]]) {
      await page.size(width, height, mobile);
      await page.until(`innerWidth === ${width} && innerHeight === ${height}`);
      await page.run("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))))"); // let the page notice
      const name = `${width}×${height}`;
      await page.until("Math.abs(scene.shift[3] - scene.free.h) < 0.004 && Math.abs(scene.shift[2] - scene.free.w) < 0.004", "inside");
      const report = await page.inside(`(() => {
        const rim = Array.from({ length: 24 }, (_, i) => scene.project([Math.cos(i / 24 * 6.2832) * 1.05, 0.05, Math.sin(i / 24 * 6.2832) * 1.05]))
        const covered = [...document.querySelectorAll('button, a, input[type=text], input[type=range], .modes label')].filter((n) => n.offsetParent).filter((n) => {
          const r = n.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
          return r.left < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5 || !top || !(n.contains(top) || top.contains(n))
        }).map((n) => n.id || n.textContent)
        const words = ['name', 'tagline', 'hint'].map((id) => document.getElementById(id)).filter((n) => n.offsetParent).map((n) => n.getBoundingClientRect())
        const gaps = Array.from({ length: engine.bodyCount }, (_, i) => engine.bodies.subarray(i * engine.bodyStride / 4)).flatMap(([bx, by, bz]) => {
          const p = scene.project([bx, by, bz]), px = p.x * innerWidth, py = p.y * innerHeight
          return words.filter((r) => px > r.left && px < r.right).map((r) => py - r.bottom)
        })
        return { gap: Math.round(Math.min(999, ...gaps)), wide: document.documentElement.scrollWidth - innerWidth, covered, open: scene.free, rim: [Math.min(...rim.map((p) => p.x)), Math.max(...rim.map((p) => p.x)), Math.min(...rim.map((p) => p.y)), Math.max(...rim.map((p) => p.y))] }
      })()`);
      assert.deepEqual([report.wide <= 0, report.covered], [true, []], name);
      if (height > 400) assert.ok(report.gap > 0, `${name}: a crystal sits on the words, ${-report.gap} pixels deep`);
      const { open: { x, y, w, h }, rim: [left, right, top, bottom] } = report;
      assert.ok(left > x && right < x + w && top > 0 && bottom < y + h, `${name}: the well leaves the picture ${JSON.stringify(report)}`);
    }
    assert.deepEqual(page.trouble, []);
    await page.close();
  });

  test("every control has a name, and text stands out enough to read", async () => {
    const page = await browser.open(`${site}/`);
    const { nodes } = await page.send("Accessibility.getFullAXTree");
    const controls = nodes.filter((n) => !n.ignored && ["button", "textbox", "slider", "checkbox", "radio", "link"].includes(n.role?.value));
    assert.ok(controls.length > 15);
    assert.deepEqual(controls.filter((n) => !n.name?.value).map((n) => n.role.value), []);
    const worst = await page.run(`(() => {
      const css = getComputedStyle(document.documentElement), light = (v) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(css.getPropertyValue(v).trim().slice(i, i + 2), 16) / 255).map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
      const ratio = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
      return { text: Math.min(ratio('--text', '--plate'), ratio('--quiet', '--plate'), ratio('--quiet', '--steel'), ratio('--text', '--seam'), ratio('--deep', '--text')), edges: Math.min(ratio('--edge', '--steel'), ratio('--focus', '--steel')) }
    })()`);
    assert.ok(worst.text >= 4.5 && worst.edges >= 3, JSON.stringify(worst));
    await page.close();
  });

  test("still draws the well where there is no WebGL2", async () => {
    const page = await browser.open(`${site}/?seed=flat`, { first: "const real = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return kind === 'webgl2' ? null : real.call(this, kind, ...rest) }; window.requestAnimationFrame = (f) => setTimeout(() => f(performance.now()), 33)" }); // and 30 frames a second, as on a phone saving power
    await page.until("engine.tick > 200", "inside");
    const { hot } = await page.colors();
    assert.ok(hot > 0.02, `${(hot * 100).toFixed(1)}% of the picture glows`);
    await page.until("performance.now() > 6000");
    assert.equal(await page.inside("scene.quality"), 1);
    await page.mouse("mousePressed", 640, 300, 1);
    await page.mouse("mouseReleased", 640, 300);
    assert.equal(await page.run("document.getElementById('flatNote').hidden"), false);
    assert.deepEqual(page.trouble, []);
    await page.close();
  });

  test("holds still for people who asked for less motion", async () => {
    const page = await browser.open("about:blank", { ready: false });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await page.send("Page.navigate", { url: `${site}/?seed=calm` });
    await page.until("document.documentElement.dataset.ready === 'yes'");
    assert.equal(await page.run("document.getElementById('pause').textContent"), "Play");
    await page.until("performance.now() > 0 && engine.stats[0] > 0.8", "inside");
    await sleep(3200);
    const tick = await page.inside("engine.tick");
    await sleep(300);
    assert.equal(await page.inside("engine.tick"), tick);
    await page.close();
  });

  test("works from plain files under a sub-path, as on GitHub Pages", async () => {
    const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".wasm": "application/wasm" };
    const plain = http.createServer((q, s) => {
      const name = new URL(q.url, "http://x").pathname.replace(/^\/cpp-fantastic-website\//, "") || "index.html";
      const file = join(root, "public", name);
      if (!q.url.startsWith("/cpp-fantastic-website/") || !existsSync(file)) { s.writeHead(404); s.end(); return; }
      s.writeHead(200, { "content-type": types[extname(file)] }); s.end(readFileSync(file));
    });
    await new Promise((resolve) => plain.listen(0, "127.0.0.1", resolve));
    const page = await browser.open(`http://127.0.0.1:${plain.address().port}/cpp-fantastic-website/?seed=pages`);
    await page.until("engine.tick > 60", "inside");
    await page.click("[data-tab=share]");
    assert.equal(await page.run("document.getElementById('live').hidden"), true);
    assert.match(await page.run("document.getElementById('liveNote').textContent"), /no server behind it/);
    await page.click("[data-tab=engine]");
    await sleep(400);
    assert.deepEqual(page.trouble, []);
    await page.close();
    plain.close();
  });
});
