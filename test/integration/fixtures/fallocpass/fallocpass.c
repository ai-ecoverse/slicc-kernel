#define _GNU_SOURCE
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
  int status, err;
  pid_t child;
  struct stat st;
  char data[16];
  char *args[] = {"fallocfd", "80", "0", "3", NULL};
  int fd = open("passed", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (argc != 2 || fd < 0 || dup2(fd, 80) != 80 || write(fd, "abcdef", 6) != 6) return 1;
  if (posix_spawn(&child, "/usr/bin/fallocfd", NULL, NULL, args, environ) || waitpid(child, &status, 0) != child || status) return 2;
  if (!strcmp(argv[1], "rename") ? rename("passed", "moved") : unlink("passed")) return 3;
  err = posix_fallocate(fd, 2, 6);
  puts(err ? strerror(err) : "ok");
  if (fstat(fd, &st) || st.st_size != 8 || pread(fd, data, sizeof data, 0) != 8 || memcmp(data, "abcdef\0\0", 8)) return 4;
  return 0;
}
