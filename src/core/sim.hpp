#pragma once
// The molten well: a lava surface, crystals hanging over it, pulses running along their links, and meteors that land.
// One step is one 60 Hz tick. The same seed and the same inputs give the same bytes on every platform.
#include "packets.hpp"

namespace aster::core {

inline constexpr i32 kGrid = 128;
inline constexpr i32 kCells = kGrid * kGrid;
inline constexpr u32 kMaxVents = 9, kMaxPulses = 32, kMaxHands = 8, kMaxEmbers = 16384;

// Crystals, laid out so the page can hand this memory straight to the GPU as instance data.
struct Body { float x, y, z, glow, vx, vy, vz, size, hx, hy, hz, phase; i32 kind, color; };
struct Bond { i32 a, b; float rest, pull; };
struct Pulse { i32 bond, forward; float t, speed; };
struct Vent { float radius, angle, turn, reach, beat, power; };
struct Meteor { i32 wait, flight; float sx, sy, sz, tx, tz, hue; };
struct Hand { i32 body; float x, y, z; };
struct Strike { float x, z, power; u32 tick; };

// Everything two machines must agree on. Fixed-width members with no padding and no pointers, so the bytes can be
// hashed, sent to a late joiner and copied back.
struct World {
    Rng rng;
    u32 tick, id, body_count, bond_count, pulse_count, vent_count, strike_count;
    float pace;
    float heat[kCells], u[kCells], v[kCells], pressure[kCells], wave[kCells], wave_was[kCells];
    Body bodies[kMaxNodes];
    Bond bonds[kMaxLinks];
    Pulse pulses[kMaxPulses];
    Vent vents[kMaxVents];
    Hand hands[kMaxHands];
    Strike strikes[8];
    Meteor meteor;
};
static_assert(sizeof(World) == sizeof(Rng) + 32 + 6 * 4 * kCells + sizeof(Body) * kMaxNodes + sizeof(Bond) * kMaxLinks +
              sizeof(Pulse) * kMaxPulses + sizeof(Vent) * kMaxVents + sizeof(Hand) * kMaxHands + sizeof(Strike) * 8 +
              sizeof(Meteor), "World must not contain padding");

class Sim {
public:
    World w;
    float lava[kCells * 4];  // heat, flow x, flow z, height: uploaded as one RGBA texture
    float stats[6];          // peak heat, mean heat, flow speed, crystal speed, link strain, live glow

    void init(const Mission& m) {
        zero(&w, sizeof w);
        w.rng = Rng(fnv64("sim", 3, m.id));
        w.id = m.id;
        w.pace = 0.55f + static_cast<float>(m.cfg.tempo) * 0.009f;
        for (i32 y = 0; y < kGrid; ++y) {
            for (i32 x = 0; x < kGrid; ++x) {
                const float dx = at(x), dz = at(y);
                inside_[y * kGrid + x] = dx * dx + dz * dz < 0.94f * 0.94f ? 1.0f : 0.0f;
            }
        }
        open_cells_ = 0;
        for (const float cell : inside_) open_cells_ += cell;

        w.vent_count = static_cast<u32>(3 + m.cfg.intensity / 17);
        for (u32 i = 0; i < w.vent_count; ++i) {
            Vent& t = w.vents[i];
            t.radius = f(w.rng.span(0.10, 0.62));
            t.angle = f((i + w.rng.unit() * 0.7) * kTau / w.vent_count);
            t.turn = f((w.rng.unit() - 0.5) * 0.0016);
            t.reach = f(w.rng.span(0.11, 0.09));
            t.beat = f(w.rng.unit() * kTau);
            t.power = f(0.55 + m.cfg.intensity * 0.006 + w.rng.unit() * 0.25);
        }
        w.body_count = m.node_count;
        for (u32 i = 0; i < m.node_count; ++i) {
            const MissionNode& n = m.nodes[i];
            Body& b = w.bodies[i];
            b.x = b.hx = f((n.x - 0.5) * 1.9);
            b.y = b.hy = f(0.30 + n.y * 0.95);
            b.z = b.hz = f((n.z - 0.5) * 1.9);
            b.size = f(0.020 + n.size * 0.0028 + n.energy * 0.00012);
            b.glow = f(n.energy * 0.008);
            b.phase = f(n.phase);
            b.kind = n.kind;
            b.color = static_cast<i32>(2 + i % 5);
        }
        w.bond_count = m.link_count;
        for (u32 i = 0; i < m.link_count; ++i) {
            const MissionLink& l = m.links[i];
            const Body &a = w.bodies[l.a], &b = w.bodies[l.b];
            w.bonds[i] = {l.a, l.b, length(b.x - a.x, b.y - a.y, b.z - a.z), f(l.strength * 0.000016)};
        }
        w.pulse_count = min2(static_cast<u32>(6 + m.cfg.density / 4), kMaxPulses);
        for (u32 i = 0; i < w.pulse_count; ++i) {
            Pulse& p = w.pulses[i];
            p.bond = static_cast<i32>(w.rng.below(w.bond_count));
            p.forward = static_cast<i32>(w.rng.below(2));
            p.t = f(w.rng.unit());
            p.speed = f(w.rng.span(0.007, 0.012));
        }
        for (Hand& h : w.hands) h.body = -1;
        w.meteor.wait = w.rng.range(180, 420);
        pack();
    }

    void step() {
        ++w.tick;
        feed_vents();
        flow();
        ripple();
        swing();
        run_pulses();
        fly_meteor();
    }

    // Hammer the surface at (x, z). Power is clamped so no input can blow the simulation up.
    void strike(float x, float z, float power) {
        if (!(x > -2 && x < 2 && z > -2 && z < 2 && power > 0 && power < 100)) return;  // written so that NaN fails too
        power = clamp3(power, 0.05f, 1.5f);
        w.strikes[w.strike_count % 8] = {x, z, power, w.tick};
        ++w.strike_count;
        splat(x, z, 0.13f, [&](i32 i, float dx, float dz, float k) {
            w.heat[i] = min2(w.heat[i] + power * 1.3f * k, 2.5f);
            w.u[i] += dx * power * 9.0f * k;
            w.v[i] += dz * power * 9.0f * k;
            w.wave[i] -= power * 0.55f * k;
        });
        for (u32 i = 0; i < w.body_count; ++i) {
            Body& b = w.bodies[i];
            const float dx = b.x - x, dz = b.z - z;
            const float k = power / (1.0f + (dx * dx + dz * dz) * 14.0f + b.y * b.y * 2.0f);
            b.vy += k * 0.034f;
            b.vx += dx * k * 0.03f;
            b.vz += dz * k * 0.03f;
            b.glow = min2(b.glow + k * 0.9f, 2.0f);
        }
    }

    // Hold crystal `body` at a point. A body below zero lets go.
    void grab(u32 slot, i32 body, float x, float y, float z) {
        if (slot >= kMaxHands) return;
        const bool ok = body >= 0 && body < static_cast<i32>(w.body_count) && x > -9 && x < 9 && y > -9 && y < 9 && z > -9 && z < 9;
        w.hands[slot] = {ok ? body : -1, ok ? clamp3(x, -1.6f, 1.6f) : 0, ok ? clamp3(y, 0.05f, 2.2f) : 0, ok ? clamp3(z, -1.6f, 1.6f) : 0};
    }

    u64 hash() const { return fnv64(&w, sizeof w); }

    float heat_at(float x, float z) const {
        const i32 cx = cell(x), cz = cell(z);
        return w.heat[cz * kGrid + cx];
    }

    // Refresh the texture and the readouts. Reads the world, never changes it.
    void pack() {
        float peak = 0, sum = 0, speed = 0;
        for (i32 i = 0; i < kCells; ++i) {
            lava[i * 4] = w.heat[i];
            lava[i * 4 + 1] = w.u[i];
            lava[i * 4 + 2] = w.v[i];
            lava[i * 4 + 3] = w.wave[i];
            peak = max2(peak, w.heat[i]);
            sum += w.heat[i];
            speed += sqrt1(w.u[i] * w.u[i] + w.v[i] * w.v[i]);
        }
        float motion = 0, glow = 0, strain = 0;
        for (u32 i = 0; i < w.body_count; ++i) {
            const Body& b = w.bodies[i];
            motion += length(b.vx, b.vy, b.vz);
            glow += b.glow;
        }
        for (u32 i = 0; i < w.bond_count; ++i) {
            const Bond& k = w.bonds[i];
            const Body &a = w.bodies[k.a], &b = w.bodies[k.b];
            const float d = length(b.x - a.x, b.y - a.y, b.z - a.z) - k.rest;
            strain += d < 0 ? -d : d;
        }
        const float n = static_cast<float>(max2(w.body_count, 1u));
        stats[0] = peak;
        stats[1] = sum / open_cells_;
        stats[2] = speed / open_cells_;
        stats[3] = motion / n;
        stats[4] = strain / static_cast<float>(max2(w.bond_count, 1u));
        stats[5] = glow / n;
    }

private:
    static float f(double v) { return static_cast<float>(v); }
    static float at(i32 c) { return (static_cast<float>(c) + 0.5f) * (2.0f / kGrid) - 1.0f; }
    static i32 cell(float v) { return static_cast<i32>(clamp3((v + 1.0f) * (kGrid / 2), 0.0f, static_cast<float>(kGrid - 1))); }
    static float length(float x, float y, float z) { return sqrt1(x * x + y * y + z * z); }
    static void zero(void* mem, u32 size) { for (u32 i = 0; i < size; ++i) static_cast<u8*>(mem)[i] = 0; }

    // Calls fn(cell, dx, dz, falloff) for every open cell within `reach`.
    template <class F> void splat(float x, float z, float reach, F fn) {
        const i32 x0 = max2(cell(x - reach), 1), x1 = min2(cell(x + reach), kGrid - 2);
        const i32 z0 = max2(cell(z - reach), 1), z1 = min2(cell(z + reach), kGrid - 2);
        const float inv = 1.0f / (reach * reach);
        for (i32 cz = z0; cz <= z1; ++cz) {
            for (i32 cx = x0; cx <= x1; ++cx) {
                const i32 i = cz * kGrid + cx;
                const float dx = at(cx) - x, dz = at(cz) - z;
                const float k = 1.0f - (dx * dx + dz * dz) * inv;
                if (k > 0 && inside_[i] > 0) fn(i, dx, dz, k * k);
            }
        }
    }

    void feed_vents() {
        for (float& s : source_) s = 0;
        float total = 0;
        for (u32 n = 0; n < w.vent_count; ++n) {
            Vent& t = w.vents[n];
            t.angle += t.turn * w.pace;
            t.beat += 0.021f * w.pace;
            if (t.beat > static_cast<float>(kTau)) t.beat -= static_cast<float>(kTau);
            const float x = f(cosine(t.angle)) * t.radius, z = f(sine(t.angle)) * t.radius;
            const float push = t.power * (0.72f + 0.28f * f(sine(t.beat)));
            splat(x, z, t.reach, [&](i32 i, float, float, float k) {
                w.heat[i] += (1.25f * push - w.heat[i]) * 0.09f * k;
                source_[i] += 0.085f * push * w.pace * k;
                total += 0.085f * push * w.pace * k;
            });
        }
        sink_ = total / open_cells_;  // what rises at the vents sinks everywhere else
    }

    void flow() {
        // Carry flow and heat along the flow.
        for (i32 y = 1; y < kGrid - 1; ++y) {
            for (i32 x = 1; x < kGrid - 1; ++x) {
                const i32 i = y * kGrid + x;
                if (inside_[i] == 0) { nu_[i] = nv_[i] = nh_[i] = 0; continue; }
                const float fx = clamp3(static_cast<float>(x) - w.u[i], 1.0f, kGrid - 2.001f);
                const float fy = clamp3(static_cast<float>(y) - w.v[i], 1.0f, kGrid - 2.001f);
                const i32 ix = static_cast<i32>(fx), iy = static_cast<i32>(fy);
                const float s = fx - static_cast<float>(ix), t = fy - static_cast<float>(iy);
                const float a = (1 - s) * (1 - t), b = s * (1 - t), c = (1 - s) * t, d = s * t;
                const i32 k = iy * kGrid + ix;
                nu_[i] = (w.u[k] * a + w.u[k + 1] * b + w.u[k + kGrid] * c + w.u[k + kGrid + 1] * d) * 0.994f;
                nv_[i] = (w.v[k] * a + w.v[k + 1] * b + w.v[k + kGrid] * c + w.v[k + kGrid + 1] * d) * 0.994f;
                nh_[i] = w.heat[k] * a + w.heat[k + 1] * b + w.heat[k + kGrid] * c + w.heat[k + kGrid + 1] * d;
            }
        }
        // Solve for the pressure that makes the flow spread from the vents and nowhere else.
        for (i32 y = 1; y < kGrid - 1; ++y) {
            for (i32 x = 1; x < kGrid - 1; ++x) {
                const i32 i = y * kGrid + x;
                const float spread = 0.5f * (nu_[i + 1] - nu_[i - 1] + nv_[i + kGrid] - nv_[i - kGrid]);
                want_[i] = (spread - source_[i] + sink_) * inside_[i];
            }
        }
        for (int pass = 0; pass < 8; ++pass) {
            relax(w.pressure, swap_);
            relax(swap_, w.pressure);
        }
        for (i32 y = 1; y < kGrid - 1; ++y) {
            for (i32 x = 1; x < kGrid - 1; ++x) {
                const i32 i = y * kGrid + x;
                w.u[i] = clamp3(nu_[i] - 0.5f * (w.pressure[i + 1] - w.pressure[i - 1]), -4.0f, 4.0f) * inside_[i];
                w.v[i] = clamp3(nv_[i] - 0.5f * (w.pressure[i + kGrid] - w.pressure[i - kGrid]), -4.0f, 4.0f) * inside_[i];
                const float h = nh_[i];
                w.heat[i] = max2(h - 0.0007f - 0.0042f * h * h, 0.0f);
            }
        }
    }
    void relax(const float* from, float* to) const {
        for (i32 y = 1; y < kGrid - 1; ++y) {
            for (i32 x = 1; x < kGrid - 1; ++x) {
                const i32 i = y * kGrid + x;
                to[i] = (from[i - 1] + from[i + 1] + from[i - kGrid] + from[i + kGrid] - want_[i]) * 0.25f;
            }
        }
    }

    void ripple() {
        for (i32 y = 1; y < kGrid - 1; ++y) {
            for (i32 x = 1; x < kGrid - 1; ++x) {
                const i32 i = y * kGrid + x;
                const float around = w.wave[i - 1] + w.wave[i + 1] + w.wave[i - kGrid] + w.wave[i + kGrid] - 4 * w.wave[i];
                swap_[i] = (w.wave[i] + (w.wave[i] - w.wave_was[i]) * 0.985f + around * 0.16f) * 0.996f * inside_[i];
            }
        }
        for (i32 i = 0; i < kCells; ++i) w.wave_was[i] = w.wave[i];
        for (i32 y = 1; y < kGrid - 1; ++y) {
            for (i32 x = 1; x < kGrid - 1; ++x) w.wave[y * kGrid + x] = swap_[y * kGrid + x];
        }
    }

    void swing() {
        for (u32 i = 0; i < w.bond_count; ++i) {
            const Bond& k = w.bonds[i];
            Body &a = w.bodies[k.a], &b = w.bodies[k.b];
            const float dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
            const float len = max2(length(dx, dy, dz), 0.0001f);
            const float pull = (len - k.rest) / len * k.pull;
            a.vx += dx * pull; a.vy += dy * pull; a.vz += dz * pull;
            b.vx -= dx * pull; b.vy -= dy * pull; b.vz -= dz * pull;
        }
        for (const Hand& h : w.hands) {
            if (h.body < 0) continue;
            Body& b = w.bodies[h.body];
            b.vx = (b.vx + (h.x - b.x) * 0.05f) * 0.82f;
            b.vy = (b.vy + (h.y - b.y) * 0.05f) * 0.82f;
            b.vz = (b.vz + (h.z - b.z) * 0.05f) * 0.82f;
            b.glow = min2(b.glow + 0.03f, 1.6f);
        }
        for (u32 i = 0; i < w.body_count; ++i) {
            Body& b = w.bodies[i];
            b.phase += 0.011f * w.pace;
            if (b.phase > static_cast<float>(kTau)) b.phase -= static_cast<float>(kTau);
            b.vx = (b.vx + (b.hx - b.x) * 0.0021f) * 0.984f;
            b.vy = (b.vy + (b.hy - b.y) * 0.0021f + heat_at(b.x, b.z) * 0.00022f + f(sine(b.phase)) * 0.00006f) * 0.984f;
            b.vz = (b.vz + (b.hz - b.z) * 0.0021f) * 0.984f;
            b.x += clamp3(b.vx, -0.2f, 0.2f);
            b.y = max2(b.y + clamp3(b.vy, -0.2f, 0.2f), 0.04f);
            b.z += clamp3(b.vz, -0.2f, 0.2f);
            b.glow *= 0.986f;
        }
    }

    void run_pulses() {
        for (u32 i = 0; i < w.pulse_count; ++i) {
            Pulse& p = w.pulses[i];
            p.t += p.speed * w.pace;
            if (p.t < 1) continue;
            p.t = 0;
            const Bond& done = w.bonds[p.bond];
            const i32 here = p.forward != 0 ? done.b : done.a;
            w.bodies[here].glow = min2(w.bodies[here].glow + 0.55f, 1.8f);
            u32 seen = 0;  // pick evenly among the links that touch this crystal
            for (u32 k = 0; k < w.bond_count; ++k) {
                if (w.bonds[k].a != here && w.bonds[k].b != here) continue;
                if (w.rng.below(++seen) == 0) { p.bond = static_cast<i32>(k); p.forward = w.bonds[k].a == here ? 1 : 0; }
            }
        }
    }

    void fly_meteor() {
        Meteor& m = w.meteor;
        if (m.flight > 0) {
            if (--m.flight == 0) {
                strike(m.tx, m.tz, 1.1f);
                m.wait = static_cast<i32>(static_cast<float>(w.rng.range(420, 900)) / w.pace);
            }
            return;
        }
        if (--m.wait > 0) return;
        const double around = w.rng.unit() * kTau, out = sqrt1(w.rng.unit()) * 0.78, from = w.rng.unit() * kTau;
        m.tx = f(cosine(around) * out);
        m.tz = f(sine(around) * out);
        m.sx = f(cosine(from) * 5.5);
        m.sz = f(sine(from) * 5.5);
        m.sy = f(w.rng.span(4.2, 1.8));
        m.hue = f(w.rng.unit());
        m.flight = kFlight;
    }

public:
    static constexpr i32 kFlight = 84;

private:
    float inside_[kCells];
    float open_cells_ = 0, sink_ = 0;  // all-zero defaults keep the state out of the .wasm file
    float source_[kCells], want_[kCells], swap_[kCells], nu_[kCells], nv_[kCells], nh_[kCells];
};

// Sparks off the surface. Decoration only: they read the world and are left out of its hash, so a phone may run fewer.
class Embers {
public:
    float data[kMaxEmbers * 4];  // x, y, z, life
    u32 count = 0;

    void init(u32 wanted, u32 id) {
        count = min2(wanted, kMaxEmbers);
        rng_ = Rng(fnv64("embers", 6, id));
        for (float& d : data) d = 0;
        seen_ = 0;
    }
    void step(const Sim& sim) {
        const World& w = sim.w;
        u32 burst = 0;
        const Strike* hit = nullptr;
        if (w.strike_count != seen_) {
            seen_ = w.strike_count;
            hit = &w.strikes[(seen_ - 1) % 8];
            burst = static_cast<u32>(hit->power * static_cast<float>(count) * 0.09f);
        }
        for (u32 i = 0; i < count; ++i) {
            float* p = data + i * 4;
            float* v = vel_ + i * 4;
            if (p[3] > 0) {
                v[0] += jitter(0.00030f);
                v[2] += jitter(0.00030f);
                v[1] = v[1] * 0.994f + v[3];
                p[0] += v[0]; p[1] += v[1]; p[2] += v[2];
                p[3] -= fade_[i];
                if (p[1] < 0) p[3] = 0;
            } else if (burst > 0) {
                --burst;
                {
                    const float dx = jitter(0.10f), dz = jitter(0.10f), vx = jitter(0.022f), vy = 0.012f + noise() * 0.026f * hit->power, vz = jitter(0.022f);
                    born(i, hit->x + dx, hit->z + dz, vx, vy, vz, -0.00042f);
                }
            } else {
                const float x = noise() * 2 - 1, z = noise() * 2 - 1;
                if (x * x + z * z > 0.86f) continue;
                const float h = sim.heat_at(x, z);
                if (noise() < h * h * 0.05f) {
                    const float vx = jitter(0.002f), vy = 0.0026f + noise() * 0.0045f, vz = jitter(0.002f);
                    born(i, x, z, vx, vy, vz, 0.000012f);
                }
            }
        }
    }

private:
    float noise() { return static_cast<float>(rng_.next() >> 8) * (1.0f / 16777216.0f); }
    float jitter(float width) { return (noise() - 0.5f) * width; }
    void born(u32 i, float x, float z, float vx, float vy, float vz, float lift) {
        float* p = data + i * 4;
        float* v = vel_ + i * 4;
        p[0] = x; p[1] = 0.01f; p[2] = z; p[3] = 1;
        v[0] = vx; v[1] = vy; v[2] = vz; v[3] = lift;
        fade_[i] = 0.0035f + noise() * 0.011f;
    }
    Rng rng_;
    u32 seen_ = 0;
    float vel_[kMaxEmbers * 4];
    float fade_[kMaxEmbers];
};

}  // namespace aster::core
