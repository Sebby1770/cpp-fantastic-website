// Runs the engine natively for tests/parity.test.mjs. One command per line on stdin, one line of output each:
//   packet <target>                      -> the JSON, or "-" for an unknown path
//   sim <ticks> <query>                  -> state hash after a fixed script of strikes and grabs
//   state                                -> size of the shared world in bytes
#include "core/sim.hpp"

#include <iostream>
#include <memory>
#include <sstream>
#include <string>

using namespace aster::core;

int main() {
    auto sim = std::make_unique<Sim>();
    auto mem = std::make_unique<char[]>(kMaxPacket);
    std::string line;
    while (std::getline(std::cin, line)) {
        std::istringstream in(line);
        std::string verb;
        in >> verb;
        Out out(mem.get(), kMaxPacket);
        if (verb == "packet") {
            const std::string target = line.substr(7);
            if (!render(Str(target.data(), static_cast<u32>(target.size())), out)) { out.n = 0; out.put('-'); }
        } else if (verb == "sim") {
            u32 ticks = 0;
            std::string query;
            in >> ticks >> query;
            sim->init(Mission(Query{Str(query.data(), static_cast<u32>(query.size()))}));
            for (u32 t = 0; t < ticks; ++t) {
                if (t % 97 == 40) sim->strike(static_cast<float>(t % 13) * 0.1f - 0.6f, static_cast<float>(t % 7) * 0.2f - 0.6f, 0.9f);
                if (t % 211 == 60) sim->grab(1, static_cast<i32>(t % 19), 0.3f, 1.1f, -0.2f);
                if (t % 211 == 150) sim->grab(1, -1, 0, 0, 0);
                sim->step();
            }
            put_hex(out, sim->hash(), 16);
        } else {
            put_int(out, static_cast<i64>(sizeof(World)));
        }
        std::cout.write(mem.get(), out.n) << '\n';
    }
}
