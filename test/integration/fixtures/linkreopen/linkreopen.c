#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "%d: %s: %s\n", __LINE__, #expr, strerror(errno)); return 1; } } while (0)

static int put(const char *name, const char *text) {
    int fd = open(name, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0) return 0;
    int ok = write(fd, text, strlen(text)) == (ssize_t)strlen(text);
    return close(fd) == 0 && ok;
}

static int alias(int fd, int flags) {
    char name[48];
    snprintf(name, sizeof(name), "/proc/self/fd/%d", fd);
    return open(name, flags);
}

static int refused(int fd, int flags) {
    errno = 0;
    int got = alias(fd, flags);
    if (got >= 0) close(got);
    return got == -1 && errno == ELOOP;
}

static int link_at(int fd) {
    struct stat st;
    return fstat(fd, &st) == 0 && S_ISLNK(st.st_mode);
}

static int same(int a, int b) {
    struct stat x, y;
    return fstat(a, &x) == 0 && fstat(b, &y) == 0 && x.st_dev == y.st_dev && x.st_ino == y.st_ino;
}

static int reads(int fd, const char *want) {
    char got[8] = {0};
    return read(fd, got, sizeof(got) - 1) == (ssize_t)strlen(want) && !strcmp(got, want);
}

static int held(void) {
    unlink("ln");
    unlink("ln-moved");
    if (!put("ta", "aaaa") || !put("tb", "bbbb") || symlink("ta", "ln")) return -1;
    int fd = open("ln", O_PATH | O_NOFOLLOW);
    if (fd < 0 || rename("ln", "ln-moved") || symlink("tb", "ln")) return -1;
    return fd;
}

static int reopening(void) {
    char byte;
    int fd = held();
    CHECK(fd >= 0 && link_at(fd));
    CHECK(refused(fd, O_RDONLY) && refused(fd, O_WRONLY) && refused(fd, O_RDWR));
    CHECK(refused(fd, O_RDONLY | O_NOFOLLOW) && refused(fd, O_WRONLY | O_TRUNC));
    puts("data reopen refused ok");
    int p = alias(fd, O_PATH);
    CHECK(p >= 0 && (fcntl(p, F_GETFL) & O_PATH) && link_at(p) && same(p, fd));
    CHECK(read(p, &byte, 1) == -1 && errno == EBADF);
    CHECK(refused(p, O_RDONLY));
    int again = alias(p, O_PATH);
    CHECK(again >= 0 && link_at(again) && same(again, fd));
    CHECK(close(again) == 0 && close(p) == 0);
    puts("path reopen ok");
    CHECK((fcntl(fd, F_GETFL) & O_PATH) && link_at(fd));
    int named = open("ln", O_RDONLY);
    CHECK(named >= 0 && reads(named, "bbbb") && close(named) == 0);
    int t = open("ta", O_RDONLY);
    CHECK(t >= 0);
    int r = alias(t, O_RDONLY);
    CHECK(r >= 0 && reads(r, "aaaa") && same(r, t) && close(r) == 0 && close(t) == 0);
    puts("ordinary reopen ok");
    return close(fd);
}

static int inheriting(char **argv) {
    pid_t child;
    int status;
    int fd = held();
    int t = open("ta", O_RDONLY);
    CHECK(fd >= 0 && t >= 0 && dup2(fd, 50) == 50 && dup2(t, 51) == 51);
    CHECK(close(fd) == 0 && close(t) == 0);
    CHECK(posix_spawnp(&child, argv[0], NULL, NULL, argv, environ) == 0);
    CHECK(waitpid(child, &status, 0) == child);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "reopen")) return reopening();
    if (argc > 2 && !strcmp(argv[1], "inherit")) return inheriting(argv + 2);
    return 2;
}
