#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void say(const char *text) {
    size_t n = strlen(text);
    if (write(2, text, n) != (ssize_t)n) _exit(90);
}

static int inert(int fd) {
    char byte;
    int fl = fcntl(fd, F_GETFL);
    return fl >= 0 && (fl & O_PATH) && !(fl & 3) &&
        read(fd, &byte, 1) == -1 && errno == EBADF &&
        write(fd, "x", 1) == -1 && errno == EBADF;
}

static void identity(char *out, size_t max, const struct stat *st) {
    snprintf(out, max, "%s %llu:%llu", S_ISFIFO(st->st_mode) ? "fifo" : "other",
        (unsigned long long)st->st_dev, (unsigned long long)st->st_ino);
}

static void reopened(char *out, size_t max, const char *spelling, int fd) {
    char name[48];
    struct stat st;
    snprintf(name, sizeof name, spelling, fd);
    int ref = open(name, O_PATH);
    if (ref < 0) {
        snprintf(out, max, "open %s", strerror(errno));
        return;
    }
    if (!inert(ref)) snprintf(out, max, "live");
    else if (fstat(ref, &st) != 0) snprintf(out, max, "fstat %s", strerror(errno));
    else identity(out, max, &st);
    close(ref);
}

static void report(const char *label, int fd) {
    struct stat st;
    char own[64], proc[64], dev[64], line[256];
    if (fstat(fd, &st) != 0) snprintf(own, sizeof own, "fstat %s", strerror(errno));
    else identity(own, sizeof own, &st);
    reopened(proc, sizeof proc, "/proc/self/fd/%d", fd);
    reopened(dev, sizeof dev, "/dev/fd/%d", fd);
    snprintf(line, sizeof line, "%s %d %s / %s / %s\n", label, fd, own, proc, dev);
    say(line);
}

static int drain(int fd, char *got, size_t max) {
    size_t n = 0;
    for (;;) {
        ssize_t r = read(fd, got + n, max - 1 - n);
        if (r < 0) return -1;
        if (r == 0) break;
        n += (size_t)r;
        if (n == max - 1) break;
    }
    got[n] = 0;
    return (int)n;
}

static int writer(const char *label) {
    report(label, 1);
    const char *text = "through the pipe\n";
    return write(1, text, strlen(text)) == (ssize_t)strlen(text) ? 0 : 3;
}

static int relay(const char *label) {
    char got[256];
    report(label, 0);
    report(label, 1);
    int n = drain(0, got, sizeof got);
    if (n < 0) return 3;
    return write(1, got, (size_t)n) == n ? 0 : 4;
}

static int reader(const char *label) {
    char got[256], line[320];
    report(label, 0);
    if (drain(0, got, sizeof got) < 0) return 3;
    snprintf(line, sizeof line, "%s data %s", label, got);
    say(line);
    return 0;
}

static int child(const char *label) {
    char byte, line[64];
    report(label, 0);
    report(label, 7);
    report(label, 8);
    int copy = dup(7);
    if (copy < 0) return 3;
    report(label, copy);
    if (write(copy, "x", 1) != 1 || close(copy) != 0 || close(7) != 0) return 4;
    if (read(0, &byte, 1) != 1 || byte != 'x') return 5;
    ssize_t end = read(0, &byte, 1);
    snprintf(line, sizeof line, "%s data %c %s\n", label, byte, end == 0 ? "eof" : "more");
    say(line);
    return end == 0 ? 0 : 6;
}

static int place(int from, int to) {
    if (from == to) return 0;
    if (dup2(from, to) != to) return -1;
    return close(from);
}

static int parent(const char *how) {
    int p[2], q[2], status = 0;
    pid_t pid;
    if (pipe(p) != 0 || pipe(q) != 0) return 10;
    if (place(p[0], 0) != 0 || place(p[1], 7) != 0 || place(q[0], 8) != 0) return 11;
    report("parent", 0);
    report("parent", 7);
    report("parent", 8);
    char *args[] = { "pipeend", "child", (char *)how, NULL };
    if (!strcmp(how, "exec")) {
        execve("/usr/bin/pipeend", args, environ);
        return 12;
    }
    if (!strcmp(how, "fork")) {
        pid = fork();
        if (pid == 0) _exit(child("fork"));
    } else if (posix_spawn(&pid, "/usr/bin/pipeend", NULL, NULL, args, environ) != 0) {
        return 13;
    }
    if (pid < 0 || close(7) != 0) return 14;
    if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status)) return 15;
    report("after", 0);
    report("after", 8);
    return close(q[1]) == 0 && close(8) == 0 && close(0) == 0 ? 0 : 16;
}

int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[1], "write")) return writer(argv[2]);
    if (argc == 3 && !strcmp(argv[1], "relay")) return relay(argv[2]);
    if (argc == 3 && !strcmp(argv[1], "read")) return reader(argv[2]);
    if (argc == 3 && !strcmp(argv[1], "child")) return child(argv[2]);
    if (argc == 3 && !strcmp(argv[1], "parent")) return parent(argv[2]);
    say("usage: pipeend write|relay|read|child|parent LABEL\n");
    return 2;
}
