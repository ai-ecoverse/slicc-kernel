#include <csetjmp>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <stdexcept>
#include <string>
#include <unistd.h>

static void say(const char *text) {
  std::string line = std::string(text) + "\n";
  if (write(1, line.data(), line.size()) != static_cast<ssize_t>(line.size())) _exit(90);
}

static void say(const char *text, int value) {
  char line[128];
  snprintf(line, sizeof line, "%s %d", text, value);
  say(line);
}

struct Left {
  int left = 1;
  virtual ~Left() {}
};

struct Right {
  int right = 2;
  virtual ~Right() {}
};

struct Both : Left, Right {
  int both = 3;
};

struct Counted {
  static int live;
  int id;
  explicit Counted(int id) : id(id) { live++; }
  Counted(const Counted &other) : id(other.id) { live++; }
  ~Counted() {
    live--;
    say("destroy exception", id);
  }
};
int Counted::live = 0;

struct Guard {
  const char *name;
  explicit Guard(const char *name) : name(name) {}
  ~Guard() {
    char line[128];
    snprintf(line, sizeof line, "~%s uncaught %d", name, std::uncaught_exceptions());
    say(line);
  }
};

struct Nested {
  ~Nested() {
    try {
      throw 7;
    } catch (int value) {
      say("inside a destructor caught", value);
      say("uncaught there", std::uncaught_exceptions());
    }
  }
};

struct Partial {
  Guard first{"first member"};
  Guard second;
  Partial() : second("second member") { throw std::logic_error("constructor"); }
  ~Partial() { say("never: a half-built object has no destructor call"); }
};

[[gnu::noinline]] static void toss(int kind) {
  switch (kind) {
    case 0: throw 42;
    case 1: throw Both();
    case 2: throw std::out_of_range("range");
    case 3: throw "text";
    case 4: throw 2.5;
    case 5: throw static_cast<Both *>(nullptr);
    default: say("nothing thrown");
  }
}

static void select(int kind) {
  try {
    toss(kind);
    say("went on");
  } catch (const std::logic_error &error) {
    say((std::string("logic_error ") + error.what()).c_str());
  } catch (const Right &right) {
    say("Right", right.right);
  } catch (int value) {
    say("int", value);
  } catch (const char *text) {
    say((std::string("text ") + text).c_str());
  } catch (Left *left) {
    say("Left pointer null", left == nullptr);
  } catch (...) {
    say("anything else");
  }
  say("uncaught after", std::uncaught_exceptions());
}

[[gnu::noinline]] static void inner() {
  Guard guard("inner");
  throw Counted(5);
}

[[gnu::noinline]] static void middle() {
  Guard guard("middle");
  Nested nested;
  inner();
  say("never: middle went on");
}

static int unwind() {
  try {
    Guard guard("outer");
    middle();
  } catch (const Counted &counted) {
    say("caught", counted.id);
    say("live", Counted::live);
  }
  say("live", Counted::live);
  try {
    Partial partial;
  } catch (const std::exception &error) {
    say((std::string("caught ") + error.what()).c_str());
  }
  return 0;
}

static const Counted *seen;

[[gnu::noinline]] static void again() {
  try {
    throw Counted(8);
  } catch (const Counted &counted) {
    seen = &counted;
    Guard guard("rethrowing");
    say("first catch", counted.id);
    throw;
  }
}

[[gnu::noinline]] static void translate() {
  try {
    throw Counted(9);
  } catch (const Counted &) {
    throw std::runtime_error("translated");
  }
}

[[gnu::noinline]] static void sort() {
  try {
    throw;
  } catch (const std::exception &error) {
    say((std::string("sorted ") + error.what()).c_str());
  } catch (const Counted &counted) {
    say("sorted", counted.id);
  }
}

static int rethrow() {
  try {
    try {
      toss(2);
    } catch (...) {
      sort();
      sort();
      throw;
    }
  } catch (const std::out_of_range &error) {
    say((std::string("and then ") + error.what()).c_str());
  }
  try {
    try {
      again();
    } catch (int) {
      say("never: wrong type");
    }
  } catch (const Counted &counted) {
    say("same object", &counted == seen);
    say("live", Counted::live);
  }
  say("live", Counted::live);
  try {
    translate();
  } catch (const std::runtime_error &error) {
    say((std::string("caught ") + error.what()).c_str());
  }
  say("live", Counted::live);
  say("uncaught", std::uncaught_exceptions());
  return 0;
}

static int pointer() {
  std::exception_ptr kept;
  try {
    throw Counted(6);
  } catch (...) {
    kept = std::current_exception();
  }
  say("kept live", Counted::live);
  for (int round = 0; round < 2; round++) {
    try {
      std::rethrow_exception(kept);
    } catch (const Counted &counted) {
      say("again", counted.id);
    }
  }
  say("kept live", Counted::live);
  kept = nullptr;
  say("released live", Counted::live);
  return 0;
}

static jmp_buf target;

[[gnu::noinline]] static void jump() {
  try {
    longjmp(target, 3);
  } catch (...) {
    say("never: catch (...) took a longjmp");
  }
}

static int jumping() {
  volatile int seen = setjmp(target);
  if (seen == 0) jump();
  say("setjmp returned", seen);
  select(0);
  return 0;
}

static void handling(int) {
  try {
    throw 11;
  } catch (int value) {
    say("the handler caught", value);
  }
}

static void throwing(int) { throw 12; }

struct Kicker {
  ~Kicker() {
    raise(SIGUSR1);
    say("uncaught after the signal", std::uncaught_exceptions());
  }
};

[[gnu::noinline]] static void kick() {
  raise(SIGUSR2);
  say("never: went on after the handler threw");
}

static int signalled() {
  signal(SIGUSR1, handling);
  signal(SIGUSR2, throwing);
  try {
    Kicker kicker;
    throw 13;
  } catch (int value) {
    say("caught", value);
  }
  try {
    kick();
  } catch (int value) {
    say("out of the handler", value);
  }
  say("uncaught", std::uncaught_exceptions());
  return 0;
}

static int leaving() {
  atexit([] { say("atexit"); });
  try {
    Guard guard("never: exit runs no local destructors");
    exit(7);
  } catch (...) {
    say("never: catch (...) took exit");
  }
  return 1;
}

[[gnu::noinline]] static void promised() noexcept {
  Guard guard("promised");
  toss(2);
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  if (!strcmp(mode, "select")) {
    for (int kind = 0; kind < 7; kind++) select(kind);
    return 0;
  }
  if (!strcmp(mode, "unwind")) return unwind();
  if (!strcmp(mode, "rethrow")) return rethrow();
  if (!strcmp(mode, "pointer")) return pointer();
  if (!strcmp(mode, "longjmp")) return jumping();
  if (!strcmp(mode, "signal")) return signalled();
  if (!strcmp(mode, "exit")) return leaving();
  if (!strcmp(mode, "uncaught")) {
    Guard guard("main");
    toss(2);
  }
  if (!strcmp(mode, "noexcept")) promised();
  if (!strcmp(mode, "bare")) throw;
  say("unknown mode");
  return 64;
}
