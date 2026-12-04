#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

__attribute__((import_module("slicc"), import_name("sigmask_epoll_wait")))
int32_t k_epoll_wait(uint32_t lo, uint32_t hi, int32_t epfd, void *events, int32_t max, int64_t timeout_ns, uint32_t *nevents);

static volatile sig_atomic_t handled;
static void on_usr1(int sig) {
  (void)sig;
  handled++;
}

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

static int alrm_pending(void) {
  sigset_t pending;
  sigpending(&pending);
  return sigismember(&pending, SIGALRM);
}

static void arm_100ms(void) {
  struct itimerval it = {.it_value = {.tv_usec = 100000}};
  setitimer(ITIMER_REAL, &it, NULL);
}

static size_t slurp(const char *path, char *buf, size_t size) {
  FILE *f = fopen(path, "r");
  size_t n = f ? fread(buf, 1, size - 1, f) : 0;
  if (f) fclose(f);
  buf[n] = 0;
  return n;
}

static int seen_waiting(pid_t pid) {
  char status[64], stat[64], buf[2048];
  snprintf(status, sizeof status, "/proc/%d/status", (int)pid);
  snprintf(stat, sizeof stat, "/proc/%d/task/1/stat", (int)pid);
  for (int i = 0; i < 3000; i++) {
    slurp(status, buf, sizeof buf);
    char *blk = strstr(buf, "SigBlk:\t");
    unsigned long long mask = blk ? strtoull(blk + 8, NULL, 16) : ~0ULL;
    if (!(mask & (1ULL << (SIGALRM - 1)))) {
      slurp(stat, buf, sizeof buf);
      char *close = strrchr(buf, ')');
      if (close && close[1] == ' ' && close[2] == 'S') return 1;
    }
    usleep(1000);
  }
  return 0;
}

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  struct sigaction sa = {0};
  sa.sa_handler = on_usr1;
  sigaction(SIGUSR1, &sa, NULL);
  sigaction(SIGALRM, &sa, NULL);
  sigset_t usr1;
  sigemptyset(&usr1);
  sigaddset(&usr1, SIGUSR1);
  sigaddset(&usr1, SIGALRM);
  sigprocmask(SIG_BLOCK, &usr1, NULL);
  int fds[2];
  pipe(fds);
  int ep = epoll_create1(0);
  struct epoll_event ev = {.events = EPOLLIN, .data.fd = fds[0]};
  epoll_ctl(ep, EPOLL_CTL_ADD, fds[0], &ev);
  uint8_t events[4 * 32];
  uint32_t n = 99;
  const uint32_t usr1_lo = 1u << (SIGUSR1 - 1);
  const uint32_t both_lo = usr1_lo | 1u << (SIGALRM - 1);

  kill(getpid(), SIGUSR1);
  long long start = now_ms();
  int e = k_epoll_wait(0, 0, ep, events, 4, -1, &n);
  printf("pending SIGUSR1, unblocked by the call: %s, handled %d, events %u, %s\n", e ? strerror(e) : "ok",
         (int)handled, n, now_ms() - start < 1000 ? "at once" : "late");

  start = now_ms();
  n = 99;
  e = k_epoll_wait(usr1_lo, 0, ep, events, 4, 200000000LL, &n);
  long long took = now_ms() - start;
  printf("nothing ready, 200 ms: %s, events %u, %s\n", e ? strerror(e) : "ok", n,
         took >= 200 && took < 1000 ? "on time" : "off");

  int before = handled;
  start = now_ms();
  arm_100ms();
  long long armed = now_ms() - start;
  int early = alrm_pending();
  long long called = now_ms() - start;
  n = 99;
  e = k_epoll_wait(0, 0, ep, events, 4, -1, &n);
  took = now_ms() - start;
  printf("SIGALRM from a 100 ms timer, unblocked by the call: %s, handled %d, events %u, ", e ? strerror(e) : "ok",
         (int)handled - before, n);
  if (took >= 100 && took < 1000)
    printf("on time\n");
  else
    printf("%s, %lld ms from arming, armed by %lld ms, called at %lld ms, %s before the call\n",
           took < 100 ? "early" : "late", took, armed, called, early ? "pending" : "not pending");

  before = handled;
  start = now_ms();
  arm_100ms();
  int blocked = 1;
  for (int i = 0; i < 20 && !alrm_pending(); i++) {
    n = 99;
    e = k_epoll_wait(both_lo, 0, ep, events, 4, 50000000LL, &n);
    if (e || n) blocked = 0;
  }
  long long seen = now_ms() - start;
  int pending = alrm_pending();
  printf("SIGALRM from a 100 ms timer while the call's mask blocks it: %s, handled %d, %s\n",
         blocked ? "ok, events 0" : "ended", (int)handled - before,
         !pending ? "not pending" : seen >= 100 ? "pending" : "pending early");
  start = now_ms();
  n = 99;
  e = k_epoll_wait(0, 0, ep, events, 4, -1, &n);
  printf("SIGALRM pending before the call, unblocked by it: %s, handled %d, events %u, %s\n",
         e ? strerror(e) : "ok", (int)handled - before, n, now_ms() - start < 1000 ? "at once" : "late");

  before = handled;
  int report[2];
  pipe(report);
  pid_t parent = getpid();
  pid_t child = fork();
  if (child == 0) {
    char waiting = seen_waiting(parent) ? 'y' : 'n';
    kill(parent, SIGALRM);
    write(report[1], &waiting, 1);
    _exit(0);
  }
  early = alrm_pending();
  n = 99;
  e = k_epoll_wait(0, 0, ep, events, 4, -1, &n);
  char waiting = 'n';
  read(report[0], &waiting, 1);
  int status;
  waitpid(child, &status, 0);
  close(report[0]);
  close(report[1]);
  printf("SIGALRM sent once the call waits with it unblocked: %s, handled %d, events %u, %s before the call, %s\n",
         e ? strerror(e) : "ok", (int)handled - before, n, early ? "pending" : "not pending",
         waiting == 'y' ? "seen waiting" : "never seen waiting");

  write(fds[1], "x", 1);
  n = 0;
  e = k_epoll_wait(usr1_lo, 0, ep, events, 4, 0, &n);
  printf("one ready: %s, events %u\n", e ? strerror(e) : "ok", n);

  kill(getpid(), SIGUSR1);
  sigset_t pending_set;
  sigpending(&pending_set);
  printf("after the call SIGUSR1 is blocked again: %s, handled %d\n",
         sigismember(&pending_set, SIGUSR1) ? "pending" : "not pending", (int)handled);
  return 0;
}
