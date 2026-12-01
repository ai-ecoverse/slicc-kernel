#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc < 3) {
    fprintf(stderr, "usage: pathtrunc LENGTH PATH...\n");
    return 2;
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
