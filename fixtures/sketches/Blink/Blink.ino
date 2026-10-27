// Minimal known-good sketch. Used to capture a successful `compile --json`
// fixture and as the happy-path build in integration tests.

const int kLedPin = LED_BUILTIN;

void setup() {
  pinMode(kLedPin, OUTPUT);
}

void loop() {
  digitalWrite(kLedPin, HIGH);
  delay(500);
  digitalWrite(kLedPin, LOW);
  delay(500);
}
