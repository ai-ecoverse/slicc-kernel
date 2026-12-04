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

static int gone(int fd, const struct stat *want) {
  struct stat st;
  return same(fd, want) && fstat(fd, &st) == 0 && st.st_nlink == 0;
}

static int touch(const char *name) {
  int fd = open(name, O_WRONLY | O_CREAT | O_EXCL, 0600);
  return fd >= 0 && close(fd) == 0;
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

static int unmade(int dir, const char *name) {
  errno = 0;
  int fd = openat(dir, name, O_WRONLY | O_CREAT | O_EXCL, 0600);
  int saved = errno;
  if (fd >= 0) close(fd);
  errno = saved;
  return fd == -1 && errno == ENOENT;
}

static int unfound(int dir, const char *name) {
  errno = 0;
  int fd = openat(dir, name, O_RDONLY);
  int saved = errno;
  if (fd >= 0) close(fd);
  errno = saved;
  return fd == -1 && errno == ENOENT;
}

static int departed(int dir, const struct stat *want) {
  struct stat st;
  return fstatat(dir, "", &st, AT_EMPTY_PATH) == 0 && st.st_ino == want->st_ino &&
         st.st_nlink == 0;
}

static int away(const char *name, const struct stat *want, const char *text) {
  struct stat st;
  int dir = open(name, O_RDONLY | O_DIRECTORY);
  int ok = dir >= 0 && fstat(dir, &st) == 0 && st.st_ino != want->st_ino && st.st_nlink > 0 &&
           reads(dir, text) && unfound(dir, "new");
  if (dir >= 0) close(dir);
  return ok;
}

static int up(int fd) {
  char buf[256];
  errno = 0;
  int ok = fchdir(fd) == 0 && getcwd(buf, sizeof buf) == NULL && errno == ENOENT;
  errno = 0;
  return ok && chdir("..") == 0 && access("marker", F_OK) == 0;
}

static int devnamed(int fd, const char *tail) {
  char link[32], buf[256];
  snprintf(link, sizeof link, "/dev/fd/%d", fd);
  ssize_t n = readlink(link, buf, sizeof buf - 1);
  if (n < 0) return 0;
  buf[n] = 0;
  size_t t = strlen(tail);
  return (size_t)n > t && buf[n - t - 1] == '/' && !strcmp(buf + n - t, tail);
}

static int displayed(int fd) {
  struct stat st;
  char link[32];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  errno = 0;
  int shown = lstat("gg (deleted)", &st) == -1 && errno == ENOENT;
  return shown && chmod(link, 0750) == 0 && fstat(fd, &st) == 0 && (st.st_mode & 0777) == 0750 &&
         lstat("gg (deleted)", &st) == -1 && errno == ENOENT;
}

static void removed(void) {
  struct stat sd;
  int base = open("/dev/null", O_RDONLY);
  close(base);
  row("fixture", make("gg", "inside\n") && touch("marker"));
  int d = open("gg", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  row("remove", unlink("gg/inside") == 0 && rmdir("gg") == 0);
  row("source removed", gone(d, &sd) && named(d, "gg (deleted)") && devnamed(d, "gg (deleted)"));
  row("replacement", make("gg", "other\n"));
  int p = reopen(d, O_PATH);
  row("reopen", p >= 0 && p != d && gone(p, &sd));
  int q = reopen(p, O_PATH);
  row("nested", q >= 0 && gone(q, &sd));
  int r = reopen(d, O_PATH | O_DIRECTORY | O_CLOEXEC);
  row("independent", r >= 0 && gone(r, &sd) && fcntl(r, F_GETFD) == FD_CLOEXEC);
  row("close source", close(d) == 0 && closed(d));
  row("fstat", gone(p, &sd));
  row("empty path", departed(p, &sd));
  row("no lookup", unfound(p, "inside") && unfound(q, "inside"));
  row("no create", unmade(p, "new") && unmade(r, "new"));
  row("replacement moved", rename("gg", "gg-new") == 0 && named(p, "gg (deleted)") &&
                               named(q, "gg (deleted)") && named(r, "gg (deleted)") &&
                               devnamed(p, "gg (deleted)"));
  row("display only", displayed(p));
  int s = reopen(p, O_PATH);
  row("reopen after", s >= 0 && gone(s, &sd));
  int t = dup(p);
  row("dup", t >= 0 && gone(t, &sd));
  row("close reopened", close(p) == 0 && closed(p));
  row("parent", up(t));
  row("dup after", gone(t, &sd) && unfound(t, "inside"));
  row("close dups", close(t) == 0 && close(s) == 0 && close(q) == 0);
  row("independent after", gone(r, &sd) && unfound(r, "inside"));
  row("close last", close(r) == 0);
  row("released", closed(p) && closed(q) && closed(r) && closed(s) && closed(t));
  row("replacement kept", away("gg-new", &sd, "other\n"));
  int again = open("/dev/null", O_RDONLY);
  row("fd reuse", again == base);
  close(again);
}

static void removed_rights(void) {
  struct stat sd;
  row("fixture", make("rg", "inside\n"));
  int d = open("rg", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  row("remove", unlink("rg/inside") == 0 && rmdir("rg") == 0);
  int p = reopen(d, O_PATH);
  row("reopen", p >= 0 && pathonly(p) && gone(p, &sd));
  int q = reopen(p, O_PATH | O_DIRECTORY);
  row("nested", q >= 0 && pathonly(q) && gone(q, &sd));
  row("source rights", !pathonly(d) && data_descriptor(d));
  row("close source", close(d) == 0);
  row("read refused", unreadable(p) && unreadable(q));
  row("getdents refused", listing(p) == -EBADF && listing(q) == -EBADF);
  int t = dup(p);
  row("dup path only", t >= 0 && pathonly(t) && unreadable(t) && listing(t) == -EBADF);
  row("close", close(p) == 0 && close(q) == 0 && close(t) == 0);
}

static void removed_full(void) {
  struct stat sd;
  static int fill[8192];
  int n = 0, fd;
  int base = open("/dev/null", O_RDONLY);
  close(base);
  row("fixture", make("hh", "inside\n"));
  int d = open("hh", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  row("remove", unlink("hh/inside") == 0 && rmdir("hh") == 0);
  while (n < 8192 && (fd = dup(d)) >= 0) fill[n++] = fd;
  row("filled", n > 0 && n < 8192 && errno == EMFILE);
  int p = reopen(d, O_PATH);
  row("refused", p == -1 && errno == EMFILE);
  errno = 0;
  row("freed", close(fill[--n]) == 0);
  p = reopen(d, O_PATH);
  row("room", p >= 0 && gone(p, &sd));
  while (n) close(fill[--n]);
  row("close source", close(d) == 0);
  row("after", gone(p, &sd) && unfound(p, "inside"));
  row("close", close(p) == 0);
  int again = open("/dev/null", O_RDONLY);
  row("fd reuse", again == base);
  close(again);
}

static const char *got(int ok, int r) {
  return ok ? "ok" : r < 0 ? ename(errno) : "other";
}

static void calls(const char *label, int fd, const struct stat *want) {
  struct stat st;
  char name[32], c;
  int r;
  snprintf(name, sizeof name, "/proc/self/fd/%d", fd);
  errno = 0;
  r = fstat(fd, &st);
  printf("%s fstat %s\n", label, got(r == 0 && st.st_ino == want->st_ino, r));
  errno = 0;
  r = fstatat(fd, "", &st, AT_EMPTY_PATH);
  printf("%s empty %s\n", label, got(r == 0 && st.st_ino == want->st_ino, r));
  errno = 0;
  r = stat(name, &st);
  printf("%s alias %s\n", label, got(r == 0 && st.st_ino == want->st_ino, r));
  errno = 0;
  r = fstatat(fd, "null", &st, 0);
  printf("%s fstatat %s\n", label, got(r == 0 && S_ISCHR(st.st_mode), r));
  errno = 0;
  r = openat(fd, "null", O_RDONLY);
  printf("%s openat %s\n", label, got(r >= 0 && read(r, &c, 1) == 0, r));
  if (r >= 0) close(r);
  errno = 0;
  r = faccessat(fd, "null", R_OK, 0);
  printf("%s faccessat %s\n", label, got(r == 0, r));
  r = fcntl(fd, F_GETFL);
  printf("%s getfl %s\n", label, r < 0 ? ename(errno) : r & O_PATH ? "path" : "data");
  errno = 0;
  r = read(fd, &c, 1);
  printf("%s read %s\n", label, got(0, r));
  errno = 0;
  r = fchmod(fd, 0755);
  printf("%s fchmod %s\n", label, got(0, r));
}

static void unrelated(const struct stat *want) {
  struct stat st;
  int fresh = open("/dev", O_RDONLY | O_DIRECTORY);
  int path = reopen(fresh, O_PATH);
  row("unrelated", stat("/dev/null", &st) == 0 && S_ISCHR(st.st_mode) && fresh >= 0 &&
                       fstat(fresh, &st) == 0 && st.st_ino == want->st_ino && path >= 0 &&
                       fstat(path, &st) == 0 && st.st_ino == want->st_ino);
  close(path);
  close(fresh);
}

static void synthetic(void) {
  struct stat sd;
  int base = open("/dev/null", O_RDONLY);
  close(base);
  int d = open("/dev", O_RDONLY | O_DIRECTORY);
  row("source", d >= 0 && fstat(d, &sd) == 0);
  int p = reopen(d, O_PATH);
  int t = dup(p);
  row("reopen", p >= 0 && t >= 0);
  calls("valid", t, &sd);
  row("close dup", close(t) == 0);
  row("close source", close(d) == 0);
  t = dup(p);
  row("cycle", t == d);
  calls("cycle", t, &sd);
  unrelated(&sd);
  row("close cycle", close(t) == 0);
  row("dup2", dup2(p, d) == d);
  calls("dup2", d, &sd);
  unrelated(&sd);
  row("close", close(d) == 0 && close(p) == 0);
  row("released", closed(d) && closed(p));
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
  else if (!strcmp(argv[1], "synthetic")) synthetic();
  else if (!strcmp(argv[1], "removed")) removed();
  else if (!strcmp(argv[1], "removed-rights")) removed_rights();
  else if (!strcmp(argv[1], "removed-full")) removed_full();
  else return 2;
  return failures ? 1 : 0;
}
