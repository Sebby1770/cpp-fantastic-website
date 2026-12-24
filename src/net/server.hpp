#pragma once
// Event loops. One thread accepts; N loops each own a poller and their connections. Nothing here waits for a client:
// every socket is non-blocking and every stage of a connection's life has a deadline.
#include "http.hpp"
#include "ws.hpp"

#include <arpa/inet.h>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <fcntl.h>
#include <functional>
#include <memory>
#include <mutex>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdexcept>
#include <sys/resource.h>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>
#include <unordered_map>
#ifdef __linux__
#include <sys/epoll.h>
#else
#include <sys/event.h>
#endif
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

namespace aster::net {

using Clock = std::chrono::steady_clock;
using std::chrono::milliseconds;
using ConnId = std::uint64_t;  // the loop's index in the top byte, a serial number below it; never reused

// What the application supplies. handle() and the ws_ calls arrive on loop threads, several at once.
struct Handler {
    virtual ~Handler() = default;
    virtual Response handle(const Request& request, const std::string& ip) = 0;
    virtual void done(const std::string& ip, const Request& request, int status, std::size_t bytes, double seconds) = 0;
    virtual std::string event() = 0;  // the next server-sent event for /api/stream readers
    virtual void ws_open(ConnId, const Request&) = 0;
    virtual void ws_message(ConnId, std::string_view) = 0;
    virtual void ws_closed(ConnId) = 0;
};

struct Settings {
    std::string host = "127.0.0.1";
    int port = 8080, loops = 4;
    std::size_t max_connections = 4096, max_per_ip = 1024, max_streams = 256;
    Limits limits;
    milliseconds idle{15000}, request{10000}, stall{15000};
};

inline void set_nonblocking(int fd) {
    ::fcntl(fd, F_SETFL, ::fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
    ::fcntl(fd, F_SETFD, FD_CLOEXEC);
}

// Wakes a poll() from another thread or a signal handler.
class Wakeup {
public:
    Wakeup() {
        if (::pipe(fds_) != 0) throw std::runtime_error("Could not create a pipe");
        for (const int fd : fds_) set_nonblocking(fd);
    }
    ~Wakeup() { ::close(fds_[0]); ::close(fds_[1]); }
    Wakeup(const Wakeup&) = delete;
    Wakeup& operator=(const Wakeup&) = delete;
    int fd() const { return fds_[0]; }
    void ring() const noexcept { const char one = 1; if (::write(fds_[1], &one, 1) < 0) {} }  // full means already rung
    void clear() const { char sink[64]; while (::read(fds_[0], sink, sizeof sink) > 0) {} }
private:
    int fds_[2] = {-1, -1};
};

class Poller {
public:
    struct Event { void* tag; bool read, write; };
#ifdef __linux__
    Poller() : fd_(::epoll_create1(EPOLL_CLOEXEC)) { check(); }
    bool add(int fd, void* tag) { return control(EPOLL_CTL_ADD, fd, tag, true, false); }
    void set(int fd, void* tag, bool read, bool write) { control(EPOLL_CTL_MOD, fd, tag, read, write); }
    int wait(Event* out, int max, int timeout) {
        epoll_event raw[128];
        const int n = ::epoll_wait(fd_, raw, std::min(max, 128), timeout);
        for (int i = 0; i < n; ++i) {
            const bool broken = (raw[i].events & (EPOLLERR | EPOLLHUP)) != 0;  // let recv or send report it
            out[i] = {raw[i].data.ptr, broken || (raw[i].events & EPOLLIN) != 0, broken || (raw[i].events & EPOLLOUT) != 0};
        }
        return n;
    }
private:
    bool control(int op, int fd, void* tag, bool read, bool write) {
        epoll_event e{};
        e.events = (read ? static_cast<std::uint32_t>(EPOLLIN) : 0u) | (write ? static_cast<std::uint32_t>(EPOLLOUT) : 0u);
        e.data.ptr = tag;
        return ::epoll_ctl(fd_, op, fd, &e) == 0;
    }
#else
    Poller() : fd_(::kqueue()) { check(); }
    bool add(int fd, void* tag) { return control(fd, tag, true, false); }
    void set(int fd, void* tag, bool read, bool write) { control(fd, tag, read, write); }
    int wait(Event* out, int max, int timeout) {
        struct kevent raw[128];
        const timespec limit{timeout / 1000, (timeout % 1000) * 1000000L};
        const int n = ::kevent(fd_, nullptr, 0, raw, std::min(max, 128), timeout < 0 ? nullptr : &limit);
        for (int i = 0; i < n; ++i) out[i] = {raw[i].udata, raw[i].filter == EVFILT_READ, raw[i].filter == EVFILT_WRITE};
        return n;
    }
private:
    bool control(int fd, void* tag, bool read, bool write) {
        struct kevent change[2];
        EV_SET(&change[0], static_cast<uintptr_t>(fd), EVFILT_READ, EV_ADD | (read ? EV_ENABLE : EV_DISABLE), 0, 0, tag);
        EV_SET(&change[1], static_cast<uintptr_t>(fd), EVFILT_WRITE, EV_ADD | (write ? EV_ENABLE : EV_DISABLE), 0, 0, tag);
        return ::kevent(fd_, change, 2, nullptr, 0, nullptr) == 0;
    }
#endif
public:
    ~Poller() { ::close(fd_); }
    Poller(const Poller&) = delete;
    Poller& operator=(const Poller&) = delete;
private:
    void check() const { if (fd_ < 0) throw std::runtime_error("Could not create a poller"); }
    int fd_;
};

// Who is connected, across every loop.
class Census {
public:
    std::atomic<std::size_t> total{0}, streams{0}, sockets{0}, turned_away{0};

    bool enter(const std::string& ip, std::size_t max_total, std::size_t max_per_ip) {
        const std::lock_guard<std::mutex> lock(mutex_);
        const auto at = by_ip_.find(ip);
        if (total >= max_total || (at != by_ip_.end() && at->second >= max_per_ip)) { ++turned_away; return false; }
        ++by_ip_[ip];
        ++total;
        return true;
    }
    void leave(const std::string& ip) {
        const std::lock_guard<std::mutex> lock(mutex_);
        const auto at = by_ip_.find(ip);
        if (at != by_ip_.end() && --at->second == 0) by_ip_.erase(at);
        --total;
    }
private:
    std::mutex mutex_;
    std::unordered_map<std::string, std::size_t> by_ip_;
};

class Loop {
public:
    using Task = std::function<void(Loop&)>;
    std::atomic<std::size_t> load{0};  // connections here, counted from the moment they are handed over

    Loop(Handler& handler, const Settings& settings, Census& census, unsigned index)
        : handler_(handler), settings_(settings), census_(census), prefix_(static_cast<ConnId>(index) << 56), buffer_(64 * 1024) {
        poller_.add(wakeup_.fd(), nullptr);
    }
    void start() { thread_ = std::thread([this] { run(); }); }
    void join() { if (thread_.joinable()) thread_.join(); }

    // Runs `task` on this loop's thread, in the order posted.
    void post(Task task) {
        bool first = false;
        {
            const std::lock_guard<std::mutex> lock(mutex_);
            first = tasks_.empty();
            tasks_.push_back(std::move(task));
        }
        if (first) wakeup_.ring();
    }

    // The rest runs only on the loop's own thread.

    void adopt(int fd, const std::string& ip) {
        auto made = std::make_unique<Conn>(settings_.limits);
        Conn& c = *made;
        c.fd = fd;
        c.ip = ip;
        c.id = prefix_ | ++serial_;
        c.touched = c.wrote = now_;
        conns_.emplace(c.id, std::move(made));
        if (!poller_.add(fd, &c)) drop(c);
    }

    void send(ConnId id, const std::string& frame) {
        const auto at = conns_.find(id);
        if (at == conns_.end() || at->second->mode != Mode::websocket || at->second->closing) return;
        Conn& c = *at->second;
        if (pending(c) + frame.size() > kMaxBacklog) return drop(c);  // too slow to keep up; it can reconnect and catch up
        queue(c, frame);
        settle(c);
    }

    void hang_up(ConnId id, int code) {
        const auto at = conns_.find(id);
        if (at == conns_.end() || at->second->mode != Mode::websocket || at->second->closing) return;
        Conn& c = *at->second;
        queue(c, ws_close_frame(code));
        c.closing = true;
        settle(c);
    }

    // Answers what is in flight, says goodbye to the rest, and ends the thread.
    void quit() {
        quitting_ = true;
        deadline_ = now_ + milliseconds(3000);
        each([this](Conn& c) {
            if (c.mode == Mode::http && !c.busy && pending(c) == 0) return drop(c);
            if (c.mode == Mode::draining || (c.mode == Mode::http && c.busy)) return;
            if (c.mode == Mode::websocket && !c.closing) queue(c, ws_close_frame(1001));
            c.closing = true;
            settle(c);
        });
    }

private:
    enum class Mode : char { http, events, websocket, draining };
    static constexpr std::size_t kHighWater = 1u << 20, kMaxBacklog = 4u << 20, kMaxDrain = 1u << 20;
    static constexpr int kSweepMs = 250;

    struct Conn {
        explicit Conn(const Limits& limits) : parser(limits) {}
        ConnId id = 0;
        int fd = -1;
        Mode mode = Mode::http;
        bool reading = true, writing = false;  // what the poller is watching for
        bool busy = false;                     // part of a request has arrived
        bool continued = false, eof = false, closing = false, dead = false;
        std::string ip, in, out;
        std::size_t at = 0, sent = 0, drained = 0;
        Clock::time_point touched, began, wrote, pinged;
        Parser parser;
        WsDecoder ws;
    };

    static std::size_t pending(const Conn& c) { return c.out.size() - c.sent; }
    void queue(Conn& c, std::string_view bytes) {
        if (pending(c) == 0) c.wrote = now_;  // the stall clock starts when there is something to write
        c.out += bytes;
    }

    void run() {
        now_ = Clock::now();
        auto next_sweep = now_ + milliseconds(kSweepMs);
        Poller::Event events[128];
        while (!quitting_ || (!conns_.empty() && now_ < deadline_)) {
            const int n = poller_.wait(events, 128, conns_.empty() && !quitting_ ? -1 : kSweepMs);
            now_ = Clock::now();
            for (int i = 0; i < n; ++i) {
                if (events[i].tag == nullptr) { wakeup_.clear(); continue; }
                Conn& c = *static_cast<Conn*>(events[i].tag);  // dropped connections stay in graves_ until this batch is over
                if (!c.dead && events[i].write) advance(c);
                if (!c.dead && events[i].read) receive(c);
            }
            std::vector<Task> tasks;
            {
                const std::lock_guard<std::mutex> lock(mutex_);
                tasks.swap(tasks_);
            }
            for (const Task& task : tasks) task(*this);
            if (now_ >= next_sweep) {
                each([this](Conn& c) { check(c); });
                event_.clear();
                next_sweep = now_ + milliseconds(kSweepMs);
            }
            graves_.clear();
        }
        each([this](Conn& c) { drop(c); });
        graves_.clear();
    }

    template <class F> void each(F fn) {
        std::vector<Conn*> all;
        all.reserve(conns_.size());
        for (const auto& entry : conns_) all.push_back(entry.second.get());
        for (Conn* c : all) if (!c->dead) fn(*c);
    }

    void receive(Conn& c) {
        const ssize_t n = ::recv(c.fd, buffer_.data(), buffer_.size(), 0);
        if (n < 0) return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR ? void() : drop(c);
        c.touched = now_;
        if (c.mode == Mode::draining) {
            c.drained += static_cast<std::size_t>(n);
            return n == 0 || c.drained > kMaxDrain ? drop(c) : void();
        }
        if (n == 0) {
            if (c.mode != Mode::http) return drop(c);
            c.eof = true;  // they have finished asking, which does not mean we have finished answering
        } else if (c.mode != Mode::events) {  // nothing a stream reader says matters
            c.in.append(buffer_.data(), static_cast<std::size_t>(n));
        }
        advance(c);
    }

    // Works through buffered input and pushes out what it produces, until one of them runs out.
    void advance(Conn& c) {
        for (;;) {
            bool dry = true;
            if (c.mode == Mode::http) dry = answer(c);
            if (c.mode == Mode::websocket) dry = listen(c);  // frames may follow straight on from the upgrade
            if (c.at > 0) { c.in.erase(0, c.at); c.at = 0; }
            if (c.eof) c.closing = true;  // reading pauses while output waits, so all that came before the end is answered by now
            flush(c);
            if (c.dead) return;
            if (dry || c.closing || pending(c) >= kHighWater) break;
        }
        watch(c);
    }
    void settle(Conn& c) { flush(c); if (!c.dead) watch(c); }

    // Answers requests until the input runs dry (true) or enough output is waiting (false).
    bool answer(Conn& c) {
        while (!c.closing && c.mode == Mode::http) {
            if (pending(c) >= kHighWater) return false;
            if (c.at == c.in.size()) return true;
            if (!c.busy) { c.busy = true; c.began = now_; }
            const Parser::State state = c.parser.parse(c.in, c.at);
            if (state == Parser::State::done) { respond(c); continue; }
            if (state == Parser::State::error) { refuse(c, c.parser.status, c.parser.reason); return true; }
            if (c.at == c.in.size()) {
                if (c.parser.idle()) c.busy = false;  // only a stray blank line, not the start of a request
                if (c.parser.wants_continue && !c.continued) { c.continued = true; queue(c, "HTTP/1.1 100 Continue\r\n\r\n"); }
            }
            return true;
        }
        return true;
    }

    void respond(Conn& c) {
        const auto start = Clock::now();
        Request& request = c.parser.request;
        Response response;
        try { response = handler_.handle(request, c.ip); } catch (const std::exception&) { response = json_error(500, "Something broke while answering"); }
        if (response.upgrade == Upgrade::events && census_.streams >= settings_.max_streams) response = json_error(503, "Too many open streams").with("Retry-After", "5");
        const bool keep = request.keep_alive && !response.close && !quitting_ && response.upgrade != Upgrade::events;
        queue(c, response.serialize(request.method == "HEAD", keep));
        const Upgrade upgrade = request.method == "HEAD" ? Upgrade::none : response.upgrade;
        if (upgrade == Upgrade::events) {
            c.mode = Mode::events;
            c.pinged = now_;
            ++census_.streams;
            queue(c, handler_.event());
        } else if (upgrade == Upgrade::websocket) {
            c.mode = Mode::websocket;
            c.pinged = now_;
            ++census_.sockets;
            handler_.ws_open(c.id, request);
        } else if (!keep) {
            c.closing = true;
        }
        handler_.done(c.ip, request, response.status, response.body.size(), std::chrono::duration<double>(Clock::now() - start).count());
        c.parser.reset();
        c.busy = c.continued = false;
    }

    void refuse(Conn& c, int status, const char* why) {
        const Response response = json_error(status, why);
        queue(c, response.serialize(false, false));
        c.closing = true;
        c.busy = false;
        handler_.done(c.ip, c.parser.request, status, response.body.size(), 0);
    }

    bool listen(Conn& c) {
        while (!c.closing) {
            switch (c.ws.next(c.in, c.at)) {
                case WsDecoder::Got::more: return true;
                case WsDecoder::Got::message: handler_.ws_message(c.id, c.ws.data); break;
                case WsDecoder::Got::ping: queue(c, ws_frame(WsOp::pong, c.ws.data)); break;
                case WsDecoder::Got::pong: break;
                default: queue(c, ws_close_frame(c.ws.code)); c.closing = true;
            }
        }
        return true;
    }

    void flush(Conn& c) {
        while (pending(c) > 0) {
            const ssize_t n = ::send(c.fd, c.out.data() + c.sent, pending(c), MSG_NOSIGNAL);
            if (n < 0 && errno == EINTR) continue;
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) break;
            if (n <= 0) return drop(c);
            c.sent += static_cast<std::size_t>(n);
            c.wrote = now_;
        }
        if (pending(c) > 0) {
            if (c.sent > kHighWater) { c.out.erase(0, c.sent); c.sent = 0; }
            return;
        }
        c.sent = 0;
        if (c.out.capacity() > kHighWater) std::string().swap(c.out); else c.out.clear();
        if (!c.closing || c.mode == Mode::draining) return;
        if (c.eof) return drop(c);
        // Closing now, with their bytes still unread, would reset the connection and could destroy the answer in flight.
        // Say we are done, then read and ignore until they are too.
        retire(c);
        ::shutdown(c.fd, SHUT_WR);
        c.mode = Mode::draining;
        c.began = now_;
    }

    void watch(Conn& c) {
        const bool read = c.mode == Mode::draining || (!c.eof && !c.closing && pending(c) < kHighWater), write = pending(c) > 0;
        if (read == c.reading && write == c.writing) return;
        c.reading = read;
        c.writing = write;
        poller_.set(c.fd, &c, read, write);
    }

    // Deadlines, looked at four times a second.
    void check(Conn& c) {
        if (pending(c) > 0 && now_ - c.wrote > settings_.stall) return drop(c);
        if (c.mode == Mode::draining) return now_ - c.began > milliseconds(1000) ? drop(c) : void();
        if (c.mode == Mode::http) {
            if (c.busy && now_ - c.began > settings_.request) { refuse(c, 408, "The request took too long to arrive"); return settle(c); }
            if (!c.busy && pending(c) == 0 && now_ - std::max(c.touched, c.wrote) > settings_.idle) drop(c);
            return;
        }
        if (c.closing) return;
        if (c.mode == Mode::events && now_ - c.pinged >= milliseconds(1000)) {
            if (event_.empty()) event_ = handler_.event();
            c.pinged = now_;
            queue(c, event_);
            return settle(c);
        }
        if (c.mode == Mode::websocket && now_ - c.touched > milliseconds(45000)) return drop(c);
        if (c.mode == Mode::websocket && now_ - c.pinged > milliseconds(20000)) {
            c.pinged = now_;
            queue(c, ws_frame(WsOp::ping, ""));
            settle(c);
        }
    }

    void retire(Conn& c) {
        if (c.mode == Mode::events) --census_.streams;
        if (c.mode == Mode::websocket) { --census_.sockets; handler_.ws_closed(c.id); }
    }
    void drop(Conn& c) {
        if (c.dead) return;
        retire(c);
        c.dead = true;
        ::close(c.fd);
        census_.leave(c.ip);
        --load;
        const auto at = conns_.find(c.id);
        graves_.push_back(std::move(at->second));
        conns_.erase(at);
    }

    Handler& handler_;
    const Settings& settings_;
    Census& census_;
    Poller poller_;
    Wakeup wakeup_;
    const ConnId prefix_;
    ConnId serial_ = 0;
    std::vector<char> buffer_;
    std::unordered_map<ConnId, std::unique_ptr<Conn>> conns_;
    std::vector<std::unique_ptr<Conn>> graves_;
    std::string event_;
    Clock::time_point now_, deadline_;
    bool quitting_ = false;
    std::mutex mutex_;
    std::vector<Task> tasks_;
    std::thread thread_;
};

class Server {
public:
    // Binds and listens, or throws saying why not.
    Server(Handler& handler, Settings settings) : settings_(std::move(settings)) {
        rlimit files{};
        if (::getrlimit(RLIMIT_NOFILE, &files) == 0) {
            const rlim_t want = 10240;
            if (files.rlim_cur < want) {
                files.rlim_cur = std::min(files.rlim_max, want);
                ::setrlimit(RLIMIT_NOFILE, &files);
                ::getrlimit(RLIMIT_NOFILE, &files);
            }
            const std::size_t room = files.rlim_cur > 128 ? static_cast<std::size_t>(std::min<rlim_t>(files.rlim_cur, 1u << 20)) - 64 : 64;
            settings_.max_connections = std::min(settings_.max_connections, room);
        }
        listen();
        for (int i = 0; i < settings_.loops; ++i) loops_.push_back(std::make_unique<Loop>(handler, settings_, census_, static_cast<unsigned>(i)));
    }
    ~Server() { if (listener_ >= 0) ::close(listener_); }
    Server(const Server&) = delete;
    Server& operator=(const Server&) = delete;

    int port() const { return port_; }
    const Settings& settings() const { return settings_; }
    const Census& census() const { return census_; }

    // Serves until stop() is called, then drains.
    void run() {
        for (const auto& loop : loops_) loop->start();
        while (!stopping_) {
            pollfd waiting[2] = {{listener_, POLLIN, 0}, {wakeup_.fd(), POLLIN, 0}};
            if (::poll(waiting, 2, -1) < 0 && errno != EINTR) break;
            if ((waiting[0].revents & POLLIN) != 0) accept_all();
        }
        ::close(listener_);
        listener_ = -1;
        for (const auto& loop : loops_) loop->post([](Loop& l) { l.quit(); });
        for (const auto& loop : loops_) loop->join();
    }
    void stop() noexcept { stopping_ = true; wakeup_.ring(); }  // safe to call from a signal handler

    void send(ConnId id, std::shared_ptr<const std::string> frame) {
        const std::size_t index = static_cast<std::size_t>(id >> 56);
        if (index < loops_.size()) loops_[index]->post([id, frame = std::move(frame)](Loop& l) { l.send(id, *frame); });
    }

    void hang_up(ConnId id, int code) {
        const std::size_t index = static_cast<std::size_t>(id >> 56);
        if (index < loops_.size()) loops_[index]->post([id, code](Loop& l) { l.hang_up(id, code); });
    }

private:
    void listen() {
        addrinfo hints{}, *found = nullptr;
        hints.ai_socktype = SOCK_STREAM;
        hints.ai_flags = AI_PASSIVE | AI_NUMERICSERV;
        const std::string port = std::to_string(settings_.port), where = settings_.host + ":" + port;
        if (const int code = ::getaddrinfo(settings_.host.c_str(), port.c_str(), &hints, &found); code != 0) throw std::runtime_error("Could not resolve " + settings_.host + ": " + ::gai_strerror(code));
        int error = 0;
        for (const addrinfo* a = found; a != nullptr && listener_ < 0; a = a->ai_next) {
            const int fd = ::socket(a->ai_family, a->ai_socktype, a->ai_protocol);
            if (fd < 0) { error = errno; continue; }
            const int on = 1, off = 0;
            ::setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
            if (a->ai_family == AF_INET6) ::setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &off, sizeof off);
            if (::bind(fd, a->ai_addr, a->ai_addrlen) == 0 && ::listen(fd, 1024) == 0) { listener_ = fd; break; }
            error = errno;
            ::close(fd);
        }
        ::freeaddrinfo(found);
        if (listener_ < 0) throw std::runtime_error("Could not listen on " + where + ": " + std::strerror(error));
        set_nonblocking(listener_);
        sockaddr_storage bound{};
        socklen_t size = sizeof bound;
        ::getsockname(listener_, reinterpret_cast<sockaddr*>(&bound), &size);
        port_ = ntohs(bound.ss_family == AF_INET6 ? reinterpret_cast<sockaddr_in6*>(&bound)->sin6_port : reinterpret_cast<sockaddr_in*>(&bound)->sin_port);
    }

    void accept_all() {
        for (int i = 0; i < 256; ++i) {
            sockaddr_storage peer{};
            socklen_t size = sizeof peer;
            const int fd = ::accept(listener_, reinterpret_cast<sockaddr*>(&peer), &size);
            if (fd < 0) {
                // Out of descriptors the socket stays readable, so wait a moment instead of spinning on it.
                if (errno == EMFILE || errno == ENFILE || errno == ENOBUFS || errno == ENOMEM) std::this_thread::sleep_for(milliseconds(50));
                return;
            }
            set_nonblocking(fd);
            const int on = 1;
            ::setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
#ifdef SO_NOSIGPIPE
            ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on);
#endif
            char text[NI_MAXHOST] = "?";
            ::getnameinfo(reinterpret_cast<sockaddr*>(&peer), size, text, sizeof text, nullptr, 0, NI_NUMERICHOST);
            std::string ip = text;
            if (ip.compare(0, 7, "::ffff:") == 0) ip.erase(0, 7);
            if (!census_.enter(ip, settings_.max_connections, settings_.max_per_ip)) {
                const std::string sorry = json_error(503, "Too many connections").with("Retry-After", "2").serialize(false, false);
                if (::send(fd, sorry.data(), sorry.size(), MSG_NOSIGNAL) < 0) {}
                ::shutdown(fd, SHUT_WR);
                ::close(fd);
                continue;
            }
            Loop* quietest = loops_.front().get();
            for (const auto& loop : loops_) if (loop->load < quietest->load) quietest = loop.get();
            ++quietest->load;
            quietest->post([fd, ip = std::move(ip)](Loop& l) { l.adopt(fd, ip); });
        }
    }

    Settings settings_;
    Census census_;
    Wakeup wakeup_;
    std::atomic<bool> stopping_{false};
    int listener_ = -1, port_ = 0;
    std::vector<std::unique_ptr<Loop>> loops_;
};

}  // namespace aster::net
