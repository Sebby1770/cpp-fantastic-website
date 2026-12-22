#pragma once
#include "base.hpp"

namespace aster::core {

// Streams JSON into an Out. Commas are placed automatically; strings always leave as valid UTF-8.
class Json {
public:
    explicit Json(Out& out) : o_(out) {}

    Json& obj() { open('{'); return *this; }
    Json& arr() { open('['); return *this; }
    Json& end_obj() { close('}'); return *this; }
    Json& end_arr() { close(']'); return *this; }
    Json& key(Str k) { sep(); text(k); o_.put(':'); fresh_ = true; return *this; }

    Json& val(Str s) { sep(); text(s); return *this; }
    Json& val(const char* s) { return val(Str(s)); }
    Json& val(i32 v) { sep(); put_int(o_, v); return *this; }
    Json& val(i64 v) { sep(); put_int(o_, v); return *this; }
    Json& val(u32 v) { sep(); put_int(o_, v); return *this; }
    Json& val(double v) { sep(); put_fixed4(o_, v); return *this; }
    Json& val(bool v) { sep(); o_.put(v ? Str("true") : Str("false")); return *this; }
    template <class T> Json& kv(Str k, T v) { key(k); return val(v); }

private:
    void sep() { if (!fresh_) o_.put(','); fresh_ = false; }
    void open(char c) { sep(); o_.put(c); fresh_ = true; }
    void close(char c) { o_.put(c); fresh_ = false; }
    void text(Str s) {
        o_.put('"');
        for (u32 i = 0; i < s.n;) {
            const char c = s[i];
            const u32 len = utf8_len(s, i);
            if (len == 0) { o_.put("\xEF\xBF\xBD"); ++i; continue; }  // U+FFFD
            if (len > 1) { o_.put(Str(s.p + i, len)); i += len; continue; }
            ++i;
            if (c == '"' || c == '\\') { o_.put('\\'); o_.put(c); }
            else if (c == '\n') o_.put("\\n");
            else if (c == '\r') o_.put("\\r");
            else if (c == '\t') o_.put("\\t");
            else if (static_cast<u8>(c) < 0x20) { o_.put("\\u"); put_hex(o_, static_cast<u8>(c), 4); }
            else o_.put(c);
        }
        o_.put('"');
    }
    Out& o_;
    bool fresh_ = true;
};

}  // namespace aster::core
