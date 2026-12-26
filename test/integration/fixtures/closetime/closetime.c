#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static const char *how, *name;
static FILE *out;

static int is(const char *word) { return !strcmp(how, word); }

static long long ns(struct timespec t) { return t.tv_sec * 1000000000LL + t.tv_nsec; }

static void spin(void) {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  for (long long end = ns(t) + 30000000; ns(t) < end;) clock_gettime(CLOCK_REALTIME, &t);
}

static void check(int ok, const char *what) {
  if (ok) return;
  fprintf(stderr, "%s: %s\n", what, strerror(errno));
  exit(1);
}

static void say(const struct stat *st) {
  fprintf(out, "%lld:%lld\n", ns(st->st_mtim), ns(st->st_ctim));
}

static void by_fd(int fd) {
  struct stat st;
  check(!fstat(fd, &st), "fstat");
  say(&st);
}

static void by_name(void) {
  struct stat st;
  check(!stat(name, &st), "stat");
  say(&st);
}

static void put(int fd, size_t size) {
  char *bytes = calloc(1, size);
  check(bytes && write(fd, bytes, size) == (ssize_t)size, "write");
  free(bytes);
}

static void inherited(void) {
  out = stderr;
  by_fd(1);
  if (is("look")) return;
  spin();
  put(1, 4);
  by_fd(1);
  spin();
}

static void *run(void *unused) {
  if (is("inherited") || is("look")) return inherited(), unused;
  int flags = is("append") ? O_WRONLY | O_APPEND
      : is("update") || is("idle") || is("mmap") ? O_RDWR
      : O_WRONLY | O_CREAT | O_TRUNC;
  int fd = open(name, flags, 0644), second = -1;
  check(fd >= 0, "open");
  if (is("dup")) check((second = dup(fd)) >= 0, "dup");
  by_fd(fd);
  spin();
  if (is("resize")) check(!ftruncate(fd, 9), "ftruncate");
  else if (!is("idle") && !is("empty")) put(fd, is("large") ? 300000 : 4);
  char *mapped = MAP_FAILED;
  if (is("mmap")) {
    mapped = mmap(0, 4, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
    check(mapped != MAP_FAILED, "mmap");
    mapped[0] = 'm';
    check(!msync(mapped, 4, MS_SYNC), "msync");
  }
  const struct timespec past[2] = {{1577934245, 250000000}, {1577934245, 125000000}};
  if (is("futimens")) check(!futimens(fd, past), "futimens");
  if (is("name")) by_name();
  else by_fd(fd);
  spin();
  if (is("fsync")) {
    check(!fsync(fd), "fsync");
    spin();
  }
  if (mapped != MAP_FAILED) check(!munmap(mapped, 4), "munmap");
  if (is("exit")) return unused;
  check(!close(fd), "close");
  by_name();
  if (second >= 0) {
    spin();
    check(!close(second), "close");
    by_name();
  }
  return unused;
}

int main(int argc, char **argv) {
  if (argc < 3) return 2;
  how = argv[1];
  name = argv[2];
  out = stdout;
  if (argc == 3) return run(0), 0;
  pthread_t thread;
  check(!pthread_create(&thread, 0, run, 0), "pthread_create");
  check(!pthread_join(thread, 0), "pthread_join");
  return 0;
}
