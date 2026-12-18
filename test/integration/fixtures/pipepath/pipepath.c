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

static void named(char *out, size_t max, const char *name) {
    ssize_t n = readlink(name, out, max - 1);
    if (n < 0) snprintf(out, max, "error %s", strerror(errno));
    else out[n] = 0;
}

static const char *access_of(int fd) {
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0) return strerror(errno);
    if (fl & O_PATH) {
        char byte;
        int r = read(fd, &byte, 1) == -1 && errno == EBADF;
        int w = write(fd, "x", 1) == -1 && errno == EBADF;
        return (fl & 3) ? "path+access" : r && w ? "inert" : "live";
    }
    return (fl & 3) == O_RDONLY ? "r" : (fl & 3) == O_WRONLY ? "w" : "rw";
}

static void show(const char *label, int fd) {
    struct stat st;
    char proc[96], dev[96], pid[96], own[64], name[48], line[480];
    snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
    named(proc, sizeof proc, name);
    snprintf(name, sizeof name, "/dev/fd/%d", fd);
    named(dev, sizeof dev, name);
    snprintf(name, sizeof name, "/proc/%d/fd/%d", (int)getpid(), fd);
    named(pid, sizeof pid, name);
    if (fstat(fd, &st) != 0) snprintf(own, sizeof own, "error %s", strerror(errno));
    else snprintf(own, sizeof own, "%s %llu:%llu",
        S_ISFIFO(st.st_mode) ? "fifo" : S_ISREG(st.st_mode) ? "reg" : S_ISCHR(st.st_mode) ? "chr" : "other",
        (unsigned long long)st.st_dev, (unsigned long long)st.st_ino);
    snprintf(line, sizeof line, "%s %s | %s | %s | %s | %s\n", label, proc, dev, pid, own, access_of(fd));
    say(line);
}

static int reopen(int fd, const char *spelling, int flags) {
    char name[48];
    if (!strcmp(spelling, "pid")) snprintf(name, sizeof name, "/proc/%d/fd/%d", (int)getpid(), fd);
    else snprintf(name, sizeof name, spelling, fd);
    return open(name, flags);
}

static void data(const char *label, int ref) {
    char line[160], got[16] = {0};
    int fd = reopen(ref, "/proc/self/fd/%d", O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        snprintf(line, sizeof line, "%s data error %s\n", label, strerror(errno));
        say(line);
        return;
    }
    ssize_t n = read(fd, got, sizeof got - 1);
    struct stat st;
    int ok = fstat(fd, &st) == 0;
    snprintf(line, sizeof line, "%s data opened %llu read %s\n", label,
        ok ? (unsigned long long)st.st_ino : 0ULL, n > 0 ? got : n == 0 ? "eof" : strerror(errno));
    say(line);
    close(fd);
}

static int place(int from, int to) {
    if (from == to) return 0;
    if (dup2(from, to) != to) return -1;
    return close(from);
}

static int other_writer = -1;

static int setup(void) {
    int p[2], q[2];
    if (pipe(p) != 0 || pipe(q) != 0) return 10;
    if (place(p[0], 7) != 0 || place(p[1], 8) != 0 || place(q[0], 9) != 0 || place(q[1], 12) != 0) return 11;
    other_writer = 12;
    if (mkfifo("fifo", 0600) != 0) return 12;
    int f = open("fifo", O_RDWR | O_NONBLOCK);
    int r = open("plain", O_RDWR | O_CREAT, 0600);
    if (f < 0 || r < 0 || place(f, 10) != 0 || place(r, 11) != 0) return 13;
    int refs[][3] = {
        { 7, 0, 20 }, { 8, 1, 21 }, { 7, 2, 22 }, { 9, 0, 23 }, { 10, 0, 24 }, { 11, 0, 25 }, { 0, 0, 28 }, { 1, 1, 29 },
    };
    const char *spellings[] = { "/proc/self/fd/%d", "/dev/fd/%d", "pid" };
    for (size_t i = 0; i < sizeof refs / sizeof *refs; i++) {
        int ref = reopen(refs[i][0], spellings[refs[i][1]], O_PATH);
        if (ref < 0 || place(ref, refs[i][2]) != 0) return 14;
    }
    int d = dup(20);
    if (d < 0 || place(d, 26) != 0) return 15;
    int again = reopen(20, "/proc/self/fd/%d", O_PATH);
    if (again < 0 || place(again, 27) != 0) return 16;
    return 0;
}

static int refs(void) {
    int failed = setup();
    if (failed) return failed;
    show("source 7", 7);
    show("source 8", 8);
    show("source 9", 9);
    show("source 10", 10);
    show("source 11", 11);
    show("source 0", 0);
    show("source 1", 1);
    show("ref proc 7", 20);
    show("ref dev 8", 21);
    show("ref pid 7", 22);
    show("ref other 9", 23);
    show("ref fifo 10", 24);
    show("ref file 11", 25);
    show("ref dup", 26);
    show("ref of ref", 27);
    show("ref stdin 0", 28);
    show("ref stdout 1", 29);
    if (write(8, "p", 1) != 1 || write(other_writer, "q", 1) != 1) return 18;
    data("ref live", 20);
    if (close(7) != 0) return 19;
    show("closed 7", 20);
    if (dup2(9, 7) != 7) return 20;
    show("reused pipe 7", 20);
    show("reused pipe source 7", 7);
    show("reused pipe dup", 26);
    show("reused pipe ref of ref", 27);
    data("reused pipe", 20);
    int plain = open("plain", O_RDONLY);
    if (plain < 0 || dup2(plain, 7) != 7 || close(plain) != 0) return 21;
    show("reused file 7", 20);
    show("reused file source 7", 7);
    if (close(8) != 0 || close(21) != 0) return 22;
    show("ends closed", 20);
    show("ends closed dup", 26);
    data("ends closed", 20);
    return 0;
}

static int count(const char *target, const char *times) {
    int failed = setup();
    if (failed) return failed;
    int fd = atoi(target), n = atoi(times);
    char name[48], link[96], line[160];
    snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
    snprintf(link, sizeof link, "none");
    for (int i = 0; i < n; i++) named(link, sizeof link, name);
    snprintf(line, sizeof line, "count %d %s\n", fd, link);
    say(line);
    return 0;
}

static int child(const char *label) {
    char tag[48];
    snprintf(tag, sizeof tag, "%s ref", label);
    show(tag, 20);
    snprintf(tag, sizeof tag, "%s 7", label);
    show(tag, 7);
    return 0;
}

static int inherit(const char *how) {
    int p[2], q[2], status = 0;
    pid_t pid;
    if (pipe(p) != 0 || pipe(q) != 0 || place(p[0], 7) != 0) return 30;
    int a = reopen(7, "/proc/self/fd/%d", O_PATH);
    if (a < 0 || place(a, 20) != 0) return 31;
    show("parent ref", 20);
    if (close(7) != 0 || place(q[0], 7) != 0) return 32;
    show("parent 7", 7);
    char *args[] = { "pipepath", "child", (char *)how, NULL };
    if (!strcmp(how, "exec")) {
        execve("/usr/bin/pipepath", args, environ);
        return 33;
    }
    if (!strcmp(how, "fork")) {
        pid = fork();
        if (pid == 0) _exit(child("fork"));
    } else if (posix_spawn(&pid, "/usr/bin/pipepath", NULL, NULL, args, environ) != 0) {
        return 34;
    }
    if (pid < 0 || waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status)) return 35;
    show("after ref", 20);
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[1], "refs")) {
        if (chdir(argv[2]) != 0) return 3;
        return refs();
    }
    if (argc == 5 && !strcmp(argv[1], "count")) {
        if (chdir(argv[2]) != 0) return 3;
        return count(argv[3], argv[4]);
    }
    if (argc == 3 && !strcmp(argv[1], "inherit")) return inherit(argv[2]);
    if (argc == 3 && !strcmp(argv[1], "child")) return child(argv[2]);
    say("usage: pipepath refs DIR | pipepath count DIR FD N | pipepath inherit fork|exec|spawn | pipepath child LABEL\n");
    return 2;
}
