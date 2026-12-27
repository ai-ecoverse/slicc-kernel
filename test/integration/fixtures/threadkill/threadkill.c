#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((import_module("wasix_32v1"), import_name("thread_signal")))
int32_t k_thread_signal(int32_t tid, int32_t sig);
__attribute__((import_module("wasix_32v1"), import_name("thread_id")))
int32_t k_thread_id(int32_t *tid);

enum { MAX_TID = 4096 };

static _Atomic int go, tids[2], got[MAX_TID], next, rounds, missed;

static int self(void) {
  int tid = 0;
  k_thread_id(&tid);
  return tid;
}

static void handler(int sig) {
  int tid = self();
  if (sig == SIGUSR1 && tid < MAX_TID) got[tid]++;
}

static const char *name(int e) { return e == 0 ? "ok" : e == ESRCH ? "ESRCH" : strerror(e); }

static void *named(void *arg) {
  tids[(intptr_t)arg] = self();
  while (!go) usleep(1000);
  return NULL;
}

static void gone(int tid) {
  for (int i = 0; i < 2000 && k_thread_signal(tid, 0) == 0; i++) usleep(5000);
}

static int ended(void) {
  pthread_t joined, detached;
  pthread_create(&joined, NULL, named, (void *)0);
  pthread_create(&detached, NULL, named, (void *)1);
  pthread_detach(detached);
  while (!tids[0] || !tids[1]) usleep(1000);
  go = 1;
  gone(tids[0]);
  printf("pthread_kill before the join: %s\n", pthread_kill(joined, SIGTERM) == ESRCH ? "ESRCH" : "ok");
  pthread_join(joined, NULL);
  gone(tids[1]);
  pthread_kill(joined, SIGTERM);
  pthread_kill(detached, SIGTERM);
  static const int sigs[] = {SIGUSR1, SIGUSR2, SIGTERM, SIGKILL, SIGSTOP};
  for (int n = 0; n < 2; n++) {
    printf("%s:", n ? "detached" : "joined");
    for (int i = 0; i < 5; i++) printf(" %s", name(k_thread_signal(tids[n], sigs[i])));
    printf("\n");
  }
  usleep(50000);
  printf("main handled %d\n", got[1]);
  return 0;
}

static void *starts(void *arg) {
  int tid = self();
  for (int i = 0; i < 20000 && !got[tid] && !missed; i++) usleep(1000);
  if (!got[tid]) missed = 1;
  rounds++;
  return arg;
}

static void *creates(void *arg) {
  for (int i = 0; i < (int)(intptr_t)arg; i++) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, starts, NULL)) return NULL;
    pthread_join(thread, NULL);
  }
  go = 1;
  return NULL;
}

static int starting(int count, int yield) {
  pthread_t creator;
  pthread_create(&creator, NULL, creates, (void *)(intptr_t)count);
  int sent = 0, handled = 0;
  for (int tid = 3; tid < 3 + count; tid++) {
    while (k_thread_signal(tid, 0) != 0 && !go)
      if (yield) usleep(0);
    if (k_thread_signal(tid, SIGUSR1) == 0) sent++;
    while (rounds < tid - 2 && !go) usleep(1000);
    handled += got[tid];
  }
  pthread_join(creator, NULL);
  printf("%d sent, %d handled by the new thread, %d by another\n", sent, handled, got[1] + got[2]);
  return 0;
}

static void *spins(void *arg) {
  tids[0] = self();
  while (!go);
  return arg;
}

static int ending(int count) {
  int handled = 0, sent = 0, first = 2;
  for (int i = 0; i < count; i++) {
    pthread_t thread;
    go = tids[0] = 0;
    pthread_create(&thread, NULL, spins, NULL);
    while (!tids[0]) usleep(100);
    if (k_thread_signal(tids[0], SIGUSR1) == 0) sent++;
    go = 1;
    pthread_join(thread, NULL);
    handled += got[first + i];
  }
  printf("%d sent, %d handled by the ending thread, %d by main\n", sent, handled, got[1]);
  return 0;
}

static void *brief(void *arg) {
  next = self();
  return arg;
}

static int racing(int count) {
  int sent = 0;
  for (int i = 0; i < count; i++) {
    pthread_t thread;
    pthread_create(&thread, NULL, brief, NULL);
    for (int n = 0; n < 500 && k_thread_signal(2 + i, SIGUSR1) == 0; n++) sent++;
    pthread_join(thread, NULL);
  }
  usleep(50000);
  printf("%s, main handled %d\n", sent ? "sent" : "none sent", got[1]);
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  struct sigaction sa = {.sa_handler = handler, .sa_flags = SA_RESTART};
  sigaction(SIGUSR1, &sa, NULL);
  const char *mode = argc > 1 ? argv[1] : "";
  int count = argc > 2 ? atoi(argv[2]) : 0;
  if (!strcmp(mode, "ended")) return ended();
  if (!strcmp(mode, "starting")) return starting(count, argc > 3);
  if (!strcmp(mode, "ending")) return ending(count);
  if (!strcmp(mode, "racing")) return racing(count);
  return 2;
}
