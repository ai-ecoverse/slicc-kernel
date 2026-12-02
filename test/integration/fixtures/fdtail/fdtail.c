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

static void payload(const char *tag, int file) {
  char buf[3];
  if (file < 0) result(tag, -1);
  else {
    printf("%s %s\n", tag, read(file, buf, sizeof(buf)) == 3 && !memcmp(buf, "old", 3) ? "ok" : "wrong data");
    close(file);
  }
}

static int children(int moved) {
  char path[96], buf[32];
  struct stat st;
  if (mkdir("parent", 0755) || mkdir("parent/dir", 0755)) return 1;
  int file = open("parent/dir/original", O_CREAT | O_WRONLY, 0644);
  if (file < 0 || write(file, "old", 3) != 3 || close(file)) return 2;
  int fd = open("parent/dir", O_RDONLY | O_DIRECTORY);
  if (fd < 0 || mkdir("parent/dir/locked", 0555)) return 3;
  if (moved) {
    puts("ready");
    fflush(stdout);
    double end = emscripten_get_now() + 30000;
    while (access("go", F_OK)) {
      if (emscripten_get_now() > end) return 4;
      usleep(10000);
    }
  }
  snprintf(path, sizeof(path), "/proc/self/fd/%d/original", fd);
  payload("read child", open(path, O_RDONLY));
  snprintf(path, sizeof(path), "/proc/%d/fd/%d/new", slicc_getpid_js(), fd);
  file = open(path, O_CREAT | O_EXCL | O_WRONLY, 0644);
  result("create child", file);
  if (file >= 0) close(file);
  snprintf(path, sizeof(path), "/dev/fd/%d/sub", fd);
  result("mkdir child", mkdir(path, 0700));
  int sub = open(path, O_RDONLY | O_DIRECTORY);
  result("open subdirectory", sub);
  if (sub >= 0) {
    snprintf(path, sizeof(path), "/proc/self/fd/%d/nested", sub);
    file = open(path, O_CREAT | O_EXCL | O_WRONLY, 0600);
    result("nested create", file);
    if (file >= 0) close(file);
    close(sub);
  }
  snprintf(path, sizeof(path), "/proc/self/fd/%d/", fd);
  int status = lstat(path, &st);
  printf("lstat slash %s\n", status < 0 ? strerror(errno) : S_ISDIR(st.st_mode) ? "directory" : "not a directory");
  result("readlink slash", readlink(path, buf, sizeof(buf)));
  snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
  result("bare readlink", readlink(path, buf, sizeof(buf)));
  if (moved) {
    snprintf(path, sizeof(path), "/proc/self/fd/%d/locked/new", fd);
    result("readonly child", open(path, O_CREAT | O_WRONLY, 0600));
    snprintf(path, sizeof(path), "/dev/fd/%d/../dir/original", fd);
    result("outside parent", open(path, O_RDONLY));
  }
  snprintf(path, sizeof(path), "/dev/fd/%d/original", fd);
  file = open(path, O_RDONLY);
  if (close(fd)) return 5;
  payload("retained child", file);
  if (mkdir("gone", 0755)) return 6;
  fd = open("gone", O_RDONLY | O_DIRECTORY);
  if (fd < 0 || rmdir("gone") || mkdir("gone", 0755)) return 7;
  snprintf(path, sizeof(path), "/dev/fd/%d/new", fd);
  file = open(path, O_CREAT | O_EXCL | O_WRONLY, 0600);
  result("retired child", file);
  if (file >= 0) close(file);
  return close(fd);
}

int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "children")) return children(0);
  if (argc == 2 && !strcmp(argv[1], "moved")) return children(1);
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
