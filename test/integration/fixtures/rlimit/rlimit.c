#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#if !defined(RLIMIT_WASI) && !defined(__EMSCRIPTEN__)
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#endif

#ifdef __EMSCRIPTEN__
#include <sys/resource.h>
#endif

typedef struct {
  uint64_t cur;
  uint64_t max;
} limit;

#define INF UINT64_MAX

#ifdef __EMSCRIPTEN__
__attribute__((import_module("env"), import_name("__syscall_prlimit64")))
int prlimit_import(int pid, int resource, intptr_t next, intptr_t old);

int __syscall_prlimit64(int pid, int resource, intptr_t next, intptr_t old) {
  return prlimit_import(pid, resource, next, old);
}

static int call(int pid, int resource, const limit *next, limit *old) {
  int r = __syscall_prlimit64(pid, resource, (intptr_t)next, (intptr_t)old);
  return r < 0 ? -r : 0;
}

static int own_get(int resource, limit *out) {
  struct rlimit r;
  if (getrlimit(resource, &r) != 0) return errno;
  out->cur = r.rlim_cur;
  out->max = r.rlim_max;
  return 0;
}

static int own_set(int resource, const limit *next) {
  struct rlimit r = {next->cur, next->max};
  return setrlimit(resource, &r) == 0 ? 0 : errno;
}
#else
__attribute__((import_module("slicc"), import_name("prlimit")))
uint16_t prlimit_import(int32_t pid, int32_t resource, const limit *next, limit *old);

static int call(int pid, int resource, const limit *next, limit *old) {
  return prlimit_import(pid, resource, next, old);
}

static int own_get(int resource, limit *out) { return call(0, resource, NULL, out); }

static int own_set(int resource, const limit *next) { return call(0, resource, next, NULL); }
#endif

static const char *name(int e) {
  static char other[16];
  switch (e) {
  case 0:
    return "ok";
  case EMFILE:
    return "EMFILE";
  case EBADF:
    return "EBADF";
  case EINVAL:
    return "EINVAL";
  case EPERM:
    return "EPERM";
  case ESRCH:
    return "ESRCH";
  case ENOSYS:
    return "ENOSYS";
  case EFAULT:
    return "EFAULT";
  }
  snprintf(other, sizeof other, "E%d", e);
  return other;
}

static uint64_t value(const char *s) { return strcmp(s, "inf") == 0 ? INF : strtoull(s, NULL, 10); }

static void show(uint64_t v) {
  if (v == INF)
    printf("inf");
  else
    printf("%llu", (unsigned long long)v);
}

static void shown(const char *label, int e, const limit *l) {
  printf("%s ", label);
  if (e) {
    printf("%s\n", name(e));
    return;
  }
  show(l->cur);
  printf(" ");
  show(l->max);
  printf("\n");
}

static void result(const char *label, int r) {
  if (r < 0)
    printf("%s %s\n", label, name(errno));
  else
    printf("%s %d\n", label, r);
}

static int run(int argc, char **argv);

static volatile uint64_t spun;

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

static int step(int argc, char **argv, int *used) {
  const char *op = argv[0];
  limit l = {0, 0};
  *used = 1;
  if (strcmp(op, "get") == 0 && argc > 1) {
    *used = 2;
    int e = own_get(atoi(argv[1]), &l);
    shown("get", e, &l);
  } else if (strcmp(op, "set") == 0 && argc > 3) {
    *used = 4;
    limit next = {value(argv[2]), value(argv[3])};
    printf("set %s\n", name(own_set(atoi(argv[1]), &next)));
  } else if (strcmp(op, "pget") == 0 && argc > 2) {
    *used = 3;
    int e = call(atoi(argv[1]), atoi(argv[2]), NULL, &l);
    shown("pget", e, &l);
  } else if (strcmp(op, "pset") == 0 && argc > 4) {
    *used = 5;
    limit next = {value(argv[3]), value(argv[4])};
    int e = call(atoi(argv[1]), atoi(argv[2]), &next, &l);
    shown("pset", e, &l);
  } else if (strcmp(op, "bad") == 0 && argc > 1) {
    *used = 2;
    int e = call(0, atoi(argv[1]), (const limit *)0xfffffff0u, NULL);
    printf("bad %s\n", name(e));
  } else if (strcmp(op, "open") == 0) {
    result("open", open("/dev/null", O_RDONLY));
  } else if (strcmp(op, "fill") == 0) {
    int last = -1;
    for (;;) {
      int fd = open("/dev/null", O_RDONLY);
      if (fd < 0) break;
      last = fd;
    }
    printf("fill %d %s\n", last, name(errno));
  } else if (strcmp(op, "close") == 0 && argc > 1) {
    *used = 2;
    result("close", close(atoi(argv[1])));
  } else if (strcmp(op, "valid") == 0 && argc > 1) {
    *used = 2;
    struct stat st;
    result("valid", fstat(atoi(argv[1]), &st) == 0 ? atoi(argv[1]) : -1);
  } else if (strcmp(op, "await") == 0 && argc > 1) {
    *used = 2;
    int fd = open(argv[1], O_RDONLY);
    char c;
    if (fd < 0 || read(fd, &c, 1) < 0)
      printf("await %s\n", name(errno));
    else
      printf("await ok\n");
    if (fd >= 0) close(fd);
  } else if (strcmp(op, "spinfor") == 0 && argc > 1) {
    *used = 2;
    double until = now_ms() + atof(argv[1]);
    while (now_ms() < until) spun++;
  } else if (strcmp(op, "spin") == 0) {
    fflush(stdout);
    for (;;) spun++;
#ifndef RLIMIT_WASI
  } else if (strcmp(op, "dup") == 0 && argc > 1) {
    *used = 2;
    result("dup", dup(atoi(argv[1])));
  } else if (strcmp(op, "dup2") == 0 && argc > 2) {
    *used = 3;
    result("dup2", dup2(atoi(argv[1]), atoi(argv[2])));
  } else if (strcmp(op, "dupfd") == 0 && argc > 2) {
    *used = 3;
    result("dupfd", fcntl(atoi(argv[1]), F_DUPFD, atoi(argv[2])));
  } else if (strcmp(op, "pipe") == 0) {
    int p[2];
    if (pipe(p) == 0)
      printf("pipe %d %d\n", p[0], p[1]);
    else
      printf("pipe %s\n", name(errno));
#endif
#if !defined(RLIMIT_WASI) && !defined(__EMSCRIPTEN__)
  } else if (strcmp(op, "socket") == 0) {
    result("socket", socket(AF_INET, SOCK_STREAM, 0));
  } else if (strcmp(op, "busy") == 0) {
    fflush(stdout);
    for (;;) {
      int fd = dup(1);
      if (fd >= 0) close(fd);
      spun++;
    }
  } else if (strcmp(op, "spawn") == 0 && argc > 1) {
    *used = argc;
    fflush(stdout);
    pid_t pid;
    int e = posix_spawnp(&pid, argv[1], NULL, NULL, argv + 1, NULL);
    int status = 0;
    if (!e && waitpid(pid, &status, 0) != pid) e = errno;
    if (e)
      printf("spawn %s\n", name(e));
    else
      printf("spawn %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
  } else if (strcmp(op, "exec") == 0 && argc > 1) {
    *used = argc;
    fflush(stdout);
    execvp(argv[1], argv + 1);
    printf("exec %s\n", name(errno));
  } else if (strcmp(op, "fork") == 0) {
    *used = argc;
    fflush(stdout);
    pid_t pid = fork();
    if (pid == 0) {
      run(argc - 1, argv + 1);
      fflush(stdout);
      _exit(0);
    }
    int status = 0;
    if (pid < 0 || waitpid(pid, &status, 0) != pid)
      printf("fork %s\n", name(errno));
    else
      printf("fork %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
#endif
  } else {
    printf("unknown %s\n", op);
    return 2;
  }
  return 0;
}

static int run(int argc, char **argv) {
  while (argc > 0) {
    int used = 1;
    int r = step(argc, argv, &used);
    if (r) return r;
    argc -= used;
    argv += used;
  }
  return 0;
}

int main(int argc, char **argv) {
  int r = run(argc - 1, argv + 1);
  fflush(stdout);
  return r;
}
