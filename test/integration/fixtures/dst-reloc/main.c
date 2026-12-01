extern int side_count;
extern int observed;
int *p = &side_count;

__attribute__((import_module("wasi_snapshot_preview1"), import_name("proc_exit")))
extern void proc_exit(int status);

int main_value(void) {
  return p == &side_count ? *p : -1;
}

void _start(void) {
  proc_exit(main_value() == 41 && observed == 41 ? 0 : 7);
}
