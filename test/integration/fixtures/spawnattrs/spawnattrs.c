#define _GNU_SOURCE
#include <errno.h>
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

int main(int argc, char **argv) {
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
