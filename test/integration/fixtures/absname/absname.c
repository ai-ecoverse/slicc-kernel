#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { NAME_MAX_BYTES = 108 };

struct name {
  int length;
  unsigned char bytes[NAME_MAX_BYTES];
};

#ifdef __EMSCRIPTEN__
#include <emscripten.h>

struct slicc_addr {
  int family;
  unsigned ip;
  int port;
  char path[NAME_MAX_BYTES];
};

EM_JS_DEPS(absname, "$UTF8ToString,$UTF8ArrayToString");

EM_JS(int, slicc_socket_js, (int unix_domain, int nonblock, int cloexec), {
  return Module.sliccKernel.net.socket("unix", !!nonblock, !!cloexec);
});

EM_JS(int, slicc_bind_js, (int fd, int family, unsigned ip, int port, const char *path, int connect), {
  const abstract = port > 0 && HEAPU8[path] === 0;
  const name = abstract ? new TextDecoder().decode(HEAPU8.slice(path, path + port)) : UTF8ToString(path);
  const net = Module.sliccKernel.net;
  return connect ? net.connect(fd, { family : "unix", path : name }) : net.bind(fd, { family : "unix", path : name });
});

EM_JS(int, slicc_listen_js, (int fd, int backlog), {
  return Module.sliccKernel.net.listen(fd, backlog);
});

EM_JS(int, slicc_addr_call_js, (int op, int fd, int arg, struct slicc_addr *out), {
  const net = Module.sliccKernel.net;
  const r = op === 0 ? net.accept(fd, false, false) : net.name(fd, op === 2);
  if (typeof r === "number") return r;
  const bytes = new TextEncoder().encode((op === 0 ? r.peer : r).path);
  HEAP32[out >> 2] = 1;
  HEAP32[(out + 8) >> 2] = bytes[0] === 0 ? bytes.length : 0;
  HEAPU8.set(bytes, out + 12);
  if (bytes.length < 108) HEAPU8[out + 12 + bytes.length] = 0;
  return op === 0 ? r.fd : 0;
});

static struct name shown(const struct slicc_addr *a) {
  struct name n = {.length = a->port};
  if (n.length == 0) n.length = (int)strnlen(a->path, sizeof a->path);
  if (n.length < 0 || n.length > NAME_MAX_BYTES) printf("bad length %d\n", n.length), exit(9);
  memcpy(n.bytes, a->path, n.length);
  return n;
}

static int call(int op, int fd, struct name *out) {
  struct slicc_addr a;
  memset(&a, 0xaa, sizeof a);
  a.port = 0;
  int r = slicc_addr_call_js(op, fd, 0, &a);
  if (r >= 0) *out = shown(&a);
  return r;
}

static int os_socket(int dgram) { return dgram ? -EINVAL : slicc_socket_js(1, 0, 0); }
static int os_named(int fd, const struct name *n, int length, int connect) {
  char path[NAME_MAX_BYTES + 1] = {0};
  memcpy(path, n->bytes, n->length);
  return slicc_bind_js(fd, 1, 0, length, path, connect);
}
static int os_listen(int fd) { return slicc_listen_js(fd, 4); }
static int os_accept(int fd, struct name *peer) { return call(0, fd, peer); }
static int os_name(int fd, int peer, struct name *out) { return call(peer ? 2 : 1, fd, out); }
static int os_send(int fd, const struct name *to) { return -EINVAL; }
static int os_from(int fd, struct name *from) { return -EINVAL; }
#else
#define WASIX(name) __attribute__((import_module("wasix_32v1"), import_name(#name)))

struct addr {
  uint8_t tag, length;
  unsigned char path[NAME_MAX_BYTES];
};
struct span {
  void *base;
  size_t length;
};

WASIX(sock_open) int sock_open(int af, int type, int proto, int *fd);
WASIX(sock_bind) int sock_bind(int fd, const struct addr *addr);
WASIX(sock_connect) int sock_connect(int fd, const struct addr *addr);
WASIX(sock_listen) int sock_listen(int fd, size_t backlog);
WASIX(sock_accept_v2) int sock_accept_v2(int fd, int flags, int *out, struct addr *peer);
WASIX(sock_addr_local) int sock_addr_local(int fd, struct addr *out);
WASIX(sock_addr_peer) int sock_addr_peer(int fd, struct addr *out);
WASIX(sock_send_to) int sock_send_to(int fd, const struct span *iov, size_t n, int flags, const struct addr *to, size_t *sent);
WASIX(sock_recv_from) int sock_recv_from(int fd, const struct span *iov, size_t n, int flags, size_t *got, uint16_t *out, struct addr *from);

static struct name shown(const struct addr *a) {
  struct name n = {.length = a->length};
  if (n.length == 0) n.length = (int)strnlen((const char *)a->path, sizeof a->path);
  memcpy(n.bytes, a->path, n.length);
  return n;
}

static struct addr wire(const struct name *n, int length) {
  struct addr a = {.tag = 3, .length = (uint8_t)length};
  memcpy(a.path, n->bytes, n->length);
  return a;
}

static int os_socket(int dgram) {
  int fd, e = sock_open(3, dgram ? 2 : 1, 0, &fd);
  return e ? -e : fd;
}
static int os_named(int fd, const struct name *n, int length, int connect) {
  struct addr a = wire(n, length);
  return -(connect ? sock_connect(fd, &a) : sock_bind(fd, &a));
}
static int os_listen(int fd) { return -sock_listen(fd, 4); }
static int os_accept(int fd, struct name *peer) {
  struct addr a;
  int out, e = sock_accept_v2(fd, 0, &out, &a);
  if (e) return -e;
  *peer = shown(&a);
  return out;
}
static int os_name(int fd, int peer, struct name *out) {
  struct addr a;
  int e = peer ? sock_addr_peer(fd, &a) : sock_addr_local(fd, &a);
  if (!e) *out = shown(&a);
  return -e;
}
static int os_send(int fd, const struct name *to) {
  struct addr a = wire(to, to->length);
  struct span iov = {"hello", 5};
  size_t sent;
  return -sock_send_to(fd, &iov, 1, 0, &a, &sent);
}
static int os_from(int fd, struct name *from) {
  struct addr a;
  char bytes[16];
  struct span iov = {bytes, sizeof bytes};
  size_t got;
  uint16_t flags;
  int e = sock_recv_from(fd, &iov, 1, 0, &got, &flags, &a);
  if (!e) *from = shown(&a);
  return -e;
}
#endif

static struct name parse(const char *hex) {
  struct name n = {0};
  for (; hex[0] && hex[1] && n.length < NAME_MAX_BYTES; hex += 2) {
    char pair[3] = {hex[0], hex[1], 0};
    n.bytes[n.length++] = (unsigned char)strtoul(pair, NULL, 16);
  }
  return n;
}

static int check(const char *what, int r) {
  if (r >= 0) return r;
  printf("%s errno %d\n", what, -r);
  exit(1);
}

static void show(const char *what, const struct name *n) {
  printf("%s ", what);
  for (int i = 0; i < n->length; i++) printf("%02x", n->bytes[i]);
  printf("\n");
}

static void ends(int fd) {
  struct name n;
  check("getsockname", os_name(fd, 0, &n));
  show("local", &n);
  check("getpeername", os_name(fd, 1, &n));
  show("peer", &n);
}

static int bound(int dgram, const char *hex) {
  struct name n = parse(hex);
  int fd = check("socket", os_socket(dgram));
  check("bind", os_named(fd, &n, n.length, 0));
  return fd;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc < 3) return 2;
  const char *op = argv[1];
  struct name n = parse(argv[2]);
  char text[16];
  if (!strcmp(op, "serve")) {
    int fd = bound(0, argv[2]);
    check("listen", os_listen(fd));
    check("getsockname", os_name(fd, 0, &n));
    show("listening", &n);
    int at = check("accept", os_accept(fd, &n));
    show("accepted", &n);
    ends(at);
    ssize_t got = read(at, text, sizeof text);
    if (got > 0) write(at, text, got);
    return 0;
  }
  if (!strcmp(op, "dial")) {
    int fd = argc > 3 ? bound(0, argv[3]) : check("socket", os_socket(0));
    check("connect", os_named(fd, &n, n.length, 1));
    ends(fd);
    write(fd, "hello", 5);
    ssize_t got = read(fd, text, sizeof text);
    printf("read %.*s\n", (int)(got > 0 ? got : 0), text);
    return 0;
  }
  if (!strcmp(op, "raw") && argc > 3) {
    int fd = check("socket", os_socket(0));
    check("bind", os_named(fd, &n, atoi(argv[3]), 0));
    check("getsockname", os_name(fd, 0, &n));
    show("bound", &n);
    return 0;
  }
  if (!strcmp(op, "receive")) {
    int fd = bound(1, argv[2]);
    printf("listening\n");
    check("recvfrom", os_from(fd, &n));
    show("from", &n);
    return 0;
  }
  if (!strcmp(op, "send") && argc > 3) {
    check("sendto", os_send(bound(1, argv[3]), &n));
    printf("sent\n");
    return 0;
  }
  return 2;
}
