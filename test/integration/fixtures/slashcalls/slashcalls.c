#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

__attribute__((import_module("env"), import_name("__syscall_linkat")))
extern int raw_linkat(int od, const char *from, int nd, const char *to, int flags);

static void result(const char *label, int rc) {
  printf("%s: %s\n", label, rc < 0 ? strerror(errno) : "ok");
}

static int parent_miss(const char *op) {
  struct stat st;
  if (stat("src", &st)) return 1;
  if (lstat("parent", &st) != -1 || errno != ENOENT) return 2;
  alarm(0);
  if (lstat("parent", &st) != -1 || errno != ENOENT) return 3;
  const char *leaf = "parent/leaf";
  if (!strcmp(op, "mkdir")) return mkdir(leaf, 0751) ? errno : 0;
  if (!strcmp(op, "symlink")) return symlink("../src", leaf) ? errno : 0;
  if (!strcmp(op, "mknod")) return mknod(leaf, S_IFREG | 0600, 0) ? errno : 0;
  if (!strcmp(op, "mkfifo")) return mkfifo(leaf, 0640) ? errno : 0;
  if (!strcmp(op, "open")) {
    int fd = open(leaf, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return errno;
    return write(fd, "created", 7) == 7 && !close(fd) ? 0 : 5;
  }
  if (!strcmp(op, "rename-slash")) return rename("tree", "parent/leaf/") ? errno : 0;
  if (!strcmp(op, "rename")) return rename("src", leaf) ? errno : 0;
  int rv = raw_linkat(AT_FDCWD, "src", AT_FDCWD, "parent/leaf", 0);
  return rv == -EMLINK ? 0 : rv < 0 ? -rv : 4;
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
  if (argc == 3 && !strcmp(argv[1], "parent-miss")) return parent_miss(argv[2]);
  if (argc == 2 && !strcmp(argv[1], "directory-pairs")) return directory_pairs();
  if (argc == 2 && strcmp(argv[1], "proc-root") == 0) {
    struct stat st;
    if (stat("/proc/self/root", &st) || !S_ISDIR(st.st_mode)) return 1;
    alarm(0);
    int fd = open("/proc/self/root/walk-marker", O_RDONLY);
    if (fd < 0) {
      if (errno != ENOENT) return 2;
      puts("gone");
    } else {
      char c;
      if (read(fd, &c, 1) != 1 || close(fd)) return 3;
      puts(c == 'a' ? "original" : "wrong file");
    }
    return 0;
  }
  if (argc == 4 && strcmp(argv[1], "rename-entry") == 0) {
    return rename(argv[2], argv[3]) ? errno : 0;
  }
  if (argc == 2 && !strcmp(argv[1], "removed-cwd")) {
    struct stat st;
    int fd = open("/tmp", O_RDONLY | O_DIRECTORY);
    if (fd < 0) return 1;
    struct stat before;
    if (stat(".", &before)) return 2;
    alarm(0);
    result("create", mkdir("child", 0700));
    result("stat", stat("marker", &st));
    result("absolute", stat("/tmp", &st));
    result("dirfd", fstatat(fd, ".", &st, 0));
    result("parent", stat("./..", &st));
    result("cwd stat", fstatat(AT_FDCWD, "", &st, AT_EMPTY_PATH));
    printf("held: %d\n", st.st_ino == before.st_ino && st.st_dev == before.st_dev && st.st_nlink == 0);
    result("symlink", symlink("x", "/tmp/abs"));
    result("symlinkat", symlinkat("./x", fd, "rel"));
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr = {.sun_family = AF_UNIX, .sun_path = "../sock"};
    result("socket", bind(s, (struct sockaddr *)&addr, sizeof addr));
    if (s >= 0) close(s);
    char *args[] = {"tool", NULL};
    result("execv", execv("./tool", args));
    return close(fd);
  }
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
