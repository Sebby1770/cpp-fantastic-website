#pragma once
// The page's files, held in memory. A request is looked up by name in this table and never becomes a path on disk, so
// there is nothing for "../" to escape from. Edits on disk are noticed within a second, which keeps development easy.
#include "../net/gzip.hpp"
#include "../net/http.hpp"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <map>
#include <memory>
#include <mutex>
#include <sys/stat.h>

namespace aster {
namespace fs = std::filesystem;

inline std::string hex64(std::uint64_t v) {
    std::string out(16, '0');
    for (std::size_t i = 16; i-- > 0; v >>= 4) out[i] = "0123456789abcdef"[v & 15u];
    return out;
}
inline std::uint64_t fingerprint(std::string_view data) {  // FNV-1a
    std::uint64_t h = 14695981039346656037ull;
    for (const char c : data) h = (h ^ static_cast<unsigned char>(c)) * 1099511628211ull;
    return h;
}

struct Asset {
    std::string type, body, packed, etag, modified;  // `packed` is the gzip form, empty when it would not help
    std::time_t changed = 0;
    std::int64_t stamp = 0;
    std::uintmax_t size = 0;
};

inline const char* mime_type(const std::string& ext) {
    static const std::map<std::string, const char*> types = {
        {".html", "text/html; charset=utf-8"}, {".css", "text/css; charset=utf-8"}, {".js", "text/javascript; charset=utf-8"},
        {".mjs", "text/javascript; charset=utf-8"}, {".json", "application/json; charset=utf-8"}, {".map", "application/json; charset=utf-8"},
        {".webmanifest", "application/manifest+json; charset=utf-8"}, {".svg", "image/svg+xml"}, {".txt", "text/plain; charset=utf-8"},
        {".wasm", "application/wasm"}, {".png", "image/png"}, {".jpg", "image/jpeg"}, {".jpeg", "image/jpeg"}, {".webp", "image/webp"},
        {".gif", "image/gif"}, {".ico", "image/x-icon"}, {".woff2", "font/woff2"}, {".xml", "application/xml; charset=utf-8"}};
    const auto at = types.find(ext);
    return at == types.end() ? "application/octet-stream" : at->second;
}

class Assets {
public:
    explicit Assets(fs::path root) : root_(std::move(root)) { scan(); }

    std::shared_ptr<const Asset> find(const std::string& path) {
        const auto now = std::chrono::steady_clock::now().time_since_epoch().count();
        auto last = checked_.load();
        constexpr auto second = std::chrono::steady_clock::duration(std::chrono::seconds(1)).count();
        if (now - last > second && checked_.compare_exchange_strong(last, now)) scan();  // one thread wins and looks
        const std::lock_guard<std::mutex> lock(mutex_);
        const auto at = files_.find(path.back() == '/' ? path + "index.html" : path);
        return at == files_.end() ? nullptr : at->second;
    }
    std::size_t count() const { const std::lock_guard<std::mutex> lock(mutex_); return files_.size(); }
    const fs::path& root() const { return root_; }

private:
    void scan() {
        std::map<std::string, std::shared_ptr<const Asset>> old, next;
        {
            const std::lock_guard<std::mutex> lock(mutex_);
            old = files_;
        }
        std::error_code ec;
        for (fs::recursive_directory_iterator it(root_, fs::directory_options::skip_permission_denied, ec), end; !ec && it != end; it.increment(ec)) {
            const std::string name = it->path().filename().string();
            struct stat info{};
            if (name.empty() || name[0] == '.' || ::lstat(it->path().c_str(), &info) != 0) {  // hidden files are not for serving
                if (it->is_directory(ec)) it.disable_recursion_pending();
                continue;
            }
            if (!S_ISREG(info.st_mode)) continue;  // a symlink could point anywhere
            const std::string key = "/" + it->path().lexically_relative(root_).generic_string();
            const auto known = old.find(key);
            if (known != old.end() && known->second->stamp == stamp(info) && known->second->size == static_cast<std::uintmax_t>(info.st_size)) {
                next[key] = known->second;
            } else if (auto fresh = load(it->path(), info)) {
                next[key] = std::move(fresh);
            }
        }
        if (ec) return;  // keep serving what we have
        const std::lock_guard<std::mutex> lock(mutex_);
        files_.swap(next);
    }

    // When a file last changed, to the nanosecond: two edits in one second are two edits.
    static std::int64_t stamp(const struct stat& info) {
#ifdef __APPLE__
        const timespec& t = info.st_mtimespec;
#else
        const timespec& t = info.st_mtim;
#endif
        return static_cast<std::int64_t>(t.tv_sec) * 1000000000 + t.tv_nsec;
    }
    static std::shared_ptr<const Asset> load(const fs::path& path, const struct stat& info) {
        if (info.st_size > 64 * 1024 * 1024) return nullptr;
        std::ifstream file(path, std::ios::binary);
        if (!file) return nullptr;
        auto a = std::make_shared<Asset>();
        a->body.assign(std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>());
        a->type = mime_type(path.extension().string());
        a->etag = hex64(fingerprint(a->body));
        a->changed = info.st_mtime;
        a->stamp = stamp(info);
        a->size = static_cast<std::uintmax_t>(info.st_size);
        a->modified = net::http_date(info.st_mtime);
        const bool text = a->type.find("text") == 0 || a->type.find("json") != std::string::npos || a->type.find("xml") != std::string::npos || a->type == "application/wasm";
        if (text && a->body.size() > 256 && a->body.size() <= 512 * 1024) {  // more would keep other visitors waiting
            a->packed = net::gzip(a->body, 512);
            if (a->packed.size() > a->body.size() * 9 / 10) a->packed.clear();
        }
        return a;
    }

    fs::path root_;
    std::atomic<std::chrono::steady_clock::rep> checked_{std::chrono::steady_clock::now().time_since_epoch().count()};
    mutable std::mutex mutex_;
    std::map<std::string, std::shared_ptr<const Asset>> files_;
};

}  // namespace aster
