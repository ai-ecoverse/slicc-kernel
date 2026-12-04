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

static int observe(int fd, int check_alias) {
  struct stat st;
  char c;
  int flags = fcntl(fd, F_GETFD);
  if (flags < 0) return errno == EBADF ? 10 : 11;
  if (flags & FD_CLOEXEC) return 12;
  if (fstat(fd, &st)) return 13;
  if (S_ISCHR(st.st_mode)) return 14;
  if (read(fd, &c, 1) != 1) return 17;
  if (check_alias && lseek(80, 0, SEEK_CUR) != 1) return 18;
  return c == 'K' ? 0 : c == 'Z' ? 15 : 16;
}

static int run(int n, const char *mode) {
  const int saved = fcntl(n, F_DUPFD_CLOEXEC, 40);
  const int file = open("/tmp/marker", O_RDONLY);
  if (saved < 0 || file < 0 || dup2(file, n) != n || close(file) || fcntl(n, F_SETFD, FD_CLOEXEC)) return 20;
  posix_spawn_file_actions_t a;
  if (posix_spawn_file_actions_init(&a)) return 21;
  int target = n, from = -1, absent = !strcmp(mode, "absent");
  if (absent && close(n)) return 22;
  if (!strcmp(mode, "self") && posix_spawn_file_actions_adddup2(&a, n, 80)) return 33;
  if (!strcmp(mode, "missing-other") && posix_spawn_file_actions_adddup2(&a, 97, n)) return 34;
  if (!strcmp(mode, "closed-source") && posix_spawn_file_actions_addclose(&a, n)) return 23;
  if (absent || !strcmp(mode, "self") || !strcmp(mode, "closed-source") ||
      !strcmp(mode, "then-close") || !strcmp(mode, "then-open")) {
    if (posix_spawn_file_actions_adddup2(&a, n, n)) return 24;
  }
  if (!strcmp(mode, "then-close") && posix_spawn_file_actions_addclose(&a, n)) return 25;
  if (!strcmp(mode, "then-open") && posix_spawn_file_actions_addopen(&a, n, "/tmp/replacement", O_RDONLY, 0)) return 26;
  if (!strcmp(mode, "other")) {
    from = fcntl(n, F_DUPFD_CLOEXEC, 50);
    if (from < 0 || posix_spawn_file_actions_adddup2(&a, from, n)) return 27;
  }
  if (!strcmp(mode, "high")) {
    target = 80;
    if (posix_spawn_file_actions_adddup2(&a, n, target)) return 28;
  }
  char arg[16];
  snprintf(arg, sizeof(arg), "%d", target);
  char *args[] = {"dupstdio", "observe", arg, !strcmp(mode, "self") ? "alias" : "single", NULL};
  pid_t child;
  int rc = posix_spawn(&child, "/usr/bin/dupstdio", &a, NULL, args, environ);
  posix_spawn_file_actions_destroy(&a);
  int status = 0;
  if (!rc && (waitpid(child, &status, 0) != child || !WIFEXITED(status))) return 29;
  int flags = fcntl(n, F_GETFD);
  int unchanged = absent ? flags == -1 && errno == EBADF : flags == FD_CLOEXEC;
  int offset = absent ? -1 : (int)lseek(n, 0, SEEK_CUR);
  if (dup2(saved, n) != n || close(saved) || (from >= 0 && close(from))) return 30;
  if (!unchanged) return 31;
  if (rc) printf("%d %s %s %d\n", n, mode, rc == EBADF ? "EBADF" : "spawn-error", offset);
  else {
    const int code = WEXITSTATUS(status);
    const char *result = code == 0 ? "marker" : code == 10 ? "closed" : code == 14 ? "device" : code == 15 ? "replacement" : "unexpected";
    printf("%d %s %s %d\n", n, mode, result, offset);
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 4 && !strcmp(argv[1], "observe")) return observe(atoi(argv[2]), !strcmp(argv[3], "alias"));
  if (argc != 2) return 32;
  for (int n = 0; n < 3; n++) {
    int rc = run(n, argv[1]);
    if (rc) return rc;
  }
  return 0;
}
