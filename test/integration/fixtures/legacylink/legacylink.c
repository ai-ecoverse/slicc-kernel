#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

__attribute__((import_module("env"), import_name("__syscall_link")))
extern int raw_link(const char *from, const char *to);

__attribute__((import_module("env"), import_name("__syscall_linkat")))
extern int raw_linkat(int od, const char *from, int nd, const char *to, int flags);

int main(int argc, char **argv) {
  if (argc != 3 && argc != 4) return 2;
  const char *mode = argc == 4 ? argv[3] : "";
  struct stat before, src, dst;
  if (!strcmp(mode, "view") && lstat(argv[1], &before)) return 3;
  if (!strcmp(mode, "wait")) alarm(0);
  int rc;
  if (!strcmp(mode, "closed")) rc = raw_linkat(AT_FDCWD, argv[1], -1, argv[2], 0);
  else if (mode[0] == '0') rc = raw_linkat(AT_FDCWD, argv[1], AT_FDCWD, argv[2], (int)strtol(mode, NULL, 0));
  else rc = raw_link(argv[1], argv[2]);
  puts(rc < 0 ? strerror(-rc) : "link: ok");
  if (rc == 0 && !strcmp(mode, "view")) {
    if (lstat(argv[1], &src) || lstat(argv[2], &dst)) return 4;
    printf("same=%d nlink=%lu,%lu prior=%lu\n", src.st_dev == dst.st_dev && src.st_ino == dst.st_ino,
           (unsigned long)src.st_nlink, (unsigned long)dst.st_nlink, (unsigned long)before.st_nlink);
  }
  return rc != 0;
}
