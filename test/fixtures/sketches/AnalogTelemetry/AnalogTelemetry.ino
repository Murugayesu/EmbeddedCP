// Telemetry fixture for hardware-in-the-loop tests of the telemetry tools.
//
// Prints two analog channels and the uptime ten times a second in the
// labelled form the Arduino Serial Plotter accepts, so the same output can be
// checked against the IDE's own plotter when a parser result looks wrong:
//
//   a0:1843 a1:512 up:12.3
//
// Unlike SerialEcho there is no banner, so the parser's channel detection is
// exercised from the first line. A `ping` still answers `pong`, which lets a
// test prove the write path without changing the stream shape.

const unsigned long kSampleIntervalMs = 100;
const unsigned long kSerialBaud = 115200;

// A0 and A1 exist on every board this fixture is meant for (AVR, ESP32,
// RP2040). The pins are left floating on purpose: the test wants a signal that
// moves, and a floating ADC input supplies one without any wiring.
const int kChannelA = A0;
const int kChannelB = A1;

unsigned long lastSampleMs = 0;
String pending = "";

void setup() {
  Serial.begin(kSerialBaud);
  pinMode(kChannelA, INPUT);
  pinMode(kChannelB, INPUT);
}

void loop() {
  const unsigned long now = millis();
  if (now - lastSampleMs >= kSampleIntervalMs) {
    lastSampleMs = now;
    Serial.print("a0:");
    Serial.print(analogRead(kChannelA));
    Serial.print(" a1:");
    Serial.print(analogRead(kChannelB));
    Serial.print(" up:");
    Serial.println(now / 1000.0, 1);
  }

  while (Serial.available() > 0) {
    const char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (pending == "ping") {
        Serial.println("pong");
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
