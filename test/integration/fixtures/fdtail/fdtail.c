#include <dirent.h>
#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

__attribute__((import_module("env"), import_name("__syscall_newfstatat")))
extern int raw_statat(int fd, const char *path, struct stat *st, int flags);
__attribute__((import_module("env"), import_name("__syscall_utimensat")))
extern int raw_utimensat(int fd, const char *path, const struct timespec *ts, int flags);

int __syscall_fchmod(int fd, int mode);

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
    payload("relative child", openat(fd, "original", O_RDONLY));
    char cwd[96];
    if (!getcwd(cwd, sizeof(cwd)) || fchdir(fd) || !getcwd(path, sizeof(path))) return 8;
    printf("held cwd %s\n", path);
    if (chdir(cwd)) return 9;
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

static void fdname(char *out, int fd) {
  snprintf(out, 96, "/proc/self/fd/%d", fd);
}

static int rows(const char *row) {
  char path[96], target[128];
  struct stat st, before;
  if (!strcmp(row, "removed-parent")) {
    if (mkdir("p", 0755) || mkdir("p/d", 0755)) return 1;
    int fd = open("p/d", O_RDONLY | O_DIRECTORY);
    if (fd < 0 || rmdir("p/d") || rmdir("p") || mkdir("p", 0755)) return 2;
    if (fchdir(fd) || close(fd) || chdir("..")) return 3;
    if (getcwd(target, sizeof(target)) || errno != ENOENT) return 4;
    if (chdir("..")) return 5;
    return !getcwd(target, sizeof(target)) || strcmp(target, "/tmp");
  }
  if (mkdir("d", 0755)) return 1;
  int d = open("d", O_DIRECTORY | O_RDONLY);
  if (d < 0) return 2;
  if (!strcmp(row, "removed")) {
    if (fstat(d, &before) || rmdir("d") || mkdir("d", 0755)) return 3;
    snprintf(path, sizeof(path), "/dev/fd/%d", d);
    if (stat(path, &st) || st.st_ino != before.st_ino || st.st_nlink != 0) return 4;
    if (openat(d, "new", O_CREAT | O_WRONLY, 0644) != -1 || errno != ENOENT) return 5;
    if (fchdir(d)) return 6;
    if (getcwd(target, sizeof(target)) || errno != ENOENT) return 7;
    if (close(d) || chdir("..")) return 8;
    return !getcwd(target, sizeof(target)) || strcmp(target, "/tmp");
  }
  int a = open("d/a", O_CREAT | O_RDWR, 0644);
  if (a < 0 || write(a, "old", 3) != 3 || fsync(a) || fstat(a, &before)) return 8;
  if (!strcmp(row, "retry")) {
    if (rename("d", "e") || mkdir("d", 0755)) return 36;
    int other = open("d/missing", O_CREAT | O_EXCL | O_WRONLY, 0600);
    if (other < 0 || close(other)) return 37;
    puts("checking");
    fflush(stdout);
    if (fstatat(d, "missing", &st, AT_SYMLINK_NOFOLLOW) != -1 || errno != ENOENT) return 38;
    int same = openat(d, "a", O_RDONLY);
    if (same < 0 || fstat(same, &st) || st.st_ino != before.st_ino) return 39;
    puts("checked");
    fflush(stdout);
    return close(same) || close(a) || close(d);
  }
  if (!strcmp(row, "cache")) {
    if (stat("d/a", &st) || renameat(d, "a", d, "b")) return 9;
    if (!stat("d/a", &st) || errno != ENOENT) return 10;
    int n = openat(d, "a", O_CREAT | O_EXCL | O_WRONLY, 0600);
    if (n < 0 || stat("d/b", &st) || st.st_ino != before.st_ino) return 11;
    return close(n) || close(a) || close(d);
  }
  if (symlink("original", "d/l") || mkdir("d/sub", 0755)) return 12;
  if (!strcmp(row, "lock")) {
    snprintf(path, sizeof(path), "/dev/fd/%d/a", d);
    int held = open(path, O_RDWR);
    if (held < 0 || rename("d", "e") || mkdir("d", 0755)) return 28;
    int replacement = open("d/a", O_CREAT | O_RDWR, 0644);
    if (replacement < 0 || fstat(replacement, &st) || st.st_ino == before.st_ino || close(replacement)) return 29;
    struct flock lock = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
    if (fcntl(held, F_SETLK, &lock)) return 30;
    puts("locked");
    fflush(stdout);
    double end = emscripten_get_now() + 30000;
    while (access("go", F_OK)) {
      if (emscripten_get_now() > end) return 31;
      usleep(10000);
    }
    return close(held) || close(a) || close(d);
  }
  if (!strcmp(row, "view")) {
    snprintf(path, sizeof(path), "/dev/fd/%d/a", d);
    int held = open(path, O_RDONLY);
    if (held < 0 || rename("d", "e") || mkdir("d", 0755)) return 13;
    if (truncate("e/a", 2)) return 26;
    if (stat(path, &st)) return 27;
    if (st.st_size != 2) return 14;
    fdname(path, held);
    int copy = open(path, O_RDONLY);
    if (copy < 0 || read(copy, target, 2) != 2 || memcmp(target, "ol", 2)) return 15;
    return close(copy) || close(held) || close(a) || close(d);
  }
  if (rename("d", "e") || mkdir("d", 0755) || mkdir("d/sub", 0755)) return 16;
  if (!strcmp(row, "names")) {
    snprintf(path, sizeof(path), "/dev/fd/%d/sub", d);
    int sub = open(path, O_RDONLY | O_DIRECTORY);
    if (sub < 0) return 17;
    fdname(path, sub);
    ssize_t n = readlink(path, target, sizeof(target));
    if (n != 10 || memcmp(target, "/tmp/e/sub", 10)) return 18;
    if (fchdir(sub) || !getcwd(target, sizeof(target)) || strcmp(target, "/tmp/e/sub")) return 19;
    if (rename("/tmp/e", "/tmp/later")) return 32;
    n = readlink(path, target, sizeof(target));
    if (n != 14 || memcmp(target, "/tmp/later/sub", 14)) return 33;
    return close(sub) || close(a) || close(d);
  }
  if (fstatat(d, "a", &st, 0) || st.st_ino != before.st_ino || faccessat(d, "a", R_OK, 0)) return 20;
  if (readlinkat(d, "l", target, sizeof(target)) != 8 || memcmp(target, "original", 8)) return 21;
  struct timespec times[2] = {{123, 0}, {234, 0}};
  if (utimensat(d, "a", times, 0) || stat("e/a", &st) || st.st_mtime != 234) return 22;
  int n = openat(d, "created", O_CREAT | O_EXCL | O_WRONLY, 0600);
  if (n < 0 || close(n) || mkdirat(d, "newdir", 0755) || unlinkat(d, "l", 0)) return 23;
  if (stat("e/created", &st) || stat("e/newdir", &st) || !lstat("e/l", &st) || errno != ENOENT) return 24;
  if (fchdir(d) || !getcwd(target, sizeof(target)) || strcmp(target, "/tmp/e")) return 25;
  return close(a) || close(d);
}

static int held_meta(const char *op) {
  struct stat orig, check;
  if (mkdir("d", 0755) || mkdir("replacement", 0755)) return 49;
  int f = open("d/item", O_CREAT | O_WRONLY, 0644);
  if (f < 0 || close(f)) return 50;
  int d = open("d", O_RDONLY | O_DIRECTORY);
  if (d < 0 || fstat(d, &orig) || rename("d", "held") || symlink("replacement", "d")) return 51;
  f = open("replacement/sentinel", O_CREAT | O_WRONLY, 0600);
  if (f < 0 || close(f)) return 52;
  if (!strcmp(op, "list")) {
    DIR *dir = fdopendir(d);
    if (!dir) return 53;
    int found = 0;
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(dir))) {
      if (!strcmp(entry->d_name, "item")) found++;
      if (!strcmp(entry->d_name, "sentinel")) return 54;
    }
    if (errno || found != 1) return 55;
    return closedir(dir);
  }
  f = open("replacement/item", O_CREAT | O_WRONLY, 0644);
  if (f < 0 || close(f)) return 56;
  if (!strcmp(op, "chmod")) {
    if (fchmodat(d, "item", 0601, 0)) return 57;
    if (stat("replacement/item", &check) || (check.st_mode & 0777) != 0644) return 58;
    if (stat("held/item", &check) || (check.st_mode & 0777) != 0601) return 59;
  } else if (!strcmp(op, "chown")) {
    if (fchownat(d, "item", 77, 88, 0)) return 60;
    if (stat("replacement/item", &check) || check.st_uid == 77 || check.st_gid == 88) return 61;
    if (stat("held/item", &check) || check.st_uid != 77 || check.st_gid != 88) return 62;
  } else {
    if (unlink("held/item") || rmdir("held")) return 63;
    if (!strcmp(op, "empty")) {
      if (raw_statat(d, "", &check, AT_EMPTY_PATH) || check.st_ino != orig.st_ino || check.st_nlink) return 64;
    } else {
      struct timespec ts[2] = {{0,UTIME_OMIT},{111,0}};
      if (fstat(d, &orig)) return 65;
      if (raw_utimensat(d, NULL, ts, 0)) return 67;
      if (fstat(d, &check) || check.st_mtime != 111) return 68;
      if (check.st_atime != orig.st_atime) return 69;
      if (stat("replacement", &check) || check.st_mtime == 111) return 66;
    }
  }
  return close(d);
}

static int wait_file(const char *path) {
  double end = emscripten_get_now() + 30000;
  while (access(path, F_OK)) if (emscripten_get_now() > end) return -1;
  return 0;
}

static int unused_dirs(void) {
  int fd[32];
  struct stat before, after;
  if (mkdir("original", 0700) || stat("original", &before)) return 1;
  puts("open");
  fflush(stdout);
  for (int i = 0; i < 32; i++) {
    fd[i] = open("original", O_DIRECTORY | O_RDONLY);
    if (fd[i] < 0) return 2;
  }
  for (int i = 1; i < 32; i++) if (close(fd[i])) return 3;
  puts("replace");
  fflush(stdout);
  if (rmdir("original") || mkdir("original", 0700)) return 4;
  puts("use");
  fflush(stdout);
  if (fstat(fd[0], &after) || after.st_ino != before.st_ino || after.st_nlink != 0) return 5;
  puts("child");
  fflush(stdout);
  if (openat(fd[0], "child", O_CREAT | O_WRONLY, 0600) != -1 || errno != ENOENT) return 6;
  if (close(fd[0])) return 7;
  puts("done");
  fflush(stdout);
  return 0;
}

static int ticket_pressure(int promote) {
  int pipes[2048], pair[2], count = 0;
  struct stat original, after;
  if (mkdir("original", 0700) || stat("original", &original)) return 1;
  while (count + 2 <= (int)(sizeof(pipes) / sizeof(pipes[0]))) {
    if (pipe(pair)) break;
    pipes[count++] = pair[0];
    pipes[count++] = pair[1];
  }
  if (count < 4 || count == (int)(sizeof(pipes) / sizeof(pipes[0])) || errno != EMFILE) return 2;
  int filler = open("original", O_DIRECTORY | O_RDONLY);
  if (filler < 0 ? errno != EMFILE : fchmod(filler, 0700) != 0) return 3;
  if (!promote) {
    if (open("original", O_DIRECTORY | O_RDONLY) >= 0) {
      puts("directory open succeeded with no kernel fd available");
      return 4;
    }
    if (errno != EMFILE) return 5;
    puts("directory open: EMFILE");
  }
  if (close(pipes[--count])) return 6;
  int dir = open("original", O_DIRECTORY | O_RDONLY);
  if (dir < 0) return 7;
  if (promote) {
    if (close(pipes[--count])) return 8;
    if (pipe(pair) == 0) {
      puts("pipe consumed directory capacity");
      return 9;
    }
    if (errno != EMFILE) return 10;
    puts("pipe: EMFILE");
    if (rename("original", "moved") || mkdir("original", 0700)) return 11;
  }
  if (fchmod(dir, 0710) || fstat(dir, &after) || after.st_ino != original.st_ino ||
      (after.st_mode & 0777) != 0710 || close(dir)) return 12;
  if (promote) {
    if (stat("original", &after) || after.st_ino == original.st_ino || (after.st_mode & 0777) != 0700) return 13;
    if (pipe(pair) || close(pair[0]) || close(pair[1])) return 14;
  }
  if (filler >= 0 && close(filler)) return 15;
  while (count > 0) if (close(pipes[--count])) return 16;
  puts("promoted original");
  return 0;
}

static int ticket_fallback(void) {
  int fd[65];
  struct stat before, after;
  if (mkdir("original", 0700) || stat("original", &before)) return 1;
  puts("open");
  fflush(stdout);
  for (int i = 0; i < 65; i++) {
    fd[i] = open("original", O_DIRECTORY | O_RDONLY);
    if (fd[i] < 0) return 2;
  }
  puts("reuse");
  fflush(stdout);
  if (close(fd[0]) || (fd[0] = open("original", O_DIRECTORY | O_RDONLY)) < 0) return 3;
  if (rmdir("original") || mkdir("original", 0700)) return 4;
  puts("inspect");
  fflush(stdout);
  if (fstat(fd[64], &after) || after.st_ino != before.st_ino || after.st_nlink) return 5;
  puts("close");
  fflush(stdout);
  for (int i = 0; i < 65; i++) if (close(fd[i])) return 6;
  puts("done");
  fflush(stdout);
  return 0;
}

static int peer_dir_metadata(void) {
  struct stat orig, st;
  char alias[96];
  if (mkdir("before", 0700)) return 1;
  int d = open("before", O_DIRECTORY | O_RDONLY), p = open("before", O_DIRECTORY | O_PATH);
  if (d < 0 || p < 0 || fstat(d, &orig)) return 2;
  puts("ready");
  fflush(stdout);
  if (wait_file("go")) return 3;
  if (fchmod(d, 0710) || stat("after", &st) || st.st_ino != orig.st_ino || (st.st_mode & 0777) != 0710) return 4;
  if (fchown(d, -1, 1857) || stat("after", &st) || st.st_uid != orig.st_uid || st.st_gid != 1857) return 5;
  snprintf(alias, sizeof(alias), "/dev/fd/%d", d);
  if (chmod(alias, 0750) || fstat(d, &st) || (st.st_mode & 0777) != 0750) return 6;
  if (__syscall_fchmod(p, 0700) != -EBADF || fchown(p, -1, 1857) != -1 || errno != EBADF) return 7;
  snprintf(alias, sizeof(alias), "/dev/fd/%d", p);
  if (chmod(alias, 0730) || stat("after", &st) || (st.st_mode & 0777) != 0730 || st.st_gid != 1857) return 8;
  int reopened = openat(p, ".", O_DIRECTORY | O_RDONLY);
  if (reopened < 0 || __syscall_fchmod(reopened, 0700) || stat("after", &st) || (st.st_mode & 0777) != 0700) return 9;
  return close(reopened) || close(d) || close(p);
}

static int moved_file(const char *check) {
  if (mkdir("t", 0755) || mkdir("other", 0755)) return 44;
  int d = open("t", O_RDONLY | O_DIRECTORY), other = open("other", O_RDONLY | O_DIRECTORY);
  if (d < 0 || other < 0) return 45;
  int f = openat(d, "out", O_CREAT | O_WRONLY, 0600);
  if (f < 0 || write(f, "data", 4) != 4) return 46;
  if (mkdir("pending", 0700) || wait_file("go")) return 47;
  if (!strcmp(check, "rename")) result("rename", renameat(other, "a", other, "b"));
  if (!strcmp(check, "resize")) {
    struct stat st;
    result("fstat", fstat(f, &st));
    result("truncate", ftruncate(f, 2));
  }
  result("close file", close(f));
  puts("closed");
  fflush(stdout);
  if (wait_file("finish")) return 48;
  return close(other) || close(d);
}

static int remove_tree(void) {
  int dir = open("/work", O_RDONLY | O_DIRECTORY);
  if (dir < 0 || unlinkat(dir, "dir/inner/file", 0)) return 40;
  if (unlinkat(dir, "dir/inner", AT_REMOVEDIR) || unlinkat(dir, "dir", AT_REMOVEDIR)) return 41;
  if (close(dir) || rmdir("/work")) return 42;
  int file = open("/work", O_CREAT | O_EXCL | O_WRONLY, 0600);
  if (file < 0 || write(file, "replaced", 8) != 8) return 43;
  return close(file);
}

__attribute__((import_module("env"), import_name("__syscall_umask")))
extern int raw_umask(int);

static int created_modes(void) {
  struct stat fifo, dir, file;
  raw_umask(077);
  if (raw_umask(0) != 077) return 1;
  if (mkfifo("fifo", 0666) || mkdir("dir", 0777)) return 2;
  int fd = open("file", O_CREAT | O_EXCL | O_WRONLY, 0666);
  if (fd < 0 || close(fd)) return 3;
  if (stat("fifo", &fifo) || stat("dir", &dir) || stat("file", &file)) return 4;
  printf("%o %o %o\n", fifo.st_mode & 0777, dir.st_mode & 0777, file.st_mode & 0777);
  raw_umask(027);
  int ro = open("ro", O_RDONLY | O_CREAT, 0600);
  int wo = open("wo", O_WRONLY | O_CREAT, 0640);
  if (ro < 0 || wo < 0 || close(ro) || close(wo)) return 5;
  if (mknod("regular", S_IFREG | 0600, 0) || mkdir("group-dir", 0750) || mkfifo("group-fifo", 0666)) return 6;
  const char *paths[] = {"ro", "wo", "regular", "group-dir", "group-fifo"};
  for (size_t i = 0; i < sizeof(paths) / sizeof(paths[0]); ++i) {
    if (stat(paths[i], &file)) return 7;
    printf("%o%c", file.st_mode & 0777, i == 4 ? '\n' : ' ');
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "unused-dirs")) return unused_dirs();
  if (argc == 2 && !strcmp(argv[1], "ticket-fallback")) return ticket_fallback();
  if (argc == 2 && !strcmp(argv[1], "ticket-full")) return ticket_pressure(0);
  if (argc == 2 && !strcmp(argv[1], "ticket-promote")) return ticket_pressure(1);
  if (argc == 2 && !strcmp(argv[1], "peer-dir-metadata")) return peer_dir_metadata();
  if (argc == 2 && !strcmp(argv[1], "move-dir")) return rename("before", "after") != 0;
  if (argc == 3 && !strcmp(argv[1], "held-meta")) return held_meta(argv[2]);
  if (argc == 3 && !strcmp(argv[1], "moved-file")) return moved_file(argv[2]);
  if (argc == 2 && !strcmp(argv[1], "umask")) return created_modes();
  if (argc == 2 && !strcmp(argv[1], "remove-tree")) return remove_tree();
  if (argc == 2 && !strcmp(argv[1], "stale")) {
    struct stat old, st, by_name;
    if (stat("d", &old)) return 34;
    puts("cached");
    fflush(stdout);
    int fd = open("d", O_DIRECTORY | O_RDONLY);
    if (fd < 0 || fstat(fd, &st) || stat("d", &by_name) || st.st_ino != by_name.st_ino || st.st_ino == old.st_ino) return 35;
    return close(fd);
  }
  if (argc == 3 && !strcmp(argv[1], "row")) return rows(argv[2]);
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
