#ifdef __PIC__
#include <dlfcn.h>
#endif
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t got;
static volatile sig_atomic_t on_worker;
static volatile int ready;
static pthread_t worker_thread;

static void on_signal(int sig) {
  got = sig;
  on_worker = pthread_equal(pthread_self(), worker_thread);
}

static void catch_signal(int sig) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_signal;
  sigaction(sig, &sa, NULL);
}

static void set_mask(int how, int sig) {
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, sig);
  pthread_sigmask(how, &set, NULL);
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

static void spin(void) {
  while (!got) {
  }
}

static void *worker(void *arg) {
  (void)arg;
  set_mask(SIG_UNBLOCK, SIGALRM);
  ready = 1;
  spin();
  return NULL;
}

static int alarmed(void) {
  catch_signal(SIGALRM);
  alarm(1);
  spin();
  printf("the loop ended on signal %d\n", (int)got);
  return 0;
}

static int killed(void) {
  catch_signal(SIGTERM);
  printf("spinning\n");
  spin();
  printf("the loop ended on signal %d\n", (int)got);
  return 0;
}

static int threaded(void) {
  catch_signal(SIGALRM);
  set_mask(SIG_BLOCK, SIGALRM);
  pthread_create(&worker_thread, NULL, worker, NULL);
  while (!ready) usleep(1000);
  alarm(1);
  pthread_join(worker_thread, NULL);
  printf("the thread's loop ended on signal %d, %s\n", (int)got,
         on_worker ? "handled on the thread" : "handled elsewhere");
  return 0;
}

static int masked(void) {
  catch_signal(SIGALRM);
  long rate = per_second();
  set_mask(SIG_BLOCK, SIGALRM);
  alarm(1);
  spin_for(3, rate);
  int during = got;
  set_mask(SIG_UNBLOCK, SIGALRM);
  printf("during the loop %d, after unblocking %d\n", during, (int)got);
  return 0;
}

static int late(void) {
  catch_signal(SIGALRM);
  long rate = per_second();
  alarm(1);
  spin_for(3, rate);
  int during = got;
  printf("during the loop %d, ", during);
  printf("after a call %d\n", (int)got);
  return 0;
}

static int forked(void) {
  catch_signal(SIGALRM);
  pid_t child = fork();
  if (child == 0) {
    alarm(1);
    spin();
    _exit(got);
  }
  int status = 0;
  waitpid(child, &status, 0);
  printf("the child's loop ended on signal %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : -1);
  return 0;
}

static int ignored(void) {
  signal(SIGALRM, SIG_IGN);
  long rate = per_second();
  alarm(1);
  spin_for(2, rate);
  printf("still running after an ignored SIGALRM\n");
  return 0;
}

#ifdef __PIC__
static int library(const char *path) {
  void *lib = dlopen(path, RTLD_NOW);
  int (*loop)(volatile sig_atomic_t *) =
      lib ? (int (*)(volatile sig_atomic_t *))dlsym(lib, "loopspin") : NULL;
  if (!loop) {
    printf("dlopen: %s\n", dlerror());
    return 1;
  }
  catch_signal(SIGALRM);
  alarm(1);
  printf("the library's loop ended on signal %d\n", loop(&got));
  return 0;
}
#endif

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  const char *mode = argc > 1 ? argv[1] : "alarm";
  if (!strcmp(mode, "alarm")) return alarmed();
  if (!strcmp(mode, "kill")) return killed();
  if (!strcmp(mode, "thread")) return threaded();
  if (!strcmp(mode, "mask")) return masked();
  if (!strcmp(mode, "late")) return late();
  if (!strcmp(mode, "fork")) return forked();
  if (!strcmp(mode, "ignored")) return ignored();
#ifdef __PIC__
  if (!strcmp(mode, "dlopen") && argc > 2) return library(argv[2]);
#endif
  if (!strcmp(mode, "default")) {
    printf("spinning\n");
    for (;;) {
    }
  }
  fprintf(stderr, "unknown mode %s\n", mode);
  return 2;
}
