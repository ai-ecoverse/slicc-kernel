extern int main_value(void);
int side_count = 41;
int observed = -1;

__attribute__((constructor)) static void observe(void) {
  observed = main_value();
}
