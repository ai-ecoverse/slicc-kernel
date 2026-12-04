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

static void linked(char *out, size_t max, const char *spelling, int fd) {
    char name[48];
    snprintf(name, sizeof name, spelling, fd);
    named(out, max, name);
}

static void show(const char *label, int fd) {
    struct stat st;
    char proc[96], dev[96], pid[96], own[64], name[48], line[400];
    linked(proc, sizeof proc, "/proc/self/fd/%d", fd);
    linked(dev, sizeof dev, "/dev/fd/%d", fd);
    snprintf(name, sizeof name, "/proc/%d/fd/%d", (int)getpid(), fd);
    named(pid, sizeof pid, name);
    if (fstat(fd, &st) != 0) snprintf(own, sizeof own, "error %s", strerror(errno));
    else snprintf(own, sizeof own, "%s %llu:%llu", S_ISFIFO(st.st_mode) ? "fifo" : "other",
        (unsigned long long)st.st_dev, (unsigned long long)st.st_ino);
    snprintf(line, sizeof line, "%s %d %s | %s | %s | %s\n", label, fd, proc, dev, pid, own);
    say(line);
}

static int child(const char *label) {
    char byte, line[64];
    show(label, 7);
    show(label, 8);
    show(label, 9);
    int copy = dup(8);
    if (copy < 0) return 3;
    show(label, copy);
    int ref = open("/proc/self/fd/7", O_PATH);
    if (ref < 0) return 7;
    char path[48];
    snprintf(path, sizeof path, "%s path", label);
    show(path, ref);
    if (close(ref) != 0) return 8;
    if (write(copy, "x", 1) != 1 || close(copy) != 0 || close(8) != 0) return 4;
    if (read(7, &byte, 1) != 1 || byte != 'x') return 5;
    ssize_t end = read(7, &byte, 1);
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
    if (place(p[0], 7) != 0 || place(p[1], 8) != 0 || place(q[0], 9) != 0) return 11;
    show("self", 7);
    show("self", 8);
    show("self", 9);
    if (!strcmp(how, "self")) return 0;
    char *args[] = { "pipelink", "child", (char *)how, NULL };
    if (!strcmp(how, "exec")) {
        execve("/usr/bin/pipelink", args, environ);
        return 12;
    }
    if (!strcmp(how, "fork")) {
        pid = fork();
        if (pid == 0) _exit(child("fork"));
    } else if (posix_spawn(&pid, "/usr/bin/pipelink", NULL, NULL, args, environ) != 0) {
        return 13;
    }
    if (pid < 0 || close(8) != 0) return 14;
    if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status)) return 15;
    show("after", 7);
    show("after", 9);
    return close(q[1]) == 0 && close(9) == 0 && close(7) == 0 ? 0 : 16;
}

int main(int argc, char **argv) {
    if (argc >= 3 && !strcmp(argv[1], "show")) {
        for (int i = 3; i < argc; i++) show(argv[2], atoi(argv[i]));
        return 0;
    }
    if (argc >= 3 && !strcmp(argv[1], "links")) {
        int count = atoi(argv[2]);
        for (int i = 3; i < argc; i++) {
            char name[96], line[160];
            int fd = atoi(argv[i]);
            snprintf(name, sizeof name, "none");
            for (int n = 0; n < count; n++) linked(name, sizeof name, "/proc/self/fd/%d", fd);
            snprintf(line, sizeof line, "links %d %s\n", fd, name);
            say(line);
        }
        return 0;
    }
    if (argc == 3 && !strcmp(argv[1], "child")) return child(argv[2]);
    if (argc == 2) return parent(argv[1]);
    say("usage: pipelink self|fork|exec|spawn | pipelink show LABEL FD... | pipelink links COUNT FD... | pipelink child LABEL\n");
    return 2;
}
