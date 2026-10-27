// Serial fixture for hardware-in-the-loop tests.
//
// The banner repeats every second so a monitor that attaches late still sees
// one without needing a reset, and `ping` is answered with `pong` so a test can
// prove the write path works rather than only the read path.

const unsigned long kBannerIntervalMs = 1000;
const unsigned long kSerialBaud = 115200;

unsigned long lastBannerMs = 0;
String pending = "";

void setup() {
  Serial.begin(kSerialBaud);
  pinMode(LED_BUILTIN, OUTPUT);
}

void loop() {
  const unsigned long now = millis();
  if (now - lastBannerMs >= kBannerIntervalMs) {
    lastBannerMs = now;
    Serial.print("embedded-mcp serial-echo ready uptime=");
    Serial.println(now / 1000);
    digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));
  }

  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (pending.length() > 0) {
        handleLine(pending);
        pending = "";
      }
      continue;
    }
    // Bounded so a peer that never sends a newline cannot exhaust RAM.
    if (pending.length() < 64) {
      pending += c;
    }
  }
}

void handleLine(const String &line) {
  if (line == "ping") {
    Serial.println("pong");
  } else {
    Serial.print("echo ");
    Serial.println(line);
  }
}
