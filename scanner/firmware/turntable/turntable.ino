// Scanner turntable: Arduino Nano + ULN2003 board + 28BYJ-48 stepper.
// Wiring: IN1-IN4 to D8-D11, driver + to 5V, driver - to GND.
//
// Serial, 115200 baud, one command a line:
//   ID          -> TURNTABLE 1
//   MOVE <deg>  -> OK   (sent once the platter has stopped)
//   STOP        -> OK   (also interrupts a move)
//
// The coils are always switched off after a move. Left on, this motor gets hot
// enough to soften a PLA mount.

const byte PINS[4] = {8, 9, 10, 11};
const byte SEQ[8] = {B0001, B0011, B0010, B0110, B0100, B1100, B1000, B1001};
const float STEPS_PER_REV = 4075.7728;     // half steps, from the real gear ratio
const unsigned int SLOW_US = 3000, FAST_US = 1300;
const long RAMP = 200;                     // steps to reach full speed

float wanted = 0;                          // running total, so rounding never builds up
long done = 0;
char line[24];
byte len = 0;

void coils(byte bits) {
  for (byte i = 0; i < 4; i++) digitalWrite(PINS[i], (bits >> i) & 1);
}

bool stopRequested() {
  return Serial.available() && Serial.peek() == 'S';
}

void moveBy(float deg) {
  wanted += deg / 360.0 * STEPS_PER_REV;
  long total = lround(wanted) - done;
  int dir = total < 0 ? -1 : 1;
  long n = labs(total);
  for (long i = 0; i < n; i++) {
    if (stopRequested()) break;
    done += dir;
    coils(SEQ[((done % 8) + 8) % 8]);
    long edge = min(i, n - 1 - i);
    unsigned int wait = edge >= RAMP ? FAST_US : SLOW_US - (SLOW_US - FAST_US) * edge / RAMP;
    delayMicroseconds(wait);
  }
  delay(60);                               // hold briefly so the platter settles
  coils(0);
  // Keep the totals small, whatever the number of scans.
  wanted -= done;
  done %= 8;
  wanted += done;
}

void run(char *s) {
  if (!strcmp(s, "ID")) {
    Serial.println(F("TURNTABLE 1"));
  } else if (!strncmp(s, "MOVE ", 5)) {
    float deg = atof(s + 5);
    if (deg >= -360 && deg <= 360) {
      moveBy(deg);
      Serial.println(F("OK"));
    } else {
      Serial.println(F("ERR range"));
    }
  } else if (!strcmp(s, "STOP")) {
    coils(0);
    Serial.println(F("OK"));
  } else {
    Serial.println(F("ERR command"));
  }
}

void setup() {
  for (byte i = 0; i < 4; i++) pinMode(PINS[i], OUTPUT);
  coils(0);
  Serial.begin(115200);
  Serial.println(F("TURNTABLE 1"));
}

void loop() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      line[len] = 0;
      if (len) run(line);
      len = 0;
    } else if (len < sizeof(line) - 1) {
      line[len++] = c;
    }
  }
}
