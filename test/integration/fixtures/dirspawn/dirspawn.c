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

static int show(int argc, char **argv) {
  for (int i = 2; i < argc; i++) {
    struct stat st;
    if (fstat(atoi(argv[i]), &st) != 0) printf("E%d\n", errno);
    else
      printf("%s%llu %llu %llu\n", S_ISDIR(st.st_mode) ? "" : "!", (unsigned long long)st.st_dev,
          (unsigned long long)st.st_ino, (unsigned long long)st.st_nlink);
  }
  return fflush(stdout) != 0;
}

static int run(char **argv, const posix_spawn_file_actions_t *actions) {
  pid_t pid;
  int status;
  if (fflush(stdout) != 0 || posix_spawn(&pid, argv[0], actions, NULL, argv, environ) != 0) return 1;
  return waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status) != 0;
}

static int cloexec(char **argv) {
  if (fcntl(atoi(argv[2]), F_SETFD, FD_CLOEXEC) != 0) return 2;
  if (run(argv + 3, NULL)) return 3;
  execv(argv[3], argv + 3);
  return 4;
}

static int actions(char **argv) {
  struct stat st;
  posix_spawn_file_actions_t fa;
  char go[256];
  int d = open(argv[2], O_RDONLY | O_DIRECTORY);
  if (d < 0 || fstat(d, &st) != 0) return 2;
  printf("P %llu %llu\nready\n", (unsigned long long)st.st_dev, (unsigned long long)st.st_ino);
  if (fflush(stdout) != 0) return 2;
  snprintf(go, sizeof go, "%s.go", argv[2]);
  while (access(go, F_OK) != 0) usleep(20000);
  if (posix_spawn_file_actions_init(&fa) != 0 || posix_spawn_file_actions_adddup2(&fa, d, 0) != 0 ||
      posix_spawn_file_actions_adddup2(&fa, d, 80) != 0 || posix_spawn_file_actions_addclose(&fa, d) != 0)
    return 3;
  if (run(argv + 3, &fa)) return 4;
  if (dup2(d, 0) != 0 || dup2(d, 80) != 80 || close(d) != 0) return 5;
  if (run(argv + 3, NULL)) return 6;
  execv(argv[3], argv + 3);
  return 7;
}

int main(int argc, char **argv) {
  if (argc >= 3 && !strcmp(argv[1], "show")) return show(argc, argv);
  if (argc >= 4 && !strcmp(argv[1], "cloexec")) return cloexec(argv);
  if (argc >= 4 && !strcmp(argv[1], "actions")) return actions(argv);
  return 64;
}
