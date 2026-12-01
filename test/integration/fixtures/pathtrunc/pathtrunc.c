#include <errno.h>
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
  off_t length = (off_t)strtoll(argv[1], NULL, 10);
  for (int i = 2; i < argc; i++) {
    int rc = truncate(argv[i], length);
    printf("%s %s\n", argv[i], rc == 0 ? "ok" : strerror(errno));
  }
  return 0;
}
