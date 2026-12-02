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

static void hard(int src, const char *from, int dst, const char *to) {
  int rc = raw_linkat(src, from, dst, to, 0);
  if (rc < 0) errno = -rc;
  result("linkat", rc);
}

static int directory_pairs(void) {
  if (mkdir("left", 0755) || mkdir("right", 0755)) return 1;
  int file = open("left/source", O_CREAT | O_EXCL | O_WRONLY, 0644);
  if (file < 0 || write(file, "kept", 4) != 4 || close(file)) return 2;
  int left = open("left", O_RDONLY | O_DIRECTORY), right = open("right", O_RDONLY | O_DIRECTORY);
  if (left < 0 || right < 0) return 3;
  if (rename("left", "original-left") || rename("right", "original-right") ||
      mkdir("left", 0755) || mkdir("right", 0755) || mkdir("right/symbol", 0755)) return 4;
  hard(left, "source", right, "hard");
  result("renameat", renameat(left, "source", right, "renamed"));
  result("symlinkat", symlinkat("../original-right/hard", right, "symbol"));
  if (close(left) || close(right)) return 5;
  if (mkdir("slot", 0755)) return 6;
  int retired = open("slot", O_RDONLY | O_DIRECTORY);
  if (retired < 0 || rmdir("slot") || mkdir("slot", 0755) || mkdir("slot/occupied", 0755)) return 7;
  hard(AT_FDCWD, "original-right/hard", retired, "occupied");
  result("renameat", renameat(AT_FDCWD, "original-right/hard", retired, "occupied"));
  result("symlinkat", symlinkat("unused", retired, "occupied"));
  return close(retired);
}

int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "directory-pairs")) return directory_pairs();
  if (argc == 2 && strcmp(argv[1], "drop-mount") == 0) {
    if (rename("/work/first", "/work/second")) return 1;
    if (unlink("/work/second") || rmdir("/work")) return 2;
    if (rename("/tmp/new", "/work")) return errno;
    return 0;
  }
  if (argc == 3) {
    int dir = open(argv[1], O_RDONLY | O_DIRECTORY);
    if (dir < 0) return 1;
    int fd = openat(dir, argv[2], O_RDONLY);
    if (fd < 0) return 2;
    char c = 0;
    if (read(fd, &c, 1) != 1) return 3;
    puts(c == 'h' ? "opened" : "wrong file");
    return close(fd) || close(dir);
  }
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
