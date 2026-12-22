#define _GNU_SOURCE
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static void answer(int err) {
  puts(err ? strerror(err) : "ok");
}

static int passed_on(const char *how) {
  int status;
  pid_t child;
  struct stat st;
  char data[16];
  char *args[] = {"fallocfd", "80", "0", "3", NULL};
  int fd = open("passed", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (fd < 0 || dup2(fd, 80) != 80 || write(fd, "abcdef", 6) != 6) return 1;
  fflush(stdout);
  if (posix_spawn(&child, "/usr/bin/fallocfd", NULL, NULL, args, environ) || waitpid(child, &status, 0) != child || status) return 2;
  if (!strcmp(how, "rename") ? rename("passed", "moved") : unlink("passed")) return 3;
  answer(posix_fallocate(fd, 2, 6));
  if (fstat(fd, &st) || st.st_size != 8 || pread(fd, data, sizeof data, 0) != 8 || memcmp(data, "abcdef\0\0", 8)) return 4;
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && !strcmp(argv[1], "passed")) return passed_on(argv[2]);
  if (argc != 4) return 2;
  answer(posix_fallocate(atoi(argv[1]), atoll(argv[2]), atoll(argv[3])));
  return 0;
}
