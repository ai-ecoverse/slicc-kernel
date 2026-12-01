#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

__attribute__((import_module("env"), import_name("__syscall_linkat")))
extern int raw_linkat(int od, const char *from, int nd, const char *to, int flags);

static void result(const char *label, int rc) {
  printf("%s: %s\n", label, rc < 0 ? strerror(errno) : "ok");
}

int main(void) {
  struct stat st;
  result("directory open", open("dir/", O_RDONLY));
  result("directory write open", open("dir/", O_WRONLY));
  result("walk link", stat("badwalk", &st));
  result("open", open("file/../free/", O_CREAT | O_WRONLY, 0644));
  result("unlink", unlink("file/../free/"));
  result("symlink", symlink("x", "file/../free/"));
  result("fifo", mkfifo("file/../free/", 0600));
  result("rename", rename("file/", "free"));
  result("rename parent", rename("file", "absent/free/"));
  int linked = raw_linkat(AT_FDCWD, "absent", AT_FDCWD, "dir/", 0);
  if (linked < 0) errno = -linked;
  result("link source", linked);
  int fd = open("/proc/self/fd", O_RDONLY | O_DIRECTORY);
  char path[64];
  snprintf(path, sizeof(path), "/proc/self/fd/%d/", fd);
  result("descriptor directory", open(path, O_RDONLY | O_DIRECTORY));
  return 0;
}
