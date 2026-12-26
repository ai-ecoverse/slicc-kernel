#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

__attribute__((import_module("wasix_32v1"), import_name("proc_signal")))
int32_t k_proc_signal(int32_t pid, int32_t sig);
__attribute__((import_module("wasix_32v1"), import_name("thread_signal")))
int32_t k_thread_signal(int32_t tid, int32_t sig);
__attribute__((import_module("wasix_32v1"), import_name("thread_id")))
int32_t k_thread_id(int32_t *tid);

static const char *name(int e) {
  switch (e) {
  case 0:
    return "ok";
  case EINVAL:
    return "EINVAL";
  case EPERM:
    return "EPERM";
  case ESRCH:
    return "ESRCH";
  default:
    return strerror(e);
  }
}

static char state(pid_t pid) {
  char path[32], text[512];
  snprintf(path, sizeof path, "/proc/%d/stat", pid);
  int fd = open(path, O_RDONLY);
  if (fd < 0) return '-';
  ssize_t n = read(fd, text, sizeof text - 1);
  close(fd);
  if (n <= 0) return '-';
  text[n] = 0;
  char *end = strrchr(text, ')');
  return end && end[1] ? end[2] : '-';
}

static pid_t ended_child(int code) {
  pid_t pid = fork();
  if (pid == 0) _exit(code);
  for (int i = 0; i < 2000 && state(pid) != 'Z'; i++) usleep(5000);
  return pid;
}

static void reap(pid_t pid) {
  int st = 0;
  if (waitpid(pid, &st, 0) != pid) printf("not a child\n");
  else printf("waited: exited %d, signal %d\n", WEXITSTATUS(st), WTERMSIG(st));
}

static void signals(const char *when, pid_t pid) {
  printf("%s: 0 %s", when, name(k_proc_signal(pid, 0)));
  printf(", TERM %s", name(k_proc_signal(pid, SIGTERM)));
  printf(", KILL %s", name(k_proc_signal(pid, SIGKILL)));
  printf(", 99 %s", name(k_proc_signal(pid, 99)));
  printf(", all %s\n", name(k_proc_signal(-1, 0)));
}

static int child(void) {
  pid_t pid = ended_child(3);
  printf("state %c\n", state(pid));
  signals("ended", pid);
  reap(pid);
  signals("waited for", pid);
  return 0;
}

static void command(const char *when, char **argv, int argc, pid_t pid) {
  char *args[16], text[16];
  snprintf(text, sizeof text, "%d", pid);
  for (int i = 0; i < argc; i++) args[i] = argv[i];
  args[argc] = text;
  args[argc + 1] = NULL;
  pid_t run = fork();
  if (run == 0) {
    int null = open("/dev/null", O_WRONLY);
    dup2(null, 2);
    execvp(args[0], args);
    _exit(127);
  }
  int st = 0;
  waitpid(run, &st, 0);
  printf("%s: %d\n", when, WEXITSTATUS(st));
}

static int hold(int argc, char **argv) {
  pid_t pid = ended_child(3);
  command("ended", argv, argc, pid);
  reap(pid);
  command("waited for", argv, argc, pid);
  return 0;
}

static int park(const char *until) {
  pid_t pid = ended_child(3);
  printf("%d\n", pid);
  while (access(until, F_OK) != 0) usleep(5000);
  reap(pid);
  return 0;
}

static _Atomic int go, tids[2];
static pthread_t main_thread, threads[2];
static int from_thread[2];

static void *worker(void *arg) {
  int n = (int)(intptr_t)arg, tid = 0;
  k_thread_id(&tid);
  tids[n] = tid;
  while (!go) usleep(1000);
  if (n == 0) {
    from_thread[0] = pthread_kill(main_thread, 0);
    from_thread[1] = pthread_kill(threads[1], 0);
    go = 2;
  }
  while (go < 3) usleep(1000);
  return NULL;
}

static int ended_thread(int tid) {
  int e = 0;
  for (int i = 0; i < 1000 && (e = k_thread_signal(tid, 0)) == 0; i++) usleep(5000);
  return e;
}

static int many(int count) {
  go = 3;
  for (int i = 0; i < count; i++) {
    int e = pthread_create(&threads[1], NULL, worker, (void *)1);
    if (e) return printf("create %d: %s\n", i, name(e)), 1;
    pthread_join(threads[1], NULL);
  }
  printf("%d threads, last ended: %s\n", count, name(ended_thread(tids[1])));
  return 0;
}

static int thread(void) {
  main_thread = pthread_self();
  for (int n = 0; n < 2; n++) {
    int e = pthread_create(&threads[n], NULL, worker, (void *)(intptr_t)n);
    if (e) return printf("create: %s\n", name(e)), 1;
    printf("just created: 0 %s\n", name(pthread_kill(threads[n], 0)));
  }
  while (!tids[0] || !tids[1]) usleep(1000);
  printf("alive: 0 %s, 99 %s\n", name(pthread_kill(threads[0], 0)), name(pthread_kill(threads[0], 99)));
  printf("itself: 0 %s, raise %s\n", name(pthread_kill(pthread_self(), 0)), name(raise(0)));
  go = 1;
  while (go != 2) usleep(1000);
  printf("from a thread: main %s, another %s\n", name(from_thread[0]), name(from_thread[1]));
  go = 3;
  for (int n = 0; n < 2; n++) pthread_join(threads[n], NULL);
  printf("ended: %s %s\n", name(ended_thread(tids[0])), name(ended_thread(tids[1])));
  printf("never started: %s %s %s\n", name(k_thread_signal(999, 0)), name(k_thread_signal(0, 0)), name(k_thread_signal(-1, 0)));
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  const char *mode = argc > 1 ? argv[1] : "";
  if (!strcmp(mode, "child")) return child();
  if (!strcmp(mode, "hold")) return hold(argc - 2, argv + 2);
  if (!strcmp(mode, "park")) return park(argv[2]);
  if (!strcmp(mode, "thread")) return thread();
  if (!strcmp(mode, "many")) return many(atoi(argv[2]));
  return 2;
}
