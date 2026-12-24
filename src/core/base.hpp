#pragma once
// Freestanding building blocks. Nothing under src/core may include a system header: the same files are compiled
// by the native toolchain and by `clang --target=wasm32 -nostdlib`.

#ifdef __FAST_MATH__
#error "The engine must give the same bytes everywhere, which -ffast-math does not allow."
#endif
#ifdef __clang__
#pragma STDC FP_CONTRACT OFF  // GCC has no such pragma and needs -ffp-contract=off; rounds_like_wasm() checks
#endif

namespace aster::core {

using u8 = unsigned char;
using u32 = unsigned int;
using u64 = unsigned long long;
using i32 = int;
using i64 = long long;
static_assert(sizeof(u32) == 4 && sizeof(u64) == 8 && sizeof(float) == 4 && sizeof(double) == 8);

inline constexpr const char* kVersion = "5.0.0";

// Does a * b + c round twice here, as it does in WebAssembly? A compiler that fuses the two gives different worlds.
inline bool rounds_like_wasm() {
    volatile float a = 1.000244140625f, c = -1.00048828125f;  // 1 + 2^-12 and -(1 + 2^-11)
    const float x = a, y = a, z = c;
    return x * y + z == 0.0f;
}

template <class T> constexpr T min2(T a, T b) { return b < a ? b : a; }
template <class T> constexpr T max2(T a, T b) { return a < b ? b : a; }
template <class T> constexpr T clamp3(T v, T lo, T hi) { return v < lo ? lo : (hi < v ? hi : v); }

// A view of bytes that somebody else owns.
struct Str {
    const char* p = "";
    u32 n = 0;
    constexpr Str() = default;
    constexpr Str(const char* s) : p(s) { while (s[n] != '\0') ++n; }
    constexpr Str(const char* s, u32 len) : p(s), n(len) {}
    constexpr char operator[](u32 i) const { return p[i]; }
    constexpr Str from(u32 i) const { return i >= n ? Str() : Str(p + i, n - i); }
    constexpr Str first(u32 k) const { return Str(p, min2(n, k)); }
    constexpr u32 find(char c) const {
        u32 i = 0;
        while (i < n && p[i] != c) ++i;
        return i;
    }
    friend constexpr bool operator==(Str a, Str b) {
        if (a.n != b.n) return false;
        for (u32 i = 0; i < a.n; ++i) {
            if (a.p[i] != b.p[i]) return false;
        }
        return true;
    }
};

// Appends into caller-owned memory. Running out of room sets `overflow` instead of writing past the end.
struct Out {
    char* p;
    u32 cap;
    u32 n = 0;
    bool overflow = false;
    Out(char* mem, u32 size) : p(mem), cap(size) {}
    void put(char c) {
        if (n < cap) p[n++] = c;
        else overflow = true;
    }
    void put(Str s) { for (u32 i = 0; i < s.n; ++i) put(s.p[i]); }
    Str view() const { return Str(p, n); }
};

inline void put_int(Out& o, i64 value) {
    char digits[20];
    u32 n = 0;
    u64 v = value < 0 ? 0ULL - static_cast<u64>(value) : static_cast<u64>(value);
    do { digits[n++] = static_cast<char>('0' + v % 10); v /= 10; } while (v != 0);
    if (value < 0) o.put('-');
    while (n > 0) o.put(digits[--n]);
}

inline void put_hex(Out& o, u64 value, int width) {
    for (int shift = (width - 1) * 4; shift >= 0; shift -= 4) o.put("0123456789abcdef"[(value >> shift) & 15]);
}

// Fixed four decimals, rounded half up from the exact double. printf rounding differs between C libraries.
inline void put_fixed4(Out& o, double value) {
    if (value < 0) { o.put('-'); value = -value; }
    const i64 scaled = static_cast<i64>(value * 10000.0 + 0.5);
    put_int(o, scaled / 10000);
    o.put('.');
    i64 frac = scaled % 10000;
    for (i64 div = 1000; div > 0; div /= 10) { o.put(static_cast<char>('0' + frac / div)); frac %= div; }
}

// ---- UTF-8 -------------------------------------------------------------------------------------------------

// Length of the valid UTF-8 sequence at s[i], or 0 when the bytes there are not valid.
inline u32 utf8_len(Str s, u32 i) {
    const u8 a = static_cast<u8>(s[i]);
    if (a < 0x80) return 1;
    const u32 need = a >= 0xF0 ? 4 : a >= 0xE0 ? 3 : 2;
    if (a < 0xC2 || a > 0xF4 || i + need > s.n) return 0;
    for (u32 k = 1; k < need; ++k) {
        if ((static_cast<u8>(s[i + k]) & 0xC0) != 0x80) return 0;
    }
    const u8 b = static_cast<u8>(s[i + 1]);
    if ((a == 0xE0 && b < 0xA0) || (a == 0xED && b > 0x9F) || (a == 0xF0 && b < 0x90) || (a == 0xF4 && b > 0x8F)) return 0;
    return need;
}

// ---- hashing -----------------------------------------------------------------------------------------------

inline u32 fnv32(Str s) {
    u32 h = 2166136261u;
    for (u32 i = 0; i < s.n; ++i) { h ^= static_cast<u8>(s[i]); h *= 16777619u; }
    return h;
}

inline u64 fnv64(const void* data, u64 size, u64 h = 14695981039346656037ULL) {
    const u8* b = static_cast<const u8*>(data);
    for (u64 i = 0; i < size; ++i) { h ^= b[i]; h *= 1099511628211ULL; }
    return h;
}

// ---- math --------------------------------------------------------------------------------------------------

inline float sqrt1(float x) { return __builtin_sqrtf(x); }
inline double sqrt1(double x) { return __builtin_sqrt(x); }
inline constexpr double kTau = 6.283185307179586;

namespace detail {
inline double ksin(double r) {
    const double z = r * r;
    return r + r * z * (-1.66666666666666324348e-01 + z * (8.33333333332248946124e-03 + z * (-1.98412698298579493134e-04 +
           z * (2.75573137070700676789e-06 + z * (-2.50507602534068634195e-08 + z * 1.58969099521155010221e-10)))));
}
inline double kcos(double r) {
    const double z = r * r;
    return 1.0 - 0.5 * z + z * z * (4.16666666666666019037e-02 + z * (-1.38888888888741095749e-03 + z * (2.48015872894767294178e-05 +
           z * (-2.75573143513906633035e-07 + z * (2.08757232129817482790e-09 + z * -1.13596475577881948265e-11)))));
}
}  // namespace detail

// libm's sin and cos differ in the last bit between platforms, which is enough to change a world.
inline double sine(double x, int quarter = 0) {
    const double k = x * 0.63661977236758134308;
    const i64 n = static_cast<i64>(k + (k >= 0 ? 0.5 : -0.5));
    const double turns = static_cast<double>(n);
    const double r = (x - turns * 1.57079632673412561417e+00) - turns * 6.07710050650619224932e-11;
    switch ((n + quarter) & 3) {
        case 0: return detail::ksin(r);
        case 1: return detail::kcos(r);
        case 2: return -detail::ksin(r);
        default: return -detail::kcos(r);
    }
}
inline double cosine(double x) { return sine(x, 1); }

// ---- random numbers ----------------------------------------------------------------------------------------

// PCG32. The standard library's distributions and std::shuffle are free to differ between vendors; these are not.
struct Rng {
    u64 state = 0;
    u64 inc = 0;
    Rng() = default;
    explicit Rng(u64 seed) : inc((seed << 1) | 1) { next(); state += seed * 6364136223846793005ULL; next(); }
    u32 next() {
        const u64 old = state;
        state = old * 6364136223846793005ULL + inc;
        const u32 x = static_cast<u32>(((old >> 18) ^ old) >> 27);
        const u32 rot = static_cast<u32>(old >> 59);
        return (x >> rot) | (x << ((0u - rot) & 31));
    }
    double unit() { return next() * (1.0 / 4294967296.0); }  // [0, 1), exact
    double span(double lo, double width) { return lo + unit() * width; }
    u32 below(u32 bound) {  // unbiased
        const u32 threshold = (0u - bound) % bound;
        for (;;) {
            const u64 m = static_cast<u64>(next()) * bound;
            if (static_cast<u32>(m) >= threshold) return static_cast<u32>(m >> 32);
        }
    }
    i32 range(i32 lo, i32 hi) { return lo + static_cast<i32>(below(static_cast<u32>(hi - lo + 1))); }
    template <class T> void shuffle(T* items, u32 n) {
        for (u32 i = n; i > 1; --i) {
            const u32 j = below(i);
            const T t = items[i - 1];
            items[i - 1] = items[j];
            items[j] = t;
        }
    }
};

}  // namespace aster::core
