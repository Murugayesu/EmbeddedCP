// Deliberately broken: dht.h is not installed and has multiple candidate libraries.

#include <dht.h>

dht sensor;

void setup() {
  sensor.read11(2);
}

void loop() {
}
