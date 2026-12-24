#pragma once
// Shared wells. Everyone on the same link is in the same room, and the server keeps its clock. It runs the same engine
// the page runs, but sends only what people did and on which tick. A page that replays those inputs holds the same
// world byte for byte, and a hash once a second proves it.
#include "../core/sim.hpp"
#include "../net/server.hpp"

#include <condition_variable>
#include <cstring>
#include <map>

namespace aster {

class Wells {
public:
    static constexpr std::size_t kMaxRooms = 8, kMaxPeople = core::kMaxHands;
    static constexpr unsigned kTicks = 3, kWarmUp = 240;  // three 60 Hz ticks every 50 ms
    static constexpr unsigned kMostWaiting = 512;         // messages from one page in one beat; a page dragging sends about four

    struct Line {  // how a well reaches people
        std::function<void(net::ConnId, std::shared_ptr<const std::string>)> send;
        std::function<void(net::ConnId, int code)> hang_up;
    };
    std::atomic<std::size_t> rooms{0}, people{0};

    ~Wells() { stop(); }
    void start(Line line) { line_ = std::move(line); thread_ = std::thread([this] { run(); }); }
    void stop() {
        {
            const std::lock_guard<std::mutex> lock(mutex_);
            stopping_ = true;
        }
        wake_.notify_all();
        if (thread_.joinable()) thread_.join();
    }

    // From any loop thread: leave a note and return at once.
    void open(net::ConnId id, const std::string& query) { note({Note::kOpened, id, query}); }
    void message(net::ConnId id, std::string_view data) {
        {
            const std::lock_guard<std::mutex> lock(mutex_);
            const unsigned waiting = ++waiting_[id];
            if (waiting <= kMostWaiting) notes_.push_back({Note::kSaid, id, std::string(data)});
            if (waiting != kMostWaiting + 1) return;  // no need to wake anyone: the next beat reads it
        }
        line_.hang_up(id, 1008);
    }
    void closed(net::ConnId id) { note({Note::kLeft, id, {}}); }

private:
    struct Note { enum Kind : char { kOpened, kSaid, kLeft } kind; net::ConnId id; std::string data; };
    struct Input { std::uint8_t kind, slot; std::int16_t body; float x, y, z; };  // kind 1: strike (y is power), 2: grab
    static_assert(sizeof(Input) == 16, "Input goes over the wire as it is");
    struct Person { net::ConnId id; std::uint8_t slot, pointing; int strikes; float x, z; };
    struct Room {
        std::unique_ptr<core::Sim> sim = std::make_unique<core::Sim>();
        std::vector<Person> people;
        std::vector<Input> inputs;
        std::vector<net::ConnId> joining;
        bool moved = false;  // someone's pointer did
        unsigned cold = kWarmUp;  // steps to go before anyone sees it: new worlds start cold
    };
    enum Kind : char { kWelcome = 1, kSteps = 2, kPeople = 3, kHash = 4 };

    void note(Note n) {
        {
            const std::lock_guard<std::mutex> lock(mutex_);
            notes_.push_back(std::move(n));
        }
        wake_.notify_one();
    }

    void run() {
        auto next = net::Clock::now();
        for (;;) {
            std::vector<Note> notes;
            {
                std::unique_lock<std::mutex> lock(mutex_);
                if (rooms_.empty()) {  // nobody here: sleep until somebody is
                    wake_.wait(lock, [this] { return stopping_ || !notes_.empty(); });
                    next = net::Clock::now();
                } else {
                    wake_.wait_until(lock, next, [this] { return stopping_; });
                }
                if (stopping_) return;
                notes.swap(notes_);
                waiting_.clear();
            }
            next += net::milliseconds(50);
            for (const Note& n : notes) read(n);
            for (auto it = rooms_.begin(); it != rooms_.end();) {
                Room& room = it->second;
                if (room.people.empty()) { it = rooms_.erase(it); continue; }
                if (room.cold == 0) beat(room);
                ++it;
            }
            // What is left of the beat goes to new wells, so that opening many cannot hold up the others.
            const auto enough = next - net::milliseconds(10);
            for (auto& [name, room] : rooms_) {
                while (room.cold > 0) {
                    room.sim->step();
                    --room.cold;
                    if (net::Clock::now() > enough) break;
                }
            }
            rooms = rooms_.size();
            if (net::Clock::now() > next + net::milliseconds(250)) next = net::Clock::now();  // fell behind: lose time, do not race to catch up
        }
    }

    void read(const Note& n) {
        if (n.kind == Note::kOpened) return welcome(n.id, n.data);
        const auto at = where_.find(n.id);
        if (at == where_.end()) return;
        Room& room = *at->second;
        const auto who = std::find_if(room.people.begin(), room.people.end(), [&](const Person& p) { return p.id == n.id; });
        if (n.kind == Note::kLeft) {
            room.inputs.push_back({2, who->slot, -1, 0, 0, 0});  // let go of whatever they held
            room.people.erase(who);
            room.moved = true;
            where_.erase(at);
            people = where_.size();
            return;
        }
        // Everything a page may say: [1] strike x z power, [2] grab body x y z, [3] pointer on x z, [4] start me again.
        const std::string& d = n.data;
        float f[3] = {};
        std::int16_t body = -1;
        const char verb = d.empty() ? '\0' : d[0];
        const std::size_t want = verb == 1 || verb == 2 ? 16 : verb == 3 ? 12 : verb == 4 ? 1 : 0;
        if (want == 0 || d.size() != want) return line_.hang_up(n.id, 1008);
        if (want >= 12) std::memcpy(f, d.data() + 4, want - 4);
        for (const float v : f) if (!(v > -100 && v < 100)) return;  // NaN lands here as well
        if (verb == 1) {
            if (++who->strikes <= 4) room.inputs.push_back({1, who->slot, 0, f[0], f[2], f[1]});
        } else if (verb == 2) {
            std::memcpy(&body, d.data() + 2, 2);
            Input* last = nullptr;
            for (Input& i : room.inputs) if (i.kind == 2 && i.slot == who->slot) last = &i;
            const Input now{2, who->slot, body, f[0], f[1], f[2]};
            if (last != nullptr && last->body == body) *last = now;  // only the newest position matters
            else if (room.inputs.size() < 200) room.inputs.push_back(now);
        } else if (verb == 3) {
            who->pointing = d[1] != 0;
            who->x = f[0];
            who->z = f[1];
            room.moved = true;
        } else if (std::find(room.joining.begin(), room.joining.end(), n.id) == room.joining.end()) {
            room.joining.push_back(n.id);
        }
    }

    void welcome(net::ConnId id, const std::string& query) {
        const core::Mission mission(core::Query{core::Str(query.data(), static_cast<core::u32>(query.size()))});
        char mem[256];
        core::Out key(mem, sizeof mem);
        mission.cfg.key(key);
        const std::string name(mem, key.n);
        auto at = rooms_.find(name);
        if (at == rooms_.end()) {
            if (rooms_.size() >= kMaxRooms) return line_.hang_up(id, 1013);
            at = rooms_.try_emplace(name).first;
            at->second.sim->init(mission);
        }
        Room& room = at->second;
        if (room.people.size() >= kMaxPeople) return line_.hang_up(id, 1013);
        std::uint8_t slot = 0;
        while (std::any_of(room.people.begin(), room.people.end(), [&](const Person& p) { return p.slot == slot; })) ++slot;
        room.people.push_back({id, slot, 0, 0, 0, 0});
        room.joining.push_back(id);
        room.moved = true;
        where_[id] = &room;  // map nodes never move
        people = where_.size();
    }

    // One beat of a room: newcomers get the whole world, then everyone gets the same steps.
    void beat(Room& room) {
        core::Sim& sim = *room.sim;
        for (const net::ConnId id : room.joining) {
            const auto who = std::find_if(room.people.begin(), room.people.end(), [&](const Person& p) { return p.id == id; });
            if (who == room.people.end()) continue;  // came and went between beats
            std::string body{kWelcome, static_cast<char>(who->slot), 0, 0};
            body.append(reinterpret_cast<const char*>(&sim.w), sizeof sim.w);
            send(id, body);
        }
        room.joining.clear();

        std::string steps{kSteps, static_cast<char>(kTicks), static_cast<char>(room.inputs.size() & 0xFF), static_cast<char>(room.inputs.size() >> 8)};
        steps.append(reinterpret_cast<const char*>(&sim.w.tick), 4);
        steps.append(reinterpret_cast<const char*>(room.inputs.data()), room.inputs.size() * sizeof(Input));
        for (const Input& i : room.inputs) {
            if (i.kind == 1) sim.strike(i.x, i.z, i.y); else sim.grab(i.slot, i.body, i.x, i.y, i.z);
        }
        room.inputs.clear();
        for (unsigned t = 0; t < kTicks; ++t) sim.step();
        for (Person& p : room.people) p.strikes = 0;
        tell(room, steps);

        if (sim.w.tick % 60 == 0) {
            const std::uint64_t hash = sim.hash();
            std::string proof{kHash, 0, 0, 0};
            proof.append(reinterpret_cast<const char*>(&sim.w.tick), 4);
            proof.append(reinterpret_cast<const char*>(&hash), 8);
            tell(room, proof);
        }
        if (room.moved) {
            std::string crowd{kPeople, static_cast<char>(room.people.size()), 0, 0};
            for (const Person& p : room.people) {
                crowd += {static_cast<char>(p.slot), static_cast<char>(p.pointing), 0, 0};
                crowd.append(reinterpret_cast<const char*>(&p.x), 4);
                crowd.append(reinterpret_cast<const char*>(&p.z), 4);
            }
            tell(room, crowd);
            room.moved = false;
        }
    }

    void send(net::ConnId id, const std::string& body) { line_.send(id, std::make_shared<const std::string>(net::ws_frame(net::WsOp::binary, body))); }
    void tell(const Room& room, const std::string& body) {
        const auto frame = std::make_shared<const std::string>(net::ws_frame(net::WsOp::binary, body));
        for (const Person& p : room.people) line_.send(p.id, frame);
    }

    Line line_;
    std::map<std::string, Room> rooms_;                 // the well thread's own; nothing else touches it
    std::unordered_map<net::ConnId, Room*> where_;      // likewise
    std::mutex mutex_;                                  // guards the three below
    std::vector<Note> notes_;
    std::unordered_map<net::ConnId, unsigned> waiting_;  // messages in notes_, by sender
    bool stopping_ = false;
    std::condition_variable wake_;
    std::thread thread_;
};

}  // namespace aster
