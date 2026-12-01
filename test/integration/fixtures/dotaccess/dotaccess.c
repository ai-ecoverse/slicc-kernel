#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static const char *outcome(int rc) {
  return rc == 0 ? "ok" : strerror(errno);
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  for (int i = 1; i < argc; i++) {
    printf("%s access %s\n", argv[i], outcome(access(argv[i], F_OK)));
    printf("%s eaccess %s\n", argv[i], outcome(faccessat(AT_FDCWD, argv[i], F_OK, AT_EACCESS)));
  }
  return 0;
}
