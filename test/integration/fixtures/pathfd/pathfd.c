#define _GNU_SOURCE
#include <errno.h>
#include <emscripten.h>
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

int __syscall_fchmod(int fd, int mode);
int __syscall_getdents64(int fd, void *buffer, size_t count);
int __syscall_fdatasync(int fd);

EM_JS(int, slicc_setcred_js, (int ruid, int euid, int suid, int rgid, int egid, int sgid), {
  const ids = {ruid,euid,suid,rgid,egid,sgid};
  const change = {};
  for (const key in ids) if (ids[key] !== -1) change[key] = ids[key] >>> 0;
  const result = Module.sliccKernel.setcred(change);
  return typeof result === "number" ? result : 0;
});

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

static int failed(int r, int want) {
  int ok = r == -1 && errno == want;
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

static int inherited(void) {
  char bytes[8];
  row("exec flags", fcntl(40, F_GETFL) == O_PATH);
  row("child bytes", pread(41, bytes, sizeof bytes, 0) == sizeof bytes && !memcmp(bytes, "buffered", sizeof bytes));
  int again = open("/proc/self/fd/40", O_RDONLY);
  row("child reopen", again >= 0 && read(again, bytes, sizeof bytes) == sizeof bytes && !memcmp(bytes, "buffered", sizeof bytes) && !close(again));
  return failures;
}

static void contracts(void) {
  int rw = open("contract", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (rw < 0 || write(rw, "buffered", 8) != 8 || close(rw)) { row("setup", 0); return; }
  int reader = open("contract", O_RDONLY);
  int writer = open("contract", O_WRONLY);
  char bytes[512];
  row("read-only", refused(write(reader, "x", 1)) && refused(pwrite(reader, "x", 1, 0)));
  row("write-only", refused(read(writer, bytes, 1)) && refused(pread(writer, bytes, 1, 0)));
  row("setfl access", !fcntl(reader, F_SETFL, O_RDWR | O_NONBLOCK) &&
      (fcntl(reader, F_GETFL) & (O_ACCMODE | O_NONBLOCK)) == O_NONBLOCK);
  row("clear setfl", !fcntl(reader, F_SETFL, 0) && !(fcntl(reader, F_GETFL) & O_NONBLOCK));
  close(reader);
  close(writer);
  int path = open("contract", O_PATH);
  int dir = open(".", O_PATH | O_DIRECTORY);
  row("getdents", __syscall_getdents64(dir, bytes, sizeof bytes) == -EBADF);
  row("fdatasync", __syscall_fdatasync(path) == -EBADF);
  row("futimens", refused(futimens(path, NULL)));
  struct pollfd p = {.fd = path, .events = POLLIN | POLLOUT};
  row("poll", poll(&p, 1, 0) == 1 && p.revents == POLLNVAL);
  struct pollfd mixed[] = {{dir, 0, 0}, {-1, POLLIN, 0}, {rw = open("contract", O_RDONLY), POLLIN, 0}};
  row("mixed poll", rw >= 0 && poll(mixed, 3, -1) == 2 && mixed[0].revents == POLLNVAL && !mixed[1].revents && (mixed[2].revents & POLLIN));
  close(rw);
  char alias[64];
  snprintf(alias, sizeof alias, "/proc/self/fd/%d", path);
  int first = open(alias, O_RDONLY), second = open(alias, O_RDONLY);
  row("reopen", first >= 0 && second >= 0 && read(first, bytes, 1) == 1 && bytes[0] == 'b' &&
      read(second, bytes, 1) == 1 && bytes[0] == 'b');
  if (first >= 0) close(first);
  if (second >= 0) close(second);
  close(path);
  close(dir);
}

static int independent(int source, const char *alias);

static int inherited_deleted(void) {
  int held = fcntl(0, F_GETFL) >= 0 && lseek(0, 4, SEEK_SET) == 4;
  row("child stdin", held && independent(0, "/dev/stdin"));
  return failures;
}

static void spawning(void) {
  int fd = open("parent", O_CREAT | O_RDWR | O_EXCL, 0600);
  int path = open("parent", O_PATH);
  if (path < 0 || dup2(path, 40) != 40 || dup2(fd, 41) != 41 || write(fd, "buffered", 8) != 8) { row("setup", 0); return; }
  char *args[] = {"pathfd", "inherited", NULL};
  int status;
  pid_t child;
  row("spawn", !posix_spawn(&child, "/usr/bin/pathfd", NULL, NULL, args, environ) && waitpid(child, &status, 0) == child && WIFEXITED(status) && !WEXITSTATUS(status));
  close(40); close(41); close(path); close(fd);
}

static int independent(int source, const char *alias) {
  char bytes[8];
  int a = open(alias, O_RDONLY), b = open(alias, O_RDONLY);
  int ok = a >= 0 && b >= 0 && read(a, bytes, 2) == 2 && !memcmp(bytes, "or", 2) &&
      read(b, bytes, 3) == 3 && !memcmp(bytes, "ori", 3) &&
      read(a, bytes, 2) == 2 && !memcmp(bytes, "ig", 2) && lseek(source, 0, SEEK_CUR) == 4;
  if (a >= 0) close(a);
  if (b >= 0) close(b);
  return ok;
}

static void deleted(void) {
  int made = open("deleted", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (made < 0 || write(made, "original", 8) != 8 || close(made)) { row("setup", 0); return; }
  int source = open("deleted", O_RDONLY);
  if (source < 0 || lseek(source, 4, SEEK_SET) != 4 || unlink("deleted")) { row("unlink", 0); return; }
  made = open("deleted", O_CREAT | O_EXCL | O_WRONLY, 0600);
  if (made < 0 || write(made, "replaced", 8) != 8 || close(made)) { row("replacement", 0); return; }
  char alias[64];
  snprintf(alias, sizeof alias, "/dev/fd/%d", source);
  row("dev fd", independent(source, alias));
  snprintf(alias, sizeof alias, "/proc/self/fd/%d", source);
  row("proc fd", independent(source, alias));
  row("stdin", dup2(source, STDIN_FILENO) == STDIN_FILENO && independent(source, "/dev/stdin"));
  int keeper = open(alias, O_RDONLY);
  char *args[] = {"pathfd", "inherited-deleted", NULL};
  int status;
  pid_t child;
  row("spawn deleted", !posix_spawn(&child, "/usr/bin/pathfd", NULL, NULL, args, environ) && waitpid(child, &status, 0) == child && WIFEXITED(status) && !WEXITSTATUS(status));
  close(source);
  close(STDIN_FILENO);
  char bytes[8];
  row("last hold", keeper >= 0 && read(keeper, bytes, sizeof bytes) == sizeof bytes && !memcmp(bytes, "original", sizeof bytes) && !close(keeper));
}

static void deleted_modes(void) {
  char alias[64], data[8] = {0};
  int seed = open("detached", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (seed < 0 || write(seed, "seed", 4) != 4 || close(seed)) {row("setup",0);return;}
  int fd = open("detached", O_WRONLY);
  if (fd < 0) { perror("open detached writer"); row("open writer", 0); return; }
  if (unlink("detached")) { perror("unlink detached"); row("unlink", 0); return; }
  int replacement = open("detached", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (replacement < 0 || write(replacement, "new", 3) != 3 || close(replacement)) {row("replacement",0);return;}
  snprintf(alias, sizeof alias, "/proc/self/fd/%d", fd);
  int reader = open(alias, O_RDONLY), writer = open(alias, O_RDWR | O_APPEND);
  row("read via writer", reader >= 0 && read(reader, data, 4) == 4 && !memcmp(data,"seed",4));
  row("read-write append", writer >= 0 && (fcntl(writer,F_GETFL) & (O_ACCMODE|O_APPEND)) == (O_RDWR|O_APPEND) && write(writer,"!",1) == 1 && pread(writer,data,5,0) == 5 && !memcmp(data,"seed!",5));
  row("separate offsets", lseek(fd,0,SEEK_CUR)==0 && reader>=0 && lseek(reader,0,SEEK_CUR)==4);
  row("same inode", reader>=0 && pread(reader,data,5,0)==5 && !memcmp(data,"seed!",5));
  int trunc = open(alias, O_RDONLY | O_TRUNC);
  row("read-only truncate", trunc >= 0 && read(trunc, data, 1) == 0 && writer >= 0 && pread(writer, data, 1, 0) == 0);
  if (trunc >= 0) close(trunc);
  if (reader >= 0) close(reader);
  if (writer >= 0) close(writer);
  close(fd);
  seed=open("protected",O_CREAT|O_RDWR|O_EXCL,0600);
  if(seed<0 || write(seed,"data",4)!=4 || chmod("protected",0400) || unlink("protected")){row("denied setup",0);return;}
  snprintf(alias,sizeof alias,"/dev/fd/%d",seed);
  errno=0;int refused=open(alias,O_WRONLY);row("denied write",refused<0 && errno==EACCES);
  if(refused>=0)close(refused);
  errno = 0;
  int denied = open(alias, O_RDONLY | O_TRUNC);
  row("denied truncate", denied < 0 && errno == EACCES);
  if (denied >= 0) close(denied);
  row("denial unchanged",pread(seed,data,4,0)==4 && !memcmp(data,"data",4)); close(seed);
}

static void report_reopen(int uid, int change_mode) {
  const char *path = "/tmp/report-inode";
  int held = open(path, O_RDONLY);
  if (held < 0 || unlink(path)) { row("unlink", 0); return; }
  int replacement = open(path, O_WRONLY | O_CREAT | O_EXCL, 0666);
  if (replacement < 0 || write(replacement, "new", 3) != 3 || close(replacement) || chmod(path, 0666)) { row("replace", 0); return; }
  if (slicc_setcred_js(uid, uid, uid, -1, -1, -1)) { row("credentials", 0); return; }
  char alias[48], bytes[4] = {0};
  snprintf(alias, sizeof alias, "/proc/self/fd/%d", held);
  int fd = open(alias, O_RDONLY);
  if (fd < 0) puts(errno == EACCES ? "denied" : "unexpected errno");
  else {
    row("old contents", read(fd, bytes, 3) == 3 && !memcmp(bytes,"old",3));
    close(fd);
  }
  if (change_mode) {
    int r = fchmod(held, 0644);
    puts(!r ? "chmod allowed" : errno == EPERM ? "chmod denied" : "unexpected chmod errno");
  }
  close(held);
}

static void inherited_private(void) {
  char c;
  row("inherited read", read(STDIN_FILENO, &c, 1) == 1 && c == 'x');
  errno = 0;
  int fd = open("/dev/stdin", O_RDONLY);
  row("refused reopen", fd < 0 && errno == EACCES);
  if (fd >= 0) close(fd);
}

static int named_metadata(void) {
  int fd = open("pending", O_CREAT | O_RDWR | O_TRUNC, 0600);
  int ref = open("pending", O_PATH);
  struct stat st;
  struct stat before;
  if (fd < 0 || ref < 0 || fstat(ref,&before)) return 1;
  usleep(20000);
  if(write(fd,"hello",5) != 5) return 1;
  row("pending size", !fstat(ref,&st) && st.st_size==5);
  row("pending times", (st.st_mtim.tv_sec>before.st_mtim.tv_sec || (st.st_mtim.tv_sec==before.st_mtim.tv_sec && st.st_mtim.tv_nsec>before.st_mtim.tv_nsec)) && (st.st_ctim.tv_sec>before.st_ctim.tv_sec || (st.st_ctim.tv_sec==before.st_ctim.tv_sec && st.st_ctim.tv_nsec>before.st_ctim.tv_nsec)));
  if(close(ref) || close(fd))return 2;
  return failures;
}

static int shared_metadata(void) {
  int w = open("common", O_CREAT | O_RDWR | O_EXCL, 0600);
  if (w < 0 || write(w, "old", 3) != 3 || unlink("common")) return 1;
  char name[64], bytes[8] = {0};
  snprintf(name, sizeof name, "/proc/self/fd/%d", w);
  int r = open(name, O_RDONLY);
  if (r < 0) return 2;
  int dup_r = dup(r);
  snprintf(name, sizeof name, "/proc/self/fd/%d", r);
  int ref = open(name, O_PATH);
  struct stat st;
  if (ref < 0 || dup_r < 0 || pwrite(w,"longer",6,0) != 6) return 3;
  row("shared size", !fstat(ref,&st) && st.st_size == 6);
  row("shared bytes", read(r,bytes,3) == 3 && !memcmp(bytes,"lon",3));
  row("dup offset", read(dup_r,bytes,3) == 3 && !memcmp(bytes,"ger",3));
  int replacement = open("common", O_CREAT | O_EXCL | O_RDWR, 0644);
  if (replacement < 0 || write(replacement,"x",1)!=1) return 4;
  snprintf(name,sizeof name,"/proc/self/fd/%d",ref);
  row("held chmod", !chmod(name,0400) && !fstat(ref,&st) && (st.st_mode & 0777)==0400 && !stat("common",&st) && (st.st_mode & 0777)==0644);
  row("fchmod still denied", __syscall_fchmod(ref,0600) == -EBADF);
  int fresh=open(name,O_RDONLY); row("reopen reference", fresh>=0 && read(fresh,bytes,6)==6 && !memcmp(bytes,"longer",6));
  if(fresh>=0)close(fresh);
  close(replacement);close(w); close(r); close(dup_r);
  row("only reference", !fstat(ref,&st) && st.st_size == 6);
  close(ref);
  return failures;
}

static int use_shared(void) {
  char data[4]={0};
  if (pwrite(80,"new",3,0)!=3 || pread(0,data,3,0)!=3 || memcmp(data,"new",3)) return 11;
  return lseek(80,1,SEEK_SET)!=1 || lseek(0,0,SEEK_CUR)!=1;
}

static int transition(const char *how) {
  int w=open("transition",O_CREAT|O_EXCL|O_RDWR,0600);
  if (w<0 || write(w,"old",3)!=3 || unlink("transition") || dup2(w,0)!=0 || dup2(w,80)!=80) return 3;
  char *args[]={"pathfd","shared-child",NULL};
  if (!strcmp(how,"exec")) {execve("/usr/bin/pathfd",args,environ); return 5;}
  pid_t child; int status=0;
  if (!strcmp(how,"fork")) {child=fork();if(!child)_exit(use_shared());}
  else if (posix_spawn(&child,"/usr/bin/pathfd",NULL,NULL,args,environ)) return 6;
  if(child<0 || waitpid(child,&status,0)!=child || !WIFEXITED(status) || WEXITSTATUS(status)) return 7;
  char data[4]={0}; return pread(w,data,3,0)!=3 || memcmp(data,"new",3) || lseek(w,0,SEEK_CUR)!=1;
}

static int restricted_fork(void) {
  int low = open("reserve", O_CREAT | O_RDONLY,0600);
  int w = open("restricted",O_CREAT|O_EXCL|O_RDWR,0400);
  if(low<0 || w<0 || close(low) || write(w,"old",3)!=3 || unlink("restricted"))return 1;
  char path[64];snprintf(path,sizeof path,"/proc/self/fd/%d",w);
  int r=open(path,O_RDONLY);
  if(r<0 || dup2(r,0)!=0)return 2;
  int status;pid_t child=fork();
  if(!child){char data[4]={0};_exit(pwrite(w,"new",3,0)!=3 || pread(0,data,3,0)!=3 || memcmp(data,"new",3));}
  return child<0 || waitpid(child,&status,0)!=child || !WIFEXITED(status) || WEXITSTATUS(status);
}

static int special_chmod(void) {
  if(mkfifo("fifo",0600)){perror("mkfifo");return 1;}
  int ref=open("fifo",O_PATH);char path[64];struct stat st;
  snprintf(path,sizeof path,"/proc/self/fd/%d",ref);
  if(ref<0 || chmod(path,0644) || stat("fifo",&st)){perror("FIFO reference");return 2;}
  return !S_ISFIFO(st.st_mode) || (st.st_mode&0777)!=0644;
}

static int prepromotion(void) {
  int w=open("pre",O_CREAT|O_EXCL|O_RDWR,0600);
  if(w<0 || write(w,"old",3)!=3 || unlink("pre"))return 1;
  int other=open("pre",O_CREAT|O_EXCL|O_RDWR,0644);
  if(other<0 || write(other,"x",1)!=1 || close(other))return 2;
  struct stat st; char alias[64];snprintf(alias,sizeof alias,"/proc/self/fd/%d",w);
  row("before promotion",!__syscall_fchmod(w,0400) && !stat("pre",&st) && (st.st_mode&0777)==0644 && !fstat(w,&st) && (st.st_mode&0777)==0400);
  row("chmod alias",!chmod(alias,0440) && !stat("pre",&st) && (st.st_mode&0777)==0644 && !fstat(w,&st) && (st.st_mode&0777)==0440);
  int r=open(alias,O_RDONLY);
  if(r<0 || fcntl(w,F_SETFD,FD_CLOEXEC) || dup2(r,80)!=80)return 3;
  char closed[24];snprintf(closed,sizeof closed,"%d",w);
  char *args[]={"pathfd","no-writer",closed,NULL};pid_t child;int status;
  if(posix_spawn(&child,"/usr/bin/pathfd",NULL,NULL,args,environ) || waitpid(child,&status,0)!=child || status) return 4;
  char data[8]={0}; row("cloexec writer",pwrite(w,"longer",6,0)==6 && pread(r,data,6,0)==6 && !memcmp(data,"longer",6));
  return failures;
}

static int metadata_child(void) {
  int writer = dup(0);
  int ref = open("/proc/self/fd/0", O_PATH);
  struct stat st;
  char byte;
  row("reference", ref >= 0 && (fcntl(ref, F_GETFL) & O_PATH) && refused(read(ref, &byte, 1)));
  if (ref < 0 || writer < 0 || close(0)) return 1;
  struct stat before, after;
  if (fstat(ref, &before)) return 1;
  usleep(20000);
  row("write after source close", pwrite(writer, "longer", 6, 0) == 6 && !fstat(ref, &after) && after.st_size == 6);
  row("times", after.st_mtim.tv_sec > before.st_mtim.tv_sec ||
      (after.st_mtim.tv_sec == before.st_mtim.tv_sec && after.st_mtim.tv_nsec > before.st_mtim.tv_nsec));
  if (close(writer)) return 1;
  row("not replacement", !stat("live-meta", &st) && st.st_size == 1);
  close(ref);
  return failures;
}

static void metadata(void) {
  int fd = open("live-meta", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (fd < 0 || write(fd,"old",3) != 3 || dup2(fd,0) != 0 || close(fd) || unlink("live-meta")) {row("setup",0);return;}
  int other = open("live-meta", O_CREAT | O_EXCL | O_WRONLY, 0600);
  if (other < 0 || write(other,"x",1) != 1 || close(other)) {row("replace",0);return;}
  pid_t child; int status;
  char *args[] = {"pathfd", "metadata-child", NULL};
  if (posix_spawn(&child, "/usr/bin/pathfd", NULL,NULL,args,environ)) {row("spawn",0);return;}
  row("spawn", waitpid(child,&status,0)==child && WIFEXITED(status) && !WEXITSTATUS(status));
  int ref=open("/proc/self/fd/0",O_PATH);
  struct stat before,after;
  row("last reference",ref>=0 && !fstat(0,&before) && !close(0) && !fstat(ref,&after) && after.st_size==6 && before.st_mtim.tv_sec==after.st_mtim.tv_sec && before.st_mtim.tv_nsec==after.st_mtim.tv_nsec);
  if(ref>=0)close(ref);
}

static long count_calls(void) {
  char digits[64] = {0};
  int fd = open("/proc/sys/kernel/slicc_fs_calls", O_RDONLY);
  if (fd < 0 || read(fd, digits, sizeof digits - 1) < 1 || close(fd)) return -1;
  return strtol(digits, NULL, 10);
}

static void trips(const char *what, int count) {
  int opens = !strcmp(what, "open"), writes = !strcmp(what, "write");
  int first = open("trips", writes ? O_WRONLY : O_RDONLY);
  int second = !strcmp(what, "two") ? open("trips", O_RDONLY) : first;
  if (first < 0 || second < 0) { row("setup", 0); return; }
  long start = count_calls();
  for (int i = 0; i < count; i++) {
    char byte = 'a';
    if (opens) {
      int fd = open("trips", O_RDONLY);
      if (fd < 0 || close(fd)) { row("open", 0); return; }
    } else if (writes ? pwrite(first, &byte, 1, 1+i) != 1 : pread(i % 2 ? first : second, &byte, 1, 1+i) != 1) {
      row("io", 0); return;
    }
  }
  if (first != second) close(second);
  close(first);
  long end = count_calls();
  if (start < 0 || end < start) row("counter", 0);
  else printf("%ld\n", end-start);
}

static int same(int fd, const struct stat *want) {
  struct stat st;
  return !fstat(fd, &st) && st.st_ino == want->st_ino && st.st_dev == want->st_dev && st.st_mode == want->st_mode;
}

static int finished(pid_t child) {
  int status;
  return child > 0 && waitpid(child, &status, 0) == child && WIFEXITED(status) && !WEXITSTATUS(status);
}

static long status_pid(const char *text) {
  const char *at = strstr(text, "\nPid:");
  return at ? strtol(at + 5, NULL, 10) : -1;
}

static int capacity(void) {
  int fds[1024], n = 0;
  while (n < 1024 && (fds[n] = open(".", O_RDONLY | O_DIRECTORY)) >= 0) n++;
  for (int i = 0; i < n; i++) close(fds[i]);
  return n;
}

static int nlinked(int fd, const struct stat *want) {
  struct stat st;
  return same(fd, want) && !fstat(fd, &st) && st.st_nlink == want->st_nlink && st.st_size == want->st_size;
}

static int named(int fd, const char *want) {
  char path[64], link[256];
  snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(path, link, sizeof link - 1);
  if (n < 0) return 0;
  link[n] = 0;
  return !strcmp(link, want);
}

static void fork_proc(int names) {
  int to_child[2], to_parent[2];
  if (pipe(to_child) || pipe(to_parent)) { row("setup", 0); return; }
  int before = capacity();
  int fd = open("/proc/self/status", O_RDONLY);
  int other = open("/proc/self/status", O_RDONLY);
  char head[6] = {0}, name[256], opened[256] = {0}, byte, link[64];
  struct stat held;
  snprintf(name, sizeof name, "/proc/%d/status", getpid());
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  if (readlink(link, opened, sizeof opened - 1) < 0) { row("setup", 0); return; }
  if (fd < 0 || other < 0 || read(fd, head, 5) != 5 || strcmp(head, "Name:") || fstat(fd, &held)) { row("setup", 0); return; }
  int alias = dup(fd);
  if (alias < 0 || fcntl(alias, F_SETFD, FD_CLOEXEC)) { row("setup", 0); return; }
  pid_t parent = getpid();
  fflush(stdout);
  pid_t child = fork();
  if (!child) {
    char text[4096] = {0};
    row("child descriptors", fcntl(fd, F_GETFD) == 0 && fcntl(alias, F_GETFD) == FD_CLOEXEC && nlinked(fd, &held) && nlinked(alias, &held));
    row("child rights", (fcntl(fd, F_GETFL) & O_ACCMODE) == O_RDONLY && refused(write(fd, "x", 1)) && failed(ftruncate(fd, 0), EINVAL));
    if (names) row("child name", named(fd, name));
    if (names) row("child metadata", !fchmod(fd, 0600) && !fchown(fd, getuid(), getgid()) && !futimens(fd, NULL) && nlinked(fd, &held));
    row("child offset", read(alias, text, 4) == 4 && text[0] == '\t' && lseek(fd, 0, SEEK_CUR) == 9);
    row("child setfl", !fcntl(fd, F_SETFL, O_NONBLOCK) && (fcntl(alias, F_GETFL) & O_NONBLOCK));
    fflush(stdout);
    if (write(to_parent[1], "c", 1) != 1 || read(to_child[0], &byte, 1) != 1) _exit(9);
    row("parent offset seen", lseek(alias, 0, SEEK_CUR) == 20);
    row("parent setfl seen", !(fcntl(fd, F_GETFL) & O_NONBLOCK));
    row("child independent", lseek(other, 0, SEEK_CUR) == 0);
    memset(text, 0, sizeof text);
    row("child contents", read(fd, text, sizeof text - 1) > 0 && status_pid(text) == parent && getppid() == parent);
    row("child close", !close(alias) && lseek(fd, 0, SEEK_SET) == 0 && !close(fd) && !close(other));
    fflush(stdout);
    _exit(failures);
  }
  if (child < 0 || read(to_parent[0], &byte, 1) != 1) { row("child", 0); return; }
  row("child offset seen", lseek(fd, 0, SEEK_CUR) == 9);
  row("child setfl seen", (fcntl(alias, F_GETFL) & O_NONBLOCK) != 0);
  row("parent independent", lseek(other, 0, SEEK_CUR) == 0);
  row("parent moves", lseek(fd, 20, SEEK_SET) == 20 && !fcntl(alias, F_SETFL, 0));
  fflush(stdout);
  if (write(to_child[1], "p", 1) != 1) { row("child", 0); return; }
  row("child", finished(child));
  char text[4096] = {0};
  row("parent descriptors", nlinked(fd, &held) && fcntl(alias, F_GETFD) == FD_CLOEXEC && fcntl(fd, F_GETFD) == 0);
  row("parent name", named(fd, opened));
  row("parent offset", lseek(fd, 0, SEEK_CUR) == 0);
  row("parent pread", pread(fd, text, sizeof text - 1, 0) > 0 && !strncmp(text, "Name:", 5) && status_pid(text) == parent && lseek(fd, 0, SEEK_CUR) == 0);
  fflush(stdout);
  pid_t again = fork();
  if (!again) _exit(!(nlinked(fd, &held) && nlinked(alias, &held) && lseek(alias, 0, SEEK_CUR) == 0));
  row("second fork", finished(again));
  row("released", !close(alias) && !close(fd) && !close(other) && capacity() == before);
}

static void fork_sys(const char *path) {
  char whole[64] = {0};
  int fd = open(path, O_RDONLY);
  struct stat held;
  if (fd < 0 || read(fd, whole, sizeof whole - 1) < 3 || lseek(fd, 2, SEEK_SET) != 2 || fstat(fd, &held)) { row("setup", 0); return; }
  fflush(stdout);
  pid_t child = fork();
  if (!child) {
    char rest[64] = {0};
    row("child sysfs", read(fd, rest, sizeof rest - 1) > 0 && !strcmp(rest, whole + 2) && nlinked(fd, &held) && refused(write(fd, "x", 1)));
    row("child sysfs metadata", fchmod(fd, 0600) == -1 && errno == EROFS && fchown(fd, getuid(), getgid()) == -1 && errno == EROFS &&
        futimens(fd, NULL) == -1 && errno == EROFS && nlinked(fd, &held) && lseek(fd, 0, SEEK_CUR) == (off_t)strlen(whole) && !close(fd));
    fflush(stdout);
    _exit(failures);
  }
  row("child", finished(child));
  row("parent sysfs", nlinked(fd, &held) && lseek(fd, 0, SEEK_CUR) == (off_t)strlen(whole) && refused(write(fd, "x", 1)) && !close(fd));
}

static void fork_sys_write(const char *path) {
  int fd = open(path, O_RDWR);
  if (fd < 0) { row("refused open", errno == EROFS); return; }
  fflush(stdout);
  pid_t child = fork();
  if (!child) {
    row("child write", write(fd, "x", 1) == -1 && errno == EROFS && !close(fd));
    fflush(stdout);
    _exit(failures);
  }
  row("child", finished(child));
  row("parent write", write(fd, "x", 1) == -1 && errno == EROFS && !close(fd));
}

static int whole(int fd, const char *want, size_t n) {
  char data[32];
  struct stat st;
  return !fstat(fd, &st) && st.st_size == (off_t)n && pread(fd, data, sizeof data, 0) == (ssize_t)n && !memcmp(data, want, n);
}

static int resize_child(void) {
  static const int held[] = {0, 1, 2, 80};
  char byte;
  for (int i = 0; i < 4; i++)
    if (ftruncate(held[i], 5 - i) || !whole(80, "abcde", 5 - i)) return 10 + i;
  if (ftruncate(0, 4) || !whole(1, "ab\0\0", 4)) return 14;
  int copy = dup(80);
  if (copy < 0 || ftruncate(copy, 3) || !whole(0, "ab\0", 3) || close(copy)) return 15;
  if (!failed(ftruncate(80, -1), EINVAL) || !failed(ftruncate(81, 0), EINVAL)) return 16;
  if (!failed(ftruncate(82, 0), EBADF) || !failed(ftruncate(99, 0), EBADF)) return 17;
  if (!failed(ftruncate(83, 0), EINVAL) || !whole(80, "ab\0", 3)) return 18;
  if (write(83, "c", 1) != 1 || read(84, &byte, 1) != 1) return 19;
  if (!whole(80, "a\0\0", 3) || lseek(80, 0, SEEK_CUR) != 7) return 20;
  return write(80, "Y", 1) != 1;
}

static void resize(const char *how, int unlinked) {
  int up[2], down[2], status = 0;
  char byte, code[8];
  struct stat st;
  int fd = open("resized", O_CREAT | O_EXCL | O_RDWR, 0600);
  int reader = open("resized", O_RDONLY), path = open("resized", O_PATH);
  if (fd < 0 || reader < 0 || path < 0 || pipe(up) || pipe(down) || write(fd, "abcdef", 6) != 6 ||
      (unlinked && unlink("resized")) || dup2(fd, 80) != 80 || dup2(reader, 81) != 81 || dup2(path, 82) != 82 ||
      dup2(up[1], 83) != 83 || dup2(down[0], 84) != 84) { row("setup", 0); return; }
  fflush(stdout);
  pid_t child;
  if (!strcmp(how, "fork")) {
    child = fork();
    if (!child) _exit(dup2(80, 0) || dup2(80, 1) != 1 || dup2(80, 2) != 2 ? 9 : resize_child());
  } else {
    char *args[] = {"pathfd", "resize-child", NULL};
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    for (int i = 0; i < 3; i++) posix_spawn_file_actions_adddup2(&fa, 80, i);
    if (posix_spawn(&child, "/usr/bin/pathfd", &fa, NULL, args, environ)) child = -1;
  }
  close(83);
  close(up[1]);
  if (child < 0 || read(up[0], &byte, 1) != 1) {
    waitpid(child, &status, 0);
    snprintf(code, sizeof code, "step %d", WEXITSTATUS(status));
    row(code, 0);
    return;
  }
  row("child's cut seen", whole(fd, "ab\0", 3));
  row("write past it", write(fd, "X", 1) == 1 && whole(fd, "ab\0\0\0\0X", 7));
  row("parent's cut", !ftruncate(fd, 1) && whole(fd, "a", 1));
  row("parent's growth", !ftruncate(fd, 3) && whole(fd, "a\0\0", 3));
  row("parent's refusals", failed(ftruncate(reader, 0), EINVAL) && failed(ftruncate(path, 0), EBADF) && failed(ftruncate(fd, -1), EINVAL));
  row("the name", unlinked ? stat("resized", &st) == -1 : !stat("resized", &st) && st.st_size == 3);
  row("release", write(down[1], "p", 1) == 1 && waitpid(child, &status, 0) == child && status == 0);
  row("child's write", whole(fd, "a\0\0\0\0\0\0Y", 8));
}

static void change(const char *op, const char *on, off_t n) {
  int fd = atoi(on), r = -1;
  if (!strcmp(op, "ftruncate")) r = ftruncate(fd, n);
  if (!strcmp(op, "truncate")) r = truncate(on, n);
  if (!strcmp(op, "open")) r = open(on, O_WRONLY | O_TRUNC);
  if (!strcmp(op, "map")) r = mmap(NULL, n, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0) == MAP_FAILED ? -1 : 0;
  if (!strcmp(op, "fsync") && write(fd, "w", 1) == 1) r = fsync(fd);
  if (!strcmp(op, "fdatasync") && write(fd, "w", 1) == 1) r = fdatasync(fd);
  puts(r < 0 ? strerror(errno) : "ok");
}

static int describes(int fd, const struct stat *want, off_t size, nlink_t links) {
  struct stat st;
  return same(fd, want) && !fstat(fd, &st) && st.st_uid == want->st_uid && st.st_gid == want->st_gid &&
      st.st_size == size && st.st_blocks == 8 && st.st_nlink == links;
}

static int unname(const char *how) {
  if (!strcmp(how, "unlink") || !strcmp(how, "replace")) {
    if (unlink("gone")) return 1;
  } else if (!strcmp(how, "rename")) return rename("gone", "moved") != 0;
  if (!strcmp(how, "unlink")) return 0;
  int fd = open("other", O_CREAT | O_EXCL | O_WRONLY, 0600);
  return fd < 0 || write(fd, "1234", 4) != 4 || close(fd) || rename("other", "gone");
}

static int described(char **want) {
  struct stat st = {.st_ino = strtoull(want[0], NULL, 10), .st_dev = atoi(want[1]), .st_mode = S_IFREG | 0640, .st_uid = atoi(want[2]), .st_gid = atoi(want[3])};
  return !describes(80, &st, atoi(want[4]), atoi(want[5]));
}

static int passed(const char *how, char **args) {
  pid_t child;
  fflush(stdout);
  if (!strcmp(how, "fork")) {
    child = fork();
    if (!child) _exit(args[1][0] == 'd' ? described(args + 2) : unname(args[2]));
  } else if (posix_spawn(&child, "/usr/bin/pathfd", NULL, NULL, args, environ)) return 0;
  return finished(child);
}

static int told(const char *how, const struct stat *want, off_t size, nlink_t links) {
  char ino[24], dev[24], uid[24], gid[24], bytes[24], left[24];
  snprintf(ino, sizeof ino, "%llu", (unsigned long long)want->st_ino);
  snprintf(dev, sizeof dev, "%d", (int)want->st_dev);
  snprintf(uid, sizeof uid, "%d", (int)want->st_uid);
  snprintf(gid, sizeof gid, "%d", (int)want->st_gid);
  snprintf(bytes, sizeof bytes, "%d", (int)size);
  snprintf(left, sizeof left, "%d", (int)links);
  char *args[] = {"pathfd", "described", ino, dev, uid, gid, bytes, left, NULL};
  return passed(how, args);
}

static void gone(const char *how) {
  static const char *const hows[] = {"unlink", "rename", "replace", "over"};
  static const char *const whens[] = {"after the pass", "before the pass", "by the child"};
  char name[64];
  for (int i = 0; i < 12; i++) {
    const char *change = hows[i % 4];
    nlink_t links = i % 4 == 1;
    struct stat st;
    snprintf(name, sizeof name, "%s %s", change, whens[i / 4]);
    unlink("gone");
    unlink("moved");
    int fd = open("gone", O_CREAT | O_EXCL | O_RDWR, 0640), ref = open("gone", O_PATH);
    if (write(fd, "abcdef", 6) != 6 || fstat(fd, &st) || dup2(fd, 80) != 80) { row("setup", 0); return; }
    char *args[] = {"pathfd", "unname", (char *)change, NULL};
    int ok = i < 4 ? told(how, &st, 6, 1) && !unname(change) : i < 8 ? !unname(change) && told(how, &st, 6, links) : passed(how, args);
    ok = ok && describes(fd, &st, 6, links) && describes(ref, &st, 6, links);
    ok = ok && write(fd, "XY", 2) == 2 && describes(fd, &st, 8, links) && told(how, &st, 8, links);
    row(name, ok && !close(fd) && !close(ref) && !close(80));
  }
}

static void links_left(const char *how) {
  struct stat st;
  int fd = open("gone", O_CREAT | O_EXCL | O_RDWR, 0640);
  if (write(fd, "abcdef", 6) != 6 || link("gone", "moved") || fstat(fd, &st) || dup2(fd, 80) != 80) { row("setup", 0); return; }
  row("two names", describes(fd, &st, 6, 2) && told(how, &st, 6, 2));
  row("one name", !unlink("gone") && describes(fd, &st, 6, 1) && told(how, &st, 6, 1));
  row("no name", !unlink("moved") && describes(fd, &st, 6, 0) && told(how, &st, 6, 0));
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  if (argc == 8 && !strcmp(argv[1], "described")) return described(argv + 2);
  if (argc == 3 && !strcmp(argv[1], "unname")) return unname(argv[2]);
  if (argc == 3 && !strcmp(argv[1], "gone")) { gone(argv[2]); return failures; }
  if (argc == 3 && !strcmp(argv[1], "links")) { links_left(argv[2]); return failures; }
  if (argc == 5 && !strcmp(argv[1], "change")) { change(argv[2], argv[3], atoll(argv[4])); return 0; }
  if (!strcmp(argv[1], "resize-child")) return resize_child();
  if (argc == 4 && !strcmp(argv[1], "resize")) { resize(argv[2], !strcmp(argv[3], "unlinked")); return failures; }
  if (!strcmp(argv[1], "inherited")) return inherited();
  if (!strcmp(argv[1], "inherited-deleted")) return inherited_deleted();
  if (!strcmp(argv[1], "named-metadata")) return named_metadata();
  if (!strcmp(argv[1], "shared-child")) return use_shared();
  if (argc==3 && !strcmp(argv[1], "no-writer")) return fcntl(atoi(argv[2]),F_GETFD)!=-1 || errno!=EBADF || fcntl(80,F_GETFD)<0;
  if (!strcmp(argv[1], "prepromotion")) return prepromotion();
  if (!strcmp(argv[1], "restricted-fork")) return restricted_fork();
  if (!strcmp(argv[1], "special-chmod")) return special_chmod();
  if (argc==3 && !strcmp(argv[1],"transition")) return transition(argv[2]);
  if (!strcmp(argv[1], "shared-metadata")) return shared_metadata();
  if (!strcmp(argv[1], "metadata-child")) return metadata_child();
  if (!strcmp(argv[1], "metadata")) { metadata(); return failures; }
  if (argc == 4 && !strcmp(argv[1], "trips")) trips(argv[2], atoi(argv[3]));
  else if (!strcmp(argv[1], "spawn")) spawning();
  else if (!strcmp(argv[1], "contracts")) contracts();
  else if (!strcmp(argv[1], "deleted")) deleted();
  else if (!strcmp(argv[1], "deleted-modes")) deleted_modes();
  else if (!strcmp(argv[1], "inherited-private")) inherited_private();
  else if (!strcmp(argv[1], "report-reopen") && argc == 4) report_reopen(atoi(argv[2]), atoi(argv[3]));
  else if (!strcmp(argv[1], "dropped-private") && argc == 3) {
    uid_t uid = (uid_t)atoi(argv[2]);
    int fd = open("/tmp/private-inode", O_RDONLY);
    if (fd < 0 || dup2(fd, STDIN_FILENO) < 0 || unlink("/tmp/private-inode") || slicc_setcred_js(uid, uid, uid, -1, -1, -1)) row("prepare inherited fd", 0);
    else inherited_private();
  }
  else if (!strcmp(argv[1], "calls")) calls();
  else if (!strcmp(argv[1], "fork-proc")) fork_proc(argc == 3 && !strcmp(argv[2], "names"));
  else if (!strcmp(argv[1], "fork-sys") && argc == 3) fork_sys(argv[2]);
  else if (!strcmp(argv[1], "fork-sys-write") && argc == 3) fork_sys_write(argv[2]);
  else if (!strcmp(argv[1], "guarded")) {
    guarded("/srv/open", 0644);
    guarded("/srv/private", 0600);
  }
  else
    return 2;
  return failures ? 1 : 0;
}
