#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#include <wasi/api.h>

__attribute__((import_module("slicc"), import_name("posix_spawn1")))
extern int spawn1(const char *, size_t, const char **, size_t, const char **, size_t,
                  const __wasi_proc_spawn_fd_op_t *, size_t,
                  const __wasi_signal_disposition_t *, size_t, int, const char *, size_t,
                  int, int, uint32_t, uint32_t, __wasi_pid_t *);

__attribute__((import_module("slicc"), import_name("cred_set")))
extern int cred_set(int, int, int, int, int, int);

__attribute__((import_module("slicc"), import_name("sigmask_set")))
extern int kernel_mask(int, uint32_t, uint32_t, uint32_t *);

static int probe_child(const char *mode, int stock, uint32_t lo, uint32_t hi) {
    const char *args[] = {"/tmp/spawnattrs.wasm", mode};
    __wasi_pid_t pid;
    int err = stock ? __wasi_proc_spawn3(args[0], (const uint8_t **)args, 2, NULL, 0,
                                        NULL, 0, NULL, 0, 0, "", &pid)
                    : spawn1(args[0], strlen(args[0]), args, 2, NULL, 0, NULL, 0,
                             NULL, 0, 0, "", 0, POSIX_SPAWN_SETSIGMASK, 0, lo, hi, &pid);
    if (err) return err;
    int status;
    return waitpid(pid, &status, 0) == pid && WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

struct mask_call { int exec; int status; };

static void *thread_mask(void *data) {
    struct mask_call *call = data;
    int err = kernel_mask(SIG_SETMASK, 1u << (SIGUSR2 - 1), 1, NULL);
    if (!err && call->exec) {
        const char *args[] = {"/tmp/spawnattrs.wasm", "report-mask"};
        err = __wasi_proc_exec4(args[0], (const uint8_t **)args, 2, NULL, 0, 0, "");
    } else if (!err) {
        err = probe_child("report-mask", 1, 0, 0);
        if (!err) err = probe_child("report-mask", 0, 0, 0);
    }
    call->status = err;
    return NULL;
}

static int nonblocking(void) {
    int p[2];
    if (pipe(p) || dup2(p[0], 0) < 0 || fcntl(p[0], F_SETFL, O_NONBLOCK) < 0) return 1;
    int status = probe_child("clear-nonblock", 1, 0, 0);
    if (status) return status;
    int flags = fcntl(p[0], F_GETFL);
    if (flags < 0 || flags & O_NONBLOCK) return 2;
    if (fcntl(0, F_SETFL, O_NONBLOCK) < 0) return 3;
    return probe_child("clear-nonblock", 0, 0, 0);
}

static void *thread_stdin(void *out) {
    int status = probe_child("read-stdin", 1, 0, 0);
    *(int *)out = status ? status : probe_child("read-stdin", 0, 0, 0);
    return NULL;
}

static void *opened_stdio(void *out) {
    int stock = probe_child("use-stdio", 1, 0, 0);
    int extended = probe_child("use-stdio", 0, 0, 0);
    *(int *)out = stock ? stock : extended;
    return NULL;
}

static int redirect_device(const char *path, int mode, int target) {
    int fd = open(path, mode);
    if (fd < 0) return -1;
    if (fd == target) return 0;
    int result = dup2(fd, target);
    close(fd);
    return result;
}

static int report_mask(void) {
    uint32_t words[2];
    int err = kernel_mask(SIG_BLOCK, 0, 0, words);
    if (err) return err;
    printf("mask %08x%08x\n", words[1], words[0]);
    FILE *status = fopen("/proc/self/status", "r");
    if (!status) return 1;
    char line[256];
    while (fgets(line, sizeof(line), status)) {
        if (strncmp(line, "SigBlk:", 7) == 0) fputs(line, stdout);
    }
    return fclose(status);
}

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

static int device_child(const char *mode, int session, __wasi_proc_spawn_fd_op_t *ops, int n) {
    const char *args[] = {"/tmp/spawnattrs.wasm", mode};
    __wasi_pid_t pid;
    int err = spawn1(args[0], strlen(args[0]), args, 2, NULL, 0, ops, n, NULL, 0, 0, "", 0,
                     session ? POSIX_SPAWN_SETSID : 0, 0, 0, 0, &pid);
    if (err) return err;
    int status;
    return waitpid(pid, &status, 0) == pid && WIFEXITED(status) ? WEXITSTATUS(status) : 127;
}

static __wasi_proc_spawn_fd_op_t device_open(int fd, const char *path, int rights, int oflags, int fdflags) {
    __wasi_proc_spawn_fd_op_t op = {.cmd = __WASI_PROC_SPAWN_FD_OP_NAME_OPEN, .fd = fd,
        .path = (uint8_t *)path, .path_len = strlen(path), .fs_rights_base = rights,
        .oflags = oflags, .fdflags = fdflags};
    return op;
}

static int mode_checks(const char *path, int session) {
    int flags = __WASI_FDFLAGS_NONBLOCK | __WASI_FDFLAGS_APPEND;
    __wasi_proc_spawn_fd_op_t ops[] = {
        device_open(80, path, __WASI_RIGHTS_FD_READ, session ? 0 : __WASI_OFLAGS_TRUNC, flags),
        device_open(81, session ? "/dev/tty" : "/dev/null", __WASI_RIGHTS_FD_WRITE, 0, __WASI_FDFLAGS_NONBLOCK),
    };
    return device_child(session ? "check-session" : "check-device", session, ops, 2);
}

static int check_device(int session) {
    char c;
    if ((fcntl(80, F_GETFL) & (O_APPEND | O_NONBLOCK)) != (O_APPEND | O_NONBLOCK)) return 3;
    if (!(fcntl(81, F_GETFL) & O_NONBLOCK)) return 4;
    if (write(80, "x", 1) != -1 || errno != EBADF) return 5;
    if (read(81, &c, 1) != -1 || errno != EBADF) return 6;
    if (!session) return read(80,&c,1) != 1 || c != 0;
    int tty = open("/dev/tty", O_RDWR);
    if (tty < 0 || !isatty(tty) || !isatty(80) || !isatty(81)) return 7;
    return close(tty);
}

static int truncate_action(void) {
    int source = open("inode", O_CREAT | O_EXCL | O_RDWR, 0600);
    if (source < 0 || write(source,"kept",4) != 4) return 1;
    int ro = open("inode", O_RDONLY);
    if (ro < 0 || unlink("inode")) return 2;
    int replacement = open("inode", O_CREAT | O_EXCL | O_RDWR, 0600);
    if (replacement < 0 || write(replacement,"replacement",11)!=11) return 3;
    char name[48]; snprintf(name,sizeof name,"/proc/self/fd/%d",ro);
    __wasi_proc_spawn_fd_op_t op = device_open(80,name,__WASI_RIGHTS_FD_READ,__WASI_OFLAGS_TRUNC,0);
    if (device_child("empty",0,&op,1) != EACCES) return 4;
    snprintf(name,sizeof name,"/proc/self/fd/%d",source);
    op = device_open(80,name,__WASI_RIGHTS_FD_READ,__WASI_OFLAGS_TRUNC,0);
    int result = device_child("empty",0,&op,1);
    if (result) return result;
    return lseek(replacement,0,SEEK_END)!=11;
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "truncated")) return truncate_action();
    if (argc == 2 && !strcmp(argv[1], "empty")) {
        char c;
        return read(80,&c,1)!=0 || write(80,"x",1)!=-1 || errno!=EBADF;
    }
    if (argc == 2 && !strcmp(argv[1], "device-flags")) return mode_checks("/dev/zero",0);
    if (argc == 3 && !strcmp(argv[1], "session-slave")) return mode_checks(argv[2],1);
    if (argc == 3 && !strcmp(argv[1], "session-write")) {
        __wasi_proc_spawn_fd_op_t op = device_open(80, argv[2], __WASI_RIGHTS_FD_WRITE, 0, 0);
        return device_child("no-ctty", 1, &op, 1);
    }
    if (argc == 2 && !strcmp(argv[1], "no-ctty")) {
        if (!isatty(80)) return 8;
        int tty = open("/dev/tty", O_WRONLY);
        if (tty < 0) return errno == ENXIO ? 0 : errno;
        close(tty);
        return 9;
    }
    if (argc == 2 && !strcmp(argv[1], "check-device")) return check_device(0);
    if (argc == 2 && !strcmp(argv[1], "check-session")) return check_device(1);
    if (argc == 3 && strcmp(argv[1], "thread-mask") == 0) {
        struct mask_call call = {strcmp(argv[2], "exec") == 0, 1};
        pthread_t thread;
        if (kernel_mask(SIG_SETMASK, 1u << (SIGUSR1 - 1), 0, NULL) ||
            pthread_create(&thread, NULL, thread_mask, &call) || pthread_join(thread, NULL)) return 1;
        return call.status;
    }
    if (argc == 2 && strcmp(argv[1], "nonblock") == 0) return nonblocking();
    if (argc == 2 && strcmp(argv[1], "clear-nonblock") == 0) {
        int flags = fcntl(0, F_GETFL);
        if (flags < 0 || !(flags & O_NONBLOCK)) return 4;
        char byte;
        if (read(0, &byte, 1) != -1 || errno != EAGAIN) return 5;
        if (fcntl(0, F_SETFL, flags & ~O_NONBLOCK) < 0) return 6;
        puts("nonblock shared");
        return 0;
    }
    if (argc == 3 && strcmp(argv[1], "open-stdio") == 0) {
        int status = 1;
        if (redirect_device("/dev/zero", O_RDONLY, 0) < 0 || redirect_device("/dev/null", O_WRONLY, 1) < 0) return 1;
        if (strcmp(argv[2], "thread") == 0) {
            pthread_t thread;
            if (pthread_create(&thread, NULL, opened_stdio, &status) || pthread_join(thread, NULL)) return 1;
        } else opened_stdio(&status);
        return status;
    }
    if (argc == 2 && strcmp(argv[1], "use-stdio") == 0) {
        unsigned char byte = 1;
        int n = read(0, &byte, 1);
        int written = write(1, "discarded\n", 10);
        fprintf(stderr, "read=%d byte=%u written=%d\n", n, byte, written);
        return n != 1 || byte != 0 || written != 10 || write(0, &byte, 1) != -1 || read(1, &byte, 1) != -1;
    }
    if (argc == 2 && strcmp(argv[1], "tty-session") == 0) {
        printf("%d %d\n", action_errno("/dev/tty", 0, 0),
               action_errno("/dev/tty", 0, POSIX_SPAWN_SETSID));
        return 0;
    }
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
    if (argc == 4 && strcmp(argv[1], "mask-children") == 0) {
        uint32_t lo = strtoul(argv[2], NULL, 16), hi = strtoul(argv[3], NULL, 16);
        int status = probe_child("report-mask", 0, lo, hi);
        if (status) return status;
        status = kernel_mask(SIG_SETMASK, lo, hi, NULL);
        return status ? status : probe_child("report-mask", 1, 0, 0);
    }
    if (argc == 2 && strcmp(argv[1], "report-mask") == 0) return report_mask();
    if (argc == 2 && strcmp(argv[1], "read-stdin") == 0) {
        unsigned char byte;
        int n = read(0, &byte, 1);
        if (n == 1) printf("byte %02x\n", byte);
        else if (n == 0) puts("EOF");
        return n < 0;
    }
    if (argc == 2 && strcmp(argv[1], "close") == 0) return stdio_spawn(1);
    if (argc == 2 && (strcmp(argv[1], "thread") == 0 || strcmp(argv[1], "thread-stdin") == 0)) {
        int status = 1;
        pthread_t t;
        if (pthread_create(&t, NULL, strcmp(argv[1], "thread") == 0 ? thread_spawn : thread_stdin, &status) || pthread_join(t, NULL)) return 1;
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
