#pragma once
// WebSocket (RFC 6455): the handshake digest, a frame writer, and a decoder that refuses what the RFC says to refuse.
#include <cstdint>
#include <string>
#include <string_view>

namespace aster::net {

inline std::string sha1(std::string_view text) {
    std::uint32_t h[5] = {0x67452301u, 0xEFCDAB89u, 0x98BADCFEu, 0x10325476u, 0xC3D2E1F0u};
    std::string data(text);
    data.push_back('\x80');
    while (data.size() % 64 != 56) data.push_back('\0');
    const std::uint64_t bits = static_cast<std::uint64_t>(text.size()) * 8;
    for (int shift = 56; shift >= 0; shift -= 8) data.push_back(static_cast<char>(bits >> shift & 0xFFu));
    const auto rotate = [](std::uint32_t v, int n) { return v << n | v >> (32 - n); };
    for (std::size_t at = 0; at < data.size(); at += 64) {
        std::uint32_t w[80];
        for (std::size_t i = 0; i < 16; ++i) {
            w[i] = 0;
            for (std::size_t b = 0; b < 4; ++b) w[i] = w[i] << 8 | static_cast<unsigned char>(data[at + i * 4 + b]);
        }
        for (int i = 16; i < 80; ++i) w[i] = rotate(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        std::uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; ++i) {
            const std::uint32_t f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
            const std::uint32_t k = i < 20 ? 0x5A827999u : i < 40 ? 0x6ED9EBA1u : i < 60 ? 0x8F1BBCDCu : 0xCA62C1D6u;
            const std::uint32_t t = rotate(a, 5) + f + e + k + w[i];
            e = d; d = c; c = rotate(b, 30); b = a; a = t;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
    std::string out;
    for (const std::uint32_t v : h) {
        for (int shift = 24; shift >= 0; shift -= 8) out.push_back(static_cast<char>(v >> shift & 0xFFu));
    }
    return out;
}

inline std::string base64(std::string_view in) {
    static constexpr char kAlphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    for (std::size_t i = 0; i < in.size(); i += 3) {
        std::uint32_t v = 0;
        for (std::size_t k = 0; k < 3; ++k) v = v << 8 | (i + k < in.size() ? static_cast<unsigned char>(in[i + k]) : 0u);
        for (std::size_t k = 0; k < 4; ++k) out.push_back(i + k <= in.size() ? kAlphabet[v >> (18 - 6 * k) & 63u] : '=');
    }
    return out;
}

// A Sec-WebSocket-Key is 16 bytes in base64: 22 symbols and two pads.
inline bool ws_key_ok(std::string_view key) {
    if (key.size() != 24 || key.substr(22) != "==") return false;
    for (const char c : key.substr(0, 22)) {
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/')) return false;
    }
    return true;
}
inline std::string ws_accept(std::string_view key) { return base64(sha1(std::string(key) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")); }

enum class WsOp : std::uint8_t { more = 0, text = 1, binary = 2, close = 8, ping = 9, pong = 10 };

inline std::string ws_frame(WsOp op, std::string_view payload) {
    std::string out(1, static_cast<char>(0x80 | static_cast<int>(op)));
    const std::uint64_t n = payload.size();
    if (n < 126) {
        out.push_back(static_cast<char>(n));
    } else {
        const int bytes = n < 65536 ? 2 : 8;
        out.push_back(static_cast<char>(bytes == 2 ? 126 : 127));
        for (int shift = (bytes - 1) * 8; shift >= 0; shift -= 8) out.push_back(static_cast<char>(n >> shift & 0xFFu));
    }
    out.append(payload);
    return out;
}
inline std::string ws_close_frame(int code) {
    const char body[2] = {static_cast<char>(code >> 8), static_cast<char>(code & 0xFF)};
    return ws_frame(WsOp::close, std::string_view(body, 2));
}

// Reads client frames. next() returns one whole message or control frame at a time; `more` means it needs more bytes.
class WsDecoder {
public:
    enum class Got { more, message, ping, pong, close, error };
    explicit WsDecoder(std::size_t max_message = 4096) : max_(max_message) {}

    std::string data;   // the message, or the ping payload to echo
    int code = 1000;    // the close code to answer with, set on `close` and `error`

    Got next(const std::string& in, std::size_t& pos) {
        for (;;) {
            const auto at = [&](std::size_t i) { return static_cast<unsigned char>(in[pos + i]); };
            const std::size_t have = in.size() - pos;
            if (have < 2) return Got::more;
            const int op = at(0) & 15;
            const bool fin = (at(0) & 0x80) != 0, control = op >= 8;
            if ((at(0) & 0x70) != 0 || (op > 2 && op < 8) || op > 10) return fail(1002);
            if ((at(1) & 0x80) == 0) return fail(1002);  // clients must mask
            std::uint64_t length = at(1) & 0x7F;
            std::size_t head = 2;
            if (length >= 126) {
                const std::size_t bytes = length == 126 ? 2 : 8;
                if (control) return fail(1002);
                if (have < head + bytes) return Got::more;
                length = 0;
                for (std::size_t i = 0; i < bytes; ++i) length = length << 8 | at(head + i);
                if (length < (bytes == 2 ? 126u : 65536u)) return fail(1002);  // must use the shortest form
                head += bytes;
            }
            if (control && !fin) return fail(1002);
            if (!control && (op == 0) != open_) return fail(1002);  // a continuation with nothing to continue, or the reverse
            if (length > max_ || (!control && parts_.size() + length > max_)) return fail(1009);
            const std::size_t size = static_cast<std::size_t>(length);
            if (have < head + 4 + size) return Got::more;
            std::string payload(size, '\0');
            for (std::size_t i = 0; i < size; ++i) payload[i] = static_cast<char>(at(head + 4 + i) ^ at(head + i % 4));
            pos += head + 4 + size;
            if (op == 8) {
                if (size == 1) return fail(1002);
                code = size == 0 ? 1000 : static_cast<unsigned char>(payload[0]) << 8 | static_cast<unsigned char>(payload[1]);
                if (code < 1000 || code >= 5000 || (code >= 1004 && code <= 1006) || (code >= 1016 && code < 3000)) return fail(1002);
                return Got::close;
            }
            if (op == 9 || op == 10) {
                data = std::move(payload);
                return op == 9 ? Got::ping : Got::pong;
            }
            if (op == 1) return fail(1003);  // nothing here speaks text
            parts_ += payload;
            open_ = !fin;
            if (!fin) continue;
            data = std::move(parts_);
            parts_.clear();
            return Got::message;
        }
    }

private:
    Got fail(int why) { code = why; return Got::error; }
    std::size_t max_;
    std::string parts_;
    bool open_ = false;
};

}  // namespace aster::net
