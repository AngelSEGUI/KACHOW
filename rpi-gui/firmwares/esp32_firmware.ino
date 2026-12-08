#include <Arduino.h>

// --- Motor Pin Mapping (DRI0039 via FireBeetle 2 ESP32-P4 + DFR1237) ---
const int M1_DIR = 4;   const int M1_PWM = 5;
const int M2_DIR = 20;  const int M2_PWM = 21;
const int M3_DIR = 22;  const int M3_PWM = 23;
const int M4_DIR = 31;  const int M4_PWM = 32;

// --- HC-SR04 Ultrasonic Sensors (Echo stepped down to 3.33V via 3x620 Ohm divider) ---
// NOTE: IO35 (BOOT) and IO3 (LED) remain completely unconnected.
const int US_FRONT_TRIG = 28;  const int US_FRONT_ECHO = 29;
const int US_LEFT_TRIG  = 37;  const int US_LEFT_ECHO  = 38;

const unsigned long US_TIMEOUT_US = 25000UL;   // ~425 cm max, keeps loop responsive
const unsigned long US_STEP_MS    = 65UL;      // 65 ms between pings avoids acoustic crosstalk

// Speed presets (0 - 255)
const int MOVE_SPEED = 200;
const int TURN_SPEED = 180;

float distFrontCm = -1.0f;
float distLeftCm  = -1.0f;
unsigned long lastPingMs = 0;
bool pingLeftNext = false;

void setMotor(int dirPin, int pwmPin, bool direction, int speed) {
  digitalWrite(dirPin, direction ? HIGH : LOW);
  analogWrite(pwmPin, speed);
}

void stopMotors() {
  analogWrite(M1_PWM, 0);
  analogWrite(M2_PWM, 0);
  analogWrite(M3_PWM, 0);
  analogWrite(M4_PWM, 0);
}

void driveForward() {
  setMotor(M1_DIR, M1_PWM, true, MOVE_SPEED);
  setMotor(M2_DIR, M2_PWM, true, MOVE_SPEED);
  setMotor(M3_DIR, M3_PWM, true, MOVE_SPEED);
  setMotor(M4_DIR, M4_PWM, true, MOVE_SPEED);
}

void driveBackward() {
  setMotor(M1_DIR, M1_PWM, false, MOVE_SPEED);
  setMotor(M2_DIR, M2_PWM, false, MOVE_SPEED);
  setMotor(M3_DIR, M3_PWM, false, MOVE_SPEED);
  setMotor(M4_DIR, M4_PWM, false, MOVE_SPEED);
}

void turnLeft() {
  setMotor(M1_DIR, M1_PWM, false, TURN_SPEED);
  setMotor(M2_DIR, M2_PWM, true,  TURN_SPEED);
  setMotor(M3_DIR, M3_PWM, false, TURN_SPEED);
  setMotor(M4_DIR, M4_PWM, true,  TURN_SPEED);
}

void turnRight() {
  setMotor(M1_DIR, M1_PWM, true,  TURN_SPEED);
  setMotor(M2_DIR, M2_PWM, false, TURN_SPEED);
  setMotor(M3_DIR, M3_PWM, true,  TURN_SPEED);
  setMotor(M4_DIR, M4_PWM, false, TURN_SPEED);
}

float readUltrasonicCm(int trigPin, int echoPin) {
  digitalWrite(trigPin, LOW);
  delayMicroseconds(2);
  digitalWrite(trigPin, HIGH);
  delayMicroseconds(10);
  digitalWrite(trigPin, LOW);

  unsigned long duration = pulseIn(echoPin, HIGH, US_TIMEOUT_US);
  if (duration == 0) {
    return -1.0f;  // Out of range / no echo
  }
  float cm = (duration * 0.0343f) * 0.5f;
  if (cm < 2.0f || cm > 400.0f) {
    return -1.0f;
  }
  return cm;
}

void handleSerialCommands() {
  while (Serial.available() > 0) {
    char command = Serial.read();

    // Ignore newline and carriage return characters from serial stream
    if (command == '\n' || command == '\r') continue;

    switch (command) {
      case 'F': driveForward();  break;
      case 'B': driveBackward(); break;
      case 'L': turnLeft();      break;
      case 'R': turnRight();     break;
      case 'S': stopMotors();    break;
      default:  break; // Do nothing on unknown characters to avoid stopping motors unexpectedly
    }
  }
}

void setup() {
  Serial.begin(115200);

  pinMode(M1_DIR, OUTPUT); pinMode(M1_PWM, OUTPUT);
  pinMode(M2_DIR, OUTPUT); pinMode(M2_PWM, OUTPUT);
  pinMode(M3_DIR, OUTPUT); pinMode(M3_PWM, OUTPUT);
  pinMode(M4_DIR, OUTPUT); pinMode(M4_PWM, OUTPUT);

  pinMode(US_FRONT_TRIG, OUTPUT); pinMode(US_FRONT_ECHO, INPUT);
  pinMode(US_LEFT_TRIG,  OUTPUT); pinMode(US_LEFT_ECHO,  INPUT);
  digitalWrite(US_FRONT_TRIG, LOW);
  digitalWrite(US_LEFT_TRIG,  LOW);

  stopMotors();
}

void loop() {
  // Always prioritize incoming motor commands
  handleSerialCommands();

  unsigned long now = millis();
  if (now - lastPingMs >= US_STEP_MS) {
    lastPingMs = now;
    if (!pingLeftNext) {
      distFrontCm = readUltrasonicCm(US_FRONT_TRIG, US_FRONT_ECHO);
      pingLeftNext = true;
    } else {
      distLeftCm = readUltrasonicCm(US_LEFT_TRIG, US_LEFT_ECHO);
      pingLeftNext = false;

      // Emit telemetry line: D:<front_cm>,<left_cm> (-1 = out of range)
      Serial.print("D:");
      if (distFrontCm >= 0.0f) Serial.print(distFrontCm, 1); else Serial.print("-1");
      Serial.print(",");
      if (distLeftCm >= 0.0f) Serial.println(distLeftCm, 1); else Serial.println("-1");
    }
    handleSerialCommands();
  }
}
