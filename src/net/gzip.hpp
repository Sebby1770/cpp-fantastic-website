#pragma once
// gzip (RFC 1952) over a DEFLATE encoder (RFC 1951): hash-chain LZ77 with lazy matching, then dynamic Huffman blocks,
// falling back to stored blocks when the data will not shrink.
#include <algorithm>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace aster::net {

inline std::uint32_t crc32(std::string_view data) {
    static const auto table = [] {
        std::vector<std::uint32_t> t(256);
        for (std::uint32_t i = 0; i < 256; ++i) {
            std::uint32_t c = i;
            for (int k = 0; k < 8; ++k) c = (c & 1u) ? 0xEDB88320u ^ (c >> 1) : c >> 1;
            t[i] = c;
        }
        return t;
    }();
    std::uint32_t crc = 0xFFFFFFFFu;
    for (const char c : data) crc = table[(crc ^ static_cast<unsigned char>(c)) & 0xFFu] ^ (crc >> 8);
    return ~crc;
}

class Deflater {
public:
    // `chain` is how many earlier positions to try per match: 32 is quick, 1024 is thorough.
    Deflater(std::string_view in, std::string& out, int chain) : in_(in), out_(out), chain_(chain) {
        const std::size_t n = in_.size();
        tokens_.reserve(std::min<std::size_t>(n, kBlock) + 1);
        std::size_t start = 0, i = 0;
        Match now = find(0, 0);
        while (i < n) {
            const Match next = now.length > 0 && now.length < 64 && i + 1 < n ? (insert(i), find(i + 1, now.length)) : Match{};
            const bool peeked = now.length > 0 && now.length < 64 && i + 1 < n;
            if (now.length == 0 || next.length > now.length) {  // a literal, or waiting one byte finds something longer
                if (!peeked) insert(i);
                tokens_.push_back(static_cast<unsigned char>(in_[i]));
                ++i;
                now = peeked ? next : find(i, 0);
            } else {
                tokens_.push_back(0x80000000u | static_cast<std::uint32_t>(now.length - 3) << 16 | static_cast<std::uint32_t>(now.distance - 1));
                for (int k = peeked ? 1 : 0; k < now.length; ++k) insert(i + static_cast<std::size_t>(k));
                i += static_cast<std::size_t>(now.length);
                now = find(i, 0);
            }
            if (tokens_.size() >= kBlock && i < n) {
                block(start, i, false);
                start = i;
            }
        }
        block(start, n, true);
        while (bit_count_ > 0) {
            out_.push_back(static_cast<char>(bits_ & 0xFFu));
            bits_ >>= 8;
            bit_count_ = bit_count_ > 8 ? bit_count_ - 8 : 0;
        }
    }

private:
    static constexpr std::size_t kBlock = 1u << 15, kWindow = 1u << 15;
    struct Match { int length = 0, distance = 0; };
    struct Codes { std::uint8_t len[288] = {}; std::uint16_t code[288] = {}; };

    unsigned char byte(std::size_t i) const { return static_cast<unsigned char>(in_[i]); }
    std::size_t hash(std::size_t i) const { return ((byte(i) << 16 | byte(i + 1) << 8 | byte(i + 2)) * 2654435761u) >> 17; }
    void insert(std::size_t i) {
        if (i + 2 >= in_.size()) return;
        const std::size_t h = hash(i);
        prev_[i % kWindow] = head_[h];
        head_[h] = static_cast<std::int64_t>(i);
    }
    // The longest match at `i` that beats `floor`.
    Match find(std::size_t i, int floor) const {
        const int limit = static_cast<int>(std::min<std::size_t>(258, in_.size() - std::min(i, in_.size())));
        Match best;
        best.length = std::max(2, floor);
        if (limit <= best.length) return {};
        int tries = chain_;
        for (std::int64_t at = head_[hash(i)]; at >= 0 && i - static_cast<std::size_t>(at) < kWindow && tries-- > 0; at = prev_[static_cast<std::size_t>(at) % kWindow]) {
            const std::size_t from = static_cast<std::size_t>(at);
            const std::size_t end = static_cast<std::size_t>(best.length);  // a longer match must agree here, so look here first
            if (byte(from + end) != byte(i + end)) continue;
            int length = 0;
            while (length < limit && byte(from + static_cast<std::size_t>(length)) == byte(i + static_cast<std::size_t>(length))) ++length;
            if (length <= best.length || (length == 3 && i - from > 4096)) continue;  // three far-away bytes cost more than literals
            best.length = length;
            best.distance = static_cast<int>(i - from);
            if (length == limit) break;
        }
        return best.distance > 0 ? best : Match{};
    }

    void put(std::uint32_t value, int count) {
        bits_ |= static_cast<std::uint64_t>(value) << bit_count_;
        bit_count_ += count;
        while (bit_count_ >= 8) {
            out_.push_back(static_cast<char>(bits_ & 0xFFu));
            bits_ >>= 8;
            bit_count_ -= 8;
        }
    }

    static int log2(std::uint32_t v) { int k = 0; while (v >>= 1) ++k; return k; }
    struct Symbol { int code, extra; std::uint32_t value; };
    static Symbol length_symbol(std::uint32_t l) {  // l = length - 3
        if (l == 255) return {285, 0, 0};
        if (l < 8) return {257 + static_cast<int>(l), 0, 0};
        const int k = log2(l);
        return {257 + 4 * (k - 1) + static_cast<int>(l >> (k - 2) & 3u), k - 2, l & ((1u << (k - 2)) - 1)};
    }
    static Symbol distance_symbol(std::uint32_t d) {  // d = distance - 1
        if (d < 4) return {static_cast<int>(d), 0, 0};
        const int k = log2(d);
        return {2 * k + static_cast<int>(d >> (k - 1) & 1u), k - 1, d & ((1u << (k - 1)) - 1)};
    }

    // Canonical Huffman codes for `freq`, none longer than `limit`, always at least two symbols so the code is complete.
    static void build(const std::uint32_t* freq, int n, int limit, Codes& out) {
        struct Leaf { std::uint32_t freq; int symbol; };
        Leaf leaves[288];
        int m = 0;
        for (int i = 0; i < n; ++i) {
            if (freq[i] > 0) leaves[m++] = {freq[i], i};
        }
        for (int i = 0; m < 2; ++i) {
            if (freq[i] == 0) leaves[m++] = {1, i};
        }
        std::sort(leaves, leaves + m, [](const Leaf& a, const Leaf& b) { return a.freq != b.freq ? a.freq < b.freq : a.symbol < b.symbol; });
        std::uint64_t weight[576];
        int parent[576] = {}, depth[576] = {}, count[64] = {};
        for (int i = 0; i < m; ++i) weight[i] = leaves[i].freq;
        int leaf = 0, inner = m;
        for (int end = m; end < 2 * m - 1; ++end) {
            weight[end] = 0;
            for (int side = 0; side < 2; ++side) {
                const int pick = inner >= end || (leaf < m && weight[leaf] <= weight[inner]) ? leaf++ : inner++;
                weight[end] += weight[pick];
                parent[pick] = end;
            }
        }
        for (int i = 2 * m - 3; i >= 0; --i) depth[i] = depth[parent[i]] + 1;
        for (int i = 0; i < m; ++i) ++count[std::min(depth[i], limit)];
        std::int64_t room = std::int64_t{1} << limit;
        for (int l = 1; l <= limit; ++l) room -= static_cast<std::int64_t>(count[l]) << (limit - l);
        for (; room < 0; ++room) {  // clamping made the code too full: split shorter codes until it fits
            --count[limit];
            int l = limit - 1;
            while (count[l] == 0) --l;
            --count[l];
            count[l + 1] += 2;
        }
        int next = 0;
        for (int l = limit; l > 0; --l) {
            for (int c = count[l]; c > 0; --c) out.len[leaves[next++].symbol] = static_cast<std::uint8_t>(l);
        }
        std::uint32_t code = 0;
        for (int l = 1; l <= limit; ++l) {
            for (int i = 0; i < n; ++i) {
                if (out.len[i] != l) continue;
                std::uint32_t flipped = 0;
                for (int b = 0; b < l; ++b) flipped |= (code >> b & 1u) << (l - 1 - b);
                out.code[i] = static_cast<std::uint16_t>(flipped);
                ++code;
            }
            code <<= 1;
        }
    }

    void block(std::size_t from, std::size_t to, bool last) {
        std::uint32_t literal_freq[286] = {}, distance_freq[30] = {}, code_freq[19] = {};
        std::uint64_t cost = 0;
        for (const std::uint32_t token : tokens_) {
            if (token < 256) { ++literal_freq[token]; continue; }
            const Symbol l = length_symbol(token >> 16 & 0xFFu), d = distance_symbol(token & 0x7FFFu);
            ++literal_freq[l.code];
            ++distance_freq[d.code];
            cost += static_cast<std::uint64_t>(l.extra + d.extra);
        }
        ++literal_freq[256];
        Codes literals, distances, lengths;
        build(literal_freq, 286, 15, literals);
        build(distance_freq, 30, 15, distances);
        for (int i = 0; i < 286; ++i) cost += static_cast<std::uint64_t>(literal_freq[i]) * literals.len[i];
        for (int i = 0; i < 30; ++i) cost += static_cast<std::uint64_t>(distance_freq[i]) * distances.len[i];

        int literal_count = 286, distance_count = 30;
        while (literal_count > 257 && literals.len[literal_count - 1] == 0) --literal_count;
        while (distance_count > 1 && distances.len[distance_count - 1] == 0) --distance_count;
        std::vector<int> all;
        for (int i = 0; i < literal_count; ++i) all.push_back(literals.len[i]);
        for (int i = 0; i < distance_count; ++i) all.push_back(distances.len[i]);
        struct Run { int code, extra; std::uint32_t value; };
        std::vector<Run> runs;
        for (std::size_t i = 0; i < all.size();) {
            std::size_t same = 1;
            while (i + same < all.size() && all[i + same] == all[i]) ++same;
            std::size_t left = same;
            if (all[i] == 0) {
                while (left >= 11) { const std::size_t k = std::min<std::size_t>(left, 138); runs.push_back({18, 7, static_cast<std::uint32_t>(k - 11)}); left -= k; }
                if (left >= 3) { runs.push_back({17, 3, static_cast<std::uint32_t>(left - 3)}); left = 0; }
            } else {
                runs.push_back({all[i], 0, 0});
                --left;
                while (left >= 3) { const std::size_t k = std::min<std::size_t>(left, 6); runs.push_back({16, 2, static_cast<std::uint32_t>(k - 3)}); left -= k; }
            }
            for (; left > 0; --left) runs.push_back({all[i], 0, 0});
            i += same;
        }
        for (const Run& r : runs) ++code_freq[r.code];
        build(code_freq, 19, 7, lengths);
        static constexpr int order[19] = {16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15};
        int code_count = 19;
        while (code_count > 4 && lengths.len[order[code_count - 1]] == 0) --code_count;
        cost += 17 + 3 * static_cast<std::uint64_t>(code_count);
        for (const Run& r : runs) cost += static_cast<std::uint64_t>(lengths.len[r.code] + r.extra);

        const std::uint64_t size = to - from, stored = size * 8 + (size / 65535 + 1) * 42;
        if (stored <= cost) {
            do {
                const std::size_t chunk = std::min<std::size_t>(to - from, 65535);
                put(last && from + chunk == to ? 1 : 0, 3);
                if (bit_count_ > 0) put(0, 8 - bit_count_);
                put(static_cast<std::uint32_t>(chunk), 16);
                put(static_cast<std::uint32_t>(~chunk & 0xFFFFu), 16);
                out_.append(in_.substr(from, chunk));
                from += chunk;
            } while (from < to);
            tokens_.clear();
            return;
        }
        put(last ? 5 : 4, 3);
        put(static_cast<std::uint32_t>(literal_count - 257), 5);
        put(static_cast<std::uint32_t>(distance_count - 1), 5);
        put(static_cast<std::uint32_t>(code_count - 4), 4);
        for (int i = 0; i < code_count; ++i) put(lengths.len[order[i]], 3);
        for (const Run& r : runs) {
            put(lengths.code[r.code], lengths.len[r.code]);
            if (r.extra > 0) put(r.value, r.extra);
        }
        for (const std::uint32_t token : tokens_) {
            if (token < 256) { put(literals.code[token], literals.len[token]); continue; }
            const Symbol l = length_symbol(token >> 16 & 0xFFu), d = distance_symbol(token & 0x7FFFu);
            put(literals.code[l.code], literals.len[l.code]);
            if (l.extra > 0) put(l.value, l.extra);
            put(distances.code[d.code], distances.len[d.code]);
            if (d.extra > 0) put(d.value, d.extra);
        }
        put(literals.code[256], literals.len[256]);
        tokens_.clear();
    }

    std::string_view in_;
    std::string& out_;
    int chain_;
    std::vector<std::uint32_t> tokens_;
    std::vector<std::int64_t> head_ = std::vector<std::int64_t>(kWindow, -1), prev_ = std::vector<std::int64_t>(kWindow, -1);
    std::uint64_t bits_ = 0;
    int bit_count_ = 0;
};

inline std::string gzip(std::string_view in, int chain = 32) {
    std::string out("\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\xff", 10);
    out.reserve(in.size() / 3 + 64);
    Deflater(in, out, chain);
    const std::uint32_t tail[2] = {crc32(in), static_cast<std::uint32_t>(in.size())};
    for (const std::uint32_t v : tail) {
        for (int shift = 0; shift < 32; shift += 8) out.push_back(static_cast<char>(v >> shift & 0xFFu));
    }
    return out;
}

}  // namespace aster::net
