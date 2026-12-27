#include <arpa/inet.h>
#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/vfs.h>
#include <unistd.h>

EM_JS_DEPS(emhost, "$UTF8ToString");

EM_JS(int, slicc_mount_js,
      (const char *source, const char *target, const char *type, unsigned flags, const char *data), {
  const text = (p) => (p ? UTF8ToString(p) : "");
  return Module.sliccKernel.mount(text(source), text(target), text(type), flags >>> 0, text(data));
});

EM_JS(int, slicc_umount2_js, (const char *target, int flags), {
  return Module.sliccKernel.umount2(target ? UTF8ToString(target) : "", flags >>> 0);
});

static int errno_of(int r) { return r < 0 ? errno : 0; }

static int show(const char *what, int r, const struct statfs *s) {
  if (r < 0) return printf("%s errno %d\n", what, errno), 1;
  printf("%s %lu %lu %llu %llu %llu %llu %llu %lu %lu\n", what, s->f_bsize, s->f_frsize,
         (unsigned long long)s->f_blocks, (unsigned long long)s->f_bfree,
         (unsigned long long)s->f_bavail, (unsigned long long)s->f_files,
         (unsigned long long)s->f_ffree, s->f_namelen, s->f_flags);
  return 0;
}

static int usage(const char *path, const char *then) {
  struct statfs named, open_;
  memset(&named, 1, sizeof named);
  memset(&open_, 2, sizeof open_);
  int fd = open(path, O_RDONLY);
  if (fd < 0) return printf("open errno %d\n", errno), 1;
  show("path", statfs(path, &named), &named);
  if (!strcmp(then, "unlink")) unlink(path);
  if (!strcmp(then, "private")) {
    char dir[256];
    snprintf(dir, sizeof dir, "%.*s", (int)(strrchr(path, '/') - path), path);
    if (chmod(dir, 0)) return 9;
    printf("path errno %d\n", errno_of(statfs(path, &named)));
  }
  return show("fd", fstatfs(fd, &open_), &open_);
}

static int run(int argc, char **argv) {
  for (int i = 3; i < argc; i++) {
    if (argv[i][0] == '-') unsetenv(argv[i] + 1);
    else putenv(argv[i]);
  }
  int r = system(argv[2]);
  if (r < 0) printf("errno %d\n", errno);
  else printf("status %x\n", r);
  return 0;
}

static socklen_t address(char **argv, struct sockaddr_storage *out) {
  memset(out, 0, sizeof *out);
  if (!strcmp(argv[2], "inet")) {
    struct sockaddr_in *in = (struct sockaddr_in *)out;
    in->sin_family = AF_INET;
    in->sin_addr.s_addr = inet_addr(argv[3]);
    in->sin_port = htons(atoi(argv[4]));
    return sizeof *in;
  }
  struct sockaddr_un *un = (struct sockaddr_un *)out;
  un->sun_family = AF_UNIX;
  int abstract = !strcmp(argv[2], "abstract");
  strncpy(un->sun_path + abstract, argv[3], sizeof un->sun_path - 1 - abstract);
  return offsetof(struct sockaddr_un, sun_path) + abstract + strlen(argv[3]);
}

static int talk(char **argv) {
  struct sockaddr_storage addr;
  socklen_t len = address(argv, &addr);
  int fd = socket(addr.ss_family, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return printf("socket errno %d\n", errno), 1;
  if (!(fcntl(fd, F_GETFD) & FD_CLOEXEC)) return printf("no FD_CLOEXEC\n"), 1;
  if (connect(fd, (struct sockaddr *)&addr, len) < 0) return printf("connect errno %d\n", errno), 1;
  struct iovec iov[] = {{"he", 2}, {"", 0}, {"llo\n", 4}};
  struct msghdr msg = {.msg_iov = iov, .msg_iovlen = 3};
  printf("sent %d\n", (int)sendmsg(fd, &msg, MSG_NOSIGNAL));
  char buf[256];
  ssize_t n = read(fd, buf, sizeof buf);
  printf("read %.*s\n", (int)(n > 0 ? n : 0), buf);
  close(fd);
  return 0;
}

static int socket_errors(void) {
  struct sockaddr_storage addr = {.ss_family = AF_INET6};
  struct iovec iov = {"x", 1};
  struct msghdr msg = {.msg_iov = &iov, .msg_iovlen = 1};
  int file = open("/dev/null", O_RDWR);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("inet6 %d\n", errno_of(socket(AF_INET6, SOCK_STREAM, 0)));
  printf("dgram %d\n", errno_of(socket(AF_UNIX, SOCK_DGRAM, 0)));
  printf("badf %d\n", errno_of(connect(99, (struct sockaddr *)&addr, sizeof addr)));
  printf("notsock %d\n", errno_of(connect(file, (struct sockaddr *)&addr, sizeof addr)));
  printf("sendmsg notsock %d\n", errno_of(sendmsg(file, &msg, 0)));
  printf("family %d\n", errno_of(connect(fd, (struct sockaddr *)&addr, sizeof addr)));
  printf("short %d\n", errno_of(connect(fd, (struct sockaddr *)&addr, 1)));
  printf("unconnected %d\n", errno_of(sendmsg(fd, &msg, MSG_NOSIGNAL)));
  printf("oob %d\n", errno_of(sendmsg(fd, &msg, MSG_OOB)));
  msg.msg_iovlen = -1;
  printf("negative count %d\n", errno_of(sendmsg(fd, &msg, MSG_NOSIGNAL)));
  msg.msg_iovlen = 1;
  char control[16];
  msg.msg_control = control;
  msg.msg_controllen = sizeof control;
  printf("control %d\n", errno_of(sendmsg(fd, &msg, 0)));
  return 0;
}

static int mounts(char **argv) {
  int r = !strcmp(argv[1], "mount")
              ? slicc_mount_js(argv[2], argv[3], argv[4], strtoul(argv[5], NULL, 0), argv[6])
              : slicc_umount2_js(argv[2], strtoul(argv[3], NULL, 0));
  printf("%d\n", -r);
  return r != 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc < 2) return 2;
  if (!strcmp(argv[1], "mount") && argc == 7) return mounts(argv);
  if (!strcmp(argv[1], "umount") && argc == 4) return mounts(argv);
  if (!strcmp(argv[1], "nullmount")) return printf("%d %d\n", -slicc_mount_js(0, 0, 0, 0, 0), -slicc_umount2_js(0, 0)), 0;
  if (!strcmp(argv[1], "badmount")) return printf("%d\n", -slicc_mount_js("none", "\xff", "tmpfs", 0, "")), 0;
  if (!strcmp(argv[1], "usage") && argc == 4) return usage(argv[2], argv[3]);
  if (!strcmp(argv[1], "fdusage") && argc == 3) {
    struct statfs s;
    return show("fd", fstatfs(atoi(argv[2]), &s), &s);
  }
  if (!strcmp(argv[1], "system") && argc > 2) return run(argc, argv);
  if (!strcmp(argv[1], "shell")) return printf("%d\n", system(NULL)), 0;
  if (!strcmp(argv[1], "talk") && argc >= 4) return talk(argv);
  if (!strcmp(argv[1], "socketerrors")) return socket_errors();
  return 2;
}
