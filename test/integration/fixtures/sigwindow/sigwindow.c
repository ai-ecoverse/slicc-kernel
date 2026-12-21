#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>

extern struct sigaction __sig_actions[_NSIG];

EMSCRIPTEN_KEEPALIVE void slicc_raise(int sig) { raise(sig); }

EMSCRIPTEN_KEEPALIVE int slicc_sig_mask(int which) {
  int mask = 0;
  for (int sig = 1; sig < 32 && sig < _NSIG; sig++) {
    const struct sigaction *a = &__sig_actions[sig];
    int info = a->sa_flags & SA_SIGINFO;
    int caught = info || (a->sa_handler != SIG_DFL && a->sa_handler != SIG_IGN);
    int ignored = !info && a->sa_handler == SIG_IGN;
    int bit = which == 0 ? caught : which == 1 ? ignored : caught && (a->sa_flags & SA_RESTART);
    if (bit) mask |= 1 << sig;
  }
  return mask;
}

#ifdef SLICC_SIGACTION_HOOK
EM_JS(int, slicc_sigaction_js, (int sig), {
  if (Module.sliccKernel && Module.sliccKernel.sigaction) return Module.sliccKernel.sigaction(sig);
  return -52;
});

int __sigaction(int sig, const struct sigaction *restrict sa, struct sigaction *restrict old);

int sigaction(int sig, const struct sigaction *restrict sa, struct sigaction *restrict old) {
  int r = __sigaction(sig, sa, old);
  if (r == 0 && sa) slicc_sigaction_js(sig);
  return r;
}
#endif
#endif

static volatile sig_atomic_t got;

static void on_signal(int sig) { got = sig; }

static void set(int sig, void (*handler)(int)) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = handler;
  sigaction(sig, &sa, NULL);
}

static double now(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec + ts.tv_nsec / 1e9;
}

#define CHUNK 100000

__attribute__((noinline)) static void burn(long n) {
  for (volatile long i = 0; i < n; i++) {
  }
}

static long per_second(void) {
  double start = now();
  double mark = 0;
  long count = 0;
  long marked = 0;
  while (now() - start < 0.6) {
    burn(CHUNK);
    count++;
    if (mark == 0 && now() - start >= 0.3) {
      mark = now();
      marked = count;
    }
  }
  return (long)((count - marked) / (now() - mark));
}

static void spin_for(double seconds, long rate) {
  for (long chunks = (long)(seconds * rate); chunks > 0; chunks--) burn(CHUNK);
}

static void probe(const char *mode, long rate) {
  if (!strcmp(mode, "default")) {
    set(SIGTERM, SIG_IGN);
    printf("ignoring\n");
    set(SIGTERM, SIG_DFL);
  } else {
    printf("before\n");
    set(SIGTERM, !strcmp(mode, "catch") ? on_signal : SIG_IGN);
  }
  spin_for(1.5, rate);
}

#ifndef __EMSCRIPTEN__
#include <pthread.h>

static const char *thread_mode;
static long thread_rate;
static int finished;

static void *on_thread(void *arg) {
  (void)arg;
  probe(thread_mode, thread_rate);
  __atomic_store_n(&finished, 1, __ATOMIC_SEQ_CST);
  return NULL;
}

static int threaded(const char *mode, long rate, int spin) {
  pthread_t thread;
  thread_mode = mode;
  thread_rate = rate;
  if (pthread_create(&thread, NULL, on_thread, NULL)) return 1;
  while (spin && !__atomic_load_n(&finished, __ATOMIC_SEQ_CST)) burn(CHUNK);
  pthread_join(thread, NULL);
  return 0;
}
#endif

static int run(const char *mode, long rate) {
#ifndef __EMSCRIPTEN__
  if (!strncmp(mode, "thread-", 7)) return threaded(mode + 7, rate, 0);
  if (!strncmp(mode, "spin-", 5)) return threaded(mode + 5, rate, 1);
#endif
  probe(mode, rate);
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  const char *mode = argc > 1 ? argv[1] : "ignore";
  long rate = per_second();
  if (run(mode, rate)) return 1;
  printf("after\n");
  printf("caught %d\n", (int)got);
  return 0;
}
