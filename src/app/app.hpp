#pragma once
// What the server says. Every seeded packet comes straight from the shared engine; the rest is housekeeping.
#include "assets.hpp"
#include "metrics.hpp"
#include "well.hpp"

namespace aster {

struct Options {
    int rate_limit = 50;
    AccessLog::Format log = AccessLog::Format::json;
    fs::path public_dir;
};

class App final : public net::Handler {
public:
    explicit App(const Options& options) : assets_(options.public_dir), limiter_(options.rate_limit), log_(options.log) {}

    void attach(net::Server& server) {
        server_ = &server;
        wells_.start({[&server](net::ConnId id, std::shared_ptr<const std::string> frame) { server.send(id, std::move(frame)); },
                      [&server](net::ConnId id, int code) { server.hang_up(id, code); }});
    }
    void detach() { wells_.stop(); }
    const Assets& assets() const { return assets_; }

    net::Response handle(const net::Request& r, const std::string& ip) override {
        if (!limiter_.allow(ip)) return net::json_error(429, "More requests than this address is allowed. Try again in a second.").with("Retry-After", "1");
        if (r.path == "/api" || r.path.compare(0, 5, "/api/") == 0 || r.path == "/metrics") return api(r);
        if (r.method == "OPTIONS") return allow(204, "GET, HEAD, OPTIONS");
        if (r.method != "GET" && r.method != "HEAD") return allow(405, "GET, HEAD, OPTIONS");
        return file(r);
    }

    void done(const std::string& ip, const net::Request& r, int status, std::size_t bytes, double seconds) override {
        const bool page = r.path.compare(0, 4, "/api") != 0 && r.path != "/metrics" && (status == 200 || status == 206 || status == 304);
        metrics_.record(Metrics::slot(r.path, page), status, bytes, seconds);
        log_.write(ip, r, status, bytes, seconds);
    }

    std::string event() override {
        const Metrics::Reading now = metrics_.read();
        return "retry: 1000\nevent: telemetry\ndata: " + json_text([&](core::Json& j) {
            j.obj().kv("requests", i64(now.requests())).kv("p99", now.percentile_ms(0.99)).kv("2xx", i64(now.status[2])).kv("4xx", i64(now.status[4]))
                .kv("5xx", i64(now.status[5])).kv("uptime_seconds", uptime()).kv("wells", i64(wells_.rooms)).kv("people", i64(wells_.people)).end_obj();
        }) + "\n\n";
    }

    void ws_open(net::ConnId id, const net::Request& r) override { wells_.open(id, r.query); }
    void ws_message(net::ConnId id, std::string_view data) override { wells_.message(id, data); }
    void ws_closed(net::ConnId id) override { wells_.closed(id); }

private:
    static core::i64 i64(std::uint64_t v) { return static_cast<core::i64>(v); }
    core::i64 uptime() const { return std::chrono::duration_cast<std::chrono::seconds>(std::chrono::steady_clock::now() - started_).count(); }

    static net::Response allow(int status, const std::string& methods) {
        net::Response r = status == 405 ? net::json_error(405, "This path answers to " + methods) : net::Response{};
        r.status = status;
        return r.with("Allow", methods);
    }

    // JSON with a strong ETag, compressed when the client can take it and it is worth it.
    static net::Response json(const net::Request& r, std::string body, bool cacheable) {
        net::Response out;
        out.type = "application/json; charset=utf-8";
        out.with("X-Content-Type-Options", "nosniff").with("Access-Control-Allow-Origin", "*").with("Access-Control-Expose-Headers", "ETag");
        out.with("Cache-Control", cacheable ? "no-cache" : "no-store").with("Vary", "Accept-Encoding");
        const bool pack = body.size() > 1024 && net::accepts_gzip(r.header("accept-encoding"));
        if (cacheable) {
            const std::string etag = "\"" + hex64(fingerprint(body)) + (pack ? "-gz\"" : "\"");
            out.with("ETag", etag);
            if (matches(r.header("if-none-match"), etag)) { out.status = 304; return out; }
        }
        if (pack) out.with("Content-Encoding", "gzip");
        out.body = pack ? net::gzip(body, 16) : std::move(body);
        return out;
    }
    static bool matches(std::string_view header, std::string_view etag) {
        return net::any_item(header, [&](std::string_view item) { return item == "*" || (item.substr(0, 2) == "W/" ? item.substr(2) : item) == etag; });
    }

    net::Response api(const net::Request& r) {
        const std::string path = r.path == "/api/" ? "/api" : r.path;
        const bool packet = core::find_route(core::Str(path.data(), static_cast<core::u32>(path.size()))) != nullptr;
        const Endpoint* service = nullptr;
        for (const Endpoint& e : kEndpoints) if (path == e.path) service = &e;
        if (!packet && service == nullptr) return net::json_error(404, "Nothing lives here. GET /api lists what does.");
        const std::string methods = packet ? "GET, HEAD, OPTIONS" : service->allow;
        if (r.method == "OPTIONS") {
            return allow(204, methods).with("Access-Control-Allow-Origin", "*").with("Access-Control-Allow-Methods", methods)
                .with("Access-Control-Allow-Headers", "Content-Type").with("Access-Control-Max-Age", "86400");
        }
        if (!net::any_item(methods, [&](std::string_view m) { return m == r.method; })) return allow(405, methods);

        if (packet) {
            const std::string target = r.query.empty() ? path : path + "?" + r.query;
            thread_local std::vector<char> mem(core::kMaxPacket);
            core::Out out(mem.data(), core::kMaxPacket);
            if (!core::render(core::Str(target.data(), static_cast<core::u32>(target.size())), out)) return net::json_error(500, "The packet did not fit");
            return json(r, std::string(mem.data(), out.n), true);
        }
        if (path == "/api/echo") {
            if (!JsonCheck::ok(r.body)) return net::json_error(400, r.body.empty() ? "Send some JSON to have it echoed" : "That is not valid JSON");
            return json(r, r.body, false);
        }
        if (path == "/api/stream") {
            net::Response s;
            s.type = "text/event-stream";
            s.upgrade = net::Upgrade::events;
            return s.with("Cache-Control", "no-store").with("X-Accel-Buffering", "no").with("X-Content-Type-Options", "nosniff").with("Access-Control-Allow-Origin", "*");
        }
        if (path == "/api/well") return handshake(r);
        if (path == "/metrics") return prometheus(r);
        if (path == "/api") return json(r, index(), true);
        return json(r, path == "/api/health" ? health() : path == "/api/version" ? version() : counters(), false);
    }

    static net::Response handshake(const net::Request& r) {
        if (r.minor != 1 || !r.lists("connection", "upgrade") || !r.lists("upgrade", "websocket")) {
            return net::json_error(426, "This is a WebSocket. Connect with ws:// or wss://").with("Upgrade", "websocket").with("Connection", "Upgrade");
        }
        if (r.header("sec-websocket-version") != "13") return net::json_error(426, "Only WebSocket version 13 is spoken here").with("Sec-WebSocket-Version", "13");
        if (!net::ws_key_ok(r.header("sec-websocket-key"))) return net::json_error(400, "Bad Sec-WebSocket-Key");
        // Browsers let any site open a WebSocket to any other, and say which site is asking. Only ours may.
        if (r.has("origin")) {
            const std::string_view origin = r.header("origin");
            const std::size_t scheme = origin.find("://");
            if (scheme == std::string_view::npos || !net::iequals(origin.substr(scheme + 3), r.header("host"))) return net::json_error(403, "Wrong origin");
        }
        net::Response ok;
        ok.status = 101;
        ok.upgrade = net::Upgrade::websocket;
        return ok.with("Upgrade", "websocket").with("Connection", "Upgrade").with("Sec-WebSocket-Accept", net::ws_accept(r.header("sec-websocket-key")));
    }

    std::string health() const {
        return json_text([&](core::Json& j) {
            j.obj().kv("status", "ok").kv("service", "AsterForge").kv("language", "C++17").kv("version", core::kVersion)
                .kv("uptime_seconds", uptime()).kv("request_count", i64(metrics_.read().requests())).end_obj();
        });
    }
    static std::string version() {
        return json_text([](core::Json& j) {
            j.obj().kv("version", core::kVersion).kv("service", "AsterForge").kv("language", "C++17").key("endpoints").arr();
            for (const core::Route& route : core::kRoutes) j.val(route.path);
            for (const Endpoint& e : kEndpoints) j.val(e.path);
            j.end_arr().end_obj();
        });
    }
    static std::string index() {
        return json_text([](core::Json& j) {
            j.obj().kv("service", "AsterForge").kv("version", core::kVersion).key("packets").arr();
            for (const core::Route& route : core::kRoutes) {
                j.obj().kv("path", route.path).kv("summary", route.summary).key("parameters").arr();
                for (const core::Param& p : route.params) {
                    if (p.name.n == 0) break;
                    j.obj().kv("name", p.name).kv("type", p.hi == 0 ? "text" : "integer");
                    if (p.hi != 0) j.kv("default", p.fallback).kv("min", p.lo).kv("max", p.hi);
                    j.end_obj();
                }
                j.end_arr().end_obj();
            }
            j.end_arr().key("services").arr();
            for (const Endpoint& e : kEndpoints) j.obj().kv("path", e.path).kv("allow", e.allow).kv("summary", e.summary).end_obj();
            j.end_arr().end_obj();
        });
    }
    std::string counters() const {
        const Metrics::Reading now = metrics_.read();
        return json_text([&](core::Json& j) {
            j.obj().key("totals").obj().kv("requests", i64(now.requests())).kv("bytes", i64(now.bytes)).end_obj().key("by_path").obj();
            for (std::size_t i = 0; i < Metrics::kSlots; ++i) {
                const std::string name = Metrics::name(i);
                if (now.paths[i] > 0) j.kv(core::Str(name.data(), static_cast<core::u32>(name.size())), i64(now.paths[i]));
            }
            j.end_obj().key("latency_ms").obj().kv("count", i64(now.timed())).kv("mean", now.mean_ms()).kv("max", now.max_ms()).kv("p50", now.percentile_ms(0.5)).kv("p99", now.percentile_ms(0.99)).end_obj();
            j.key("status").obj().kv("2xx", i64(now.status[2])).kv("3xx", i64(now.status[3])).kv("4xx", i64(now.status[4])).kv("5xx", i64(now.status[5])).end_obj();
            const net::Census& c = server_->census();
            j.key("connections").obj().kv("open", i64(c.total)).kv("streams", i64(c.streams)).kv("sockets", i64(c.sockets)).kv("turned_away", i64(c.turned_away)).end_obj();
            j.key("wells").obj().kv("rooms", i64(wells_.rooms)).kv("people", i64(wells_.people)).end_obj().end_obj();
        });
    }
    net::Response prometheus(const net::Request&) const {
        const Metrics::Reading now = metrics_.read();
        std::string t = "# TYPE aster_requests_total counter\n";
        const auto line = [&](const std::string& name, std::uint64_t v) { t += name + " " + std::to_string(v) + "\n"; };
        for (std::size_t i = 0; i < Metrics::kSlots; ++i) line("aster_requests_total{path=\"" + Metrics::name(i) + "\"}", now.paths[i]);
        t += "# TYPE aster_responses_total counter\n";
        for (std::size_t k = 1; k <= 5; ++k) line("aster_responses_total{class=\"" + std::to_string(k) + "xx\"}", now.status[k]);
        t += "# TYPE aster_response_bytes_total counter\n";
        line("aster_response_bytes_total", now.bytes);
        t += "# TYPE aster_request_seconds histogram\n";
        static constexpr std::pair<double, const char*> edges[] = {{16, "0.000016"}, {64, "0.000064"}, {256, "0.000256"}, {1024, "0.001024"}, {4096, "0.004096"}, {16384, "0.016384"}, {131072, "0.131072"}, {1048576, "1.048576"}};
        for (const auto& e : edges) line(std::string("aster_request_seconds_bucket{le=\"") + e.second + "\"}", now.faster_than(e.first));
        line("aster_request_seconds_bucket{le=\"+Inf\"}", now.timed());
        t += "aster_request_seconds_sum " + std::to_string(static_cast<double>(now.total_us) / 1e6) + "\n";
        line("aster_request_seconds_count", now.timed());
        const net::Census& c = server_->census();
        t += "# TYPE aster_open gauge\n";
        line("aster_open{what=\"connections\"}", c.total);
        line("aster_open{what=\"streams\"}", c.streams);
        line("aster_open{what=\"sockets\"}", c.sockets);
        line("aster_open{what=\"wells\"}", wells_.rooms);
        net::Response out;
        out.type = "text/plain; version=0.0.4; charset=utf-8";
        out.body = std::move(t);
        return out.with("Cache-Control", "no-store").with("X-Content-Type-Options", "nosniff");
    }

    net::Response file(const net::Request& r) {
        if (r.path.find("/../") != std::string::npos || (r.path.size() >= 3 && r.path.compare(r.path.size() - 3, 3, "/..") == 0)) return net::json_error(400, "A path may not climb");
        std::shared_ptr<const Asset> a = assets_.find(r.path);
        net::Response out;
        if (a == nullptr) {
            a = net::any_item(r.header("accept"), [](std::string_view item) { return item.substr(0, 9) == "text/html"; }) ? assets_.find("/404.html") : nullptr;
            if (a == nullptr) return net::json_error(404, "No such file");
            out.status = 404;
        }
        out.type = a->type;
        out.with("X-Content-Type-Options", "nosniff").with("Referrer-Policy", "no-referrer").with("Cache-Control", "no-cache").with("Vary", "Accept-Encoding");
        out.with("X-AsterForge", core::kVersion);  // how the page knows there is a server behind it, without asking for a path that may not exist
        if (a->type.compare(0, 9, "text/html") == 0) out.with("Content-Security-Policy", "frame-ancestors 'none'").with("X-Frame-Options", "DENY").with("Cross-Origin-Opener-Policy", "same-origin");
        // A range is a slice of the plain bytes, so asking for one turns compression off.
        const bool ranged = r.method == "GET" && r.has("range") && out.status == 200;
        const bool pack = !ranged && !a->packed.empty() && net::accepts_gzip(r.header("accept-encoding"));
        const std::string etag = "\"" + a->etag + (pack ? "-gz\"" : "\"");
        out.with("ETag", etag).with("Last-Modified", a->modified).with("Accept-Ranges", "bytes");
        if (out.status == 200) {
            const bool fresh = r.has("if-none-match") ? matches(r.header("if-none-match"), etag) : unchanged_since(r.header("if-modified-since"), a->changed);
            if (fresh) { out.status = 304; return out; }
        }
        std::uint64_t first = 0, last = 0;
        if (ranged && (!r.has("if-range") || r.header("if-range") == etag || r.header("if-range") == a->modified)) {
            const net::Range range = net::parse_range(r.header("range"), a->body.size(), first, last);
            if (range == net::Range::unsatisfiable) return net::json_error(416, "That range is past the end").with("Content-Range", "bytes */" + std::to_string(a->body.size()));
            if (range == net::Range::ok) {
                out.status = 206;
                out.with("Content-Range", "bytes " + std::to_string(first) + "-" + std::to_string(last) + "/" + std::to_string(a->body.size()));
                out.body = a->body.substr(first, last - first + 1);
                return out;
            }
        }
        if (pack) out.with("Content-Encoding", "gzip");
        out.body = pack ? a->packed : a->body;
        return out;
    }
    static bool unchanged_since(std::string_view header, std::time_t changed) {
        if (header.empty()) return false;
        std::tm t{};
        const std::string text(header);
        const char* end = ::strptime(text.c_str(), "%a, %d %b %Y %H:%M:%S GMT", &t);
        return end != nullptr && *end == '\0' && changed <= ::timegm(&t);
    }

    Assets assets_;
    RateLimiter limiter_;
    AccessLog log_;
    Metrics metrics_;
    Wells wells_;
    net::Server* server_ = nullptr;
    std::chrono::steady_clock::time_point started_ = std::chrono::steady_clock::now();
};

}  // namespace aster
