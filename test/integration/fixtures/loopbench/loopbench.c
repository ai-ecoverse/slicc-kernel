typedef unsigned int u32;
typedef unsigned char u8;
volatile int flag;
static u32 table[256];
static u8 data[1 << 16];
static char sieve_buf[1 << 22];
static int cols[32];

__attribute__((export_name("spin"))) int spin(int n) {
  int i = 0;
  while (!flag && i < n) i++;
  return i;
}

__attribute__((export_name("crc"))) u32 crc(int reps) {
  for (u32 i = 0; i < 256; i++) {
    u32 c = i;
    for (int k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
    table[i] = c;
  }
  for (int i = 0; i < (int)sizeof data; i++) data[i] = (u8)(i * 31 + 7);
  u32 c = 0xFFFFFFFFu;
  for (int r = 0; r < reps; r++)
    for (int i = 0; i < (int)sizeof data; i++) c = table[(c ^ data[i]) & 0xFF] ^ (c >> 8);
  return c ^ 0xFFFFFFFFu;
}

__attribute__((export_name("sieve"))) int sieve(int reps) {
  int count = 0;
  for (int r = 0; r < reps; r++) {
    int n = sizeof sieve_buf;
    for (int i = 0; i < n; i++) sieve_buf[i] = 1;
    for (int i = 2; i * i < n; i++)
      if (sieve_buf[i])
        for (int j = i * i; j < n; j += i) sieve_buf[j] = 0;
    count = 0;
    for (int i = 2; i < n; i++) count += sieve_buf[i];
  }
  return count;
}

static int ok(int row, int col) {
  for (int r = 0; r < row; r++) {
    int c = cols[r];
    if (c == col || c - col == r - row || c - col == row - r) return 0;
  }
  return 1;
}

static int place(int row, int n) {
  if (row == n) return 1;
  int total = 0;
  for (int col = 0; col < n; col++) {
    if (ok(row, col)) {
      cols[row] = col;
      total += place(row + 1, n);
    }
  }
  return total;
}

__attribute__((export_name("queens"))) int queens(int n) { return place(0, n); }

__attribute__((export_name("fib"))) int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
