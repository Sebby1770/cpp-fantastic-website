#include "app/app.hpp"

#include <csignal>
#include <iostream>

namespace {

aster::net::Server* g_server = nullptr;
void on_signal(int) { if (g_server != nullptr) g_server->stop(); }

constexpr const char* kHelp =
    "AsterForge: a small C++ web server, and the molten well it serves\n\n"
    "Usage: cpp_fantastic_website [options]\n"
    "  --host ADDRESS        Address to listen on (default 127.0.0.1; use 0.0.0.0 to let other machines in)\n"
    "  --port N              Port, 0 to 65535 (default 8080; 0 picks a free one and prints it)\n"
    "  --threads N           Event loops, 1 to 64 (default: one per CPU, at most 8)\n"
    "  --public DIR          Folder of page files (default: the nearest public/)\n"
    "  --max-body N          Largest request body in bytes (default 1048576)\n"
    "  --max-connections N   Most connections at once (default 4096)\n"
    "  --max-per-ip N        Most connections from one address (default 1024)\n"
    "  --rate-limit N        Requests a second from one address, with bursts of twice that (default 50; 0 turns it off)\n"
    "  --request-timeout N   Seconds a request may take to arrive (default 10)\n"
    "  --idle-timeout N      Seconds a quiet connection is kept (default 15)\n"
    "  --log-format F        json or text (default json)\n"
    "  --quiet               No access log and no banner\n"
    "  --version             Print the version\n"
    "  --help                Print this\n";

struct Usage : std::runtime_error { using std::runtime_error::runtime_error; };

std::uint64_t number(const std::string& flag, const std::string& text, std::uint64_t lo, std::uint64_t hi) {
    std::uint64_t v = 0;
    if (!aster::net::parse_u64(text, v) || v < lo || v > hi) {
        throw Usage(flag + " needs a whole number from " + std::to_string(lo) + " to " + std::to_string(hi) + ", not \"" + text + "\"");
    }
    return v;
}

aster::fs::path find_public(const char* program) {
    std::error_code ec;
    const aster::fs::path here = aster::fs::current_path(ec), exe = aster::fs::weakly_canonical(aster::fs::absolute(program, ec), ec).parent_path();
    for (const auto& base : {here, exe}) {
        for (const char* up : {".", "..", "../.."}) {
            const auto candidate = (base / up / "public").lexically_normal();
            if (aster::fs::exists(candidate / "index.html", ec)) return candidate;
        }
    }
    throw Usage("Could not find a public/ folder with an index.html. Point to one with --public DIR.");
}

}  // namespace

int main(int argc, char** argv) {
    if (!aster::core::rounds_like_wasm()) {
        std::cerr << "This build rounds differently from WebAssembly, so shared wells would drift apart.\nBuild it with CMake, or add -ffp-contract=off.\n";
        return 1;
    }
    aster::net::Settings settings;
    aster::Options options;
    settings.loops = static_cast<int>(std::min(std::max(std::thread::hardware_concurrency(), 1u), 8u));
    bool quiet = false;
    try {
        for (int i = 1; i < argc; ++i) {
            const std::string flag = argv[i];
            if (flag == "--help" || flag == "-h") { std::cout << kHelp; return 0; }
            if (flag == "--version") { std::cout << "AsterForge " << aster::view(aster::core::kVersion) << "\n"; return 0; }
            if (flag == "--quiet") { quiet = true; continue; }
            static constexpr const char* known[] = {"--host", "--port", "--threads", "--public", "--max-body", "--max-connections", "--max-per-ip",
                                                    "--rate-limit", "--request-timeout", "--idle-timeout", "--log-format"};
            if (std::find(std::begin(known), std::end(known), flag) == std::end(known)) throw Usage("Unknown option " + flag);
            if (++i >= argc) throw Usage(flag + " needs a value");
            const std::string value = argv[i];
            if (value.empty()) throw Usage(flag + " needs a value");  // an unset variable in a script, and an empty host means every network
            const auto num = [&](std::uint64_t lo, std::uint64_t hi) { return number(flag, value, lo, hi); };
            if (flag == "--host") settings.host = value;
            else if (flag == "--port") settings.port = static_cast<int>(num(0, 65535));
            else if (flag == "--threads") settings.loops = static_cast<int>(num(1, 64));
            else if (flag == "--public") options.public_dir = value;
            else if (flag == "--max-body") settings.limits.body = num(0, 1u << 30);
            else if (flag == "--max-connections") settings.max_connections = num(1, 1000000);
            else if (flag == "--max-per-ip") settings.max_per_ip = num(1, 1000000);
            else if (flag == "--rate-limit") options.rate_limit = static_cast<int>(num(0, 1000000));
            else if (flag == "--request-timeout") settings.request = std::chrono::seconds(num(1, 3600));
            else if (flag == "--idle-timeout") settings.idle = std::chrono::seconds(num(1, 3600));
            else if (value == "json" || value == "text") options.log = value == "json" ? aster::AccessLog::Format::json : aster::AccessLog::Format::text;
            else throw Usage("--log-format is json or text");
        }
        if (options.public_dir.empty()) options.public_dir = find_public(argv[0]);
        std::error_code ec;
        if (!aster::fs::exists(options.public_dir / "index.html", ec)) throw Usage("There is no index.html in " + options.public_dir.string());
    } catch (const Usage& problem) {
        std::cerr << problem.what() << "\nTry --help.\n";
        return 2;
    }
    if (quiet) options.log = aster::AccessLog::Format::off;

    try {
        aster::App app(options);
        aster::net::Server server(app, settings);
        app.attach(server);
        g_server = &server;
        struct sigaction action{};
        action.sa_handler = on_signal;
        ::sigaction(SIGINT, &action, nullptr);
        ::sigaction(SIGTERM, &action, nullptr);
        std::signal(SIGPIPE, SIG_IGN);
        if (!quiet) {
            const bool v6 = settings.host.find(':') != std::string::npos;
            std::cout << "AsterForge " << aster::view(aster::core::kVersion) << " on http://" << (v6 ? "[" : "") << settings.host << (v6 ? "]" : "") << ":" << server.port()
                      << "\n" << app.assets().count() << " files from " << app.assets().root().string() << ", " << settings.loops << " event loops\n" << std::flush;
        }
        server.run();
        app.detach();
        g_server = nullptr;
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << "\n";
        return 1;
    }
}
