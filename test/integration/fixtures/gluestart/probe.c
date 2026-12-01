#include <stdio.h>
#ifdef WITH_EM_JS
#include <emscripten.h>
EM_JS(int, custom_value, (void), { return 23; });
#endif

int main(void) {
#ifdef WITH_EM_JS
  printf("custom %d\n", custom_value());
#else
  puts("plain");
#endif
  return 0;
}
