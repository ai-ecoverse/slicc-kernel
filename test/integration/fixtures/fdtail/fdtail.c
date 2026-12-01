#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

EM_JS(int, slicc_getpid_js, (void), { return Module.sliccPid; });

static void result(const char *tag, int value) {
  printf("%s %s\n", tag, value < 0 ? strerror(errno) : "ok");
}

int main(void) {
  char path[96];
  struct stat st;
  int fd = open("regular", O_CREAT | O_RDWR, 0644);
  if (fd < 0 || mkdir("dir", 0755)) return 1;
  int dir = open("dir", O_DIRECTORY | O_RDONLY);
  if (dir < 0) return 2;
  snprintf(path, sizeof(path), "/proc/%d/fd/%d/", slicc_getpid_js(), fd);
  result("pid chmod slash", chmod(path, 0600));
  result("pid stat slash", stat(path, &st));
  result("pid read slash", open(path, O_RDONLY));
  snprintf(path, sizeof(path), "/proc/self/fd/%d/", fd);
  result("mkdir slash", mkdir(path, 0700));
  result("mkfifo slash", mkfifo(path, 0600));
  result("symlink slash", symlink("text", path));
  result("create slash", open(path, O_CREAT | O_WRONLY, 0600));
  result("utime slash", utimensat(AT_FDCWD, path, NULL, 0));
  snprintf(path, sizeof(path), "/proc/self/fd/%d/.", fd);
  result("create dot", open(path, O_CREAT | O_WRONLY, 0600));
  result("mkdir dot", mkdir(path, 0700));
  result("rmdir dot", rmdir(path));
  result("unlink dot", unlink(path));
  snprintf(path, sizeof(path), "/proc/self/fd/%d/.", dir);
  result("stat directory dot", stat(path, &st));
  printf("directory %d\n", S_ISDIR(st.st_mode) != 0);
  result("closed empty", openat(909, "", O_RDONLY));
  int fds[2];
  if (pipe(fds)) return 3;
  result("pipe empty", openat(fds[0], "", O_RDONLY));
  if (fstat(fd, &st)) return 4;
  printf("original %o\n", st.st_mode & 0777);
  return 0;
}
