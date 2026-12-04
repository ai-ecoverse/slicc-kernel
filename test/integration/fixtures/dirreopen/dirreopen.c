#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int __syscall_getdents64(int fd, void *buffer, size_t count);

static const char *ename(int e) {
  switch (e) {
  case 0: return "no-errno";
  case ENOENT: return "ENOENT";
  case EBADF: return "EBADF";
  case ENOTDIR: return "ENOTDIR";
  case EISDIR: return "EISDIR";
  case EACCES: return "EACCES";
  case ELOOP: return "ELOOP";
  case EMFILE: return "EMFILE";
  case EINVAL: return "EINVAL";
  case EPERM: return "EPERM";
  case ESTALE: return "ESTALE";
  default: return "other";
  }
}

static int failures;

static void row(const char *name, int ok) {
  if (ok) printf("%s ok\n", name);
  else {
    printf("%s %s\n", name, ename(errno));
    failures++;
  }
  errno = 0;
}

static int make(const char *dir, const char *text) {
  char name[64];
  snprintf(name, sizeof name, "%s/inside", dir);
  if (mkdir(dir, 0700)) return 0;
  int fd = open(name, O_WRONLY | O_CREAT | O_EXCL, 0600);
  if (fd < 0) return 0;
  ssize_t n = write(fd, text, strlen(text));
  return close(fd) == 0 && n == (ssize_t)strlen(text);
}

static int reopen(int fd, int flags) {
  char name[32];
  snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
  return open(name, flags);
}

static int same(int fd, const struct stat *want) {
  struct stat st;
  if (fstat(fd, &st)) return 0;
  return S_ISDIR(st.st_mode) && st.st_ino == want->st_ino && st.st_dev == want->st_dev;
}

static int pathonly(int fd) {
  int fl = fcntl(fd, F_GETFL);
  return fl >= 0 && (fl & O_PATH);
}

static int reads(int dir, const char *want) {
  char buf[32];
  int fd = openat(dir, "inside", O_RDONLY);
  if (fd < 0) return 0;
  ssize_t n = read(fd, buf, sizeof buf);
  int saved = errno;
  close(fd);
  errno = saved;
  return n == (ssize_t)strlen(want) && !memcmp(buf, want, n);
}

static int child(int dir) {
  struct stat st;
  return fstatat(dir, "inside", &st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISREG(st.st_mode);
}

static int empty(int dir, const struct stat *want) {
  struct stat st;
  return fstatat(dir, "", &st, AT_EMPTY_PATH) == 0 && S_ISDIR(st.st_mode) &&
         st.st_ino == want->st_ino;
}

static int unreadable(int fd) {
  char c;
  return read(fd, &c, 1) == -1 && errno == EBADF;
}

static int data_descriptor(int fd) {
  char c;
  return read(fd, &c, 1) == -1 && errno == EISDIR;
}

static int listing(int fd) {
  char bytes[512];
  return __syscall_getdents64(fd, bytes, sizeof bytes);
}

static int closed(int fd) {
  return fcntl(fd, F_GETFD) == -1 && errno == EBADF;
}

static int named(int fd, const char *tail) {
  char link[32], buf[256];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(link, buf, sizeof buf - 1);
  if (n < 0) return 0;
  buf[n] = 0;
  size_t t = strlen(tail);
  return (size_t)n > t && buf[n - t - 1] == '/' && !strcmp(buf + n - t, tail);
}

static void lifetime(void) {
  struct stat sd;
  int base = open("/dev/null", O_RDONLY);
  close(base);
  row("fixture", make("dd", "inside\n"));
  int d = open("dd", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  int p = reopen(d, O_PATH);
  row("reopen", p >= 0 && p != d && same(p, &sd));
  int q = reopen(p, O_PATH);
  row("nested", q >= 0 && same(q, &sd));
  int r = reopen(d, O_PATH | O_DIRECTORY | O_CLOEXEC);
  row("independent", r >= 0 && same(r, &sd) && fcntl(r, F_GETFD) == FD_CLOEXEC);
  row("close source", close(d) == 0 && closed(d));
  row("fstat", same(p, &sd));
  row("openat", reads(p, "inside\n"));
  row("fstatat", child(p));
  row("empty path", empty(p, &sd));
  row("name", named(p, "dd"));
  row("nested after", same(q, &sd) && reads(q, "inside\n"));
  int s = reopen(p, O_PATH);
  row("reopen after", s >= 0 && same(s, &sd) && reads(s, "inside\n"));
  int t = dup(p);
  row("dup", t >= 0 && same(t, &sd));
  int u = fcntl(p, F_DUPFD_CLOEXEC, 0);
  row("dupfd", u >= 0 && fcntl(u, F_GETFD) == FD_CLOEXEC && same(u, &sd));
  row("close reopened", close(p) == 0 && closed(p));
  row("dup after", same(t, &sd) && reads(t, "inside\n") && child(u));
  row("fchdir", fchdir(t) == 0 && access("inside", R_OK) == 0 && chdir("..") == 0);
  row("close dups", close(t) == 0 && close(u) == 0);
  row("close nested", close(q) == 0 && close(s) == 0);
  row("independent after", same(r, &sd) && reads(r, "inside\n"));
  row("close last", close(r) == 0);
  row("released", closed(p) && closed(q) && closed(r) && closed(s) && closed(t) && closed(u));
  int again = open("/dev/null", O_RDONLY);
  row("fd reuse", again == base);
  close(again);
}

static void rights(void) {
  struct stat sd;
  row("fixture", make("rr", "inside\n"));
  int d = open("rr", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  int p = reopen(d, O_PATH);
  row("reopen", p >= 0 && pathonly(p) && same(p, &sd));
  int q = reopen(p, O_PATH);
  row("nested", q >= 0 && pathonly(q) && same(q, &sd));
  row("source rights", !pathonly(d) && data_descriptor(d) && listing(d) > 0);
  row("close source", close(d) == 0);
  row("path only", pathonly(p) && pathonly(q));
  row("read refused", unreadable(p) && unreadable(q));
  row("getdents refused", listing(p) == -EBADF && listing(q) == -EBADF);
  int t = dup(p);
  row("dup path only", t >= 0 && pathonly(t) && unreadable(t));
  row("lookup kept", reads(p, "inside\n") && reads(q, "inside\n") && reads(t, "inside\n"));
  row("close", close(p) == 0 && close(q) == 0 && close(t) == 0);
}

static void binding(void) {
  struct stat sd, now;
  row("fixture", make("bb", "first\n"));
  int d = open("bb", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  row("moved", rename("bb", "bb-moved") == 0 && make("bb", "second\n"));
  row("other", stat("bb", &now) == 0 && now.st_ino != sd.st_ino);
  int p = reopen(d, O_PATH);
  row("reopen", p >= 0 && same(p, &sd));
  row("close source", close(d) == 0);
  row("openat", reads(p, "first\n") && same(p, &sd));
  row("name", named(p, "bb-moved"));
  row("renamed", rename("bb-moved", "bb-later") == 0);
  row("renamed openat", reads(p, "first\n") && same(p, &sd));
  row("renamed name", named(p, "bb-later"));
  int q = reopen(p, O_PATH);
  row("renamed nested", q >= 0 && same(q, &sd) && reads(q, "first\n"));
  row("close", close(p) == 0 && close(q) == 0);
  row("spelling untouched", stat("bb", &now) == 0 && now.st_ino != sd.st_ino);
}

static void full(void) {
  struct stat sd;
  static int fill[8192];
  int n = 0, fd;
  int base = open("/dev/null", O_RDONLY);
  close(base);
  row("fixture", make("ff", "inside\n"));
  int d = open("ff", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  while (n < 8192 && (fd = dup(d)) >= 0) fill[n++] = fd;
  row("filled", n > 0 && n < 8192 && errno == EMFILE);
  int p = reopen(d, O_PATH);
  row("refused", p == -1 && errno == EMFILE);
  errno = 0;
  row("freed", close(fill[--n]) == 0);
  p = reopen(d, O_PATH);
  row("room", p >= 0 && same(p, &sd));
  while (n) close(fill[--n]);
  row("close source", close(d) == 0);
  row("after", same(p, &sd) && reads(p, "inside\n"));
  row("close", close(p) == 0);
  int again = open("/dev/null", O_RDONLY);
  row("fd reuse", again == base);
  close(again);
}

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  char *home = mkdtemp(argv[2]);
  if (!home || chdir(home)) return 3;
  if (!strcmp(argv[1], "lifetime")) lifetime();
  else if (!strcmp(argv[1], "rights")) rights();
  else if (!strcmp(argv[1], "binding")) binding();
  else if (!strcmp(argv[1], "full")) full();
  else return 2;
  return failures ? 1 : 0;
}
