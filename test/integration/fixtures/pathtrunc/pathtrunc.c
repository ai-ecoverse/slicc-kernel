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

static int record_lock(const char *mode, const char *path) {
  int fd = open(path, O_RDWR);
  if (fd < 0) return 1;
  struct flock lock = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
  if (!strcmp(mode, "query-lock")) {
    if (fcntl(fd, F_GETLK, &lock)) return 1;
    if (lock.l_type == F_UNLCK) puts("unlocked");
    else printf("%s lock pid=%d\n", lock.l_type == F_WRLCK ? "write" : "read", (int)lock.l_pid);
    return 0;
  }
  if (fcntl(fd, F_SETLK, &lock)) return 1;
  if (!strcmp(mode, "truncate-full")) {
    while (dup(fd) >= 0) {}
    if (errno != EMFILE) return 1;
  }
  if (truncate(path, 0)) {
    perror("truncate");
    return 1;
  }
  puts("truncated");
  struct stat st;
  while (stat("/tmp/release", &st)) {
    if (errno != ENOENT) return 1;
    usleep(20000);
  }
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc < 3) {
    fprintf(stderr, "usage: pathtrunc LENGTH PATH...\n");
    return 2;
  }
  if (!strcmp(argv[1], "query-lock") || !strcmp(argv[1], "truncate-locked") || !strcmp(argv[1], "truncate-full"))
    return record_lock(argv[1], argv[2]);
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
