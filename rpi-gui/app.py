import os
import re
import shutil
import subprocess
import time
import serial
import glob
import cv2
import numpy as np
from flask import Flask, render_template, Response, jsonify
from flask_socketio import SocketIO

# Import Picamera2 for Camera Module 3
try:
    from picamera2 import Picamera2
    camera_available = True
except ImportError:
    camera_available = False
    print("[WARNING] Picamera2 not found. Video streaming disabled.")

# Import YOLO from Ultralytics
try:
    from ultralytics import YOLO
    yolo_model = YOLO('yolov8n.pt')
    yolo_available = True
    print("[INFO] YOLOv8 model loaded successfully.")
except Exception as e:
    yolo_available = False
    print(f"[WARNING] Could not load YOLO model: {e}")

app = Flask(__name__)
socketio = SocketIO(app, cors_allowed_origins="*", async_mode='threading')

@app.after_request
def add_cors_headers(response):
    response.headers['Access-Control-Allow-Origin'] = '*'
    response.headers['Access-Control-Allow-Headers'] = 'Content-Type'
    response.headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    return response

# --- Helper: Get Raspberry Pi CPU Temperature & Precise Voltage ---
def _find_vcgencmd():
    p = shutil.which("vcgencmd")
    if p:
        return p
    for cand in ("/usr/bin/vcgencmd", "/bin/vcgencmd", "/opt/vc/bin/vcgencmd", "/usr/sbin/vcgencmd"):
        if os.path.exists(cand):
            return cand
    return None

VCGENCMD = _find_vcgencmd()

def _run_vcgencmd(*args):
    if not VCGENCMD:
        return "", "vcgencmd introuvable sur la RPi"
    last_err = ""
    for cmd in ([VCGENCMD, *args], ["sudo", "-n", VCGENCMD, *args]):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=2.5)
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout, ""
            err = (r.stderr or r.stdout or "").strip()
            if err:
                last_err = err.splitlines()[-1]
        except Exception as e:
            last_err = str(e)
    return "", last_err

def get_rpi_model():
    try:
        with open("/proc/device-tree/model", "r") as f:
            return f.read().replace("\x00", "").strip()
    except Exception:
        return ""

RPI_MODEL = get_rpi_model()

def get_cpu_temp():
    try:
        with open("/sys/class/thermal/thermal_zone0/temp", "r") as f:
            temp_raw = float(f.read().strip())
            return round(temp_raw / 1000.0, 2)
    except Exception:
        pass
    out, _ = _run_vcgencmd("measure_temp")
    m = re.search(r"temp\s*=\s*([0-9.]+)", out, re.I)
    return round(float(m.group(1)), 2) if m else None

def get_rpi_stats():
    temp = get_cpu_temp()
    voltage_5v = None
    voltage_core = None
    undervoltage = False
    undervoltage_past = False
    throttled = False
    v_err = ""

    adc_out, adc_err = _run_vcgencmd("pmic_read_adc")
    if adc_out:
        m5 = re.search(r"EXT5V_V\b[^=\n]*=\s*([0-9.]+)\s*V", adc_out, re.I)
        if m5:
            voltage_5v = round(float(m5.group(1)), 3)
        mc = re.search(r"VDD_CORE_V\b[^=\n]*=\s*([0-9.]+)\s*V", adc_out, re.I)
        if mc:
            voltage_core = round(float(mc.group(1)), 3)
    elif adc_err:
        v_err = adc_err

    if voltage_core is None:
        v_out, core_err = _run_vcgencmd("measure_volts", "core")
        mv = re.search(r"volt\s*=\s*([0-9.]+)\s*V", v_out, re.I)
        if mv:
            voltage_core = round(float(mv.group(1)), 3)
            v_err = ""
        elif core_err and not v_err:
            v_err = core_err

    th_out, _ = _run_vcgencmd("get_throttled")
    mt = re.search(r"throttled\s*=\s*0x([0-9a-fA-F]+)", th_out, re.I)
    if mt:
        flags = int(mt.group(1), 16)
        undervoltage = bool(flags & 0x1)
        throttled = bool(flags & 0x4)
        undervoltage_past = bool(flags & 0x10000)

    return {
        'temp': temp,
        'voltage_5v': voltage_5v,
        'voltage_core': voltage_core,
        'undervoltage': undervoltage,
        'undervoltage_past': undervoltage_past,
        'throttled': throttled,
        'model': RPI_MODEL,
        'voltage_error': v_err if (voltage_5v is None and voltage_core is None) else '',
    }

def temp_broadcaster():
    """Background task sending CPU temperature and voltage every 2 seconds."""
    while True:
        stats = get_rpi_stats()
        socketio.emit('rpi_stats', stats)
        if stats['temp'] is not None:
            socketio.emit('cpu_temp', {'temp': stats['temp']})
        time.sleep(2)

# Start background thread for CPU temperature telemetry
socketio.start_background_task(temp_broadcaster)

# --- USB Bus Reset for ESP32-P4 Native USB ---
def reset_usb_bus():
    print("[INFO] Resetting USB bus to revive ESP32 connection...")
    try:
        os.system('echo "1-1" | sudo tee /sys/bus/usb/drivers/usb/unbind > /dev/null 2>&1')
        time.sleep(0.5)
        os.system('echo "1-1" | sudo tee /sys/bus/usb/drivers/usb/bind > /dev/null 2>&1')
        time.sleep(1.5)
    except Exception as e:
        print(f"[WARNING] Could not cycle USB bus: {e}")

reset_usb_bus()

# --- ESP32 Serial Initialization ---
def find_esp32_port():
    ports = glob.glob('/dev/ttyUSB*') + glob.glob('/dev/ttyACM*')
    return ports[0] if ports else None

esp32_port = find_esp32_port()
ser = None

if esp32_port:
    try:
        ser = serial.Serial(
            port=esp32_port,
            baudrate=115200,
            timeout=0.1,
            dsrdtr=False,
            rtscts=False,
            xonxoff=False
        )
        print("[INFO] Waiting 2s for ESP32 boot sequence...")
        time.sleep(2)
        ser.reset_input_buffer()
        ser.reset_output_buffer()
        print(f"[INFO] ESP32 successfully connected on {esp32_port}")
    except Exception as e:
        print(f"[ERROR] Could not open serial port {esp32_port}: {e}")
else:
    print("[WARNING] No ESP32 detected on USB ports. Running in dry-run mode.")

def _parse_dist_val(raw):
    try:
        v = float(raw)
        return round(v, 1) if 0.0 <= v <= 400.0 else None
    except Exception:
        return None

def serial_telemetry_reader():
    """Background task reading HC-SR04 distances (D:<front>,<left>) from ESP32 serial."""
    global ser
    while True:
        if ser and ser.is_open:
            try:
                raw = ser.readline()
                if not raw:
                    continue
                line = raw.decode('utf-8', errors='ignore').strip()
                if line.startswith('D:'):
                    parts = line[2:].split(',')
                    if len(parts) >= 2:
                        socketio.emit('telemetry', {
                            'dist_front': _parse_dist_val(parts[0]),
                            'dist_left': _parse_dist_val(parts[1]),
                        })
            except Exception as e:
                print(f"[WARNING] Serial read error: {e}")
                time.sleep(0.2)
        else:
            time.sleep(0.5)

if ser and ser.is_open:
    socketio.start_background_task(serial_telemetry_reader)

# --- Camera Module 3 Setup ---
CAM_FPS = 3
FRAME_INTERVAL = 1.0 / CAM_FPS

picam2 = None
if camera_available:
    try:
        picam2 = Picamera2()
        camera_config = picam2.create_preview_configuration(
            main={"size": (640, 480)},
            controls={"FrameRate": CAM_FPS},
        )
        picam2.configure(camera_config)
        picam2.start()
        print(f"[INFO] Camera Module 3 (IMX708) initialized successfully at {CAM_FPS} FPS.")
    except Exception as e:
        print(f"[ERROR] Failed to initialize Camera Module 3: {e}")
        picam2 = None

def generate_camera_frames():
    """Captures camera frames, passes them through YOLO detection, and streams JPEG."""
    while True:
        if picam2:
            try:
                t0 = time.monotonic()
                frame_array = picam2.capture_array()
                frame_bgr = cv2.cvtColor(frame_array, cv2.COLOR_RGB2BGR)

                if yolo_available:
                    results = yolo_model(frame_bgr, conf=0.45, verbose=False)
                    for result in results:
                        for box in result.boxes:
                            x1, y1, x2, y2 = map(int, box.xyxy[0])
                            conf = float(box.conf[0])
                            cls = int(box.cls[0])
                            label_name = yolo_model.names[cls]

                            cv2.rectangle(frame_bgr, (x1, y1), (x2, y2), (254, 242, 0), 2)
                            caption = f"{label_name} {conf:.2f}"
                            t_size = cv2.getTextSize(caption, cv2.FONT_HERSHEY_SIMPLEX, 0.5, 1)[0]
                            cv2.rectangle(frame_bgr, (x1, y1 - t_size[1] - 8), (x1 + t_size[0] + 6, y1), (254, 242, 0), -1)
                            cv2.putText(frame_bgr, caption, (x1 + 3, y1 - 4), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 1)

                ret, buffer = cv2.imencode('.jpg', frame_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
                if not ret:
                    continue
                
                frame_bytes = buffer.tobytes()
                yield (b'--frame\r\n'
                       b'Content-Type: image/jpeg\r\n\r\n' + frame_bytes + b'\r\n')
                
                rem = FRAME_INTERVAL - (time.monotonic() - t0)
                if rem > 0:
                    time.sleep(rem)
            except Exception as e:
                print(f"[ERROR] Camera/YOLO frame error: {e}")
                time.sleep(0.1)
        else:
            time.sleep(0.5)

# --- Routes & WebSocket Handlers ---
@app.route('/')
def index():
    return render_template('index.html')

@app.route('/video_feed')
def video_feed():
    if not picam2:
        return Response("Camera unavailable", status=503)
    return Response(generate_camera_frames(),
                    mimetype='multipart/x-mixed-replace; boundary=frame')

@app.route('/api/status')
def api_status():
    stats = get_rpi_stats()
    return jsonify({
        'ok': True,
        'esp32': bool(ser and ser.is_open),
        'camera': bool(picam2),
        'yolo': bool(yolo_available),
        'cpu_temp': stats['temp'],
        'rpi_stats': stats,
    })

@socketio.on('connect')
def handle_connect():
    socketio.emit('robot_info', {
        'esp32': bool(ser and ser.is_open),
        'camera': bool(picam2),
        'yolo': bool(yolo_available),
    })
    stats = get_rpi_stats()
    socketio.emit('rpi_stats', stats)
    if stats['temp'] is not None:
        socketio.emit('cpu_temp', {'temp': stats['temp']})

def send_command(cmd_char):
    global ser
    if ser and ser.is_open:
        try:
            ser.write(cmd_char.encode('utf-8'))
            print(f"Sent to ESP32: {cmd_char}")
        except serial.SerialTimeoutException:
            print("[WARNING] Serial write timed out!")
        except Exception as e:
            print(f"[ERROR] Failed to send command: {e}")
    else:
        print(f"Dry-run command: {cmd_char}")

@socketio.on('move')
def handle_move(data):
    direction = data.get('direction')
    command_map = {
        'forward': 'F',
        'backward': 'B',
        'left': 'L',
        'right': 'R',
        'stop': 'S'
    }
    cmd = command_map.get(direction, 'S')
    send_command(cmd)

if __name__ == '__main__':
    socketio.run(app, host='0.0.0.0', port=5000, debug=False)