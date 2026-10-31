// Serial fixture for hardware-in-the-loop tests.
//
// The banner repeats every second so a monitor that attaches late still sees
// one without needing a reset, and `ping` is answered with `pong` so a test can
// prove the write path works rather than only the read path.

const unsigned long kBannerIntervalMs = 1000;
const unsigned long kSerialBaud = 115200;

// Some boards have no user LED and their variant defines no LED_BUILTIN (the
// Seeed XIAO ESP32-C3 is one). The LED is only a courtesy, so it is skipped
// there rather than failing the compile.
#ifdef LED_BUILTIN
const bool kHasLed = true;
const int kLedPin = LED_BUILTIN;
#else
const bool kHasLed = false;
const int kLedPin = -1;
#endif

unsigned long lastBannerMs = 0;
String pending = "";

void setup() {
  Serial.begin(kSerialBaud);
  if (kHasLed) {
    pinMode(kLedPin, OUTPUT);
  }
}

void loop() {
  const unsigned long now = millis();
  if (now - lastBannerMs >= kBannerIntervalMs) {
    lastBannerMs = now;
    Serial.print("embedded-mcp serial-echo ready uptime=");
    Serial.println(now / 1000);
    if (kHasLed) {
      digitalWrite(kLedPin, !digitalRead(kLedPin));
    }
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
