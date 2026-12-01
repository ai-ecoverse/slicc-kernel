#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int rights(const char *path) {
  int writer = open(path, O_CREAT | O_RDWR, 0600);
  if (writer < 0 || write(writer, "abcdef", 6) != 6) return 1;
  int modes[] = {O_RDONLY, O_PATH};
  for (size_t i = 0; i < sizeof(modes) / sizeof(modes[0]); ++i) {
    int fd = open(path, modes[i]);
    if (fd < 0) return 2;
    int rc = ftruncate(fd, 6);
    printf("%s %s\n", i ? "path" : "reader", rc == 0 ? "ok" : strerror(errno));
    if (close(fd)) return 3;
  }
  if (ftruncate(writer, 3) || close(writer)) return 4;
  puts("writer ok");
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc < 3) {
    fprintf(stderr, "usage: pathtrunc LENGTH PATH...\n");
    return 2;
  }
  if (!strcmp(argv[1], "rights")) return rights(argv[2]);
  if (!strcmp(argv[1], "readonly")) {
    int fd = open(argv[2], O_CREAT | O_EXCL | O_RDWR, 0600);
    return fd < 0 || write(fd, "abc", 3) != 3 || fchmod(fd, 0444) || close(fd);
  }
  if (!strcmp(argv[1], "check")) {
    int reader = open(argv[2], O_RDONLY);
    if (reader < 0) return 1;
    int rc = truncate(argv[2], 3);
    puts(rc ? strerror(errno) : "ok");
    return close(reader) != 0;
  }
  if (!strcmp(argv[1], "held") && argc == 4) {
    int fd = open(argv[2], O_RDONLY);
    char buf[32];
    if (fd < 0 || read(fd, buf, sizeof(buf)) < 0 || truncate(argv[3], 1)) return 1;
    if (lseek(fd, 0, SEEK_SET) < 0) return 1;
    printf("held %zd\n", read(fd, buf, sizeof(buf)));
    return close(fd) != 0;
  }
  off_t length = (off_t)strtoll(argv[1], NULL, 10);
  for (int i = 2; i < argc; i++) {
    int rc = truncate(argv[i], length);
    printf("%s %s\n", argv[i], rc == 0 ? "ok" : strerror(errno));
  }
  return 0;
}
