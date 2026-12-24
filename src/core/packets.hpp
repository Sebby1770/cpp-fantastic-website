#pragma once
// Every seeded endpoint. `render()` is the single entry point: the server hands it a request target and so does the
// browser, so a packet cannot depend on which side produced it.
#include "json.hpp"

namespace aster::core {

// ---- query strings -----------------------------------------------------------------------------------------

inline int hex_digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

struct Query {
    Str raw;

    static void decode(Str in, Out& out) {
        for (u32 i = 0; i < in.n; ++i) {
            if (in[i] == '%' && i + 2 < in.n && hex_digit(in[i + 1]) >= 0 && hex_digit(in[i + 2]) >= 0) {
                out.put(static_cast<char>(hex_digit(in[i + 1]) * 16 + hex_digit(in[i + 2])));
                i += 2;
            } else {
                out.put(in[i] == '+' ? ' ' : in[i]);
            }
        }
    }
    // Decodes the last value given for `key`. False when the key is absent.
    bool get(Str key, Out& out) const {
        bool found = false;
        for (Str rest = raw; rest.n > 0;) {
            const Str pair = rest.first(rest.find('&'));
            rest = rest.from(pair.n + 1);
            const Str name = pair.first(pair.find('='));
            char mem[32];
            Out k(mem, sizeof mem);
            decode(name, k);
            if (k.overflow || !(k.view() == key)) continue;
            out.n = 0;
            out.overflow = false;
            decode(pair.from(name.n + 1), out);
            found = true;
        }
        return found;
    }
    // Anything that is not a whole number falls back to the default; numbers outside the range are clamped.
    i32 integer(Str key, i32 fallback, i32 lo, i32 hi) const {
        char mem[24];
        Out out(mem, sizeof mem);
        if (!get(key, out) || out.overflow || out.n == 0) return fallback;
        const bool negative = mem[0] == '-';
        i64 value = 0;
        for (u32 i = negative || mem[0] == '+' ? 1 : 0; i < out.n; ++i) {
            if (mem[i] < '0' || mem[i] > '9') return fallback;
            value = min2<i64>(value * 10 + (mem[i] - '0'), 1000000000);
        }
        if (out.n == 1 && (negative || mem[0] == '+')) return fallback;
        return static_cast<i32>(clamp3<i64>(negative ? -value : value, lo, hi));
    }
};

// A seed keeps at most 64 bytes and is never cut in the middle of a character.
struct Seed {
    char mem[256];
    u32 n = 0;
    explicit Seed(const Query& q) {
        Out out(mem, sizeof mem);
        q.get("seed", out);
        const Str all = out.view();
        while (n < all.n) {
            const u32 len = max2(1u, utf8_len(all, n));
            if (n + len > 64) break;
            n += len;
        }
        if (n == 0) { out.n = 0; out.put("sebby"); n = 5; }
    }
    Str str() const { return Str(mem, n); }
};

// ---- catalogue ---------------------------------------------------------------------------------------------

struct Preset { Str id, label, description, seed; i32 intensity, tempo, density; };
inline constexpr Preset kPresets[] = {
    {"orbit", "Orbit", "Balanced routes with readable movement.", "sebby-orbit", 68, 54, 72},
    {"bloom", "Bloom", "Dense color, high energy, and wider clusters.", "bloom-signal", 82, 48, 88},
    {"forge", "Forge", "Sharper tension with faster route pressure.", "forge-line", 76, 74, 66},
    {"night", "Night", "Slower motion and sparse late-session focus.", "night-map", 46, 34, 42},
    {"pulse", "Pulse", "Rhythmic bursts with tight clusters and high tempo.", "pulse-core", 88, 81, 58},
    {"drift", "Drift", "Slow lateral wander with sparse luminous fields.", "drift-field", 38, 22, 54},
};
inline constexpr u32 kModes = 6;

struct Palette { Str id; Str colors[7]; };
inline constexpr Palette kPalettes[] = {
    {"emberglass", {"#080908", "#f7f0df", "#10b8a6", "#ef5e4d", "#f2b544", "#8c6cf5", "#77c66e"}},
    {"tidewire", {"#071013", "#edf7f2", "#1f8fb3", "#ff6b57", "#d9b847", "#4bbf83", "#d46fb0"}},
    {"citrus-noir", {"#0b0b10", "#fff4ce", "#95d839", "#ff5d35", "#49a7ff", "#b877ff", "#f1c232"}},
    {"violet-oxide", {"#100c13", "#f3efe7", "#b888ff", "#d85f7d", "#43c6a8", "#f0aa3b", "#6ea8fe"}},
    {"nova-pulse", {"#12060c", "#f6e6ef", "#ff3d81", "#39d0ff", "#ffe16a", "#b388ff", "#4dffc0"}},
    {"driftwood", {"#0a1014", "#e4eef2", "#6aa7c8", "#c48b5a", "#9ad0b1", "#7a8cff", "#d2c4a8"}},
};
inline constexpr u32 kPaletteCount = 6;

template <u32 N> constexpr u32 count_of(const Str (&)[N]) { return N; }

// ---- mission -----------------------------------------------------------------------------------------------

struct Config {
    Seed seed;
    i32 mode = 0;
    i32 intensity, tempo, density;
    explicit Config(const Query& q)
        : seed(q), intensity(q.integer("intensity", 68, 1, 100)), tempo(q.integer("tempo", 54, 1, 100)),
          density(q.integer("density", 72, 1, 100)) {
        char mem[16];
        Out out(mem, sizeof mem);
        q.get("mode", out);
        for (u32 i = 0; i < out.n; ++i) {
            if (mem[i] >= 'A' && mem[i] <= 'Z') mem[i] = static_cast<char>(mem[i] + 32);
        }
        for (u32 i = 0; i < kModes; ++i) {
            if (!out.overflow && out.view() == kPresets[i].id) mode = static_cast<i32>(i);
        }
    }
    Str mode_id() const { return kPresets[mode].id; }
    // The text every world hangs from: "seed:mode:intensity:tempo:density". Unchanged since 1.x, and so is shortId.
    void key(Out& o) const {
        o.put(seed.str());
        o.put(':');
        o.put(mode_id());
        const i32 dials[] = {intensity, tempo, density};
        for (const i32 v : dials) { o.put(':'); put_int(o, v); }
    }
};

inline Rng seeded(Str domain, Str seed, i32 n) {
    char mem[16];
    Out digits(mem, sizeof mem);
    put_int(digits, n);
    u64 h = fnv64(domain.p, domain.n);
    h = fnv64(":", 1, h);
    h = fnv64(seed.p, seed.n, h);
    h = fnv64(":", 1, h);
    return Rng(fnv64(mem, digits.n, h));
}

inline constexpr u32 kMaxNodes = 48;
inline constexpr u32 kMaxLinks = 84;
inline constexpr Str kKinds[] = {"core", "relay", "forge", "beacon"};
inline constexpr Str kNamesA[] = {"Velvet", "Copper", "Solar", "Nocturne", "Meridian", "Echo", "Glass", "Kinetic", "Civic", "Prism", "Nimbus", "Helix"};
inline constexpr Str kNamesB[] = {"Observatory", "Relay", "Garden", "Cartograph", "Engine", "Harbor", "Foundry", "Signal", "Atelier", "Beacon", "Vault", "Array"};
inline constexpr Str kWeather[] = {"clear signal", "charged air", "useful tension", "clean pressure", "late-night focus", "bright friction", "pulse weather", "slow drift"};
inline constexpr Str kTaglines[] = {
    "A living map for turning scattered sparks into a launchable shape.",
    "A quiet command surface for seeing momentum before it becomes obvious.",
    "A cinematic forge for tracing the route from instinct to shipped work.",
    "A signal garden where ideas, risks, and next moves move in one rhythm.",
    "A native C++ atlas that makes the invisible structure of a project glow.",
    "An observatory for watching a constellation assemble itself in real time."};
inline constexpr Str kPriorities[] = {
    "Prototype the interaction that makes the whole idea feel inevitable",
    "Name the one metric that proves the signal is real",
    "Polish the path from first touch to visible result",
    "Keep the surface dense, calm, and quick to scan",
    "Ship a tiny loop that feels complete in the hand",
    "Use motion only where it clarifies state",
    "Turn the riskiest assumption into a small live test",
    "Make the strongest visual moment carry useful information"};
inline constexpr Str kNotes[] = {
    "The center cluster is strong enough to become the first demo moment.",
    "The route map favors one decisive release over a wide feature spread.",
    "Momentum rises when the interface gives immediate visual feedback.",
    "The quietest risk is discoverability; make the first action unmistakable.",
    "There is enough visual identity here to support a memorable product name.",
    "The densest nodes should become the first three build tickets."};
inline constexpr Str kStages[] = {"Spark", "Shape", "Wire", "Stress", "Reveal", "Launch", "Echo"};
inline constexpr Str kMetricNames[] = {"Velocity", "Clarity", "Wonder", "Tension", "Finish"};

struct MissionNode { double x, y, z; i32 size, energy; double phase; i32 kind; };
struct MissionLink { i32 a, b, strength; };

struct Mission {
    Config cfg;
    u32 id = 0;
    u32 name_a = 0, name_b = 0, tagline = 0, weather = 0, palette = 0;
    i32 metrics[5];
    u32 priorities[8] = {0, 1, 2, 3, 4, 5, 6, 7};
    u32 notes[6] = {0, 1, 2, 3, 4, 5};
    i32 stage_score[7], stage_minutes[7];
    MissionNode nodes[kMaxNodes];
    MissionLink links[kMaxLinks];
    u32 node_count = 0, link_count = 0;
    double rings[5][5];

    explicit Mission(const Query& q) : cfg(q) {
        char mem[128];
        Out key(mem, sizeof mem);
        cfg.key(key);
        id = fnv32(key.view());
        Rng rng(fnv64(mem, key.n));
        name_a = rng.below(count_of(kNamesA));
        name_b = rng.below(count_of(kNamesB));
        tagline = rng.below(count_of(kTaglines));
        weather = rng.below(count_of(kWeather));
        const i32 base[5] = {44 + cfg.intensity / 2, 50 + cfg.tempo / 3, 48 + (cfg.intensity + cfg.density) / 5,
                             30 + (100 - cfg.tempo) / 4, 38 + (cfg.tempo + cfg.density) / 5};
        for (u32 i = 0; i < 5; ++i) metrics[i] = clamp3(base[i] + rng.range(-9, 14), 1, 99);
        rng.shuffle(priorities, 8);
        for (i32 i = 0; i < 7; ++i) {
            stage_score[i] = clamp3(42 + i * 7 + cfg.intensity / 9 + rng.range(-9, 14), 1, 99);
            stage_minutes[i] = 9 + i * 6 + cfg.tempo / 10;
        }
        rng.shuffle(notes, 6);
        const Str mode = cfg.mode_id();
        palette = static_cast<u32>(fnv64(cfg.seed.str().p, cfg.seed.n, fnv64(mode.p, mode.n)) % kPaletteCount);
        place_nodes(rng);
        connect(rng);
        for (i32 i = 0; i < 5; ++i) {
            for (int axis = 0; axis < 3; ++axis) rings[i][axis] = rng.span(0.08, 0.84);
            rings[i][3] = 0.16 + 0.05 * i + (cfg.density % 8) / 100.0;
            rings[i][4] = rng.span(0.18, 0.6);
        }
    }

private:
    void place_nodes(Rng& rng) {
        node_count = static_cast<u32>(20 + cfg.density / 5 + cfg.intensity / 12);
        for (u32 i = 0; i < node_count; ++i) {
            const double t = static_cast<double>(i) / (node_count - 1);
            const double a = rng.unit(), b = rng.unit(), c = rng.unit();
            double x = 0.5, y = 0.5, z = 0.5;
            switch (cfg.mode) {
                case 0: {  // orbit: a loose ring
                    const double angle = t * kTau + a * 0.35, r = 0.18 + 0.28 * b;
                    x += cosine(angle) * r; y += (c - 0.5) * 0.3; z += sine(angle) * r;
                    break;
                }
                case 1: {  // bloom: an even disc that domes toward the middle
                    const double angle = a * kTau, r = sqrt1(b) * 0.42;
                    x += cosine(angle) * r; y += (c - 0.5) * 0.3 + (0.42 - r) * 0.6; z += sine(angle) * r;
                    break;
                }
                case 2:  // forge: one long wave
                    x = 0.12 + t * 0.76 + (a - 0.5) * 0.08; y += sine(t * 9.0) * 0.22 + (b - 0.5) * 0.08;
                    z += cosine(t * 6.0) * 0.26 + (c - 0.5) * 0.08;
                    break;
                case 3:  // night: two quiet groups
                    x = 0.14 + a * 0.28 + (i % 2) * 0.44; y = 0.2 + b * 0.6; z = 0.24 + c * 0.52;
                    break;
                case 4: {  // pulse: four shells
                    const double angle = t * 2 * kTau + a * 0.4, r = 0.12 + (i % 4) * 0.1;
                    x += cosine(angle) * r; y += sine(t * 8.0) * 0.16 + (b - 0.5) * 0.06; z += sine(angle) * r;
                    break;
                }
                default:  // drift: three wandering lanes
                    x = 0.1 + t * 0.8 + (a - 0.5) * 0.06; y = 0.22 + (i % 3) * 0.24 + b * 0.1; z = 0.2 + c * 0.6;
            }
            MissionNode& node = nodes[i];
            node.x = clamp3(x, 0.0, 1.0);
            node.y = clamp3(y, 0.0, 1.0);
            node.z = clamp3(z, 0.0, 1.0);
            node.size = 3 + static_cast<i32>(rng.below(8));
            node.energy = rng.range(28, 99);
            node.phase = rng.unit() * kTau;
            node.kind = static_cast<i32>(rng.below(4));
        }
    }
    void connect(Rng& rng) {
        const u32 wanted = min2(node_count + static_cast<u32>(cfg.density) / 3, kMaxLinks);
        for (u32 tries = 0; link_count < wanted && tries < wanted * 4; ++tries) {
            const i32 a = static_cast<i32>(rng.below(node_count));
            const i32 b = (a + rng.range(1, 7)) % static_cast<i32>(node_count);
            const i32 strength = rng.range(24, 99);
            bool seen = false;
            for (u32 k = 0; k < link_count; ++k) {
                seen = seen || (links[k].a == a && links[k].b == b) || (links[k].a == b && links[k].b == a);
            }
            if (!seen) links[link_count++] = {a, b, strength};
        }
    }
};

// ---- writers -----------------------------------------------------------------------------------------------

inline void write_config(Json& j, const Config& c) {
    j.kv("seed", c.seed.str()).kv("mode", c.mode_id()).kv("intensity", c.intensity).kv("tempo", c.tempo).kv("density", c.density);
}

inline Str short_id(char (&mem)[8], u32 id) {
    Out o(mem, 8);
    put_hex(o, id, 8);
    return o.view();
}

inline void write_mission(const Query& q, Json& j) {
    const Mission m(q);
    char id[8];
    j.obj().kv("app", "AsterForge").kv("shortId", short_id(id, m.id));
    write_config(j, m.cfg);
    char name[32];
    Out n(name, sizeof name);
    n.put(kNamesA[m.name_a]);
    n.put(' ');
    n.put(kNamesB[m.name_b]);
    j.kv("missionName", n.view()).kv("tagline", kTaglines[m.tagline]).kv("weather", kWeather[m.weather]);
    j.key("metrics").arr();
    for (u32 i = 0; i < 5; ++i) j.obj().kv("label", kMetricNames[i]).kv("value", m.metrics[i]).kv("unit", "%").end_obj();
    j.end_arr().key("priorities").arr();
    for (u32 i = 0; i < 5; ++i) j.val(kPriorities[m.priorities[i]]);
    j.end_arr().key("waypoints").arr();
    for (u32 i = 0; i < 7; ++i) {
        j.obj().kv("label", kStages[i]).kv("minutes", m.stage_minutes[i]).kv("score", m.stage_score[i]).end_obj();
    }
    j.end_arr().key("notes").arr();
    for (u32 i = 0; i < 3; ++i) j.val(kNotes[m.notes[i]]);
    j.end_arr().key("palette").arr();
    for (const Str color : kPalettes[m.palette].colors) j.val(color);
    j.end_arr().kv("paletteName", kPalettes[m.palette].id).key("nodes").arr();
    for (u32 i = 0; i < m.node_count; ++i) {
        const MissionNode& p = m.nodes[i];
        j.obj().kv("x", p.x).kv("y", p.y).kv("z", p.z).kv("size", p.size).kv("energy", p.energy);
        j.kv("phase", p.phase).kv("kind", p.kind).end_obj();
    }
    j.end_arr().key("links").arr();
    for (u32 i = 0; i < m.link_count; ++i) j.arr().val(m.links[i].a).val(m.links[i].b).val(m.links[i].strength).end_arr();
    j.end_arr().key("rings").arr();
    for (i32 i = 0; i < 5; ++i) {
        const double* r = m.rings[i];
        j.obj().kv("x", r[0]).kv("y", r[1]).kv("z", r[2]).kv("radius", r[3]).kv("speed", r[4]).kv("color", 2 + i).end_obj();
    }
    char sig[160];
    Out s(sig, sizeof sig);
    s.put(m.cfg.seed.str());
    s.put(" / ");
    s.put(m.cfg.mode_id());
    s.put(" / ");
    s.put(kWeather[m.weather]);
    j.end_arr().kv("signature", s.view()).end_obj();
}

inline void write_share(const Query& q, Json& j) {
    const Config c(q);
    char mem[128], id[8], path[320];
    Out key(mem, sizeof mem);
    c.key(key);
    Out p(path, sizeof path);
    p.put("/?seed=");
    for (u32 i = 0; i < c.seed.n; ++i) {
        const char ch = c.seed.mem[i];
        const bool plain = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' || ch == '.' || ch == '~';
        if (plain) { p.put(ch); continue; }
        p.put('%');
        p.put("0123456789ABCDEF"[static_cast<u8>(ch) >> 4]);
        p.put("0123456789ABCDEF"[static_cast<u8>(ch) & 15]);
    }
    p.put("&mode=");
    p.put(c.mode_id());
    p.put("&intensity=");
    put_int(p, c.intensity);
    p.put("&tempo=");
    put_int(p, c.tempo);
    p.put("&density=");
    put_int(p, c.density);
    j.obj().kv("shortId", short_id(id, fnv32(key.view()))).kv("path", p.view()).key("config").obj();
    write_config(j, c);
    j.end_obj().end_obj();
}

inline void write_sky(const Query& q, Json& j) {
    const Seed seed(q);
    const i32 layers = q.integer("layers", 4, 1, 8);
    Rng rng = seeded("sky", seed.str(), layers);
    const Palette& palette = kPalettes[fnv32(seed.str()) % kPaletteCount];
    j.obj().kv("seed", seed.str()).key("layers").arr();
    for (i32 i = 0; i < layers; ++i) {
        j.obj().kv("id", i).kv("color", palette.colors[2 + i % 5]);
        j.kv("alpha", 0.10 + i * 0.03 + rng.unit() * 0.08).kv("scale", rng.span(0.9, 1.4)).kv("drift", rng.span(0.04, 0.18));
        j.key("blobs").arr();
        for (u32 left = 4 + rng.below(5); left > 0; --left) {
            j.obj().kv("x", rng.span(0.08, 0.84)).kv("y", rng.span(0.08, 0.84));
            j.kv("z", rng.span(0.08, 0.84)).kv("r", rng.span(0.12, 0.28)).kv("e", rng.span(0.35, 0.65)).end_obj();
        }
        j.end_arr().end_obj();
    }
    j.end_arr().end_obj();
}

inline void write_orbit(const Query& q, Json& j) {
    static constexpr Str names[] = {"Kepler", "Vesper", "Helion", "Nyx", "Iota", "Mir", "Calder", "Quill", "Sable", "Apex", "Lumen", "Rook"};
    const Seed seed(q);
    const i32 planets = q.integer("planets", 5, 1, 12);
    Rng rng = seeded("orbit", seed.str(), planets);
    const Palette& palette = kPalettes[(fnv32(seed.str()) >> 7) % kPaletteCount];
    j.obj().kv("seed", seed.str()).key("star").obj().kv("color", palette.colors[4]).kv("radius", rng.span(0.07, 0.04)).end_obj();
    j.key("planets").arr();
    for (i32 i = 0; i < planets; ++i) {
        j.obj().kv("name", names[i]).kv("radius", rng.span(0.018, 0.03)).kv("orbit", 0.22 + i * 0.12 + rng.unit() * 0.04);
        j.kv("period", 8.0 + i * 3.5 + rng.unit() * 6.0).kv("color", palette.colors[2 + i % 5]);
        j.kv("inclination", (rng.unit() - 0.5) * 0.45).key("moons").arr();
        for (u32 left = rng.below(3); left > 0; --left) {
            j.obj().kv("radius", rng.span(0.006, 0.01)).kv("orbit", rng.span(0.04, 0.05));
            j.kv("period", rng.span(2.0, 8.0)).kv("color", palette.colors[1]).end_obj();
        }
        j.end_arr().end_obj();
    }
    j.end_arr().end_obj();
}

inline void labelled(Out& o, Str name, i32 number) { o.n = 0; o.put(name); put_int(o, number); }

inline void write_constellation(const Query& q, Json& j) {
    static constexpr Str names[] = {"Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta", "Iota", "Kappa"};
    const Seed seed(q);
    const i32 points = q.integer("points", 24, 8, 80);
    Rng rng = seeded("constellation", seed.str(), points);
    char mem[24];
    Out label(mem, sizeof mem);
    j.obj().kv("seed", seed.str()).key("points").arr();
    for (i32 i = 0; i < points; ++i) {
        labelled(label, names[i % 10], i + 1);
        j.obj().kv("x", rng.span(0.06, 0.88)).kv("y", rng.span(0.06, 0.88)).kv("z", rng.span(0.06, 0.88));
        j.kv("label", label.view()).kv("mag", rng.span(0.35, 0.65)).end_obj();
    }
    j.end_arr().key("edges").arr();
    for (i32 left = points + points / 3; left > 0; --left) {
        const i32 a = static_cast<i32>(rng.below(static_cast<u32>(points)));
        j.arr().val(a).val((a + rng.range(1, 5)) % points).end_arr();
    }
    j.end_arr().end_obj();
}

inline void write_eclipse(const Query& q, Json& j) {
    const Seed seed(q);
    const i32 rays = q.integer("rays", 12, 6, 36);
    Rng rng = seeded("eclipse", seed.str(), rays);
    j.obj().kv("seed", seed.str()).kv("phase", rng.span(0.2, 0.6)).kv("umbra", rng.span(0.07, 0.05)).key("corona").arr();
    for (i32 i = 0; i < rays; ++i) {
        j.obj().kv("angle", rng.unit()).kv("length", rng.span(0.18, 0.55)).kv("width", rng.span(0.012, 0.035));
        j.kv("hue", static_cast<i32>(rng.below(40))).end_obj();
    }
    j.end_arr().end_obj();
}

inline void write_meteors(const Query& q, Json& j) {
    const Seed seed(q);
    const i32 count = q.integer("count", 16, 4, 48);
    Rng rng = seeded("meteors", seed.str(), count);
    j.obj().kv("seed", seed.str()).kv("count", count).kv("radiant", rng.unit()).key("meteors").arr();
    for (i32 i = 0; i < count; ++i) {
        j.obj().kv("x", rng.unit()).kv("y", rng.unit()).kv("angle", rng.unit()).kv("length", rng.span(0.08, 0.22));
        j.kv("speed", rng.span(0.4, 1.6)).kv("hue", rng.range(12, 47)).end_obj();
    }
    j.end_arr().end_obj();
}

inline void write_aurora(const Query& q, Json& j) {
    const Seed seed(q);
    const i32 bands = q.integer("bands", 5, 3, 12);
    Rng rng = seeded("aurora", seed.str(), bands);
    j.obj().kv("seed", seed.str()).kv("bands", bands).kv("glow", rng.span(0.2, 0.6)).key("curtains").arr();
    for (i32 i = 0; i < bands; ++i) {
        j.obj().kv("y", rng.span(0.08, 0.7)).kv("height", rng.span(0.06, 0.16)).kv("hue", rng.range(120, 199));
        j.kv("alpha", rng.span(0.25, 0.5)).kv("drift", rng.span(0.4, 1.4)).end_obj();
    }
    j.end_arr().end_obj();
}

inline void write_rings(const Query& q, Json& j) {
    const Seed seed(q);
    const i32 count = q.integer("count", 3, 2, 8);
    Rng rng = seeded("rings", seed.str(), count);
    j.obj().kv("seed", seed.str()).kv("count", count).kv("spin", rng.unit()).key("rings").arr();
    for (i32 i = 0; i < count; ++i) {
        j.obj().kv("radius", 0.18 + i * 0.07 + rng.unit() * 0.03).kv("width", rng.span(0.006, 0.018)).kv("tilt", rng.unit());
        j.kv("hue", rng.range(18, 53)).kv("gap", rng.span(0.01, 0.05)).end_obj();
    }
    j.end_arr().end_obj();
}

inline void write_beacons(const Query& q, Json& j) {
    static constexpr Str names[] = {"Cinder", "Quench", "Ember", "Slag", "Kiln", "Flare"};
    const Seed seed(q);
    const i32 count = q.integer("count", 5, 3, 16);
    Rng rng = seeded("beacons", seed.str(), count);
    char mem[24];
    Out label(mem, sizeof mem);
    j.obj().kv("seed", seed.str()).kv("count", count).kv("pulse", rng.span(0.4, 1.2)).key("beacons").arr();
    for (i32 i = 0; i < count; ++i) {
        labelled(label, names[i % 6], i + 1);
        j.obj().kv("x", rng.span(0.08, 0.84)).kv("y", rng.span(0.08, 0.84)).kv("mag", rng.span(0.35, 0.65));
        j.kv("hue", rng.range(16, 55)).kv("label", label.view()).end_obj();
    }
    j.end_arr().end_obj();
}

inline void write_presets(const Query&, Json& j) {
    j.obj().key("presets").arr();
    for (const Preset& p : kPresets) {
        j.obj().kv("id", p.id).kv("label", p.label).kv("description", p.description).kv("seed", p.seed);
        j.kv("intensity", p.intensity).kv("tempo", p.tempo).kv("density", p.density).end_obj();
    }
    j.end_arr().end_obj();
}

inline void write_catalog(const Query&, Json& j) {
    j.obj().kv("service", "AsterForge").kv("version", kVersion).key("modes").arr();
    for (const Preset& p : kPresets) j.obj().kv("id", p.id).kv("label", p.label).kv("description", p.description).end_obj();
    j.end_arr().key("palettes").arr();
    for (const Palette& p : kPalettes) {
        j.obj().kv("id", p.id).key("colors").arr();
        for (const Str color : p.colors) j.val(color);
        j.end_arr().end_obj();
    }
    j.end_arr().end_obj();
}

// ---- routes ------------------------------------------------------------------------------------------------

struct Param { Str name; i32 fallback, lo, hi; };  // hi == 0 marks a text parameter
struct Route {
    Str path, summary;
    void (*write)(const Query&, Json&);
    Param params[5];
};
#define ASTER_WORLD {{"seed", 0, 0, 0}, {"mode", 0, 0, 0}, {"intensity", 68, 1, 100}, {"tempo", 54, 1, 100}, {"density", 72, 1, 100}}
inline constexpr Route kRoutes[] = {
    {"/api/mission", "A whole world: nodes, links, palette and brief", write_mission, ASTER_WORLD},
    {"/api/share", "The canonical link and shortId for a world", write_share, ASTER_WORLD},
    {"/api/presets", "Six named starting points", write_presets, {}},
    {"/api/catalog", "Modes and palettes", write_catalog, {}},
    {"/api/sky", "Nebula layers", write_sky, {{"seed", 0, 0, 0}, {"layers", 4, 1, 8}}},
    {"/api/orbit", "A star with planets and moons", write_orbit, {{"seed", 0, 0, 0}, {"planets", 5, 1, 12}}},
    {"/api/constellation", "Named points and edges", write_constellation, {{"seed", 0, 0, 0}, {"points", 24, 8, 80}}},
    {"/api/eclipse", "Corona rays, phase and umbra", write_eclipse, {{"seed", 0, 0, 0}, {"rays", 12, 6, 36}}},
    {"/api/meteors", "A shower: radiant and streaks", write_meteors, {{"seed", 0, 0, 0}, {"count", 16, 4, 48}}},
    {"/api/aurora", "Curtains of light", write_aurora, {{"seed", 0, 0, 0}, {"bands", 5, 3, 12}}},
    {"/api/rings", "Planetary rings", write_rings, {{"seed", 0, 0, 0}, {"count", 3, 2, 8}}},
    {"/api/beacons", "Labelled lights around the well", write_beacons, {{"seed", 0, 0, 0}, {"count", 5, 3, 16}}},
};
#undef ASTER_WORLD
inline constexpr u32 kMaxPacket = 64 * 1024;

inline const Route* find_route(Str path) {
    for (const Route& r : kRoutes) {
        if (r.path == path) return &r;
    }
    return nullptr;
}

// "/api/mission?seed=x" in, JSON out. False when no packet lives at that path.
inline bool render(Str target, Out& out) {
    const u32 mark = target.find('?');
    const Route* route = find_route(target.first(mark));
    if (route == nullptr) return false;
    Json json(out);
    route->write(Query{target.from(mark + 1)}, json);
    return !out.overflow;
}

}  // namespace aster::core
