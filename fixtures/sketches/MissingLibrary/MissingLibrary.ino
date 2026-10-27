// Deliberately broken: Servo is not installed in the fixture environment, so the
// preprocessor reports `fatal error: Servo.h: No such file or directory`. That
// message is the one the parser turns into a MISSING_LIBRARY diagnostic.

#include <Servo.h>

Servo steering;

void setup() {
  steering.attach(9);
}

void loop() {
  steering.write(90);
  delay(1000);
}
