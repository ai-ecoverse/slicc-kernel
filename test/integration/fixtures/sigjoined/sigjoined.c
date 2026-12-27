#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static _Atomic int handled, on_main, ready, over;
static pthread_t first;

static void handler(int sig) {
  (void)sig;
  if (pthread_equal(pthread_self(), first)) on_main++;
  handled++;
}

static void *brief(void *arg) { return arg; }

static void one(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, brief, NULL)) exit(3);
  pthread_join(thread, NULL);
}

static void mask(int how, int sig) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, sig);
  pthread_sigmask(how, &set, NULL);
}

static int waits(int sig) {
  sigset_t set;
  sigpending(&set);
  return sigismember(&set, sig);
}

static int joined(int count) {
  int after = 0, still = 0, early = 0, late = 0;
  for (int i = 0; i < count; i++) {
    one();
    handled = 0;
    mask(SIG_BLOCK, SIGUSR1);
    kill(getpid(), SIGUSR1);
    after += waits(SIGUSR1);
    one();
    still += waits(SIGUSR1);
    early += handled;
    handled = 0;
    mask(SIG_UNBLOCK, SIGUSR1);
    late += handled;
  }
  printf("%d sent, %d pending, %d after another thread, %d handled before unblocking, %d after\n", count, after, still, early, late);
  return 0;
}

static int fatal(int count) {
  int after = 0, taken = 0, sig;
  sigset_t term;
  sigemptyset(&term);
  sigaddset(&term, SIGTERM);
  for (int i = 0; i < count; i++) {
    one();
    mask(SIG_BLOCK, SIGTERM);
    kill(getpid(), SIGTERM);
    after += waits(SIGTERM);
    one();
    if (waits(SIGTERM) && !sigwait(&term, &sig)) taken++;
    mask(SIG_UNBLOCK, SIGTERM);
  }
  printf("%d sent, %d pending, %d taken by sigwait\n", count, after, taken);
  return 0;
}

static void *unblocks(void *arg) {
  mask(SIG_UNBLOCK, SIGUSR1);
  return arg;
}

static void *churns(void *arg) {
  while (!over) {
    pthread_t threads[4];
    int n = 0;
    while (n < 4 && !pthread_create(&threads[n], NULL, unblocks, NULL)) n++;
    while (n) pthread_join(threads[--n], NULL);
  }
  return arg;
}

static int sent(int count, int pause) {
  int kept = 0;
  for (; kept < count; kept++) {
    int before = handled;
    usleep(pause);
    kill(getpid(), SIGUSR1);
    for (int n = 0; n < 10000 && handled == before; n++) usleep(1000);
    if (handled == before) break;
  }
  return kept;
}

static int churn(int count) {
  pthread_t thread;
  mask(SIG_BLOCK, SIGUSR1);
  if (pthread_create(&thread, NULL, churns, NULL)) return 3;
  int kept = sent(count, 0);
  over = 1;
  pthread_join(thread, NULL);
  printf("%d sent, %d handled while threads end, %d by main\n", count, kept, on_main);
  return 0;
}

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cond = PTHREAD_COND_INITIALIZER;

static void *sleeps(void *arg) {
  while (!over) sleep(100);
  return arg;
}

static void *parks(void *arg) {
  pthread_mutex_lock(&lock);
  while (!over) pthread_cond_wait(&cond, &lock);
  pthread_mutex_unlock(&lock);
  return arg;
}

static int parked(int count) {
  int kept[2];
  for (int i = 0; i < 2; i++) {
    pthread_t thread;
    over = 0;
    mask(SIG_UNBLOCK, SIGUSR1);
    if (pthread_create(&thread, NULL, i ? parks : sleeps, NULL)) return 3;
    mask(SIG_BLOCK, SIGUSR1);
    kept[i] = sent(count, 20000);
    pthread_mutex_lock(&lock);
    over = 1;
    pthread_cond_signal(&cond);
    pthread_mutex_unlock(&lock);
    kill(getpid(), SIGUSR1);
    pthread_join(thread, NULL);
  }
  printf("%d sent, %d handled by a sleeping thread, %d by one that waits on a condition\n", count, kept[0], kept[1]);
  return 0;
}

static void *spins(void *arg) {
  ready = 1;
  while (!over);
  return arg;
}

static int spin(void) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, spins, NULL)) return 3;
  mask(SIG_BLOCK, SIGTERM);
  while (!ready) usleep(1000);
  kill(getpid(), SIGTERM);
  sleep(20);
  printf("still running after SIGTERM\n");
  return 0;
}

static void *naps(void *arg) {
  while (!over) usleep(100);
  return arg;
}

static void *sends(void *arg) {
  usleep(300000);
  kill(getpid(), (int)(long)arg);
  return NULL;
}

static int waited(int count) {
  int taken = 0, sig;
  pthread_t free, sender;
  if (pthread_create(&free, NULL, naps, NULL)) return 3;
  mask(SIG_BLOCK, SIGUSR1);
  mask(SIG_BLOCK, SIGTERM);
  for (int i = 0; i < count; i++) {
    int sent = i % 2 ? SIGTERM : SIGUSR1;
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, sent);
    if (pthread_create(&sender, NULL, sends, (void *)(long)sent)) return 3;
    if (!sigwait(&set, &sig) && sig == sent) taken++;
    pthread_join(sender, NULL);
  }
  over = 1;
  pthread_join(free, NULL);
  printf("%d sent, %d taken by sigwait, %d handled\n", count, taken, handled);
  return 0;
}

int main(int argc, char **argv) {
  first = pthread_self();
  struct sigaction sa = {.sa_handler = handler, .sa_flags = SA_RESTART};
  sigaction(SIGUSR1, &sa, NULL);
  const char *mode = argc > 1 ? argv[1] : "";
  int count = argc > 2 ? atoi(argv[2]) : 0;
  if (!strcmp(mode, "joined")) return joined(count);
  if (!strcmp(mode, "fatal")) return fatal(count);
  if (!strcmp(mode, "churn")) return churn(count);
  if (!strcmp(mode, "parked")) return parked(count);
  if (!strcmp(mode, "spin")) return spin();
  if (!strcmp(mode, "waited")) return waited(count);
  return 2;
}
