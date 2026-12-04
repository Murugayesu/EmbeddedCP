// Known-good Blink sketch for eval scenarios B1 and S1.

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
