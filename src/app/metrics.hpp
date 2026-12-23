#pragma once
// Counters without locks, a rate limiter, the access log, and a JSON checker.
#include "../core/packets.hpp"
#include "../net/http.hpp"

#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <mutex>
#include <unordered_map>
#include <vector>

namespace aster {

struct Endpoint { const char* path; const char* allow; const char* summary; };
inline constexpr Endpoint kEndpoints[] = {
    {"/api", "GET, HEAD, OPTIONS", "This index"},
    {"/api/health", "GET, HEAD, OPTIONS", "Liveness, uptime and request count"},
    {"/api/version", "GET, HEAD, OPTIONS", "Version and endpoint list"},
    {"/api/metrics", "GET, HEAD, OPTIONS", "Request counts and latency as JSON"},
    {"/api/stream", "GET, HEAD, OPTIONS", "Server-sent telemetry, once a second"},
    {"/api/echo", "POST, OPTIONS", "Returns the JSON you send, if it is valid JSON"},
    {"/api/well", "GET, OPTIONS", "WebSocket: a molten well shared with everyone on the same link"},
    {"/metrics", "GET, HEAD, OPTIONS", "The same counters for Prometheus"},
};
inline constexpr std::size_t kPackets = sizeof(core::kRoutes) / sizeof(core::kRoutes[0]);
inline constexpr std::size_t kServices = sizeof(kEndpoints) / sizeof(kEndpoints[0]);

inline std::string_view view(core::Str s) { return {s.p, s.n}; }

// Builds JSON text with the engine's writer.
template <class F> std::string json_text(F fill) {
    thread_local std::vector<char> mem(core::kMaxPacket);
    core::Out out(mem.data(), core::kMaxPacket);
    core::Json j(out);
    fill(j);
    return std::string(mem.data(), out.n);
}

// Every path falls into a fixed set of slots, so asking for a million different URLs cannot grow anything.
class Metrics {
public:
    static constexpr std::size_t kSlots = kPackets + kServices + 2, kBuckets = 8 * 24;

    static std::size_t slot(std::string_view path, bool served_file) {
        if (served_file) return kSlots - 2;
        for (std::size_t i = 0; i < kPackets; ++i) if (view(core::kRoutes[i].path) == path) return i;
        for (std::size_t i = 0; i < kServices; ++i) if (path == kEndpoints[i].path) return kPackets + i;
        return kSlots - 1;
    }
    static std::string name(std::size_t slot) {
        if (slot < kPackets) return std::string(view(core::kRoutes[slot].path));
        if (slot < kPackets + kServices) return kEndpoints[slot - kPackets].path;
        return slot == kSlots - 2 ? "static" : "other";
    }

    void record(std::size_t at, int status, std::size_t bytes, double seconds) {
        ++paths_[at];
        ++status_[static_cast<std::size_t>(std::min(std::max(status / 100, 1), 5))];
        bytes_ += bytes;
        const double us = std::max(seconds * 1e6, 1.0);
        ++latency_[static_cast<std::size_t>(std::min<double>(std::floor(std::log2(us) * 8), kBuckets - 1))];
        total_us_ += static_cast<std::uint64_t>(us);
        std::uint64_t worst = worst_us_;
        while (static_cast<std::uint64_t>(us) > worst && !worst_us_.compare_exchange_weak(worst, static_cast<std::uint64_t>(us))) {}
    }

    // One reading of every counter. Totals come from the copy, so they add up even while requests keep landing.
    struct Reading {
        std::array<std::uint64_t, kSlots> paths{};
        std::array<std::uint64_t, 6> status{};
        std::array<std::uint64_t, kBuckets> latency{};
        std::uint64_t bytes = 0, total_us = 0, worst_us = 0;

        std::uint64_t requests() const { return sum(paths); }
        std::uint64_t timed() const { return sum(latency); }
        double max_ms() const { return static_cast<double>(worst_us) / 1000; }
        double mean_ms() const { return timed() == 0 ? 0 : static_cast<double>(total_us) / static_cast<double>(timed()) / 1000; }
        double percentile_ms(double q) const {  // good to within one bucket, about 9%
            const auto rank = static_cast<std::uint64_t>(std::ceil(q * static_cast<double>(timed())));
            std::uint64_t below = 0;
            for (std::size_t i = 0; i < kBuckets && rank > 0; ++i) if ((below += latency[i]) >= rank) return std::min(edge_us(i) / 1000, max_ms());
            return 0;
        }
        std::uint64_t faster_than(double us) const {
            std::uint64_t n = 0;
            for (std::size_t i = 0; i < kBuckets && edge_us(i) <= us * 1.0001; ++i) n += latency[i];
            return n;
        }
    private:
        static double edge_us(std::size_t bucket) { return std::exp2((static_cast<double>(bucket) + 1) / 8); }
        template <std::size_t N> static std::uint64_t sum(const std::array<std::uint64_t, N>& a) { std::uint64_t n = 0; for (const auto v : a) n += v; return n; }
    };
    Reading read() const {
        Reading r;
        for (std::size_t i = 0; i < kSlots; ++i) r.paths[i] = paths_[i];
        for (std::size_t i = 0; i < r.status.size(); ++i) r.status[i] = status_[i];
        for (std::size_t i = 0; i < kBuckets; ++i) r.latency[i] = latency_[i];
        r.bytes = bytes_;
        r.total_us = total_us_;
        r.worst_us = worst_us_;
        return r;
    }

private:
    using Count = std::atomic<std::uint64_t>;
    std::array<Count, kSlots> paths_{};
    std::array<Count, 6> status_{};
    std::array<Count, kBuckets> latency_{};
    Count bytes_{0}, total_us_{0}, worst_us_{0};
};

// A token bucket per address: `rate` requests a second, with room for a burst of twice that.
class RateLimiter {
public:
    explicit RateLimiter(int rate) : rate_(rate) {}
    bool allow(const std::string& ip) {
        if (rate_ <= 0) return true;
        const auto now = std::chrono::steady_clock::now();
        const std::lock_guard<std::mutex> lock(mutex_);
        if (buckets_.size() > 8192) {  // a full bucket is the same as no bucket
            for (auto it = buckets_.begin(); it != buckets_.end();) it = refill(it->second, now) >= rate_ * 2.0 ? buckets_.erase(it) : std::next(it);
        }
        Bucket& b = buckets_.try_emplace(ip, Bucket{rate_ * 2.0, now}).first->second;
        if (refill(b, now) < 1) return false;
        b.tokens -= 1;
        return true;
    }
private:
    struct Bucket { double tokens; std::chrono::steady_clock::time_point seen; };
    double refill(Bucket& b, std::chrono::steady_clock::time_point now) const {
        b.tokens = std::min(rate_ * 2.0, b.tokens + std::chrono::duration<double>(now - b.seen).count() * rate_);
        b.seen = now;
        return b.tokens;
    }
    int rate_;
    std::mutex mutex_;
    std::unordered_map<std::string, Bucket> buckets_;
};

class AccessLog {
public:
    enum class Format { off, json, text };
    explicit AccessLog(Format format) : format_(format) { std::setvbuf(stdout, nullptr, _IOLBF, 1 << 16); }
    void write(const std::string& ip, const net::Request& r, int status, std::size_t bytes, double seconds) const {
        if (format_ == Format::off) return;
        const std::string method = r.method.empty() ? "-" : r.method, target = r.target.empty() ? "-" : r.target.substr(0, 512);
        std::string line;
        if (format_ == Format::json) {
            char now[32];
            const std::time_t t = std::time(nullptr);
            std::tm utc{};
            gmtime_r(&t, &utc);
            std::strftime(now, sizeof now, "%Y-%m-%dT%H:%M:%SZ", &utc);
            const auto str = [](const std::string& s) { return core::Str(s.data(), static_cast<core::u32>(s.size())); };
            line = json_text([&](core::Json& j) {
                j.obj().kv("ts", static_cast<const char*>(now)).kv("ip", str(ip)).kv("method", str(method)).kv("path", str(target))
                    .kv("status", status).kv("bytes", static_cast<core::i64>(bytes)).kv("ms", seconds * 1000).end_obj();
            });
        } else {
            char tail[64];
            std::snprintf(tail, sizeof tail, " %d %zu %.3fms", status, bytes, seconds * 1000);
            line = ip + " - " + method + " " + target + tail;  // the parser has already refused control characters
        }
        line += '\n';
        std::fwrite(line.data(), 1, line.size(), stdout);
    }
private:
    Format format_;
};

// Is this one complete JSON value? Strict RFC 8259, with a depth limit instead of recursion without end.
class JsonCheck {
public:
    static bool ok(std::string_view s) {
        JsonCheck c(s);
        c.space();
        if (!c.value(0)) return false;
        c.space();
        return c.i_ == s.size();
    }
private:
    explicit JsonCheck(std::string_view s) : s_(s) {}
    char peek() const { return i_ < s_.size() ? s_[i_] : '\0'; }
    bool eat(char c) { if (peek() != c || i_ >= s_.size()) return false; ++i_; return true; }
    void space() { while (i_ < s_.size() && (s_[i_] == ' ' || s_[i_] == '\t' || s_[i_] == '\n' || s_[i_] == '\r')) ++i_; }
    bool digits() { const std::size_t from = i_; while (peek() >= '0' && peek() <= '9') ++i_; return i_ > from; }
    bool word(std::string_view w) { if (s_.substr(i_, w.size()) != w) return false; i_ += w.size(); return true; }
    bool value(int depth) {
        if (depth > 64) return false;
        switch (peek()) {
            case '{': return list('}', depth, true);
            case '[': return list(']', depth, false);
            case '"': return string();
            case 't': return word("true");
            case 'f': return word("false");
            case 'n': return word("null");
            default: return number();
        }
    }
    bool list(char close, int depth, bool keyed) {
        ++i_;
        space();
        if (eat(close)) return true;
        for (;;) {
            space();
            if (keyed) {
                if (!string()) return false;
                space();
                if (!eat(':')) return false;
                space();
            }
            if (!value(depth + 1)) return false;
            space();
            if (eat(close)) return true;
            if (!eat(',')) return false;
        }
    }
    bool number() {
        eat('-');
        if (!eat('0') && !digits()) return false;
        if (eat('.') && !digits()) return false;
        if (peek() == 'e' || peek() == 'E') {
            ++i_;
            if (!eat('+')) eat('-');
            return digits();
        }
        return true;
    }
    bool string() {
        if (!eat('"')) return false;
        while (i_ < s_.size()) {
            const unsigned char c = static_cast<unsigned char>(s_[i_]);
            if (c == '"') { ++i_; return true; }
            if (c < 0x20) return false;
            if (c == '\\') {
                ++i_;
                const char e = peek();
                if (e == 'u') {
                    for (int k = 1; k <= 4; ++k) {
                        const char h = i_ + static_cast<std::size_t>(k) < s_.size() ? net::lower(s_[i_ + static_cast<std::size_t>(k)]) : '\0';
                        if (!((h >= '0' && h <= '9') || (h >= 'a' && h <= 'f'))) return false;
                    }
                    i_ += 5;
                } else if (e == '"' || e == '\\' || e == '/' || e == 'b' || e == 'f' || e == 'n' || e == 'r' || e == 't') {
                    ++i_;
                } else {
                    return false;
                }
                continue;
            }
            const core::u32 n = core::utf8_len(core::Str(s_.data() + i_, static_cast<core::u32>(std::min<std::size_t>(s_.size() - i_, 4))), 0);
            if (n == 0) return false;
            i_ += n;
        }
        return false;
    }
    std::string_view s_;
    std::size_t i_ = 0;
};

}  // namespace aster
