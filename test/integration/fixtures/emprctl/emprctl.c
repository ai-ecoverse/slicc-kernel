#include <emscripten.h>
#include <errno.h>

EM_JS(int, slicc_prctl_js, (int option, int arg), {
  const k = Module.sliccKernel;
  return k && k.prctl ? k.prctl(option, arg) : -52;
});

int main(void) {
  if (slicc_prctl_js(3, 0) != 1) return 11;
  if (slicc_prctl_js(4, 0) != 0) return 12;
  if (slicc_prctl_js(3, 0) != 0) return 13;
  if (slicc_prctl_js(4, 1) != 0) return 14;
  if (slicc_prctl_js(3, 0) != 1) return 15;
  if (slicc_prctl_js(4, 2) != -EINVAL) return 16;
  if (slicc_prctl_js(99, 0) != -EINVAL) return 17;
  return 0;
}
