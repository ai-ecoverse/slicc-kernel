#define _GNU_SOURCE
#include <pthread.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <wasi/api.h>

__attribute__((import_module("slicc"), import_name("posix_spawn1")))
extern int spawn1(const char *, size_t, const char **, size_t, const char **, size_t,
                  const __wasi_proc_spawn_fd_op_t *, size_t,
                  const __wasi_signal_disposition_t *, size_t, int, const char *, size_t,
                  int, int, uint32_t, uint32_t, __wasi_pid_t *);

__attribute__((import_module("slicc"), import_name("cred_set")))
extern int cred_set(int, int, int, int, int, int);

static int stdio_spawn(int close_stdin) {
    const char *bash[] = {"/usr/bin/bash", "-c", "read -r value || echo thread-eof"};
    const char *python[] = {"/usr/bin/python3", "-c", "import os; print('closed-eof' if os.read(0, 1) == b'' else 'unexpected input')"};
    const char **args = close_stdin ? python : bash;
    __wasi_proc_spawn_fd_op_t action = {.cmd = __WASI_PROC_SPAWN_FD_OP_NAME_CLOSE, .fd = 0};
    __wasi_pid_t pid;
    int err = spawn1(args[0], strlen(args[0]), args, 3, NULL, 0, &action, close_stdin,
                     NULL, 0, 0, "", 0, 0, 0, 0, 0, &pid);
    if (err) return err;
    int status;
    return waitpid(pid, &status, 0) == pid && WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

static void *thread_spawn(void *out) {
    *(int *)out = stdio_spawn(0);
    return NULL;
}

static int action_errno(const char *path, int oflags, int extended) {
    const char *args[] = {"/usr/bin/true"};
    __wasi_proc_spawn_fd_op_t action = {.cmd = __WASI_PROC_SPAWN_FD_OP_NAME_OPEN, .fd = 31,
        .path = (uint8_t *)path, .path_len = strlen(path), .oflags = oflags,
        .fs_rights_base = __WASI_RIGHTS_FD_READ};
    __wasi_pid_t pid;
    int err = extended ? spawn1(args[0], strlen(args[0]), args, 1, NULL, 0, &action, 1,
                                NULL, 0, 0, "", 0, extended, 0, 0, 0, &pid)
                       : __wasi_proc_spawn3(args[0], (const uint8_t **)args, 1, NULL, 0,
                                            &action, 1, NULL, 0, 0, "", &pid);
    if (err) return err;
    int status;
    return waitpid(pid, &status, 0) == pid && status == 0 ? 0 : -1;
}

int main(int argc, char **argv) {
    if (argc == 4 && strcmp(argv[1], "open") == 0) {
        printf("%d %d\n", action_errno(argv[2], atoi(argv[3]), 0),
               action_errno(argv[2], atoi(argv[3]), POSIX_SPAWN_RESETIDS));
        return 0;
    }
    if (argc == 6 && strcmp(argv[1], "path") == 0) {
        const char *args[] = {argv[5]};
        __wasi_proc_spawn_fd_op_t action = {.cmd = __WASI_PROC_SPAWN_FD_OP_NAME_CHDIR,
            .path = (uint8_t *)argv[3], .path_len = strlen(argv[3])};
        __wasi_pid_t pid;
        int err = spawn1(args[0], strlen(args[0]), args, 1, NULL, 0, &action, 1,
                         NULL, 0, atoi(argv[2]), argv[4], strlen(argv[4]),
                         POSIX_SPAWN_RESETIDS, 0, 0, 0, &pid);
        if (err) return err;
        int status;
        return waitpid(pid, &status, 0) == pid && WIFEXITED(status) ? WEXITSTATUS(status) : 1;
    }
    if (argc == 2 && strcmp(argv[1], "close") == 0) return stdio_spawn(1);
    if (argc == 2 && strcmp(argv[1], "thread") == 0) {
        int status = 1;
        pthread_t t;
        if (pthread_create(&t, NULL, thread_spawn, &status) || pthread_join(t, NULL)) return 1;
        return status;
    }
    if (argc != 5) return 2;
    int flags = atoi(argv[1]);
    int id = atoi(argv[2]);
    int err = cred_set(id, -1, -1, id + 1, -1, -1);
    if (err) return err;
    const char *program = "/usr/bin/python3";
    const char *args[] = {program, "/tmp/report.py"};
    __wasi_proc_spawn_fd_op_t actions[2] = {0};
    for (int i = 0; i < 2; i++) {
        actions[i].cmd = __WASI_PROC_SPAWN_FD_OP_NAME_CHDIR;
        actions[i].path = (uint8_t *)(i ? "/tmp" : argv[3]);
        actions[i].path_len = strlen((const char *)actions[i].path);
    }
    const __wasi_signal_disposition_t signals[] = {{1, 1}, {1, 0}, {10, 1}};
    __wasi_pid_t pid;
    err = spawn1(program, strlen(program), args, 2, NULL, 0, actions, *argv[3] ? 2 : 0,
                 signals, 3, 0, "", 0, flags, atoi(argv[4]),
                 (1u << (12 - 1)) | (1u << (9 - 1)) | (1u << (19 - 1)), 0, &pid);
    if (err) {
        printf("errno %d\n", err);
        return 0;
    }
    int status;
    return waitpid(pid, &status, 0) == pid && WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
