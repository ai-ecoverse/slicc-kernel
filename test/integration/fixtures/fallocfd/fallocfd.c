#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
  if (argc != 4) return 2;
  int err = posix_fallocate(atoi(argv[1]), atoll(argv[2]), atoll(argv[3]));
  puts(err ? strerror(err) : "ok");
  return 0;
}
