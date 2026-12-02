#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

int __syscall_fchmod(int fd, int mode);

static int failures;

static void row(const char *name, int ok) {
  printf("%s %s\n", name, ok ? "ok" : "failed");
  if (!ok) failures++;
}

static int refused(long r) {
  int ok = r == -1 && errno == EBADF;
  errno = 0;
  return ok;
}

static void calls(void) {
  struct stat st;
  char byte;
  int n = 0;
  int created = open("sample", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (created < 0 || write(created, "sample\n", 7) != 7 || close(created)) {
    row("setup", 0);
    return;
  }
  int fd = open("sample", O_PATH);
  int dir = open(".", O_PATH | O_DIRECTORY);
  if (fd < 0 || dir < 0) {
    row("open", 0);
    return;
  }
  int reader = open("sample", O_RDONLY);
  int writer = open("sample", O_WRONLY);
  row("ordinary", reader >= 0 && writer >= 0 && read(reader, &byte, 1) == 1 && byte == 's' &&
      write(writer, "s", 1) == 1);
  const struct timespec stamps[2] = {{1500000000, 0}, {1500000001, 0}};
  row("writer futimens", !futimens(writer, stamps) && !fstat(writer, &st) && st.st_mtime == 1500000001);
  row("ordinary close", !close(writer) && !close(reader));
  row("read", refused(read(fd, &byte, 1)));
  row("write", refused(write(fd, "x", 1)));
  row("pread", refused(pread(fd, &byte, 1, 0)));
  row("pwrite", refused(pwrite(fd, "x", 1, 0)));
  row("lseek", refused(lseek(fd, 0, SEEK_CUR)));
  row("ftruncate", refused(ftruncate(fd, 0)));
  int r = __syscall_fchmod(fd, 0644);
  row("fchmod", r == -EBADF);
  row("fchown", refused(fchown(fd, -1, -1)));
  row("fsync", refused(fsync(fd)));
  row("mmap", mmap(0, 4096, PROT_READ, MAP_PRIVATE, fd, 0) == MAP_FAILED && errno == EBADF);
  errno = 0;
  row("ioctl", refused(ioctl(fd, FIONREAD, &n)));
  row("setfl", refused(fcntl(fd, F_SETFL, 0)));
  row("fstat", !fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_size == 7);
  row("getfl", fcntl(fd, F_GETFL) == O_PATH);
  row("setfd", fcntl(fd, F_SETFD, FD_CLOEXEC) == 0);
  row("getfd", fcntl(fd, F_GETFD) == FD_CLOEXEC);
  int copy = dup(fd);
  row("dup", copy >= 0 && !fstat(copy, &st) && fcntl(copy, F_GETFL) == O_PATH && !close(copy));
  int moved = dup2(fd, 40);
  row("dup2", moved == 40 && !fstat(moved, &st) && refused(read(moved, &byte, 1)) && !close(moved));
  int elsewhere = chdir("/") == 0;
  row("dirfd", elsewhere && !fstatat(dir, "sample", &st, 0) && S_ISREG(st.st_mode));
  row("fchdir", elsewhere && !fchdir(dir) && !stat("sample", &st) && st.st_size == 7);
  row("close", !close(dir) && !close(fd));
}

static void guarded(const char *path, mode_t mode) {
  struct stat st;
  char byte;
  char name[96];
  int fd = open(path, O_PATH);
  snprintf(name, sizeof name, "%s metadata", path);
  row(name, !stat(path, &st) && st.st_uid == 0 && (st.st_mode & 0777) == mode);
  snprintf(name, sizeof name, "%s open", path);
  row(name, fd >= 0);
  if (fd < 0) return;
  snprintf(name, sizeof name, "%s read", path);
  row(name, refused(read(fd, &byte, 0)));
  snprintf(name, sizeof name, "%s write", path);
  row(name, refused(write(fd, "", 0)));
  snprintf(name, sizeof name, "%s close", path);
  row(name, !close(fd));
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  if (!strcmp(argv[1], "calls")) calls();
  else if (!strcmp(argv[1], "guarded")) {
    guarded("/srv/open", 0644);
    guarded("/srv/private", 0600);
  }
  else
    return 2;
  return failures ? 1 : 0;
}
