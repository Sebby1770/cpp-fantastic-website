// The browser's door into the engine. Built with `clang --target=wasm32 -nostdlib`: no Emscripten, no libc, no glue.
#include "../core/sim.hpp"

using namespace aster::core;

#define API(name) extern "C" __attribute__((export_name(#name)))
#ifndef ASTER_SOURCE_ID
#define ASTER_SOURCE_ID "unknown"
#endif

// The compiler may turn loops into these even without a C library.
extern "C" void* memset(void* to, int value, unsigned long n) { return __builtin_memset(to, value, n); }
extern "C" void* memcpy(void* to, const void* from, unsigned long n) { return __builtin_memcpy(to, from, n); }

static char g_in[4096];
static char g_out[kMaxPacket];
static Sim g_sim;
static Embers g_embers;

static Query query(u32 len) {
    const Str all(g_in, min2<u32>(len, sizeof g_in));
    return Query{all.from(all.find('?') + 1)};
}

API(input) char* input() { return g_in; }
API(input_size) u32 input_size() { return sizeof g_in; }
API(output) const char* output() { return g_out; }

// Text answers go to output(); the return value is their length, or 0 for an unknown path.
API(packet) u32 packet(u32 len) {
    Out out(g_out, sizeof g_out);
    return len <= sizeof g_in && render(Str(g_in, len), out) ? out.n : 0;
}
API(about) u32 about() {
    Out out(g_out, sizeof g_out);
    out.put(kVersion);
    out.put(' ');
    out.put(ASTER_SOURCE_ID);
    return out.n;
}

API(world_init) void world_init(u32 len, u32 embers) {
    const Mission mission(query(len));
    g_sim.init(mission);
    g_embers.init(embers, mission.id);
}
API(world_step) void world_step(u32 ticks, u32 with_embers) {
    for (u32 i = 0; i < ticks; ++i) {
        g_sim.step();
        if (with_embers != 0) g_embers.step(g_sim);
    }
}
API(world_pack) void world_pack() { g_sim.pack(); }
API(world_strike) void world_strike(float x, float z, float power) { g_sim.strike(x, z, power); }
API(world_grab) void world_grab(u32 slot, i32 body, float x, float y, float z) { g_sim.grab(slot, body, x, y, z); }
API(world_hash) u32 world_hash() {
    Out out(g_out, sizeof g_out);
    put_hex(out, g_sim.hash(), 16);
    return out.n;
}
API(world_heat) float world_heat(float x, float z) { return g_sim.heat_at(x, z); }
API(world_tick) u32 world_tick() { return g_sim.w.tick; }

// Memory the page reads directly.
API(world_state) World* world_state() { return &g_sim.w; }
API(world_state_size) u32 world_state_size() { return sizeof(World); }
API(lava) const float* lava() { return g_sim.lava; }
API(grid_size) u32 grid_size() { return static_cast<u32>(kGrid); }
API(stats) const float* stats() { return g_sim.stats; }
API(bodies) const Body* bodies() { return g_sim.w.bodies; }
API(body_count) u32 body_count() { return g_sim.w.body_count; }
API(body_stride) u32 body_stride() { return sizeof(Body); }
API(bonds) const Bond* bonds() { return g_sim.w.bonds; }
API(bond_count) u32 bond_count() { return g_sim.w.bond_count; }
API(pulses) const Pulse* pulses() { return g_sim.w.pulses; }
API(pulse_count) u32 pulse_count() { return g_sim.w.pulse_count; }
API(meteor) const Meteor* meteor() { return &g_sim.w.meteor; }
API(meteor_flight) i32 meteor_flight() { return Sim::kFlight; }
API(strike_count) u32 strike_count() { return g_sim.w.strike_count; }
API(embers) const float* embers() { return g_embers.data; }
API(ember_count) u32 ember_count() { return g_embers.count; }
