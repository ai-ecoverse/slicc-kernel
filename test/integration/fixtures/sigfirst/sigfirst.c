#include <errno.h>
#include <sys/select.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

__attribute__((import_module("wasix_32v1"), import_name("thread_signal")))
int32_t k_thread_signal(int32_t tid, int32_t sig);
__attribute__((import_module("wasix_32v1"), import_name("thread_id")))
int32_t k_thread_id(int32_t *tid);

static _Atomic int on_first, on_other, code, ready, over, shown, result;
static pthread_t first;
static int32_t first_tid;

static void handler(int sig, siginfo_t *info, void *context) {
  (void)sig, (void)context;
  code = info->si_code;
  if (pthread_equal(pthread_self(), first)) on_first++;
  else on_other++;
}

static void mask(int how, int sig) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, sig);
  pthread_sigmask(how, &set, NULL);
}

static int pending(int sig) {
  sigset_t set;
  sigpending(&set);
  return sigismember(&set, sig);
}

static int timedwait(int sig, int ms) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, sig);
  struct timespec limit = {ms / 1000, ms % 1000 * 1000000L};
  int took;
  do took = sigtimedwait(&set, NULL, &limit);
  while (took < 0 && errno == EINTR);
  return took == sig;
}

static void *sleeps(void *arg) {
  ready = 1;
  while (!over) usleep(500000);
  return arg;
}

static void *polls(void *arg) {
  ready = 1;
  while (!over) {
    shown |= pending((int)(long)arg);
    usleep(1000);
  }
  return arg;
}

static void *waits(void *arg) {
  int sig = (int)(long)arg;
  mask(SIG_BLOCK, sig);
  ready = 1;
  result = timedwait(sig, 500);
  return NULL;
}

static void *sends(void *arg) {
  usleep(100000);
  k_thread_signal(first_tid, (int)(long)arg);
  return sleeps(NULL);
}

static pthread_t other;

static int start(void *(*run)(void *), int sig) {
  ready = over = 0;
  if (pthread_create(&other, NULL, run, (void *)(long)sig)) return 1;
  while (!ready) usleep(1000);
  usleep(50000);
  return 0;
}

static void stop(void) {
  over = 1;
  pthread_join(other, NULL);
}

static void report(const char *what, int sig) {
  usleep(200000);
  int held = pending(sig), early = on_first, others = on_other;
  mask(SIG_UNBLOCK, sig);
  printf("%s: %s, handled while blocked %d, after unblocking %d by the first thread, %d by another%s\n", what,
         held ? "pending" : "not pending", early + others, on_first, on_other, code == SI_TKILL ? ", SI_TKILL" : "");
  on_first = on_other = code = 0;
}

static int blocked(void) {
  mask(SIG_BLOCK, SIGUSR1);
  k_thread_signal(first_tid, SIGUSR1);
  report("alone", SIGUSR1);
  if (start(sleeps, 0)) return 3;
  mask(SIG_BLOCK, SIGUSR1);
  k_thread_signal(first_tid, SIGUSR1);
  report("another thread sleeps", SIGUSR1);
  stop();
  if (start(polls, SIGUSR1)) return 3;
  mask(SIG_BLOCK, SIGUSR1);
  k_thread_signal(first_tid, SIGUSR1);
  report("another thread makes calls", SIGUSR1);
  stop();
  printf("its sigpending %s it\n", shown ? "shows" : "does not show");
  mask(SIG_BLOCK, SIGUSR1);
  if (start(sends, SIGUSR1)) return 3;
  mask(SIG_BLOCK, SIGUSR1);
  report("another thread sends it", SIGUSR1);
  stop();
  return 0;
}

static int both(void) {
  if (start(sleeps, 0)) return 3;
  mask(SIG_BLOCK, SIGUSR1);
  k_thread_signal(first_tid, SIGUSR1);
  kill(getpid(), SIGUSR1);
  usleep(200000);
  int early = on_first, others = on_other;
  mask(SIG_UNBLOCK, SIGUSR1);
  printf("one to the first thread, one to the process: while blocked %d and %d, in the end %d and %d\n", early, others, on_first, on_other);
  stop();
  return 0;
}

static int wakes(void) {
  sigset_t none;
  sigemptyset(&none);
  mask(SIG_BLOCK, SIGUSR1);
  if (pthread_create(&other, NULL, sends, (void *)(long)SIGUSR1)) return 3;
  int polled = pselect(0, NULL, NULL, NULL, &(struct timespec){20, 0}, &none);
  printf("pselect %s, handled %d by the first thread, %d by another\n", polled < 0 && errno == EINTR ? "EINTR" : "ended", on_first, on_other);
  stop();
  mask(SIG_UNBLOCK, SIGUSR1);
  if (pthread_create(&other, NULL, sends, (void *)(long)SIGUSR1)) return 3;
  int slept = usleep(900000);
  printf("usleep %s, handled %d by the first thread, %d by another\n", slept < 0 && errno == EINTR ? "EINTR" : "ended", on_first, on_other);
  stop();
  return 0;
}

static int broken(void) {
  int ends[2];
  if (pipe(ends) || start(sleeps, 0)) return 3;
  close(ends[0]);
  mask(SIG_BLOCK, SIGPIPE);
  int wrote = write(ends[1], "x", 1);
  printf("write %s\n", wrote < 0 && errno == EPIPE ? "EPIPE" : "ok");
  report("SIGPIPE", SIGPIPE);
  stop();
  return 0;
}

static int waited(void) {
  static const int sigs[] = {SIGUSR1, SIGTERM};
  for (int i = 0; i < 2; i++) {
    int sig = sigs[i];
    mask(SIG_BLOCK, sig);
    if (start(waits, sig)) return 3;
    k_thread_signal(first_tid, sig);
    pthread_join(other, NULL);
    printf("%d: another thread's sigtimedwait %s, ", sig, result ? "took it" : "timed out");
    printf("the first thread's %s\n", timedwait(sig, 100) ? "took it" : "timed out");
  }
  for (int i = 0; i < 2; i++) {
    int sig = sigs[i];
    if (start(waits, sig)) return 3;
    kill(getpid(), sig);
    pthread_join(other, NULL);
    printf("%d to the process: another thread's sigtimedwait %s\n", sig, result ? "took it" : "timed out");
  }
  return 0;
}

static int fatal(void) {
  if (start(sleeps, 0)) return 3;
  mask(SIG_BLOCK, SIGTERM);
  k_thread_signal(first_tid, SIGTERM);
  usleep(400000);
  printf("alive, SIGTERM %s\n", pending(SIGTERM) ? "pending" : "not pending");
  fflush(stdout);
  mask(SIG_UNBLOCK, SIGTERM);
  usleep(400000);
  printf("alive after unblocking\n");
  return 0;
}

static const char *aim;

static void *holds(void *arg) {
  int32_t tid;
  k_thread_id(&tid);
  k_thread_signal(tid, SIGTERM);
  return sleeps(arg);
}

static void *execs(void *arg) {
  int32_t tid;
  k_thread_id(&tid);
  if (!strcmp(aim, "first")) k_thread_signal(first_tid, SIGTERM);
  if (!strcmp(aim, "own")) k_thread_signal(tid, SIGTERM);
  if (!strcmp(aim, "process")) kill(getpid(), SIGTERM);
  if (!strcmp(aim, "other")) start(holds, 0);
  execlp("sigfirst", "sigfirst", "after", NULL);
  return arg;
}

static int replaced(const char *to, int threaded) {
  pthread_t runs;
  aim = to;
  mask(SIG_BLOCK, SIGTERM);
  if (threaded && !pthread_create(&runs, NULL, execs, NULL)) pthread_join(runs, NULL);
  else execs(NULL);
  return 3;
}

static int after(void) {
  printf("SIGTERM %s\n", pending(SIGTERM) ? "pending" : "not pending");
  fflush(stdout);
  mask(SIG_UNBLOCK, SIGTERM);
  printf("alive\n");
  return 0;
}

int main(int argc, char **argv) {
  first = pthread_self();
  k_thread_id(&first_tid);
  struct sigaction sa = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO};
  sigaction(SIGUSR1, &sa, NULL);
  sigaction(SIGPIPE, &sa, NULL);
  const char *mode = argc > 1 ? argv[1] : "";
  if (!strcmp(mode, "blocked")) return blocked();
  if (!strcmp(mode, "both")) return both();
  if (!strcmp(mode, "wakes")) return wakes();
  if (!strcmp(mode, "broken")) return broken();
  if (!strcmp(mode, "waited")) return waited();
  if (!strcmp(mode, "fatal")) return fatal();
  if (!strcmp(mode, "exec") && argc > 2) return replaced(argv[2], 0);
  if (!strcmp(mode, "thread-exec") && argc > 2) return replaced(argv[2], 1);
  if (!strcmp(mode, "after")) return after();
  return 2;
}
