#define _GNU_SOURCE
#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <string.h>
#include <unistd.h>

EM_JS(int, slicc_socket_js, (int unix_domain, int nonblock, int cloexec), {
    return Module.sliccKernel.net.socket(unix_domain ? "unix" : "inet", !!nonblock, !!cloexec);
});

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "%d: %s: %s\n", __LINE__, #expr, strerror(errno)); return 1; } } while (0)

static int alias(int fd, int flags) {
    char name[48];
    snprintf(name, sizeof(name), "/proc/self/fd/%d", fd);
    return open(name, flags);
}

static int inert(int fd) {
    char byte;
    int fl = fcntl(fd, F_GETFL);
    return fl >= 0 && (fl & O_PATH) && !(fl & 3) &&
        read(fd, &byte, 1) == -1 && errno == EBADF &&
        write(fd, "x", 1) == -1 && errno == EBADF &&
        pread(fd, &byte, 1, 0) == -1 && errno == EBADF &&
        pwrite(fd, "x", 1, 0) == -1 && errno == EBADF;
}

static int kind(int fd, mode_t type) {
    struct stat st;
    return fstat(fd, &st) == 0 && (st.st_mode & S_IFMT) == type;
}

static int same(int a, int b) {
    struct stat x, y;
    return fstat(a, &x) == 0 && fstat(b, &y) == 0 && x.st_dev == y.st_dev && x.st_ino == y.st_ino;
}

static int pathonly(void) {
    char got[8] = {0};
    int n = open("/dev/null", O_WRONLY);
    CHECK(n >= 0);
    int p = alias(n, O_PATH);
    CHECK(p >= 0 && inert(p) && kind(p, S_IFCHR));
    CHECK((fcntl(n, F_GETFL) & O_ACCMODE) == O_WRONLY && write(n, "x", 1) == 1);
    int again = alias(p, O_PATH);
    CHECK(again >= 0 && inert(again) && kind(again, S_IFCHR));
    CHECK(close(again) == 0 && close(p) == 0);
    puts("device path ok");
    p = alias(n, O_PATH | O_NOFOLLOW);
    CHECK(p >= 0 && inert(p) && kind(p, S_IFLNK));
    CHECK(write(n, "x", 1) == 1 && close(p) == 0);
    puts("device link ok");
    int f = open("pathonly", O_RDWR | O_CREAT | O_TRUNC, 0600);
    CHECK(f >= 0 && write(f, "data", 4) == 4);
    p = alias(f, O_PATH);
    CHECK(p >= 0 && inert(p) && kind(p, S_IFREG) && same(p, f));
    CHECK(lseek(f, 0, SEEK_CUR) == 4 && (fcntl(f, F_GETFL) & O_ACCMODE) == O_RDWR);
    CHECK(close(p) == 0);
    puts("file path ok");
    p = alias(f, O_PATH | O_NOFOLLOW);
    CHECK(p >= 0 && inert(p) && kind(p, S_IFLNK));
    CHECK(alias(f, O_RDONLY | O_NOFOLLOW) == -1 && errno == ELOOP);
    CHECK(close(p) == 0);
    puts("file link ok");
    CHECK(mkdir("pathdir", 0700) == 0);
    int inside = open("pathdir/inside", O_WRONLY | O_CREAT, 0600);
    CHECK(inside >= 0 && close(inside) == 0);
    int d = open("pathdir", O_RDONLY | O_DIRECTORY);
    CHECK(d >= 0);
    CHECK(rename("pathdir", "pathdir-moved") == 0 && mkdir("pathdir", 0700) == 0);
    p = alias(d, O_PATH);
    CHECK(p >= 0 && inert(p) && kind(p, S_IFDIR) && same(p, d));
    int other = open("pathdir", O_RDONLY | O_DIRECTORY);
    CHECK(other >= 0 && !same(p, other) && close(other) == 0);
    inside = openat(p, "inside", O_RDONLY);
    CHECK(inside >= 0 && close(inside) == 0);
    inside = openat(d, "inside", O_RDONLY);
    CHECK(inside >= 0 && close(inside) == 0);
    CHECK((fcntl(d, F_GETFL) & (O_PATH | O_ACCMODE)) == O_RDONLY && close(p) == 0);
    puts("directory path ok");
    int w = alias(n, O_WRONLY);
    CHECK(w >= 0 && (fcntl(w, F_GETFL) & O_ACCMODE) == O_WRONLY && write(w, "x", 1) == 1);
    int r = alias(f, O_RDONLY);
    CHECK(r >= 0 && read(r, got, 4) == 4 && !strcmp(got, "data"));
    CHECK(write(r, "x", 1) == -1 && errno == EBADF && lseek(f, 0, SEEK_CUR) == 4);
    int copy = dup(f);
    CHECK(copy >= 0 && (fcntl(copy, F_GETFL) & O_ACCMODE) == O_RDWR && write(copy, "!", 1) == 1);
    CHECK(lseek(f, 0, SEEK_CUR) == 5);
    puts("ordinary reopen ok");
    return 0;
}

static const char *match(int yes) {
    return yes ? "same" : "differs";
}

static int report(const char *what, int fd, const struct stat *want) {
    struct stat st;
    if (fstat(fd, &st) != 0) return 0;
    printf("%s: dev %s, ino %s\n", what, match(st.st_dev == want->st_dev),
        match(st.st_ino == want->st_ino));
    return 1;
}

static int pipeid(void) {
    struct stat end, gone;
    char devfd[48], byte;
    int p[2], o[2];
    CHECK(pipe(p) == 0 && pipe(o) == 0 && fstat(p[1], &end) == 0);
    CHECK(report("read end", p[0], &end) && report("other pipe", o[1], &end));
    int q = alias(p[1], O_PATH);
    CHECK(q >= 0 && inert(q) && kind(q, S_IFIFO) && report("write end path", q, &end));
    int r = alias(p[0], O_PATH);
    CHECK(r >= 0 && inert(r) && kind(r, S_IFIFO) && report("read end path", r, &end));
    int d = dup(p[1]);
    CHECK(d >= 0 && d != p[1]);
    snprintf(devfd, sizeof(devfd), "/dev/fd/%d", d);
    int via = open(devfd, O_PATH);
    CHECK(via >= 0 && inert(via) && report("duplicate path", via, &end));
    CHECK(close(q) == 0 && fstat(q, &gone) == -1 && errno == EBADF);
    CHECK(write(p[1], "x", 1) == 1 && close(p[1]) == 0 && close(d) == 0);
    CHECK(read(p[0], &byte, 1) == 1 && byte == 'x' && read(p[0], &byte, 1) == 0);
    CHECK(report("closed writers", via, &end) && report("closed writers", r, &end));
    CHECK(close(p[0]) == 0 && report("closed pipe", r, &end));
    CHECK(close(via) == 0 && close(r) == 0 && close(o[0]) == 0 && close(o[1]) == 0);
    return 0;
}

int main(int argc, char **argv) {
    int p[2], fd, s;
    char byte, name[48];
    if (argc == 2 && !strcmp(argv[1], "pathonly")) return pathonly();
    if (argc == 2 && !strcmp(argv[1], "pipeid")) return pipeid();
    if (argc == 2 && !strcmp(argv[1], "access")) {
        struct stat st;
        int w = open("/tmp/writable", O_WRONLY | O_NONBLOCK);
        CHECK(w >= 0);
        snprintf(name, sizeof(name), "/dev/fd/%d", w);
        fd = open(name, O_PATH);
        CHECK(fd >= 0 && (fcntl(fd, F_GETFL) & O_PATH));
        CHECK(fstat(fd, &st) == 0 && S_ISFIFO(st.st_mode));
        CHECK(read(fd, &byte, 1) == -1 && errno == EBADF);
        CHECK(write(fd, "x", 1) == -1 && errno == EBADF);
        CHECK(open(name, O_RDONLY | O_NONBLOCK) == -1 && errno == EACCES);
        CHECK(close(fd) == 0 && close(w) == 0);
        int r = open("/tmp/readable", O_RDONLY | O_NONBLOCK);
        CHECK(r >= 0);
        snprintf(name, sizeof(name), "/proc/self/fd/%d", r);
        CHECK(open(name, 3 | O_NONBLOCK) == -1 && errno == EACCES);
        CHECK(open("/tmp/readable", 3 | O_NONBLOCK) == -1 && errno == EACCES);
        return close(r);
    }
    if (argc == 2 && !strcmp(argv[1], "path")) {
        struct stat st;
        CHECK(pipe(p) == 0);
        snprintf(name, sizeof(name), "/dev/fd/%d", p[0]);
        fd = open(name, O_PATH);
        CHECK(fd >= 0 && (fcntl(fd, F_GETFL) & O_PATH));
        CHECK(fstat(fd, &st) == 0 && S_ISFIFO(st.st_mode));
        CHECK(read(fd, &byte, 1) == -1 && errno == EBADF);
        CHECK(close(p[0]) == 0);
        CHECK(close(fd) == 0);
        return close(p[1]);
    }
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
