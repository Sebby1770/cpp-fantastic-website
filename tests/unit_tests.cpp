// What is easiest to check from the inside. The Node tests cover the rest from the outside.
#include "app/metrics.hpp"
#include "core/sim.hpp"
#include "net/server.hpp"

#include <cstdio>
#include <cstring>
#include <memory>

namespace {
int g_checks = 0, g_failed = 0;
void check(bool ok, const char* what, int line) {
    ++g_checks;
    if (!ok) { ++g_failed; std::printf("FAILED line %d: %s\n", line, what); }
}
#define CHECK(x) check((x), #x, __LINE__)

using namespace aster;
using net::Parser;

core::Mission world(const char* query) { return core::Mission(core::Query{core::Str(query)}); }

struct Heard { std::vector<std::string> requests; int status = 0; };
// Feeds `text` in pieces cut at `cut` (and then one byte at a time if `drip`), as a slow network might.
Heard hear(const std::string& text, std::size_t cut, bool drip) {
    Heard heard;
    Parser parser;
    std::string in;
    std::size_t at = 0, fed = 0;
    while (fed < text.size()) {
        const std::size_t n = drip ? 1 : fed == 0 && cut > 0 ? cut : text.size() - fed;
        in.append(text, fed, n);
        fed += n;
        while (at < in.size()) {
            const Parser::State state = parser.parse(in, at);
            if (state == Parser::State::more) break;
            if (state == Parser::State::error) { heard.status = parser.status; return heard; }
            const net::Request& r = parser.request;
            heard.requests.push_back(r.method + " " + r.path + " ? " + r.query + " | " + std::string(r.header("x-a")) + " | " + r.body);
            parser.reset();
        }
        in.erase(0, at);
        at = 0;
    }
    return heard;
}

void parser_does_not_care_where_packets_split() {
    const std::string text =
        "GET /a%20b?q=%zz HTTP/1.1\r\nHost: x\r\nX-A: 1\r\nx-a:  two \r\n\r\n"
        "POST /p HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhe\r\nl"
        "\r\nPOST /c HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: Chunked\r\n\r\n3;x=y\r\na\r\n\r\nA\r\n0123456789\r\n0\r\nT: 1\r\n\r\n"
        "GET http://h?z HTTP/1.0\r\n\r\n";
    const Heard whole = hear(text, 0, false);
    CHECK(whole.status == 0);
    CHECK(whole.requests.size() == 4);
    CHECK(whole.requests[0] == "GET /a b ? q=%zz | 1, two | ");
    CHECK(whole.requests[1] == "POST /p ?  |  | he\r\nl");
    CHECK(whole.requests[2] == "POST /c ?  |  | a\r\n0123456789");
    CHECK(whole.requests[3] == "GET / ? z |  | ");
    bool same = hear(text, 0, true).requests == whole.requests;
    for (std::size_t cut = 1; cut < text.size(); ++cut) same = same && hear(text, cut, false).requests == whole.requests;
    CHECK(same);
}

void header_helpers() {
    CHECK(net::accepts_gzip("gzip"));
    CHECK(net::accepts_gzip("br, GZIP;q=0.1"));
    CHECK(net::accepts_gzip("*"));
    CHECK(!net::accepts_gzip(""));
    CHECK(!net::accepts_gzip("gzip;q=0.000, *"));
    CHECK(net::http_date(784111777) == "Sun, 06 Nov 1994 08:49:37 GMT");
    std::uint64_t a = 0, b = 0;
    CHECK(net::parse_range("bytes=2-4", 10, a, b) == net::Range::ok && a == 2 && b == 4);
    CHECK(net::parse_range("bytes=-3", 10, a, b) == net::Range::ok && a == 7 && b == 9);
    CHECK(net::parse_range("bytes=0-", 0, a, b) == net::Range::unsatisfiable);
    CHECK(net::parse_range("bytes=18446744073709551615-", 10, a, b) == net::Range::none);
    CHECK(net::ws_accept("dGhlIHNhbXBsZSBub25jZQ==") == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
}

void metrics_and_limits() {
    Metrics m;
    for (int i = 0; i < 99; ++i) m.record(Metrics::slot("/api/mission", false), 200, 10, 0.001);
    m.record(Metrics::slot("/nope", false), 404, 5, 0.5);
    const Metrics::Reading r = m.read();
    CHECK(r.requests() == r.timed() && r.requests() == 100);
    CHECK(r.percentile_ms(0.5) > 0.9 && r.percentile_ms(0.5) < 1.15);
    CHECK(r.percentile_ms(0.99) < 1.15 && r.max_ms() == 500);
    CHECK(r.status[2] == 99 && r.status[4] == 1 && r.bytes == 995);
    CHECK(Metrics::name(Metrics::slot("/api/mission", false)) == "/api/mission");
    CHECK(Metrics::slot("/x", false) == Metrics::slot("/y", false));

    RateLimiter off(0), two(2);
    int allowed = 0;
    for (int i = 0; i < 1000; ++i) allowed += off.allow("a") ? 1 : 0;
    CHECK(allowed == 1000);
    allowed = 0;
    for (int i = 0; i < 100; ++i) allowed += two.allow("a") ? 1 : 0;
    CHECK(allowed == 4);
    CHECK(two.allow("b"));
}

void sine_is_close_enough_to_the_real_one() {
    double worst = 0;
    for (double x = -20; x < 20; x += 0.001) worst = std::max({worst, std::fabs(core::sine(x) - std::sin(x)), std::fabs(core::cosine(x) - std::cos(x))});
    CHECK(worst < 1e-6);
}

void a_world_can_be_picked_up_and_carried_on() {
    auto a = std::make_unique<core::Sim>(), b = std::make_unique<core::Sim>();
    a->init(world("seed=carry&mode=forge&intensity=90"));
    b->init(world("seed=carry&mode=forge&intensity=90"));
    for (int i = 0; i < 333; ++i) a->step();
    a->strike(0.2f, -0.1f, 1.0f);
    a->grab(2, 4, 0.5f, 1.0f, 0.5f);
    std::memcpy(static_cast<void*>(&b->w), &a->w, sizeof a->w);  // what a late joiner is sent
    for (int i = 0; i < 200; ++i) { a->step(); b->step(); }
    CHECK(a->hash() == b->hash());
    b->strike(0, 0, 0.05f);
    a->step();
    b->step();
    CHECK(a->hash() != b->hash());
}

void the_well_stays_calm_under_abuse() {
    auto sim = std::make_unique<core::Sim>();
    for (const char* query : {"seed=a&intensity=100&tempo=100&density=100", "seed=b&intensity=1&tempo=1&density=1"}) {
        sim->init(world(query));
        bool sane = true;
        for (int t = 0; t < 1200; ++t) {
            if (t % 3 == 0) for (int k = 0; k < 8; ++k) sim->strike(static_cast<float>((t + k) % 9) * 0.2f - 0.8f, static_cast<float>(t % 7) * 0.2f - 0.6f, 99.0f);
            for (core::u32 hand = 0; hand < core::kMaxHands; ++hand) sim->grab(hand, static_cast<core::i32>((static_cast<core::u32>(t) / 9 + hand) % 48), t % 2 ? 1.6f : -1.6f, t % 3 ? 2.2f : 0.0f, t % 5 ? 1.6f : -1.6f);
            sim->step();
        }
        sim->pack();
        for (const float v : sim->lava) sane = sane && v > -100 && v < 100;
        for (core::u32 i = 0; i < sim->w.body_count; ++i) {
            const core::Body& b = sim->w.bodies[i];
            sane = sane && std::fabs(b.x) < 10 && std::fabs(b.y) < 10 && std::fabs(b.z) < 10;
        }
        CHECK(sane);
    }
    const std::uint64_t before = sim->hash();
    const float nan = std::nanf("");
    sim->strike(nan, 0, 1);
    sim->strike(0, 0, nan);
    CHECK(sim->hash() == before);
}
}  // namespace

int main() {
    CHECK(core::rounds_like_wasm());
    parser_does_not_care_where_packets_split();
    header_helpers();
    metrics_and_limits();
    sine_is_close_enough_to_the_real_one();
    a_world_can_be_picked_up_and_carried_on();
    the_well_stays_calm_under_abuse();
    std::printf("%d checks, %d failed\n", g_checks, g_failed);
    return g_failed == 0 ? 0 : 1;
}
