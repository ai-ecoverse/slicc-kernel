#define _GNU_SOURCE
#include <dirent.h>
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

static const char *const SPELLINGS[] = { "/proc/self/fd/%d", "/dev/fd/%d" };

static int spelled(const char *spelling, int fd, int flags) {
    char name[48];
    snprintf(name, sizeof(name), spelling, fd);
    return open(name, flags, 0600);
}

static int refuse(const char *spelling, int fd, int flags, int code) {
    int got = spelled(spelling, fd, flags), e = errno;
    if (got >= 0) close(got);
    if (got == -1 && e == code) return 1;
    fprintf(stderr, "%s %d flags 0%o: %s\n", spelling, fd, flags, got >= 0 ? "opened" : strerror(e));
    return 0;
}

static int entries(const char *path) {
    DIR *dir = opendir(path);
    if (!dir) return -1;
    int n = 0;
    while (readdir(dir)) n++;
    return closedir(dir) ? -1 : n;
}

static int holds(int dir, const char *name) {
    int fd = openat(dir, name, O_RDONLY);
    return fd >= 0 && close(fd) == 0;
}

static int directory(void) {
    static const int writes[] = {
        O_WRONLY, O_RDWR, O_WRONLY | O_TRUNC, O_RDONLY | O_TRUNC, O_WRONLY | O_APPEND,
        O_RDWR | O_NONBLOCK | O_CLOEXEC, O_WRONLY | O_DIRECTORY, O_RDWR | O_DIRECTORY,
    };
    static const int reads[] = { O_RDONLY, O_RDONLY | O_DIRECTORY };
    static const int paths[] = { O_PATH, O_PATH | O_RDWR, O_PATH | O_WRONLY | O_DIRECTORY };
    static const int modes[] = { O_RDONLY, O_WRONLY, O_RDWR };
    struct stat before, after;
    CHECK(mkdir("dd", 0700) == 0);
    int keep = open("dd/keep", O_WRONLY | O_CREAT | O_EXCL, 0600);
    CHECK(keep >= 0 && close(keep) == 0);
    int f = open("plain", O_RDWR | O_CREAT | O_EXCL, 0600);
    int d = open("dd", O_RDONLY | O_DIRECTORY);
    CHECK(f >= 0 && d >= 0 && fstat(d, &before) == 0);
    int fl = fcntl(d, F_GETFL), fdfl = fcntl(d, F_GETFD), spare = dup(d);
    CHECK(fl >= 0 && fdfl >= 0 && spare >= 0 && close(spare) == 0);
    int opened = entries("/proc/self/fd"), names = entries(".");
    CHECK(opened > 0 && names > 0);
    for (unsigned i = 0; i < sizeof(writes) / sizeof(writes[0]); i++) {
        CHECK(refuse("dd", d, writes[i], EISDIR));
        for (int s = 0; s < 2; s++) CHECK(refuse(SPELLINGS[s], d, writes[i], EISDIR));
    }
    CHECK(refuse("/dev/fd/%d", d, O_RDWR | O_CREAT, EISDIR));
    puts("directory write refused");
    CHECK(refuse("/dev/fd/%d", d, O_RDWR | O_CREAT | O_EXCL, EEXIST));
    for (int s = 0; s < 2; s++) {
        CHECK(refuse(SPELLINGS[s], d, O_RDWR | O_NOFOLLOW, ELOOP));
        CHECK(refuse(SPELLINGS[s], d, O_WRONLY | O_TRUNC | O_NOFOLLOW, ELOOP));
        for (unsigned i = 0; i < sizeof(modes) / sizeof(modes[0]); i++)
            CHECK(refuse(SPELLINGS[s], spare, modes[i], EBADF));
        CHECK(refuse(SPELLINGS[s], spare, O_WRONLY | O_TRUNC, EBADF));
    }
    puts("precedence kept");
    for (int s = 0; s < 2; s++) {
        for (unsigned i = 0; i < sizeof(reads) / sizeof(reads[0]); i++) {
            int r = spelled(SPELLINGS[s], d, reads[i]);
            CHECK(r >= 0 && same(r, d) && kind(r, S_IFDIR));
            CHECK(!(fcntl(r, F_GETFL) & (O_PATH | O_ACCMODE)) && holds(r, "keep") && close(r) == 0);
        }
        for (unsigned i = 0; i < sizeof(paths) / sizeof(paths[0]); i++) {
            int p = spelled(SPELLINGS[s], d, paths[i]);
            CHECK(p >= 0 && same(p, d) && kind(p, S_IFDIR));
            CHECK((fcntl(p, F_GETFL) & (O_PATH | O_ACCMODE)) == O_PATH && close(p) == 0);
        }
        for (unsigned i = 0; i < sizeof(modes) / sizeof(modes[0]); i++) {
            int w = spelled(SPELLINGS[s], f, modes[i]);
            CHECK(w >= 0 && same(w, f) && kind(w, S_IFREG));
            CHECK((fcntl(w, F_GETFL) & O_ACCMODE) == modes[i] && close(w) == 0);
            CHECK(refuse(SPELLINGS[s], f, modes[i] | O_DIRECTORY, ENOTDIR));
            CHECK(refuse("plain", f, modes[i] | O_DIRECTORY, ENOTDIR));
        }
    }
    puts("controls ok");
    CHECK(fcntl(d, F_GETFL) == fl && fcntl(d, F_GETFD) == fdfl && fstat(d, &after) == 0);
    CHECK(S_ISDIR(after.st_mode) && after.st_dev == before.st_dev && after.st_ino == before.st_ino);
    CHECK(holds(d, "keep"));
    puts("source intact");
    for (int i = 0; i < 1100; i++) CHECK(refuse(SPELLINGS[i & 1], d, O_RDWR, EISDIR));
    int next = dup(d);
    CHECK(next == spare && close(next) == 0 && entries("/proc/self/fd") == opened);
    puts("capacity intact");
    CHECK(entries("dd") == 3 && entries(".") == names && access("dd/keep", F_OK) == 0);
    puts("namespace intact");
    return close(f) || close(d);
}

int main(int argc, char **argv) {
    int p[2], fd, s;
    char byte, name[48];
    if (argc == 2 && !strcmp(argv[1], "directory")) return directory();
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
