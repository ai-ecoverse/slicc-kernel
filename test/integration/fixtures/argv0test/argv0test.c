#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  const char *name = argc > 0 ? argv[0] : "";
  write(1, "argv0=", 6);
  write(1, name, strlen(name));
  write(1, "\n", 1);
  return 0;
}
