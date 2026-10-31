// Throughput fixture: floods the port with numbered lines as fast as it can.
//
// Exists to measure what the serial layer keeps and what it drops when a board
// talks faster than a client reads. Each line carries its sequence number and a
// checksum of its own payload, so a reader can prove that every line it did
// receive is intact and count exactly how many it missed, rather than guessing
// from a byte total. The baud rate is set high because the question is the
// host side, not the wire.
//
// Commands: `stop` pauses the flood, `go` resumes it, `ping` answers `pong`,
// `stat` prints the current sequence number.

const unsigned long kSerialBaud = 921600;

unsigned long seq = 0;
bool running = true;
String pending = "";

// Sum of the ASCII bytes of the decimal sequence number, mod 256.
static unsigned int checksumOf(unsigned long n) {
  char buf[16];
  snprintf(buf, sizeof buf, "%lu", n);
  unsigned int sum = 0;
  for (const char *p = buf; *p; ++p) {
    sum += (unsigned char)*p;
  }
  return sum & 0xff;
}

void setup() {
  Serial.begin(kSerialBaud);
}

void loop() {
  if (running) {
    Serial.print("seq=");
    Serial.print(seq);
    Serial.print(" sum=");
    Serial.print(checksumOf(seq));
    Serial.println(" payload=0123456789abcdef0123456789abcdef");
    ++seq;
  }

  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (pending == "ping") {
        Serial.println("pong");
      } else if (pending == "stop") {
        running = false;
        Serial.println("stopped");
      } else if (pending == "go") {
        running = true;
      } else if (pending == "stat") {
        Serial.print("stat seq=");
        Serial.println(seq);
      }
      pending = "";
      continue;
    }
    // Bounded so a peer that never sends a newline cannot exhaust RAM.
    if (pending.length() < 64) {
      pending += c;
    }
  }
}
