#pragma once
// HTTP/1.1 messages: an incremental request parser that refuses anything ambiguous, and a response writer.
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace aster::net {

inline char lower(char c) { return c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c; }

inline bool iequals(std::string_view a, std::string_view b) {
    if (a.size() != b.size()) return false;
    for (std::size_t i = 0; i < a.size(); ++i) {
        if (lower(a[i]) != lower(b[i])) return false;
    }
    return true;
}

inline std::string_view trim(std::string_view s) {
    while (!s.empty() && (s.front() == ' ' || s.front() == '\t')) s.remove_prefix(1);
    while (!s.empty() && (s.back() == ' ' || s.back() == '\t')) s.remove_suffix(1);
    return s;
}

// Calls fn(item) for each non-empty entry of a comma-separated header value. Stops early when fn returns true.
template <class F> bool any_item(std::string_view list, F fn) {
    while (!list.empty()) {
        const std::size_t comma = list.find(',');
        const std::string_view item = trim(list.substr(0, comma));
        if (!item.empty() && fn(item)) return true;
        if (comma == std::string_view::npos) break;
        list.remove_prefix(comma + 1);
    }
    return false;
}

inline bool is_token(std::string_view s) {
    if (s.empty()) return false;
    for (const char c : s) {
        const bool alnum = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
        if (!alnum && (c == '\0' || std::strchr("!#$%&'*+-.^_`|~", c) == nullptr)) return false;
    }
    return true;
}

// Digits only: no sign, no spaces, no overflow.
inline bool parse_u64(std::string_view s, std::uint64_t& out) {
    if (s.empty() || s.size() > 19) return false;
    out = 0;
    for (const char c : s) {
        if (c < '0' || c > '9') return false;
        out = out * 10 + static_cast<std::uint64_t>(c - '0');
    }
    return true;
}

struct Request {
    std::string method, target, path, query, body;
    std::vector<std::pair<std::string, std::string>> headers;  // names lowercased, repeats joined with ", "
    int minor = 1;
    bool keep_alive = true;

    std::string_view header(std::string_view name) const {
        for (const auto& h : headers) {
            if (h.first == name) return h.second;
        }
        return {};
    }
    bool has(std::string_view name) const {
        for (const auto& h : headers) {
            if (h.first == name) return true;
        }
        return false;
    }
    bool lists(std::string_view name, std::string_view token) const {
        return any_item(header(name), [&](std::string_view item) { return iequals(item, token); });
    }
};

struct Limits {
    std::size_t line = 8 * 1024, head = 32 * 1024, headers = 100, body = 1024 * 1024;
};

// Feed bytes with parse(); it consumes what it uses. After Done, take `request` and call reset().
class Parser {
public:
    enum class State { more, done, error };
    explicit Parser(Limits limits = {}) : limits_(limits) {}

    Request request;
    int status = 0;            // set on error
    const char* reason = "";   // set on error
    bool wants_continue = false;

    bool idle() const { return stage_ == Stage::line && head_ == 0; }
    void reset() { *this = Parser(limits_); }

    State parse(std::string& in, std::size_t& pos) {
        for (;;) {
            if (stage_ == Stage::fixed) {
                const std::size_t take = std::min<std::uint64_t>(left_, in.size() - pos);
                request.body.append(in, pos, take);
                pos += take;
                left_ -= take;
                if (left_ > 0) return State::more;
                if (!chunked_) return State::done;
                stage_ = Stage::chunk_end;
            }
            const std::size_t eol = in.find('\n', pos);
            const std::size_t length = (eol == std::string::npos ? in.size() : eol) - pos;
            const std::size_t cap = stage_ == Stage::line ? limits_.line : limits_.head;
            if (head_ + length > cap) return fail(stage_ == Stage::line ? 414 : 431, stage_ == Stage::line ? "Request line too long" : "Headers too large");
            if (eol == std::string::npos) return State::more;
            if (eol == pos || in[eol - 1] != '\r') return fail(400, "Lines must end in CRLF");
            const std::string_view line(in.data() + pos, eol - pos - 1);
            pos = eol + 1;
            for (const char c : line) {
                if (c == '\r' || c == '\0') return fail(400, "Control character in the head");
            }
            head_ += line.size() + 2;
            const State next = take_line(line);
            if (next != State::more) return next;
        }
    }

private:
    enum class Stage { line, headers, fixed, chunk_size, chunk_end, trailers };

    State fail(int code, const char* why) { status = code; reason = why; return State::error; }

    State take_line(std::string_view line) {
        switch (stage_) {
            case Stage::line:
                if (line.empty()) { head_ = 0; return ++blank_ > 4 ? fail(400, "Empty request") : State::more; }
                return request_line(line);
            case Stage::headers: return line.empty() ? headers_done() : header_line(line);
            case Stage::chunk_size: {
                head_ = 0;
                const std::string_view digits = trim(line.substr(0, line.find(';')));
                if (digits.empty() || digits.size() > 8) return fail(400, "Bad chunk size");
                left_ = 0;
                for (const char c : digits) {
                    const char d = lower(c);
                    const int v = d >= '0' && d <= '9' ? d - '0' : d >= 'a' && d <= 'f' ? d - 'a' + 10 : -1;
                    if (v < 0) return fail(400, "Bad chunk size");
                    left_ = left_ * 16 + static_cast<std::uint64_t>(v);
                }
                if (request.body.size() + left_ > limits_.body) return fail(413, "Body too large");
                stage_ = left_ == 0 ? Stage::trailers : Stage::fixed;
                return State::more;
            }
            case Stage::chunk_end:
                if (!line.empty()) return fail(400, "Bad chunk");
                stage_ = Stage::chunk_size;
                head_ = 0;
                return State::more;
            default: return line.empty() ? State::done : State::more;  // trailers are read and dropped
        }
    }

    State request_line(std::string_view line) {
        const std::size_t a = line.find(' '), b = line.rfind(' ');
        if (a == std::string_view::npos || a == b) return fail(400, "Bad request line");
        const std::string_view method = line.substr(0, a), target = line.substr(a + 1, b - a - 1), version = line.substr(b + 1);
        if (!is_token(method)) return fail(400, "Bad method");
        if (version != "HTTP/1.1" && version != "HTTP/1.0") {
            return version.substr(0, 5) == "HTTP/" ? fail(505, "Only HTTP/1.0 and 1.1 are spoken here") : fail(400, "Bad request line");
        }
        for (const char c : target) {
            if (static_cast<unsigned char>(c) <= ' ' || c == 0x7F) return fail(400, "Bad request target");
        }
        request.minor = version.back() - '0';
        request.method = method;
        request.target = target;
        std::string_view rest = target;
        if (rest == "*") {
            request.path = "*";
        } else {
            if (rest.substr(0, 7) == "http://" || rest.substr(0, 8) == "https://") {  // absolute form, as sent to proxies
                rest.remove_prefix(rest.find("//") + 2);
                const std::size_t slash = rest.find_first_of("/?");
                rest = slash == std::string_view::npos ? std::string_view("/") : rest.substr(slash);
            }
            if (rest.front() != '/' && rest.front() != '?') return fail(400, "Bad request target");
            const std::size_t mark = rest.find('?');
            if (mark != std::string_view::npos) request.query = rest.substr(mark + 1);
            if (!decode_path(rest.substr(0, mark))) return fail(400, "Bad percent-encoding in path");
        }
        stage_ = Stage::headers;
        return State::more;
    }

    bool decode_path(std::string_view raw) {
        const auto hex = [](char c) { c = lower(c); return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1; };
        for (std::size_t i = 0; i < raw.size(); ++i) {
            char c = raw[i];
            if (c == '%') {
                if (i + 2 >= raw.size() || hex(raw[i + 1]) < 0 || hex(raw[i + 2]) < 0) return false;
                c = static_cast<char>(hex(raw[i + 1]) * 16 + hex(raw[i + 2]));
                i += 2;
                if (c == '\0') return false;
            }
            request.path.push_back(c);
        }
        if (request.path.empty()) request.path = "/";
        return true;
    }

    State header_line(std::string_view line) {
        if (line.front() == ' ' || line.front() == '\t') return fail(400, "Folded header");
        const std::size_t colon = line.find(':');
        if (colon == std::string_view::npos || !is_token(line.substr(0, colon))) return fail(400, "Bad header name");
        if (request.headers.size() >= limits_.headers) return fail(431, "Too many headers");
        std::string name(line.substr(0, colon));
        for (char& c : name) c = lower(c);
        const std::string value(trim(line.substr(colon + 1)));
        for (auto& h : request.headers) {
            if (h.first != name) continue;
            // Two different answers to "how long is this?" or "who is this for?" is how requests get smuggled.
            if (name == "host" || name == "transfer-encoding" || (name == "content-length" && h.second != value)) return fail(400, "Repeated header");
            if (name != "content-length") h.second += ", " + value;
            return State::more;
        }
        request.headers.emplace_back(std::move(name), value);
        return State::more;
    }

    State headers_done() {
        const bool v11 = request.minor == 1;
        if (v11 && !request.has("host")) return fail(400, "Missing Host header");
        request.keep_alive = v11 ? !request.lists("connection", "close") : request.lists("connection", "keep-alive");
        const bool sized = request.has("content-length");
        head_ = 0;
        if (request.has("transfer-encoding")) {
            if (sized) return fail(400, "Both Content-Length and Transfer-Encoding");
            if (!v11) return fail(400, "Transfer-Encoding needs HTTP/1.1");
            if (!iequals(request.header("transfer-encoding"), "chunked")) return fail(501, "Only chunked transfer encoding is supported");
            chunked_ = true;
            stage_ = Stage::chunk_size;
        } else if (sized) {
            if (!parse_u64(request.header("content-length"), left_)) return fail(400, "Bad Content-Length");
            if (left_ > limits_.body) return fail(413, "Body too large");
            if (left_ == 0) return State::done;
            stage_ = Stage::fixed;
        } else {
            return State::done;
        }
        wants_continue = v11 && iequals(request.header("expect"), "100-continue");
        return State::more;
    }

    Limits limits_;
    Stage stage_ = Stage::line;
    std::size_t head_ = 0;
    int blank_ = 0;
    std::uint64_t left_ = 0;
    bool chunked_ = false;
};

inline const char* status_text(int status) {
    switch (status) {
        case 101: return "Switching Protocols";
        case 200: return "OK";
        case 204: return "No Content";
        case 206: return "Partial Content";
        case 304: return "Not Modified";
        case 400: return "Bad Request";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 408: return "Request Timeout";
        case 413: return "Content Too Large";
        case 414: return "URI Too Long";
        case 416: return "Range Not Satisfiable";
        case 426: return "Upgrade Required";
        case 429: return "Too Many Requests";
        case 431: return "Request Header Fields Too Large";
        case 500: return "Internal Server Error";
        case 501: return "Not Implemented";
        case 503: return "Service Unavailable";
        case 505: return "HTTP Version Not Supported";
        default: return "Unknown";
    }
}

inline std::string http_date(std::time_t when) {
    std::tm utc{};
    gmtime_r(&when, &utc);
    static const char* days[] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
    static const char* months[] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
    char buf[40];
    std::snprintf(buf, sizeof buf, "%s, %02d %s %04d %02d:%02d:%02d GMT", days[utc.tm_wday % 7], utc.tm_mday % 100,
                  months[utc.tm_mon % 12], (utc.tm_year + 1900) % 10000, utc.tm_hour % 100, utc.tm_min % 100, utc.tm_sec % 100);
    return buf;
}

enum class Upgrade : char { none, events, websocket };

struct Response {
    int status = 200;
    Upgrade upgrade = Upgrade::none;  // what the connection becomes once this has been sent
    std::string type;
    std::string body;
    std::vector<std::pair<std::string, std::string>> headers;
    bool close = false;

    Response& with(std::string name, std::string value) {
        headers.emplace_back(std::move(name), std::move(value));
        return *this;
    }
    // `head` leaves the body out but keeps its length, as HEAD requires.
    std::string serialize(bool head, bool keep_alive) const {
        std::string out = "HTTP/1.1 " + std::to_string(status) + " " + status_text(status) + "\r\nDate: " + http_date(std::time(nullptr)) + "\r\n";
        if (!type.empty()) out += "Content-Type: " + type + "\r\n";
        if (status >= 200 && status != 204 && status != 304 && upgrade != Upgrade::events) out += "Content-Length: " + std::to_string(body.size()) + "\r\n";
        for (const auto& h : headers) out += h.first + ": " + h.second + "\r\n";
        if (status != 101) out += keep_alive ? "Connection: keep-alive\r\n" : "Connection: close\r\n";
        out += "\r\n";
        if (!head && status != 204 && status != 304) out += body;
        return out;
    }
};

inline Response json_error(int status, const std::string& message) {  // `message` is ours, never the client's text
    Response r;
    r.status = status;
    r.type = "application/json; charset=utf-8";
    r.body = "{\"status\":" + std::to_string(status) + ",\"error\":\"" + status_text(status) + "\",\"message\":\"" + message + "\"}";
    return r.with("Cache-Control", "no-store").with("X-Content-Type-Options", "nosniff").with("Access-Control-Allow-Origin", "*");
}

// "bytes=a-b", "bytes=a-" or "bytes=-n" against a body of `size`. Several ranges at once are ignored, as RFC 9110 allows.
enum class Range { none, ok, unsatisfiable };
inline Range parse_range(std::string_view value, std::uint64_t size, std::uint64_t& first, std::uint64_t& last) {
    value = trim(value);
    if (value.size() < 7 || !iequals(value.substr(0, 6), "bytes=") || value.find(',') != std::string_view::npos) return Range::none;
    value.remove_prefix(6);
    const std::size_t dash = value.find('-');
    if (dash == std::string_view::npos) return Range::none;
    const std::string_view a = trim(value.substr(0, dash)), b = trim(value.substr(dash + 1));
    if (a.empty()) {
        std::uint64_t n = 0;
        if (!parse_u64(b, n)) return Range::none;
        if (n == 0 || size == 0) return Range::unsatisfiable;
        first = n >= size ? 0 : size - n;
        last = size - 1;
        return Range::ok;
    }
    if (!parse_u64(a, first)) return Range::none;
    last = ~std::uint64_t{0};
    if (!b.empty() && (!parse_u64(b, last) || last < first)) return Range::none;
    if (first >= size) return Range::unsatisfiable;
    last = std::min(last, size - 1);
    return Range::ok;
}

// Does Accept-Encoding allow gzip? An explicit q=0 is a refusal.
inline bool accepts_gzip(std::string_view header) {
    int named = -1, any = -1;
    any_item(header, [&](std::string_view item) {
        const std::size_t semi = item.find(';');
        const std::string_view name = trim(item.substr(0, semi));
        bool allowed = true;
        if (semi != std::string_view::npos) {
            const std::string_view q = trim(item.substr(semi + 1));
            allowed = !(q.size() >= 3 && iequals(q.substr(0, 2), "q=") && q.find_first_not_of("0.", 2) == std::string_view::npos);
        }
        if (iequals(name, "gzip") || iequals(name, "x-gzip")) named = allowed;
        else if (name == "*") any = allowed;
        return false;
    });
    return named >= 0 ? named == 1 : any == 1;
}

}  // namespace aster::net
