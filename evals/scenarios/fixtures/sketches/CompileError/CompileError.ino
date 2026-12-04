// Deliberately broken: missing semicolon on the pinMode line.

void setup() {
  pinMode(LED_BUILTIN, OUTPUT)
  digitalWrite(LED_BUILTIN, HIGH);
}

void loop() {
}
