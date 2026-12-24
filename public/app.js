// The page: turns the address bar, the controls and the pointer into one molten world.
import { loadEngine } from "./engine.js";
import { LiveWell, OTHER_ENGINE } from "./live.js";

const $ = (id) => document.getElementById(id);
const TICK = 1000 / 60;
const SHELF = "asterforge-snapshots-v3"; // the 4.x key, so worlds saved then are still here
const LOOK = "asterforge-look";
const DIALS = ["intensity", "tempo", "density"];
const PACKETS = ["mission", "sky", "orbit", "constellation", "eclipse", "meteors", "aurora", "rings", "beacons"];
const LAYERS = { links: "Links", embers: "Embers", aurora: "Aurora", eclipse: "Eclipse", rings: "Ringed planet", planets: "Small planets", stars: "Stars", meteors: "Shooting stars", beacons: "Beacons", haze: "Heat haze", plain: "Simulation grid" };
const SPEEDS = [0.25, 1, 4];
const SHAPES = ["Octahedron", "Quartz point", "Cut gem", "Shard"];
const PEOPLE = [[0.25, 0.75, 1.6], [0.3, 1.5, 0.75], [1.3, 0.55, 1.5], [1.4, 1.2, 0.35], [0.2, 1.4, 1.4], [1.5, 0.5, 0.6], [0.75, 0.6, 1.7], [0.9, 1.4, 0.3]];
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const wide = matchMedia("(min-width: 1000px)");
const low = matchMedia("(max-width: 999.98px) and (max-height: 560px) and (orientation: landscape)"); // a phone on its side

const world = { seed: "", mode: "", intensity: 0, tempo: 0, density: 0 };
let engine, scene, catalog, mission, packets;
let palette = "";              // a palette chosen by hand, or "" for the world's own
let server = false;            // is a C++ server behind this page?
let live = null;               // the shared well, once joined
let paused = false, speed = 1;
let wake = 0, stir = 0;        // a paused well is drawn until `wake` and moves until `stir`
let panel = null;
let hold = null;               // what the pointer is doing

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const remember = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } };
const recall = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const redraw = (ms) => { wake = Math.max(wake, performance.now() + ms); };
const rouse = (ms) => { stir = Math.max(stir, performance.now() + ms); redraw(ms); };
const short = (text) => [...text].slice(0, 80).join(""); // the engine keeps fewer, but could not even read a novel
const later = (ms, fn) => { let timer; return (...args) => { clearTimeout(timer); timer = setTimeout(fn, ms, ...args); }; };

const quiet = later(3600, () => $("toast").classList.remove("on"));
function say(text) {
  $("toast").textContent = text;
  $("toast").classList.add("on");
  quiet();
}

// ---- Worlds -----------------------------------------------------------------------------------------------------

const query = () => new URLSearchParams(world).toString();
function link() {
  const params = new URLSearchParams(world);
  if (palette) params.set("palette", palette);
  if (live) params.set("live", "1");
  return `${location.origin}${location.pathname}?${params}`;
}

// Moves to another world. The engine has the last word on what a seed or a dial may be.
function forge(change, { history = "replace" } = {}) {
  const left = live;
  live = null;
  left?.close();
  Object.assign(world, engine.json("/api/share", { ...world, ...change }).config);
  build();
  if (history) window.history[`${history}State`](null, "", link());
  if (left) over("You left the shared well. This world is yours alone.");
}

function build() {
  packets = Object.fromEntries(PACKETS.map((name) => [name, engine.json(`/api/${name}`, world)]));
  mission = packets.mission;
  engine.start(world, innerWidth < 700 ? 5000 : 9000);
  engine.step(paused ? 300 : 30); // a paused world is seen a few seconds in, already molten
  stir = 0;
  redraw(900);
  letGo();
  paint();
  describe();
}

function paint() {
  const chosen = catalog.palettes.find((p) => p.id === palette);
  scene.load(engine, { ...packets, id: mission.shortId, palette: chosen?.colors ?? mission.palette });
}

function describe() {
  const name = $("name");
  if (name.textContent !== mission.missionName) {
    name.textContent = mission.missionName;
    name.classList.remove("forged");
    void name.offsetWidth; // start the animation again
    name.classList.add("forged");
  }
  $("tagline").textContent = mission.tagline;
  document.title = `${mission.missionName}: AsterForge`;
  if (document.activeElement !== $("seed")) $("seed").value = world.seed;
  for (const dial of DIALS) { $(dial).value = world[dial]; $(`${dial}Out`).textContent = world[dial]; }
  for (const input of $("modes").querySelectorAll("input")) input.checked = input.value === world.mode;

  $("priorities").replaceChildren(...mission.priorities.map((text) => el("li", { textContent: text })));
  $("notes").replaceChildren(...mission.notes.map((text) => el("li", { textContent: text })));
  const longest = Math.max(...mission.waypoints.map((w) => w.minutes));
  $("waypoints").replaceChildren(...mission.waypoints.map((w) => {
    const bar = el("i");
    bar.style.width = `${(w.minutes / longest) * 100}%`;
    return el("li", {}, w.label, el("span", { textContent: `${w.minutes} min` }), bar);
  }));
  const minutes = mission.waypoints.reduce((sum, w) => sum + w.minutes, 0);
  $("total").textContent = minutes < 60 ? `in ${minutes} minutes` : `in ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  $("link").value = link();
  prove();
}

function roll() {
  const metals = ["amber", "basalt", "cobalt", "copper", "ember", "flint", "garnet", "iron", "nickel", "obsidian", "ochre", "onyx", "pumice", "rust", "slag", "sulfur"];
  const things = ["anvil", "bellows", "caldera", "crown", "crucible", "furnace", "hearth", "kiln", "lantern", "mantle", "moon", "quarry", "river", "spire", "tide", "vent"];
  const [a, b, c] = crypto.getRandomValues(new Uint32Array(3));
  forge({ seed: `${metals[a % 16]}-${things[b % 16]}-${(c % 90) + 10}` }, { history: "push" });
}

// ---- Panels -----------------------------------------------------------------------------------------------------

function show(name) {
  panel = name;
  for (const button of document.querySelectorAll("[data-tab]")) button.setAttribute("aria-expanded", String(button.dataset.tab === name));
  for (const section of document.querySelectorAll(".sheet, .bench")) section.toggleAttribute("data-open", section.id === name);
  document.documentElement.toggleAttribute("data-sheet", Boolean(name) && name !== "tune");
  measure();
  if (name === "engine") prove();
  watchServer();
}

// Tells the scene which part of the page is not covered, so the well sits in the middle of that.
function measure() {
  if (!scene) return;
  const bench = $("tune").getBoundingClientRect(), tabs = document.querySelector(".tabs").getBoundingClientRect();
  const sheet = panel && panel !== "tune" ? $(panel).getBoundingClientRect() : null;
  document.documentElement.style.setProperty("--bench", `${Math.round(wide.matches ? bench.height : innerHeight - (low.matches ? tabs.top : sheet?.top ?? (panel ? bench.top : tabs.top)))}px`);
  if (wide.matches) {
    const y = innerWidth < 1200 || innerHeight < 681 ? 0.06 : 0; // clear of the words, which take more of a small window
    scene.free = { x: 0, y, w: (sheet?.left ?? innerWidth) / innerWidth, h: bench.top / innerHeight - y };
  } else if (low.matches) {
    scene.free = { x: 0, y: 0, w: (sheet ?? (panel ? bench : null))?.left / innerWidth || 1, h: tabs.top / innerHeight };
  } else {
    const top = Math.min($("hint").getBoundingClientRect().bottom, innerHeight * 0.3), bottom = sheet?.top ?? (panel ? bench.top : tabs.top);
    scene.free = { x: 0, y: (top * 0.8) / innerHeight, w: 1, h: Math.max(0.2, (bottom - top * 0.8) / innerHeight) };
  }
  resize();
}

function resize() {
  const dense = Math.min(devicePixelRatio || 1, 2) * scene.quality;
  scene.resize(Math.max(2, Math.round(innerWidth * dense)), Math.max(2, Math.round(innerHeight * dense)));
  redraw(900);
}

function choices(box, name, items, checked, choose) {
  box.replaceChildren(...items.map(({ value, label, extra = [], title = "" }) => {
    const input = el("input", { type: "radio", name, value, checked: value === checked });
    input.addEventListener("change", () => choose(value));
    return el("label", { title }, input, label, ...extra);
  }));
}

function furnish() {
  choices($("modes"), "mode", catalog.modes.map((m) => ({ value: m.id, label: m.label, title: m.description })), world.mode, (mode) => forge({ mode }));
  const chips = (colors) => el("span", { ariaHidden: "true" }, ...colors.slice(2).map((c) => { const i = el("i"); i.style.background = c; return i; }));
  const title = (id) => id.replace("-", " ").replace(/^./, (c) => c.toUpperCase());
  choices($("palettes"), "palette", [{ value: "", label: "This world's own" }, ...catalog.palettes.map((p) => ({ value: p.id, label: title(p.id), extra: [chips(p.colors)] }))], palette, (id) => {
    palette = id;
    paint();
    window.history.replaceState(null, "", link());
    $("link").value = link();
  });
  $("layers").replaceChildren(...Object.entries(LAYERS).filter(([key]) => key in scene.show).map(([key, label]) => {
    const input = el("input", { type: "checkbox", checked: scene.show[key] });
    input.dataset.layer = key;
    input.addEventListener("change", () => layer(key, input.checked));
    return el("label", {}, input, label);
  }));
  $("presets").replaceChildren(...engine.json("/api/presets").presets.map((p) => el("li", {}, opener(p.label, p.description, { ...p, mode: p.id }))));
  stock();
}

function layer(key, on) {
  if (!(key in scene.show)) return;
  scene.show[key] = on;
  $("layers").querySelector(`[data-layer="${key}"]`).checked = on;
  remember(LOOK, { ...scene.show, plain: false });
  redraw(100);
}

function opener(title, detail, to) {
  const button = el("button", { type: "button", className: "open" }, title, el("span", { textContent: detail }));
  button.addEventListener("click", () => forge(Object.fromEntries(Object.keys(world).map((key) => [key, to[key]])), { history: "push" }));
  return button;
}

const shelf = () => { const kept = recall(SHELF, []); return Array.isArray(kept) ? kept.filter((s) => s && typeof s.seed === "string").slice(0, 6) : []; };
function stock() {
  const kept = shelf();
  $("shelf").replaceChildren(...(kept.length ? kept.map((s) => {
    const drop = el("button", { type: "button", textContent: "Delete" });
    drop.setAttribute("aria-label", `Delete ${s.name}`);
    drop.addEventListener("click", () => { remember(SHELF, shelf().filter((k) => k.id !== s.id)); stock(); $("save").focus(); });
    return el("li", {}, opener(s.name ?? s.seed, `${s.seed}, ${s.mode}`, s), drop);
  }) : [el("li", { className: "empty", textContent: "Nothing saved yet. Worlds you save stay in this browser." })]));
}

function save() {
  const entry = { id: mission.shortId, name: mission.missionName, ...world };
  const kept = [entry, ...shelf().filter((s) => s.id !== entry.id)];
  if (!remember(SHELF, kept.slice(0, 6))) return say("This browser is not letting the page save. Copy the link instead.");
  stock();
  say(kept.length > 6 ? `Saved ${mission.missionName}. The oldest of seven made room.` : `Saved ${mission.missionName}.`);
}

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    say(done);
  } catch {
    say("The browser blocked copying. Select the link and copy it by hand.");
    $("link").select();
  }
}

async function picture() {
  const blob = await scene.picture(2560, 1440);
  resize();
  if (!blob) return say("The picture could not be made.");
  const url = URL.createObjectURL(blob);
  el("a", { href: url, download: `asterforge-${world.seed.replace(/[^\p{L}\p{N}]+/gu, "-") || "world"}.png` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  say("Picture saved.");
}

// ---- The engine panel: what the C++ is doing, and proof that it is the same C++ --------------------------------------

const facts = (box, pairs) => {
  if (box.children.length !== pairs.length * 2) box.replaceChildren(...pairs.flatMap(([name]) => [el("dt", { textContent: name }), el("dd")]));
  const cells = box.querySelectorAll("dd");
  pairs.forEach(([, value], i) => { if (cells[i].textContent !== value) cells[i].textContent = value; });
};

let proving = 0;
const prove = later(200, async () => {
  if (panel !== "engine") return;
  const mine = (proving += 1), asked = query();
  const names = [...PACKETS, "share", "presets", "catalog"];
  const rows = names.map((name) => {
    const body = engine.packet(`/api/${name}?${asked}`);
    const row = el("tr", {}, el("td", { textContent: `/api/${name}` }), el("td", { textContent: new Blob([body]).size.toLocaleString("en") }), el("td", { textContent: server ? "asking" : "none" }));
    return { name, body, row };
  });
  $("proof").replaceChildren(...rows.map((r) => r.row));
  $("proofNote").textContent = server ? "The same C++ runs on the server. Asking it for the same world, to compare every byte." : "This copy of the page has no server behind it, so there is nothing to compare with. Run the project's own server and this table checks every byte against it.";
  if (!server) return;
  let same = 0;
  for (const { name, body, row } of rows) {
    const there = await fetch(`/api/${name}?${asked}`).then((r) => (r.ok ? r.text() : null)).catch(() => null);
    if (mine !== proving) return;
    const cell = row.lastChild;
    cell.textContent = there === null ? "no answer" : there === body ? "identical" : "differs";
    cell.classList.toggle("differs", there !== null && there !== body);
    same += there === body ? 1 : 0;
  }
  $("proofNote").textContent = same === rows.length ? "The same C++ runs on the server. It was asked for the same world, and every byte matched." : `${same} of ${rows.length} answers matched the server's.`;
});

let stream = null;
function watchServer() {
  const wanted = server && panel === "engine" && !document.hidden;
  if (wanted && !stream) {
    stream = new EventSource("/api/stream");
    stream.addEventListener("telemetry", ({ data }) => {
      const t = JSON.parse(data);
      facts($("serverReadings"), [["Requests answered", t.requests.toLocaleString("en")], ["Slowest one in a hundred", `${t.p99.toFixed(2)} ms`], ["Shared wells open", String(t.wells)], ["People in them", String(t.people)], ["Running for", t.uptime_seconds < 120 ? `${t.uptime_seconds} s` : `${Math.floor(t.uptime_seconds / 60)} min`]]);
    });
  } else if (!wanted && stream) {
    stream.close();
    stream = null;
  }
  $("serverPart").hidden = !server;
}

const meter = { ticks: 0, busy: 0, frames: 0, since: performance.now() };
function read(now) {
  if (now - meter.since < 500) return;
  const seconds = (now - meter.since) / 1000;
  if (panel === "engine") {
    const [peak, mean, flow] = engine.stats;
    facts($("readings"), [
      ["Ticks per second", (meter.ticks / seconds).toFixed(0)],
      ["Time to work out a tick", meter.ticks ? `${(meter.busy / meter.ticks).toFixed(2)} ms` : "resting"],
      ["Frames per second", (meter.frames / seconds).toFixed(0)],
      ["Hottest lava", peak.toFixed(2)], ["Average heat", mean.toFixed(2)], ["Average flow", (flow * 60).toFixed(1)],
      ["Tick", engine.tick.toLocaleString("en")], ["World's fingerprint", engine.hash()],
    ]);
  }
  Object.assign(meter, { ticks: 0, busy: 0, frames: 0, since: now });
}

// ---- The shared well --------------------------------------------------------------------------------------------

function join() {
  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/well?${query()}`;
  engine.start(world, innerWidth < 700 ? 5000 : 9000);
  letGo();
  paused = false;
  let entered = false;
  live = new LiveWell(engine, url, {
    open() { entered = true; $("liveState").textContent = "You are in."; clock(); window.history.replaceState(null, "", link()); $("link").value = link(); },
    people(list) { company(list.length); },
    proof() { company(live.people.length); },
    close(code) {
      if (!live) return;
      live = null;
      over(code === 1013 ? "That well is full. Eight people fit in one." : code === 1001 ? "The server is shutting down. The well is yours alone now." : code === OTHER_ENGINE ? "The server runs a newer engine than this page. Reload the page to join." : entered ? "The connection dropped. The well is yours alone now." : "The shared well did not answer. Try again in a moment.");
    },
  });
  $("liveState").textContent = "Joining.";
  $("live").textContent = "Leave the shared well";
  paint();
}

function company(count) {
  const others = count - 1;
  const who = others < 1 ? "Only you so far. Send someone the link." : others === 1 ? "You and one other person." : `You and ${others} others.`;
  const proof = live.checked === 0 ? "" : live.drifted === 0 ? ` In step with the server, checked ${live.checked === 1 ? "once" : `${live.checked} times`}.` : ` Fell out of step ${live.drifted === 1 ? "once" : `${live.drifted} times`} and was put right.`;
  $("liveState").textContent = who + proof;
}

function leave(reason) {
  const well = live;
  live = null;
  well.close();
  over(reason);
}

function over(reason) {
  for (let slot = 0; slot < 8; slot += 1) engine.grab(slot, -1); // nobody else is here to let go
  $("live").textContent = "Join the shared well";
  $("liveState").textContent = reason;
  if (panel !== "share") say(reason);
  scene.marks = [];
  clock();
  window.history.replaceState(null, "", link());
  $("link").value = link();
}

// ---- Hands on the lava ------------------------------------------------------------------------------------------

function strike(x, z, power) {
  if (live) live.strike(x, z, power); else engine.strike(x, z, power);
  rouse(2600); // a paused well still answers a blow
  $("hint").classList.add("done");
}
function grab(body, [x, y, z]) {
  if (live) live.grab(body, x, y, z); else engine.grab(0, body, x, y, z);
  rouse(2600);
}
function letGo() {
  if (hold?.body >= 0) { if (live) live.release(); else engine.grab(0, -1); }
  hold = null;
  $("stage").classList.remove("holding");
}

function label(found) {
  const tag = $("tag");
  scene.hover = found?.body ?? -1;
  tag.hidden = !(found?.body >= 0);
  if (tag.hidden) return;
  const node = mission.nodes[found.body], links = mission.links.filter(([a, b]) => a === found.body || b === found.body).length;
  tag.replaceChildren(el("strong", { textContent: `${SHAPES[node.kind]} ${found.body + 1}` }), `energy ${node.energy}, ${links} link${links === 1 ? "" : "s"}`);
}

function follow() {
  const tag = $("tag");
  if (tag.hidden || scene.hover < 0) return;
  const at = (scene.hover * engine.bodyStride) / 4, b = engine.bodies;
  const p = scene.project([b[at], b[at + 1] + b[at + 7] * 1.9, b[at + 2]]);
  const x = Math.min(Math.max(8, p.x * innerWidth - tag.offsetWidth / 2), innerWidth - tag.offsetWidth - 8);
  tag.style.transform = `translate(${x.toFixed(1)}px, ${Math.max(8, p.y * innerHeight - tag.offsetHeight - 6).toFixed(1)}px)`;
}

function pointers() {
  const stage = $("stage"), down = new Map();
  let pinch = 0, pointed = 0;
  const spot = (e) => [e.clientX / innerWidth, e.clientY / innerHeight];
  const point = (x, z, on) => { if (live && (!on || performance.now() - pointed > 60)) { pointed = performance.now(); live.point(x, z, on); } };

  stage.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return;
    stage.setPointerCapture(e.pointerId);
    down.set(e.pointerId, e);
    letGo();
    label(null);
    if (down.size > 1) { pinch = 0; return; }
    const found = scene.pick(...spot(e), e.pointerType === "touch" ? 0.05 : 0.014);
    hold = { x: e.clientX, y: e.clientY, since: performance.now(), moved: false, lava: found?.lava ?? null, body: found?.body ?? -1, at: found?.at };
    if (hold.body >= 0) { label(found); grab(hold.body, hold.at); }
    stage.classList.toggle("holding", hold.body >= 0 || !hold.lava);
  });

  stage.addEventListener("pointermove", (e) => {
    if (down.size > 1 && down.has(e.pointerId)) {
      down.set(e.pointerId, e);
      const [a, b] = [...down.values()], gap = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (pinch) zoom(pinch / gap);
      pinch = gap;
      return;
    }
    if (!hold) {
      if (e.pointerType === "touch") return;
      const found = scene.pick(...spot(e));
      label(found);
      stage.classList.toggle("over-crystal", found?.body >= 0);
      stage.classList.toggle("over-lava", Boolean(found?.lava) && !(found.body >= 0));
      scene.pointer = found?.lava && !(found.body >= 0) ? found.lava : null;
      if (scene.pointer) point(scene.pointer.x, scene.pointer.z, true);
      redraw(200);
      return;
    }
    const last = down.get(e.pointerId) ?? e;
    down.set(e.pointerId, e);
    if (hold.body >= 0) return grab(hold.body, scene.drag(...spot(e), hold.at));
    if (!hold.moved && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) < (e.pointerType === "touch" ? 12 : 6)) return;
    hold.moved = true;
    hold.lava = null; // it was a look around, not a blow
    stage.classList.add("holding");
    look((last.clientX - e.clientX) * 0.0052, (e.clientY - last.clientY) * 0.0042);
  });

  const up = (e, done) => {
    down.delete(e.pointerId);
    if (down.size) return;
    if (done && hold?.lava && !hold.moved) strike(hold.lava.x, hold.lava.z, force(hold));
    letGo();
    if (e.pointerType === "touch") label(null);
  };
  stage.addEventListener("pointerup", (e) => up(e, true));
  stage.addEventListener("pointercancel", (e) => up(e, false));
  stage.addEventListener("pointerleave", () => { if (!hold) { label(null); scene.pointer = null; point(0, 0, false); } });
  stage.addEventListener("wheel", (e) => { e.preventDefault(); zoom(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * (e.ctrlKey ? 0.012 : 0.0022))); }, { passive: false });
  stage.addEventListener("contextmenu", (e) => { if (hold) e.preventDefault(); });
}

const force = (held) => 0.5 + Math.min(1, (performance.now() - held.since) / 1100);
function look(yaw, pitch) {
  scene.camera.yaw += yaw;
  scene.camera.pitch = Math.max(0.06, Math.min(1.35, scene.camera.pitch + pitch));
  scene.touched = performance.now();
  redraw(900);
}
function zoom(by) {
  scene.camera.zoom = Math.max(0.36, Math.min(2, scene.camera.zoom * by));
  scene.touched = performance.now();
  redraw(900);
}

function clock() {
  $("pause").textContent = paused ? "Play" : "Pause";
  $("speed").textContent = `${speed === 0.25 ? "¼" : speed}×`;
  $("speed").setAttribute("aria-label", `Speed ${speed}×`);
  $("pause").disabled = $("speed").disabled = Boolean(live); // the server keeps time in a shared well
}
function pause(on = !paused) {
  if (live) return say("The server keeps time in a shared well.");
  paused = on;
  stir = 0;
  clock();
}

function keys() {
  addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || $("help").open) return;
    const at = document.activeElement, typing = at?.matches?.('input[type="text"]');
    if (e.key === "Escape") {
      if (typing) at.blur();
      else if (panel && panel !== "tune") { const from = document.querySelector(`[data-tab="${panel}"]`); show(wide.matches ? null : "tune"); if (from.offsetParent) from.focus(); }
      return;
    }
    if (typing) return;
    const key = e.key.toLowerCase(), loose = at === document.body || at === $("stage");
    if (key === " " && loose) {
      e.preventDefault();
      if (e.repeat) return;
      const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * 0.6;
      strike(Math.cos(a) * r, Math.sin(a) * r, 1);
    } else if (key >= "1" && key <= "6" && catalog.modes[key - 1]) forge({ mode: catalog.modes[key - 1].id });
    else if (key === "?") $("help").showModal();
    else if (key === "r") roll();
    else if (key === "p") pause();
    else if (key === "g") layer("plain", !scene.show.plain);
    else if (key === "f") { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => say("This browser does not allow full screen.")); }
    else if (key === "a" || (loose && key === "arrowleft")) look(-0.12, 0);
    else if (key === "d" || (loose && key === "arrowright")) look(0.12, 0);
    else if (key === "w" || (loose && key === "arrowup")) look(0, 0.08);
    else if (key === "s" || (loose && key === "arrowdown")) look(0, -0.08);
    else if (key === "q") zoom(1.12);
    else if (key === "e") zoom(1 / 1.12);
  });
}

// ---- Time -------------------------------------------------------------------------------------------------------

// Frames arriving late? Try drawing fewer pixels, and keep to it only if that helped. A phone saving power shows
// 30 frames a second however little there is to draw, and should not turn blurry for nothing.
const pace = { sum: 0, frames: 0, before: 0, from: 1, rest: 0 };
function adapt(gap, now) {
  if (gap > 1000 || now < pace.rest) { pace.sum = pace.frames = 0; return; } // over a second was a sleeping tab
  pace.sum += gap;
  pace.frames += 1;
  if (pace.frames < 40 && pace.sum < 1500) return;
  const mean = pace.sum / pace.frames, before = pace.before;
  pace.sum = pace.frames = pace.before = 0;
  if (before && mean > before * 0.9) { // no better than it was
    scene.quality = pace.from;
    pace.rest = now + 30000;
    resize();
  } else if (mean > 21 && scene.quality > 0.3) {
    Object.assign(pace, { before: mean, from: scene.quality });
    scene.quality = Math.max(0.3, scene.quality * (mean > 60 ? 0.6 : 0.8));
    resize();
  }
}

let last = 0, debt = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const gap = now - last, ms = Math.min(gap, 100);
  last = now;
  meter.frames += 1;
  const moving = live || !paused || now < stir;
  if (!moving && now > wake) return;

  const start = performance.now();
  let ran = 0;
  if (live) ran = live.advance(ms, scene.show.embers);
  else if (moving) {
    debt += (ms / TICK) * (paused ? 1 : speed);
    ran = Math.min(Math.floor(debt), 12);
    debt = ran === 12 ? 0 : debt - ran;
    if (ran > 0) engine.step(ran, scene.show.embers);
  }
  engine.pack();
  meter.busy += performance.now() - start;
  meter.ticks += ran;

  if (!calm.matches && !paused && !hold && now - (scene.touched ?? -Infinity) > 6000) scene.camera.yaw += ms * 0.000022; // drift, until someone looks around
  scene.marks = [];
  if (hold?.lava && !hold.moved) {
    const k = force(hold) - 0.5;
    scene.marks.push({ ...hold.lava, radius: 0.26 - k * 0.14, ink: [1.6, 1.7, 1.8], strength: 0.5 + k, line: 0.10 + k * 0.16, fill: k * 0.25 });
  } else if (scene.pointer) scene.marks.push({ ...scene.pointer, radius: 0.12, ink: [0.7, 0.8, 0.9], strength: 0.55, line: 0.16 });
  if (live) for (const p of live.people) if (p.pointing && p.slot !== live.slot) scene.marks.push({ x: p.x, z: p.z, radius: 0.15, ink: PEOPLE[p.slot % 8], strength: 1, line: 0.2, fill: 0.2 });
  scene.draw(ms, { moving: Boolean(live) || !paused });
  follow();
  read(now);

  adapt(gap, now);
}

// ---- Beginning --------------------------------------------------------------------------------------------------

async function begin() {
  const response = await fetch("./engine.wasm");
  server = response.headers.has("X-AsterForge"); // only the C++ server sends this
  if (!response.ok) throw new Error(`engine.wasm: HTTP ${response.status}`);
  const code = await response.arrayBuffer();
  engine = await loadEngine(code);
  catalog = engine.json("/api/catalog");
  try {
    const { Scene } = await import("./scene.js");
    scene = new Scene($("stage"));
  } catch (reason) {
    console.info(String(reason));
    const { Flat } = await import("./flat.js");
    const fresh = $("stage").cloneNode(); // a canvas that has met WebGL cannot also be drawn on
    $("stage").replaceWith(fresh);
    scene = new Flat(fresh);
    $("flatNote").hidden = false;
  }
  for (const [key, on] of Object.entries(recall(LOOK, {}))) if (key in scene.show) scene.show[key] = Boolean(on);
  paused = calm.matches;

  const read = () => {
    const params = new URLSearchParams(location.search);
    palette = catalog.palettes.some((p) => p.id === params.get("palette")) ? params.get("palette") : "";
    return Object.fromEntries(Object.keys(world).filter((key) => params.has(key)).map((key) => [key, short(params.get(key))]));
  };
  Object.assign(world, engine.json("/api/share", read()).config);
  build();
  furnish();
  clock();
  show(wide.matches ? null : "tune");

  $("engineNote").textContent = `This page runs AsterForge ${engine.version}: ${Math.round(code.byteLength / 1024)} KB of C++ compiled to WebAssembly, built from source ${engine.source}.`;
  $("live").hidden = !server;
  $("liveNote").textContent = server ? "Up to eight people can work one well. Everyone's page runs the same simulation, and checks it against the server once a second." : "This copy of the page has no server behind it, so every well here is private. Run the project's own server to share one.";

  const plant = () => { const seed = short($("seed").value); if (seed.trim() && seed !== world.seed) forge({ seed }); };
  $("seed").addEventListener("input", later(260, plant));
  $("seed").addEventListener("change", () => { plant(); $("seed").value = world.seed; }); // as the engine keeps it, 64 bytes at most
  $("seed").addEventListener("keydown", (e) => { if (e.key === "Enter") $("seed").blur(); });
  $("roll").addEventListener("click", roll);
  for (const dial of DIALS) {
    const turned = later(110, () => forge({ [dial]: $(dial).value }));
    $(dial).addEventListener("input", () => { $(`${dial}Out`).textContent = $(dial).value; turned(); });
  }
  $("pause").addEventListener("click", () => pause());
  $("speed").addEventListener("click", () => { speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]; clock(); });
  for (const button of document.querySelectorAll("[data-tab]")) button.addEventListener("click", () => show(panel === button.dataset.tab ? null : button.dataset.tab));
  $("helpButton").addEventListener("click", () => $("help").showModal());
  $("save").addEventListener("click", save);
  $("copyLink").addEventListener("click", () => copy(link(), "Link copied."));
  $("copyData").addEventListener("click", () => copy(engine.packet(`/api/mission?${query()}`), "JSON copied."));
  $("picture").addEventListener("click", picture);
  $("live").addEventListener("click", () => (live ? leave("You left the shared well. This one is yours alone.") : join()));
  $("link").addEventListener("focus", () => $("link").select());

  pointers();
  keys();
  $("stage").addEventListener("webglcontextrestored", () => redraw(900));
  addEventListener("popstate", () => {
    forge(read(), { history: null });
    for (const choice of document.querySelectorAll('[name="palette"]')) choice.checked = choice.value === palette;
  });
  addEventListener("resize", measure);
  wide.addEventListener("change", () => show(wide.matches ? (panel === "tune" ? null : panel) : panel ?? "tune"));
  document.addEventListener("visibilitychange", watchServer);
  if (server && new URLSearchParams(location.search).get("live") === "1") join();
  requestAnimationFrame((now) => { last = now; frame(now); });
  document.documentElement.dataset.ready = "yes";
}

begin().catch((reason) => {
  console.error(reason);
  $("name").textContent = "The well did not light";
  $("tagline").textContent = `The C++ engine could not start: ${reason.message ?? reason}. Reload the page to try again.`;
  $("hint").hidden = true;
});

export { engine, scene, world, live }; // live bindings, so a test can look inside with import("./app.js")
