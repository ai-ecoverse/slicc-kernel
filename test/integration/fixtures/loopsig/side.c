#include <signal.h>

int loopspin(volatile sig_atomic_t *flag) {
  while (!*flag) {
  }
  return *flag;
}
