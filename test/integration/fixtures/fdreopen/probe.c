#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

EM_JS(int, slicc_socket_js, (int unix_domain, int nonblock, int cloexec), {
    return Module.sliccKernel.net.socket(unix_domain ? "unix" : "inet", !!nonblock, !!cloexec);
});

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "%d: %s: %s\n", __LINE__, #expr, strerror(errno)); return 1; } } while (0)

int main(int argc, char **argv) {
    int p[2], fd, s;
    char byte, name[48];
    if (argc == 2 && !strcmp(argv[1], "socket")) {
        s = slicc_socket_js(0, 0, 0);
        CHECK(s >= 0);
        snprintf(name, sizeof(name), "/proc/self/fd/%d", s);
        CHECK(open(name, O_RDWR) == -1 && errno == ENXIO);
        return close(s);
    }
    if (argc == 1) {
        CHECK(pipe(p) == 0);
        CHECK(dup2(p[0], 0) == 0);
        CHECK(close(p[0]) == 0);
    } else CHECK(isatty(0));
    fd = open("/dev/stdin", O_RDONLY | O_NONBLOCK);
    CHECK(fd >= 0);
    CHECK(fcntl(fd, F_GETFL) & O_NONBLOCK);
    CHECK(fcntl(fd, F_SETFL, 0) == 0);
    CHECK(fcntl(fd, F_SETFL, O_NONBLOCK) == 0);
    CHECK(!(fcntl(0, F_GETFL) & O_NONBLOCK));
    CHECK(close(fd) == 0);
    fd = open("/dev/fd/0", O_WRONLY);
    CHECK(fd >= 0);
    CHECK((fcntl(fd, F_GETFL) & O_ACCMODE) == O_WRONLY);
    CHECK(read(fd, &byte, 1) == -1 && errno == EBADF);
    if (argc == 1) {
        CHECK(close(p[1]) == 0);
        CHECK(write(fd, "x", 1) == 1);
        CHECK(read(0, &byte, 1) == 1 && byte == 'x');
    } else CHECK(isatty(fd));
    CHECK(close(fd) == 0);
    if (argc == 1) CHECK(read(0, &byte, 1) == 0);
    return 0;
}
