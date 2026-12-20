#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define HIGH 40
#define OUT 90

__attribute__((format(printf, 1, 2))) static void say(const char *fmt, ...) {
  char line[256];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(line, sizeof line, fmt, ap);
  va_end(ap);
  if (n > 0 && write(OUT, line, n < (int)sizeof line ? (size_t)n : sizeof line - 1) < 0) _exit(7);
}

static const char *const STDNAMES[] = {"/dev/stdin", "/dev/stdout", "/dev/stderr"};

static const struct {
  const char *name;
  int flags;
} OPENS[] = {
    {"path", O_PATH},
    {"path-nofollow", O_PATH | O_NOFOLLOW},
    {"path-directory", O_PATH | O_DIRECTORY},
    {"path-cloexec", O_PATH | O_CLOEXEC},
    {"read", O_RDONLY},
    {"write", O_WRONLY},
    {"read-nofollow", O_RDONLY | O_NOFOLLOW},
};

static const char *errname(int e) {
  static char other[16];
  switch (e) {
    case ENOENT: return "ENOENT";
    case EBADF: return "EBADF";
    case ELOOP: return "ELOOP";
    case ENOTDIR: return "ENOTDIR";
    case EISDIR: return "EISDIR";
    case EACCES: return "EACCES";
    case EPERM: return "EPERM";
    case ENXIO: return "ENXIO";
    case EROFS: return "EROFS";
    case EINVAL: return "EINVAL";
    case EMFILE: return "EMFILE";
    case EFAULT: return "EFAULT";
    case EAGAIN: return "EAGAIN";
  }
  snprintf(other, sizeof other, "E%d", e);
  return other;
}

static const char *kind(mode_t m) {
  if (S_ISFIFO(m)) return "fifo";
  if (S_ISCHR(m)) return "chr";
  if (S_ISREG(m)) return "reg";
  if (S_ISLNK(m)) return "lnk";
  if (S_ISDIR(m)) return "dir";
  if (S_ISSOCK(m)) return "sock";
  return "other";
}

static const char *access_of(int fd) {
  int fl = fcntl(fd, F_GETFL);
  if (fl < 0) return errname(errno);
  if (fl & O_PATH) return (fl & 3) ? "path+access" : "path";
  switch (fl & 3) {
    case O_RDONLY: return "r";
    case O_WRONLY: return "w";
    case O_RDWR: return "rw";
  }
  return "?";
}

static const char *inert(int fd) {
  char byte;
  int fl = fcntl(fd, F_GETFL);
  if (fl < 0 || !(fl & O_PATH)) return "data";
  int r = read(fd, &byte, 1) == -1 && errno == EBADF;
  int w = write(fd, "x", 1) == -1 && errno == EBADF;
  return r && w ? "inert" : "live";
}

static const char *same(const struct stat *st, const struct stat *want) {
  if (!want) return "-";
  return st->st_dev == want->st_dev && st->st_ino == want->st_ino ? "same" : "other";
}

static void describe(const char *label, int fd, const struct stat *want) {
  struct stat st;
  if (fd < 0) {
    say("%s: %s\n", label, errname(errno));
    return;
  }
  if (fstat(fd, &st) != 0) {
    say("%s: opened fstat %s\n", label, errname(errno));
    close(fd);
    return;
  }
  int cloexec = fcntl(fd, F_GETFD);
  say("%s: %s %s %s %s %s\n", label, kind(st.st_mode), same(&st, want), access_of(fd),
          inert(fd), cloexec < 0 ? errname(errno) : cloexec & FD_CLOEXEC ? "cloexec" : "keep");
  if (close(fd) != 0) say("%s: close %s\n", label, errname(errno));
}

static char self[24];

static int spell(char *name, size_t size, const char *spelling, int slot) {
  if (!strcmp(spelling, "proc")) return snprintf(name, size, "/proc/self/fd/%d", slot);
  if (!strcmp(spelling, "pid")) return snprintf(name, size, "/proc/%s/fd/%d", self, slot);
  if (!strcmp(spelling, "dev")) return snprintf(name, size, "/dev/fd/%d", slot);
  if (slot > 2) return -1;
  return snprintf(name, size, "%s", STDNAMES[slot]);
}

static const char *const SPELLINGS[] = {"proc", "pid", "dev", "std"};

static int keep = -1;

static int opening(int flags) {
  return flags & O_PATH ? flags : flags | O_NONBLOCK;
}

static void slotname(char *out, size_t size, int slot) {
  if (slot >= HIGH) snprintf(out, size, "high");
  else snprintf(out, size, "%d", slot);
}

static void opens(const char *what, int slot, const struct stat *want) {
  char name[64], label[160], at[8];
  slotname(at, sizeof at, slot);
  for (size_t s = 0; s < sizeof SPELLINGS / sizeof *SPELLINGS; s++) {
    if (spell(name, sizeof name, SPELLINGS[s], slot) < 0) continue;
    for (size_t o = 0; o < sizeof OPENS / sizeof *OPENS; o++) {
      snprintf(label, sizeof label, "%s %s %s %s", what, at, SPELLINGS[s], OPENS[o].name);
      describe(label, open(name, opening(OPENS[o].flags)), want);
    }
  }
}

static void own(const char *what, int slot, const struct stat *want) {
  char label[96], at[8];
  struct stat st;
  slotname(at, sizeof at, slot);
  snprintf(label, sizeof label, "%s %s fd fstat", what, at);
  if (fstat(slot, &st) != 0) say("%s: %s\n", label, errname(errno));
  else say("%s: %s %s %s\n", label, kind(st.st_mode), same(&st, want), access_of(slot));
}

static int place(int from, int slot) {
  if (from == slot) return slot;
  int at = dup2(from, slot);
  if (at != slot) say("place %d: %s\n", slot, errname(errno));
  return at;
}

static void held(const char *what, int src, int slot) {
  struct stat want;
  if (fstat(src, &want) != 0) {
    say("%s setup: %s\n", what, errname(errno));
    return;
  }
  int high = HIGH + slot;
  if (place(src, slot) != slot || place(src, high) != high) return;
  own(what, slot, &want);
  own(what, high, &want);
  opens(what, slot, &want);
  opens(what, high, &want);
  close(high);
  dup2(keep, slot);
}

static int object(const char *what, int *pair) {
  if (!strcmp(what, "pipe-read") || !strcmp(what, "pipe-write")) {
    if (pipe(pair) != 0) return -1;
    return what[5] == 'r' ? pair[0] : pair[1];
  }
  pair[0] = pair[1] = -1;
  if (!strcmp(what, "null")) return open("/dev/null", O_WRONLY);
  if (!strcmp(what, "file")) return open("plain", O_RDWR | O_CREAT, 0600);
  if (!strcmp(what, "dir")) return open("folder", O_RDONLY | O_DIRECTORY);
  if (!strcmp(what, "devdir")) return open("/dev", O_RDONLY | O_DIRECTORY);
  return -1;
}

static const char *const OBJECTS[] = {"pipe-read", "pipe-write", "null", "file", "dir", "devdir"};

static void stdlink(int slot) {
  struct stat st;
  int fd = open(STDNAMES[slot], O_PATH | O_NOFOLLOW);
  if (fd < 0 || fstat(fd, &st) != 0) say("std link %d: %s\n", slot, errname(errno));
  else say("std link %d: %s %lld\n", slot, kind(st.st_mode), (long long)st.st_size);
  if (fd >= 0) close(fd);
}

static void matrix(void) {
  if (mkdir("folder", 0700) != 0) say("folder: %s\n", errname(errno));
  for (int slot = 0; slot < 3; slot++) {
    stdlink(slot);
    for (size_t i = 0; i < sizeof OBJECTS / sizeof *OBJECTS; i++) {
      int pair[2];
      int src = object(OBJECTS[i], pair);
      if (src < 0) {
        say("%s setup: %s\n", OBJECTS[i], errname(errno));
        continue;
      }
      char what[32];
      snprintf(what, sizeof what, "%s@%d", OBJECTS[i], slot);
      held(what, src, slot);
      close(src);
      if (pair[0] >= 0) close(pair[0]);
      if (pair[1] >= 0) close(pair[1]);
    }
  }
}

static void lifetime_at(int slot) {
  char name[48], label[96], at[8];
  struct stat want, st;
  int p[2];
  char byte;
  slotname(at, sizeof at, slot);
  if (pipe(p) != 0 || fstat(p[1], &want) != 0) {
    say("lifetime %s setup: %s\n", at, errname(errno));
    return;
  }
  if (place(p[1], slot) != slot || fcntl(p[0], F_SETFL, O_NONBLOCK) != 0) return;
  close(p[1]);
  snprintf(name, sizeof name, "/proc/self/fd/%d", slot);
  int q = open(name, O_PATH);
  snprintf(label, sizeof label, "lifetime %s reopen", at);
  if (q < 0) {
    say("%s: %s\n", label, errname(errno));
    dup2(keep, slot);
    close(p[0]);
    return;
  }
  int d = dup(q);
  say("%s: %s %s %s\n", label, access_of(q), access_of(d), inert(d));
  say("lifetime %s close source: %s\n", at, close(slot) == 0 ? "ok" : errname(errno));
  ssize_t n = read(p[0], &byte, 1);
  say("lifetime %s reader: %s\n", at, n == 0 ? "eof" : n < 0 ? errname(errno) : "data");
  snprintf(label, sizeof label, "lifetime %s after", at);
  if (fstat(q, &st) != 0) say("%s: %s\n", label, errname(errno));
  else say("%s: %s %s %s\n", label, kind(st.st_mode), same(&st, &want), access_of(q));
  close(p[0]);
  snprintf(label, sizeof label, "lifetime %s closed pipe", at);
  if (fstat(d, &st) != 0) say("%s: %s\n", label, errname(errno));
  else say("%s: %s %s\n", label, kind(st.st_mode), same(&st, &want));
  int back = dup2(q, slot);
  snprintf(label, sizeof label, "lifetime %s cycle", at);
  if (back != slot) say("%s: %s\n", label, errname(errno));
  else {
    describe(label, open(name, O_PATH), &want);
    snprintf(label, sizeof label, "lifetime %s cycle fstat", at);
    if (fstat(slot, &st) != 0) say("%s: %s\n", label, errname(errno));
    else say("%s: %s %s\n", label, kind(st.st_mode), same(&st, &want));
  }
  dup2(keep, slot);
  close(q);
  close(d);
}

static void lifetime(void) {
  for (int slot = 0; slot < 3; slot++) lifetime_at(slot);
  lifetime_at(HIGH);
}

static void closed_at(int slot) {
  char name[64], label[96], at[8];
  slotname(at, sizeof at, slot);
  close(slot);
  for (size_t s = 0; s < 3; s++) {
    spell(name, sizeof name, SPELLINGS[s], slot);
    for (size_t o = 0; o < sizeof OPENS / sizeof *OPENS; o++) {
      snprintf(label, sizeof label, "closed %s %s %s", at, SPELLINGS[s], OPENS[o].name);
      describe(label, open(name, opening(OPENS[o].flags)), NULL);
    }
  }
}

static void closed(void) {
  for (int slot = 0; slot < 3; slot++) closed_at(slot);
  closed_at(HIGH);
}

static void identity(const char *label, int fd, const struct stat *want) {
  struct stat st;
  if (fstat(fd, &st) != 0) say("%s: %s\n", label, errname(errno));
  else say("%s: %s %s\n", label, kind(st.st_mode), same(&st, want));
}

static void reuse_with(int slot, const char *what, int src) {
  char name[48], label[96], at[8];
  struct stat want;
  slotname(at, sizeof at, slot);
  snprintf(label, sizeof label, "reused %s %s", at, what);
  if (src < 0 || fstat(src, &want) != 0 || place(src, slot) != slot) {
    say("%s setup: %s\n", label, errname(errno));
    return;
  }
  close(src);
  snprintf(name, sizeof name, "/proc/self/fd/%d", slot);
  describe(label, open(name, O_PATH), &want);
}

static void reused_at(int slot) {
  int a[2], b[2];
  char name[48], label[96], at[8];
  struct stat old, now;
  slotname(at, sizeof at, slot);
  snprintf(name, sizeof name, "/proc/self/fd/%d", slot);
  if (pipe(a) != 0 || pipe(b) != 0 || fstat(a[0], &old) != 0 || fstat(b[0], &now) != 0 ||
      place(a[0], slot) != slot) {
    say("reused %s setup: %s\n", at, errname(errno));
    return;
  }
  close(a[0]);
  int first = open(name, O_PATH);
  snprintf(label, sizeof label, "reused %s first", at);
  if (first < 0) say("%s: %s\n", label, errname(errno));
  else identity(label, first, &old);
  close(slot);
  snprintf(label, sizeof label, "reused %s closed", at);
  describe(label, open(name, O_PATH), NULL);
  if (place(b[0], slot) != slot) return;
  close(b[0]);
  snprintf(label, sizeof label, "reused %s distinct", at);
  identity(label, slot, &old);
  snprintf(label, sizeof label, "reused %s pipe", at);
  describe(label, open(name, O_PATH), &now);
  if (first >= 0) {
    snprintf(label, sizeof label, "reused %s first kept", at);
    identity(label, first, &old);
    close(first);
  }
  close(a[1]);
  close(b[1]);
  reuse_with(slot, "file", open("plain", O_RDWR | O_CREAT, 0600));
  reuse_with(slot, "null", open("/dev/null", O_WRONLY));
  dup2(keep, slot);
}

static void reused(void) {
  for (int slot = 0; slot < 3; slot++) reused_at(slot);
  reused_at(HIGH);
}

static int parent(void) {
  char line[512];
  int fd = open("/proc/self/stat", O_RDONLY);
  if (fd < 0) return -1;
  ssize_t n = read(fd, line, sizeof line - 1);
  close(fd);
  if (n <= 0) return -1;
  line[n] = 0;
  char *end = strrchr(line, ')');
  int ppid = -1;
  return end && sscanf(end + 1, " %*c %d", &ppid) == 1 ? ppid : -1;
}

static void stdio(const char *who) {
  int ppid = parent();
  for (int slot = 0; slot < 3 && ppid > 0; slot++) {
    char name[64], label[96];
    snprintf(name, sizeof name, "/proc/%d/fd/%d", ppid, slot);
    snprintf(label, sizeof label, "%s@%d parent path", who, slot);
    describe(label, open(name, O_PATH), NULL);
  }
  for (int slot = 0; slot < 3; slot++) {
    struct stat want;
    char what[48];
    snprintf(what, sizeof what, "%s@%d", who, slot);
    if (fstat(slot, &want) != 0) {
      say("%s fd fstat: %s\n", what, errname(errno));
      opens(what, slot, NULL);
      continue;
    }
    int high = fcntl(slot, F_DUPFD, HIGH + slot);
    own(what, slot, &want);
    own(what, high, &want);
    opens(what, slot, &want);
    opens(what, high, &want);
    close(high);
  }
}

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  int out = fcntl(2, F_DUPFD_CLOEXEC, OUT);
  if (out != OUT) return 4;
  ssize_t n = readlink("/proc/self", self, sizeof self - 1);
  if (n <= 0) return 6;
  self[n] = 0;
  if (!strcmp(argv[1], "stdio")) {
    stdio(argv[2]);
    return 0;
  }
  char *home = mkdtemp(argv[2]);
  if (!home || chdir(home)) return 3;
  keep = open("/dev/null", O_RDONLY);
  if (keep < 0) return 5;
  if (!strcmp(argv[1], "matrix")) matrix();
  else if (!strcmp(argv[1], "lifetime")) lifetime();
  else if (!strcmp(argv[1], "closed")) closed();
  else if (!strcmp(argv[1], "reused")) reused();
  else return 2;
  return 0;
}
