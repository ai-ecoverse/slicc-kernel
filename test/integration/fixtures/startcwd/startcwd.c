#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static char seen[4096];
static int seen_errno;
static int seen_dir;

__attribute__((constructor)) static void look(void) {
  struct stat st;
  if (!getcwd(seen, sizeof seen)) seen_errno = errno;
  seen_dir = stat(seen, &st) == 0 && S_ISDIR(st.st_mode) && chdir(".") == 0;
}

int main(int argc, char **argv) {
  char now[4096] = "";
  int now_errno = getcwd(now, sizeof now) ? 0 : errno;
  printf("constructor %s\n", seen_errno ? strerror(seen_errno) : seen);
  printf("main %s\n", now_errno ? strerror(now_errno) : now);
  printf("directory %d\n", seen_dir);
  if (argc == 3 && strcmp(argv[1], "create") == 0) {
    int fd = open(argv[2], O_CREAT | O_EXCL | O_WRONLY, 0644);
    if (fd < 0) return perror(argv[2]), 1;
    close(fd);
  }
  if (argc == 3 && strcmp(argv[1], "remove") == 0) {
    struct stat st;
    if (chdir("/") || rmdir(argv[2])) return perror(argv[2]), 1;
    printf("removed %d\n", stat(argv[2], &st) != 0 && errno == ENOENT);
  }
  return 0;
}
