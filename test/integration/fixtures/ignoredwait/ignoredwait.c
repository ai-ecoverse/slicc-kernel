#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int ends[2];
static _Atomic int handled;
static pthread_t first;

static void handler(int sig) {
  (void)sig;
  handled += pthread_equal(pthread_self(), first) ? 1 : 100;
}

static void waits(pid_t pid) {
  int status = 0;
  if (waitpid(pid, &status, 0) == pid) printf("waitpid %d\n", WEXITSTATUS(status));
  else printf("waitpid %s\n", errno == EINTR ? "EINTR" : strerror(errno));
}

static void reads(void) {
  char byte = 0;
  ssize_t n = read(ends[0], &byte, 1);
  if (n == 1) printf("read %c\n", byte);
  else printf("read %s\n", n < 0 && errno == EINTR ? "EINTR" : "failed");
}

static void *waiter(void *arg) {
  waits((pid_t)(intptr_t)arg);
  return NULL;
}

static void *reader(void *arg) {
  reads();
  return arg;
}

static double now(void) {
  struct timespec at;
  clock_gettime(CLOCK_MONOTONIC, &at);
  return at.tv_sec * 1e3 + at.tv_nsec / 1e6;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  const char *where = argc > 1 ? argv[1] : "";
  int reading = argc > 2 && !strcmp(argv[2], "read");
  int ms = argc > 3 ? atoi(argv[3]) : 0;
  int catching = argc > 4 && !strcmp(argv[4], "catch");
  first = pthread_self();
  if (catching) sigaction(SIGUSR1, &(struct sigaction){.sa_handler = handler}, NULL);
  if (pipe(ends)) return 1;
  pid_t pid = fork();
  if (pid < 0) return 2;
  if (pid == 0) {
    for (double end = now() + ms; now() < end;) usleep(1000);
    _exit(write(ends[1], "x", 1) == 1 ? 7 : 8);
  }
  if (!strcmp(where, "thread")) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, reading ? reader : waiter, (void *)(intptr_t)pid)) return 3;
    pthread_join(thread, NULL);
  } else {
    printf("ready\n");
    for (double end = now() + ms / 2; now() < end;);
    if (reading) reads();
    else waits(pid);
  }
  if (reading) waits(pid);
  if (catching) printf("handled %d\n", (int)handled);
  return 0;
}
