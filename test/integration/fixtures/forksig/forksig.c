#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t caught;

static void handler(int sig) { caught += sig == SIGUSR1; }

static void *forks(void *arg) {
  pid_t pid = fork();
  if (pid == 0) {
    struct sigaction sa;
    sigset_t blocked, pending;
    usleep(20000);
    sigaction(SIGUSR2, NULL, &sa);
    pthread_sigmask(SIG_SETMASK, NULL, &blocked);
    sigpending(&pending);
    printf("child: USR1 caught %d, USR2 %s, TERM %s and %s\n", (int)caught, sa.sa_handler == SIG_IGN ? "ignored" : "not ignored",
           sigismember(&blocked, SIGTERM) ? "blocked" : "not blocked", sigismember(&pending, SIGTERM) ? "pending" : "not pending");
    _exit(0);
  }
  if (pid < 0) {
    perror("fork");
    return arg;
  }
  int status = 0;
  waitpid(pid, &status, 0);
  printf("parent: exited %d, signal %d\n", WEXITSTATUS(status), WTERMSIG(status));
  return arg;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  sigset_t term;
  sigemptyset(&term);
  sigaddset(&term, SIGTERM);
  signal(SIGUSR1, handler);
  signal(SIGUSR2, SIG_IGN);
  pthread_sigmask(SIG_BLOCK, &term, NULL);
  if (argc > 1 && !strcmp(argv[1], "thread")) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, forks, NULL)) return 1;
    pthread_join(thread, NULL);
  } else {
    forks(NULL);
  }
  return 0;
}
