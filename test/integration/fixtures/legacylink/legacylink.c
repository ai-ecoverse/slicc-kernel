#include <stdio.h>
#include <string.h>

__attribute__((import_module("env"), import_name("__syscall_link")))
extern int raw_link(const char *from, const char *to);

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  int rc = raw_link(argv[1], argv[2]);
  puts(rc < 0 ? strerror(-rc) : "link: ok");
  return rc != 0;
}
