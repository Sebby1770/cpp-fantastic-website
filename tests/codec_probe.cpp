// Runs the hand-written codecs for tests/codec.test.mjs, which checks them against Node's zlib and OpenSSL.
// Input is a stream of "<verb> <number> <size>\n<size bytes>"; each answer is "<size>\n<size bytes>".
#include "net/gzip.hpp"
#include "net/ws.hpp"

#include <iostream>
#include <string>

int main() {
    std::ios::sync_with_stdio(false);
    std::string verb;
    int number = 0;
    std::size_t size = 0;
    while (std::cin >> verb >> number >> size) {
        std::cin.get();
        std::string body(size, '\0');
        std::cin.read(&body[0], static_cast<std::streamsize>(size));
        const std::string out = verb == "gzip" ? aster::net::gzip(body, number) : aster::net::base64(aster::net::sha1(body));
        std::cout << out.size() << '\n';
        std::cout.write(out.data(), static_cast<std::streamsize>(out.size()));
    }
}
