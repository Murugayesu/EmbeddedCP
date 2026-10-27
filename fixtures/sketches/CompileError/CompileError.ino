// Deliberately broken: the missing semicolon on the pinMode line makes avr-g++
// report an error with a file, line and column, which is what the diagnostic
// parser is tested against. Do not "fix" this sketch.

void setup() {
  pinMode(LED_BUILTIN, OUTPUT)
  digitalWrite(LED_BUILTIN, HIGH);
}

void loop() {
}
