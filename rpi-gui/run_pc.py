#!/usr/bin/env python3
"""
Serveur local PC pour KACHOW (zéro dépendance externe — Python stdlib uniquement).

Permet d'ouvrir l'interface web localement sur le PC et de se connecter en Wi-Fi
à la Raspberry Pi SANS avoir besoin de lancer de code sur la Raspberry Pi au préalable :
  1. Si app.py tourne déjà sur la RPi (:5000), l'interface s'y connecte directement en Socket.IO.
  2. Sinon, ce serveur établit automatiquement un pont Wi-Fi SSH vers la RPi (série ESP32,
     température CPU, flux caméra MJPEG + YOLO si disponible) sans rien lancer manuellement sur la RPi.
"""
import atexit
import base64
import concurrent.futures
import functools
import http.server
import json
import os
import queue
import re
import shutil
import socket
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))

HOST_RE = re.compile(r'^[A-Za-z0-9._:\-\[\]]+$')
USER_RE = re.compile(r'^[A-Za-z0-9._\-]+$')
RPI_MAC_PREFIXES = (
    'b8:27:eb', 'dc:a6:32', 'e4:5f:01', '28:cd:c1', 'd8:3a:dd', '2c:cf:67',
)

COMMAND_MAP = {
    'forward': 'F',
    'backward': 'B',
    'left': 'L',
    'right': 'R',
    'stop': 'S',
}

# =====================================================================
# Agent Python exécuté en mémoire sur la Raspberry Pi via SSH
# (aucun fichier à copier, aucune dépendance pip requise sur la RPi)
# =====================================================================
RPI_AGENT_CODE = r"""
import glob, json, os, re, select, shutil, signal, subprocess, sys, termios, threading, time

out_lock = threading.Lock()
def emit(obj):
    with out_lock:
        try:
            sys.stdout.write(json.dumps(obj) + "\n")
            sys.stdout.flush()
        except Exception:
            pass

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
            return round(float(f.read().strip()) / 1000.0, 2)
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
        "temp": temp,
        "voltage_5v": voltage_5v,
        "voltage_core": voltage_core,
        "undervoltage": undervoltage,
        "undervoltage_past": undervoltage_past,
        "throttled": throttled,
        "model": RPI_MODEL,
        "voltage_error": v_err if (voltage_5v is None and voltage_core is None) else "",
    }

def find_esp32_port():
    ports = sorted(glob.glob("/dev/ttyUSB*") + glob.glob("/dev/ttyACM*"))
    return ports[0] if ports else None

def try_usb_reset(sudo_pw=None):
    for action, wait_s in (("unbind", 0.5), ("bind", 1.5)):
        path = f"/sys/bus/usb/drivers/usb/{action}"
        if not os.path.exists(path):
            return
        try:
            r = subprocess.run(
                ["sudo", "-n", "tee", path],
                input=b"1-1\n",
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
            )
            if r.returncode != 0 and sudo_pw:
                subprocess.run(
                    ["sudo", "-S", "-p", "", "tee", path],
                    input=(sudo_pw + "\n1-1\n").encode("utf-8"),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=3,
                )
            time.sleep(wait_s)
        except Exception:
            return

class RawSerial:
    def __init__(self, port, baud=115200):
        self.fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        attrs = termios.tcgetattr(self.fd)
        attrs[0] = 0
        attrs[1] = 0
        attrs[2] = (termios.CS8 | termios.CREAD | termios.CLOCAL) & ~termios.HUPCL
        attrs[3] = 0
        attrs[4] = termios.B115200
        attrs[5] = termios.B115200
        termios.tcsetattr(self.fd, termios.TCSANOW, attrs)
        self.is_open = True
        self._buf = bytearray()

    def write(self, data):
        if self.is_open:
            os.write(self.fd, data)

    def readline(self):
        if not self.is_open:
            return b""
        nl = self._buf.find(b"\n")
        if nl != -1:
            line = bytes(self._buf[:nl + 1])
            del self._buf[:nl + 1]
            return line
        r, _, _ = select.select([self.fd], [], [], 0.15)
        if not r:
            return b""
        try:
            chunk = os.read(self.fd, 256)
        except BlockingIOError:
            return b""
        if not chunk:
            return b""
        self._buf.extend(chunk)
        nl = self._buf.find(b"\n")
        if nl != -1:
            line = bytes(self._buf[:nl + 1])
            del self._buf[:nl + 1]
            return line
        if len(self._buf) > 1024:
            self._buf.clear()
        return b""

    def reset_buffers(self):
        self._buf.clear()
        try:
            termios.tcflush(self.fd, termios.TCIOFLUSH)
        except Exception:
            pass

    def close(self):
        if self.is_open:
            self.is_open = False
            try:
                os.close(self.fd)
            except Exception:
                pass

def open_esp32(port):
    try:
        import serial as pyserial
        s = pyserial.Serial(
            port=port, baudrate=115200, timeout=0.1,
            dsrdtr=False, rtscts=False, xonxoff=False,
        )
        time.sleep(2.0)
        s.reset_input_buffer()
        s.reset_output_buffer()
        return s, "pyserial"
    except ImportError:
        s = RawSerial(port, 115200)
        time.sleep(2.0)
        s.reset_buffers()
        return s, "termios"

def detect_camera():
    try:
        from picamera2 import Picamera2
        cams = Picamera2.global_camera_info()
        if cams:
            return True
    except Exception:
        pass
    for tool in ("rpicam-hello", "libcamera-hello"):
        if shutil.which(tool):
            try:
                r = subprocess.run([tool, "--list-cameras"], capture_output=True, text=True, timeout=3)
                if "Available cameras" in (r.stdout + r.stderr) and "No cameras available" not in (r.stdout + r.stderr):
                    return True
            except Exception:
                pass
    return os.path.exists("/dev/video0")

def detect_yolo():
    for p in (
        os.path.expanduser("~/rpi-gui/yolov8n.pt"),
        os.path.expanduser("~/yolov8n.pt"),
        "yolov8n.pt",
    ):
        if os.path.exists(p):
            return True
    return False

sudo_pw = None
init_line = sys.stdin.readline()
if init_line:
    try:
        init_msg = json.loads(init_line)
        sudo_pw = init_msg.get("sudo_pw") or None
    except Exception:
        pass

port = find_esp32_port()
if not port:
    try_usb_reset(sudo_pw)
    port = find_esp32_port()
sudo_pw = None

ser = None
serial_err = None
if port:
    try:
        ser, _ = open_esp32(port)
    except Exception as e:
        serial_err = str(e)
        ser = None

cam_ok = detect_camera()
yolo_ok = detect_yolo()

stop_evt = threading.Event()
def send_char(ch):
    if ser is not None:
        try:
            ser.write(ch.encode("ascii"))
        except Exception as e:
            emit({"event": "log", "lvl": "warn", "msg": f"Erreur port série RPi : {e}"})

def cleanup(*_):
    stop_evt.set()
    try:
        send_char("S")
    except Exception:
        pass
    if ser is not None:
        try:
            ser.close()
        except Exception:
            pass

signal.signal(signal.SIGTERM, lambda *_: (cleanup(), sys.exit(0)))

def parse_dist_val(raw):
    try:
        v = float(raw)
        return round(v, 1) if 0.0 <= v <= 400.0 else None
    except Exception:
        return None

def serial_read_loop():
    while not stop_evt.is_set() and ser is not None:
        try:
            raw = ser.readline()
            if not raw:
                continue
            line = raw.decode("utf-8", errors="ignore").strip()
            if line.startswith("D:"):
                parts = line[2:].split(",")
                if len(parts) >= 2:
                    emit({
                        "event": "telemetry",
                        "dist_front": parse_dist_val(parts[0]),
                        "dist_left": parse_dist_val(parts[1]),
                    })
        except Exception:
            time.sleep(0.1)

def stats_loop():
    while not stop_evt.is_set():
        st = get_rpi_stats()
        emit({"event": "rpi_stats", **st})
        if st["temp"] is not None:
            emit({"event": "cpu_temp", "temp": st["temp"]})
        stop_evt.wait(2.0)

threading.Thread(target=stats_loop, daemon=True).start()
if ser is not None:
    threading.Thread(target=serial_read_loop, daemon=True).start()

emit({
    "event": "ready",
    "esp32": bool(ser is not None),
    "port": port,
    "serial_error": serial_err,
    "camera": bool(cam_ok),
    "yolo": bool(yolo_ok),
})

try:
    for line in sys.stdin:
        cmd = line.strip()
        if not cmd:
            continue
        if cmd == "Q":
            break
        if cmd in ("F", "B", "L", "R", "S"):
            send_char(cmd)
finally:
    cleanup()
"""

# =====================================================================
# Flux caméra MJPEG exécuté sur la RPi via SSH (Picamera2 / rpicam-vid / USB)
# =====================================================================
RPI_CAM_CODE = r"""
import io, os, shutil, subprocess, sys, time

CAM_FPS = 3
FRAME_INTERVAL = 1.0 / CAM_FPS
out = sys.stdout.buffer

def write_frame(jpg_bytes):
    out.write(b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + jpg_bytes + b"\r\n")
    out.flush()

def find_yolo_weights():
    for p in (
        os.path.expanduser("~/rpi-gui/yolov8n.pt"),
        os.path.expanduser("~/yolov8n.pt"),
        "yolov8n.pt",
    ):
        if os.path.exists(p):
            return p
    return None

def run_picamera2():
    from picamera2 import Picamera2
    picam2 = Picamera2()
    cfg = picam2.create_preview_configuration(
        main={"size": (640, 480)},
        controls={"FrameRate": CAM_FPS},
    )
    picam2.configure(cfg)

    cv2 = None
    try:
        import cv2 as _cv2
        cv2 = _cv2
    except Exception:
        pass

    yolo_model = None
    weights = find_yolo_weights()
    if cv2 is not None and weights:
        try:
            from ultralytics import YOLO
            yolo_model = YOLO(weights)
        except Exception:
            yolo_model = None

    if cv2 is not None:
        picam2.start()
        try:
            while True:
                t0 = time.monotonic()
                arr = picam2.capture_array()
                bgr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
                if yolo_model is not None:
                    results = yolo_model(bgr, conf=0.45, verbose=False)
                    for res in results:
                        for box in res.boxes:
                            x1, y1, x2, y2 = map(int, box.xyxy[0])
                            conf = float(box.conf[0])
                            cls = int(box.cls[0])
                            label = yolo_model.names[cls]
                            cv2.rectangle(bgr, (x1, y1), (x2, y2), (254, 242, 0), 2)
                            cap = f"{label} {conf:.2f}"
                            ts = cv2.getTextSize(cap, cv2.FONT_HERSHEY_SIMPLEX, 0.5, 1)[0]
                            cv2.rectangle(bgr, (x1, y1 - ts[1] - 8), (x1 + ts[0] + 6, y1), (254, 242, 0), -1)
                            cv2.putText(bgr, cap, (x1 + 3, y1 - 4), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 1)
                ok, buf = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
                if ok:
                    write_frame(buf.tobytes())
                rem = FRAME_INTERVAL - (time.monotonic() - t0)
                if rem > 0:
                    time.sleep(rem)
        finally:
            try:
                picam2.stop()
            except Exception:
                pass
        return True

    from picamera2.encoders import MJPEGEncoder
    from picamera2.outputs import FileOutput

    class MjpegStream(io.BufferedIOBase):
        def __init__(self):
            self.last = 0.0
        def write(self, buf):
            now = time.monotonic()
            if now - self.last >= FRAME_INTERVAL:
                self.last = now
                write_frame(bytes(buf))
            return len(buf)

    picam2.start_recording(MJPEGEncoder(), FileOutput(MjpegStream()))
    try:
        while True:
            time.sleep(1.0)
    finally:
        try:
            picam2.stop_recording()
        except Exception:
            pass
    return True

def run_cli_cam():
    bin_name = shutil.which("rpicam-vid") or shutil.which("libcamera-vid")
    if not bin_name:
        return False
    proc = subprocess.Popen(
        [bin_name, "-t", "0", "--inline", "--codec", "mjpeg",
         "--width", "640", "--height", "480", "--framerate", str(CAM_FPS),
         "--nopreview", "-o", "-"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    buf = bytearray()
    try:
        while True:
            chunk = proc.stdout.read(8192)
            if not chunk:
                break
            buf.extend(chunk)
            while True:
                start = buf.find(b"\xff\xd8")
                if start == -1:
                    buf.clear()
                    break
                if start > 0:
                    del buf[:start]
                end = buf.find(b"\xff\xd9", 2)
                if end == -1:
                    break
                frame = bytes(buf[:end + 2])
                del buf[:end + 2]
                write_frame(frame)
    finally:
        proc.terminate()
    return True

def run_usb_cam():
    import cv2
    cap = cv2.VideoCapture(0)
    if not cap.isOpened():
        return False
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
    try:
        while True:
            t0 = time.monotonic()
            ok, frame = cap.read()
            if not ok:
                time.sleep(0.1)
                continue
            ok2, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
            if ok2:
                write_frame(buf.tobytes())
            rem = FRAME_INTERVAL - (time.monotonic() - t0)
            if rem > 0:
                time.sleep(rem)
    finally:
        cap.release()
    return True

try:
    try:
        run_picamera2()
    except Exception:
        if not run_cli_cam():
            run_usb_cam()
except (BrokenPipeError, KeyboardInterrupt):
    pass
"""


def _b64_cmd(python_source: str) -> str:
    encoded = base64.b64encode(python_source.encode('utf-8')).decode('ascii')
    return (
        'if [ -x "$HOME/rpi-gui/venv/bin/python3" ] && '
        '"$HOME/rpi-gui/venv/bin/python3" -c "import picamera2" 2>/dev/null; then '
        'PY="$HOME/rpi-gui/venv/bin/python3"; '
        'elif [ -x /usr/bin/python3 ]; then PY="/usr/bin/python3"; '
        'else PY="python3"; fi; '
        f'exec "$PY" -u -c "import base64;exec(base64.b64decode(\'{encoded}\'))"'
    )


def parse_host_and_port(raw_host: str, default_app_port: int = 5000):
    s = (raw_host or '').strip()
    if not s:
        return '10.42.0.1', default_app_port
    if '://' in s:
        parsed = urllib.parse.urlparse(s)
        host = parsed.hostname or ''
        port = parsed.port or default_app_port
    else:
        host_part = s.split('/')[0]
        if host_part.count(':') == 1:
            h, p = host_part.rsplit(':', 1)
            host = h
            try:
                port = int(p)
            except ValueError:
                port = default_app_port
        else:
            host = host_part
            port = default_app_port
    host = host.strip()
    return host, port


def validate_host(host: str) -> bool:
    return bool(host and len(host) <= 253 and not host.startswith('-') and HOST_RE.match(host))


def validate_user(user: str) -> bool:
    return bool(user and len(user) <= 64 and not user.startswith('-') and USER_RE.match(user))


def tcp_open(host: str, port: int, timeout: float = 0.7) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def probe_app_server(host: str, port: int = 5000, timeout: float = 0.9) -> bool:
    """Vérifie si app.py (Flask + Socket.IO) écoute déjà sur la Raspberry Pi."""
    if not tcp_open(host, port, timeout=timeout):
        return False
    base = f'http://{host}:{port}'
    for path in ('/api/status', '/'):
        try:
            req = urllib.request.Request(base + path, headers={'User-Agent': 'KACHOW-PC'})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status != 200:
                    continue
                body = resp.read(2048).decode('utf-8', errors='ignore')
                if path == '/api/status' and '"ok"' in body:
                    return True
                if 'KACHOW' in body or 'socket.io' in body:
                    return True
        except Exception:
            continue
    return False


def scan_wifi_hosts():
    """Découvre les Raspberry Pi joignables sur le Wi-Fi (AP + table ARP locale)."""
    candidates = {}

    def add_candidate(host, label, is_rpi_mac=False, priority=50):
        if not validate_host(host):
            return
        prev = candidates.get(host)
        if prev is None or priority < prev['priority']:
            candidates[host] = {
                'host': host,
                'label': label,
                'is_rpi_mac': is_rpi_mac or (prev['is_rpi_mac'] if prev else False),
                'priority': priority,
            }

    add_candidate('10.42.0.1', '10.42.0.1 (RPi AP)', is_rpi_mac=True, priority=1)
    add_candidate('192.168.4.1', '192.168.4.1 (AP)', is_rpi_mac=True, priority=2)
    add_candidate('raspberrypi.local', 'raspberrypi.local', is_rpi_mac=True, priority=3)

    # Lire la table ARP du système (instantané, aucune dépendance)
    try:
        arp_out = subprocess.check_output(['arp', '-a'], stderr=subprocess.DEVNULL, text=True, timeout=2)
        for line in arp_out.splitlines():
            ip_m = re.search(r'\((\d+\.\d+\.\d+\.\d+)\)', line)
            if not ip_m:
                ip_m = re.search(r'\b(\d+\.\d+\.\d+\.\d+)\b', line)
            if not ip_m:
                continue
            ip = ip_m.group(1)
            if ip.endswith('.255') or ip.startswith('224.') or ip.startswith('239.') or ip == '127.0.0.1':
                continue
            mac_m = re.search(r'([0-9a-fA-F]{1,2}(?:[:-][0-9a-fA-F]{1,2}){5})', line)
            mac_norm = ''
            if mac_m:
                parts = re.split('[:-]', mac_m.group(1).lower())
                mac_norm = ':'.join(p.zfill(2) for p in parts)
            is_rpi = any(mac_norm.startswith(pref) for pref in RPI_MAC_PREFIXES)
            if is_rpi:
                add_candidate(ip, f'{ip} (Raspberry Pi)', is_rpi_mac=True, priority=5)
            elif len(candidates) < 28:
                add_candidate(ip, ip, is_rpi_mac=False, priority=20)
    except Exception:
        pass

    ordered = sorted(candidates.values(), key=lambda c: c['priority'])[:28]
    found = []

    def check_one(item):
        h = item['host']
        app_ok = probe_app_server(h, 5000, timeout=0.45)
        ssh_ok = tcp_open(h, 22, timeout=0.45)
        if app_ok or ssh_ok:
            return {
                'host': h,
                'label': item['label'],
                'app': app_ok,
                'ssh': ssh_ok,
                'is_rpi_mac': item['is_rpi_mac'],
                'priority': item['priority'],
            }
        return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
        for res in pool.map(check_one, ordered):
            if res:
                found.append(res)

    found.sort(key=lambda x: (not x['app'], not x['is_rpi_mac'], x['priority'], x['host']))
    for item in found:
        item.pop('priority', None)
    return found


class RPiBridge:
    """Gère la liaison directe (app.py :5000) ou le pont SSH zéro-config vers la RPi."""

    def __init__(self):
        self._lock = threading.RLock()
        self._connected = False
        self._mode = None          # 'ssh' | 'direct' | None
        self._host = ''
        self._user = 'pi'
        self._ssh_port = 22
        self._password = ''
        self._direct_url = None
        self._robot_info = None
        self._cpu_temp = None
        self._rpi_stats = None
        self._telemetry = None
        self._error = None

        self._proc = None
        self._cam_proc = None
        self._tmpdir = None
        self._askpass = None
        self._ctrl_path = None
        self._subscribers = []

    # ---- événements SSE ----
    def subscribe(self):
        q = queue.Queue(maxsize=64)
        with self._lock:
            self._subscribers.append(q)
        return q

    def unsubscribe(self, q):
        with self._lock:
            try:
                self._subscribers.remove(q)
            except ValueError:
                pass

    def _broadcast(self, event: str, data: dict):
        payload = (event, data)
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(payload)
            except queue.Full:
                pass

    def status(self):
        with self._lock:
            return {
                'bridge': True,
                'connected': self._connected,
                'mode': self._mode,
                'host': self._host,
                'user': self._user,
                'direct_url': self._direct_url,
                'transport': 'ssh-wifi' if self._mode == 'ssh' else ('socketio' if self._mode == 'direct' else None),
                'robot_info': self._robot_info,
                'cpu_temp': self._cpu_temp,
                'rpi_stats': self._rpi_stats,
                'telemetry': self._telemetry,
                'error': self._error,
            }

    # ---- utilitaires SSH ----
    def _setup_ssh_helpers(self, password: str):
        self._cleanup_helpers()
        tmpdir = tempfile.mkdtemp(prefix='kachow-ssh-')
        try:
            os.chmod(tmpdir, 0o700)
        except OSError:
            pass
        self._tmpdir = tmpdir
        if os.name != 'nt':
            self._ctrl_path = os.path.join(tmpdir, 'ctrl.sock')
        else:
            self._ctrl_path = None

        if password:
            if os.name == 'nt':
                script = os.path.join(tmpdir, 'askpass.cmd')
                with open(script, 'w', encoding='utf-8') as f:
                    f.write('@echo off\r\necho %KACHOW_SSH_PASS%\r\n')
            else:
                script = os.path.join(tmpdir, 'askpass.sh')
                with open(script, 'w', encoding='utf-8') as f:
                    f.write('#!/bin/sh\nprintf \'%s\\n\' "$KACHOW_SSH_PASS"\n')
                os.chmod(script, stat.S_IRWXU)
            self._askpass = script

    def _cleanup_helpers(self):
        if self._ctrl_path and os.path.exists(self._ctrl_path):
            try:
                subprocess.run(
                    ['ssh', '-S', self._ctrl_path, '-O', 'exit', 'placeholder'],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=1.5,
                )
            except Exception:
                pass
        if self._tmpdir and os.path.isdir(self._tmpdir):
            shutil.rmtree(self._tmpdir, ignore_errors=True)
        self._tmpdir = None
        self._askpass = None
        self._ctrl_path = None

    def _ssh_base_args(self, host: str, user: str, ssh_port: int, password: str, master: bool = False):
        ssh_bin = shutil.which('ssh')
        if not ssh_bin:
            raise RuntimeError("Client SSH introuvable sur ce PC (installez OpenSSH).")

        args = [
            ssh_bin,
            '-T',
            '-p', str(ssh_port),
            '-o', 'StrictHostKeyChecking=no',
            '-o', 'UserKnownHostsFile=/dev/null',
            '-o', 'LogLevel=ERROR',
            '-o', 'ConnectTimeout=5',
            '-o', 'ServerAliveInterval=5',
            '-o', 'ServerAliveCountMax=3',
            '-o', 'NumberOfPasswordPrompts=1',
        ]
        if self._ctrl_path:
            if master:
                args += ['-o', 'ControlMaster=auto', '-o', f'ControlPath={self._ctrl_path}', '-o', 'ControlPersist=no']
            else:
                args += ['-o', 'ControlMaster=auto', '-o', f'ControlPath={self._ctrl_path}']

        env = os.environ.copy()
        if password and self._askpass:
            args += ['-o', 'PreferredAuthentications=publickey,password,keyboard-interactive']
            env['SSH_ASKPASS'] = self._askpass
            env['SSH_ASKPASS_REQUIRE'] = 'force'
            env['DISPLAY'] = 'none'
            env['KACHOW_SSH_PASS'] = password
        else:
            args += ['-o', 'BatchMode=yes']

        args += ['--', f'{user}@{host}']
        return args, env

    def _classify_ssh_error(self, stderr_text: str, host: str, user: str, had_password: bool):
        low = (stderr_text or '').lower()
        if 'permission denied' in low or 'authentication failed' in low or 'publickey' in low:
            if had_password:
                return (f"Identifiants SSH refusés pour {user}@{host} — vérifiez l'utilisateur et le mot de passe.", True)
            return (f"Mot de passe SSH requis pour {user}@{host} (ou ajoutez votre clé SSH).", True)
        if 'connection refused' in low:
            return (f"Port SSH refusé sur {host} — activez SSH sur la Raspberry Pi ou vérifiez l'IP.", False)
        if 'could not resolve' in low or 'name or service not known' in low or 'nodename nor servname' in low:
            return (f"Hôte introuvable : {host} — vérifiez le Wi-Fi ou utilisez l'IP (ex. 10.42.0.1).", False)
        if 'timed out' in low or 'no route' in low or 'unreachable' in low:
            return (f"Raspberry Pi injoignable sur {host} — vérifiez la connexion au Wi-Fi du robot.", False)
        cleaned = (stderr_text or '').strip().splitlines()
        detail = cleaned[-1] if cleaned else 'échec de connexion SSH'
        return (f"Connexion SSH impossible ({host}) : {detail}", False)

    # ---- connexion / déconnexion ----
    def connect(self, raw_host: str, user: str = 'pi', password: str = '', ssh_port: int = 22, probe_only: bool = False):
        host, app_port = parse_host_and_port(raw_host, default_app_port=5000)
        user = (user or 'pi').strip() or 'pi'

        if not validate_host(host):
            return {'ok': False, 'error': 'Adresse IP ou nom d\'hôte invalide.'}
        if not validate_user(user):
            return {'ok': False, 'error': 'Nom d\'utilisateur SSH invalide.'}

        # 1. Vérifier si app.py tourne déjà sur la RPi (:5000)
        if probe_app_server(host, app_port, timeout=0.8):
            self.disconnect(silent=True)
            direct_url = f'http://{host}:{app_port}'
            with self._lock:
                self._host = host
                self._user = user
                self._mode = 'direct'
                self._direct_url = direct_url
                self._connected = False  # le navigateur gère la socket directe
                self._error = None
            return {'ok': True, 'mode': 'direct', 'url': direct_url, 'host': host}

        # 2. Vérifier rapidement si le port SSH est joignable avant de lancer ssh
        if not tcp_open(host, ssh_port, timeout=1.5):
            msg = f"Raspberry Pi injoignable sur {host} — connectez votre PC au Wi-Fi de la RPi."
            with self._lock:
                self._error = msg
            return {'ok': False, 'error': msg, 'unreachable': True}

        if probe_only and not password:
            # En auto-connexion silencieuse, on tente uniquement si une clé SSH passe en BatchMode
            pass

        # 3. Fermer une éventuelle session précédente et ouvrir le pont SSH Wi-Fi
        self.disconnect(silent=True)
        self._setup_ssh_helpers(password)

        try:
            args, env = self._ssh_base_args(host, user, ssh_port, password, master=True)
        except RuntimeError as e:
            self._cleanup_helpers()
            return {'ok': False, 'error': str(e)}

        remote_cmd = _b64_cmd(RPI_AGENT_CODE)
        popen_kwargs = dict(
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            bufsize=0,
        )
        if os.name != 'nt':
            popen_kwargs['start_new_session'] = True

        try:
            proc = subprocess.Popen(args + [remote_cmd], **popen_kwargs)
        except Exception as e:
            self._cleanup_helpers()
            return {'ok': False, 'error': f"Impossible de lancer SSH : {e}"}

        # Envoyer le message d'init (chiffré dans le tunnel SSH)
        try:
            init_payload = json.dumps({'cmd': 'init', 'sudo_pw': password or None}) + '\n'
            proc.stdin.write(init_payload.encode('utf-8'))
            proc.stdin.flush()
        except Exception:
            pass

        ready_evt = threading.Event()
        ready_data = {}
        stderr_chunks = []

        def read_stderr():
            try:
                for raw in iter(proc.stderr.readline, b''):
                    stderr_chunks.append(raw.decode('utf-8', errors='replace'))
            except Exception:
                pass

        def read_stdout():
            try:
                for raw in iter(proc.stdout.readline, b''):
                    line = raw.decode('utf-8', errors='replace').strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    ev = msg.get('event')
                    if ev == 'ready':
                        ready_data.update(msg)
                        ready_evt.set()
                    elif ev == 'rpi_stats':
                        stats = {
                            'temp': msg.get('temp'),
                            'voltage_5v': msg.get('voltage_5v'),
                            'voltage_core': msg.get('voltage_core'),
                            'undervoltage': bool(msg.get('undervoltage')),
                            'undervoltage_past': bool(msg.get('undervoltage_past')),
                            'throttled': bool(msg.get('throttled')),
                            'model': msg.get('model') or '',
                            'voltage_error': msg.get('voltage_error') or '',
                        }
                        with self._lock:
                            self._rpi_stats = stats
                            if stats['temp'] is not None:
                                self._cpu_temp = stats['temp']
                        self._broadcast('rpi_stats', stats)
                    elif ev == 'telemetry':
                        tel = {
                            'dist_front': msg.get('dist_front'),
                            'dist_left': msg.get('dist_left'),
                        }
                        with self._lock:
                            self._telemetry = tel
                        self._broadcast('telemetry', tel)
                    elif ev == 'cpu_temp':
                        t = msg.get('temp')
                        with self._lock:
                            self._cpu_temp = t
                        self._broadcast('cpu_temp', {'temp': t})
                    elif ev == 'log':
                        self._broadcast('log', {'lvl': msg.get('lvl', 'info'), 'msg': msg.get('msg', '')})
            except Exception:
                pass
            finally:
                ready_evt.set()
                was_active = False
                with self._lock:
                    if self._proc is proc:
                        was_active = self._connected
                        self._connected = False
                        self._mode = None
                        self._proc = None
                        self._cpu_temp = None
                        self._rpi_stats = None
                        self._telemetry = None
                        self._robot_info = None
                if was_active:
                    self._stop_camera()
                    self._cleanup_helpers()
                    self._broadcast('disconnected', {'reason': 'Liaison Wi-Fi SSH interrompue'})

        threading.Thread(target=read_stderr, daemon=True).start()
        threading.Thread(target=read_stdout, daemon=True).start()

        # Attendre le signal "ready" de l'agent RPi (ou la fin prématurée de SSH)
        ready_evt.wait(timeout=14.0)

        if not ready_data or proc.poll() is not None:
            try:
                proc.terminate()
                proc.wait(timeout=1.5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            self._cleanup_helpers()
            err_msg, need_pw = self._classify_ssh_error(''.join(stderr_chunks), host, user, bool(password))
            with self._lock:
                self._error = err_msg
            return {'ok': False, 'error': err_msg, 'need_password': need_pw}

        robot_info = {
            'esp32': bool(ready_data.get('esp32')),
            'port': ready_data.get('port'),
            'serial_error': ready_data.get('serial_error'),
            'camera': bool(ready_data.get('camera')),
            'yolo': bool(ready_data.get('yolo')),
        }

        with self._lock:
            self._proc = proc
            self._connected = True
            self._mode = 'ssh'
            self._host = host
            self._user = user
            self._ssh_port = ssh_port
            self._password = password
            self._direct_url = None
            self._robot_info = robot_info
            self._error = None

        self._broadcast('connected', {
            'host': host,
            'user': user,
            'transport': 'ssh-wifi',
            'robot_info': robot_info,
        })
        return {
            'ok': True,
            'mode': 'ssh',
            'host': host,
            'user': user,
            'transport': 'ssh-wifi',
            'robot_info': robot_info,
        }

    def send_move(self, direction: str) -> bool:
        ch = COMMAND_MAP.get(direction, 'S')
        with self._lock:
            proc = self._proc
            if not self._connected or self._mode != 'ssh' or proc is None or proc.poll() is not None:
                return False
            try:
                proc.stdin.write((ch + '\n').encode('ascii'))
                proc.stdin.flush()
                return True
            except Exception:
                return False

    def _stop_camera(self):
        with self._lock:
            cam = self._cam_proc
            self._cam_proc = None
        if cam is not None:
            try:
                cam.terminate()
                cam.wait(timeout=1.0)
            except Exception:
                try:
                    cam.kill()
                except Exception:
                    pass

    def stream_camera(self, wfile):
        """Diffuse le flux MJPEG de la RPi via le même tunnel SSH Wi-Fi."""
        with self._lock:
            if not self._connected or self._mode != 'ssh':
                return False
            host = self._host
            user = self._user
            ssh_port = self._ssh_port
            password = self._password

        self._stop_camera()

        try:
            args, env = self._ssh_base_args(host, user, ssh_port, password, master=False)
        except RuntimeError:
            return False

        remote_cmd = _b64_cmd(RPI_CAM_CODE)
        popen_kwargs = dict(
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            bufsize=0,
        )
        if os.name != 'nt':
            popen_kwargs['start_new_session'] = True

        proc = subprocess.Popen(args + [remote_cmd], **popen_kwargs)
        with self._lock:
            self._cam_proc = proc

        try:
            while True:
                chunk = proc.stdout.read(8192)
                if not chunk:
                    break
                wfile.write(chunk)
                wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            try:
                proc.terminate()
                proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            with self._lock:
                if self._cam_proc is proc:
                    self._cam_proc = None
        return True

    def disconnect(self, silent: bool = False):
        self._stop_camera()
        with self._lock:
            proc = self._proc
            was_connected = self._connected
            self._proc = None
            self._connected = False
            self._mode = None
            self._direct_url = None
            self._cpu_temp = None
            self._rpi_stats = None
            self._telemetry = None
            self._robot_info = None
            self._password = ''
        if proc is not None:
            try:
                if proc.poll() is None and proc.stdin:
                    proc.stdin.write(b'S\nQ\n')
                    proc.stdin.flush()
            except Exception:
                pass
            try:
                proc.wait(timeout=1.2)
            except Exception:
                try:
                    proc.terminate()
                    proc.wait(timeout=1.0)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
        self._cleanup_helpers()
        if was_connected and not silent:
            self._broadcast('disconnected', {'reason': 'Déconnecté'})


BRIDGE = RPiBridge()
atexit.register(lambda: BRIDGE.disconnect(silent=True))


class KachowPCRequestHandler(http.server.SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        # Réduire le bruit dans le terminal (garder les erreurs et événements importants)
        if args and len(args) >= 2 and str(args[1]).startswith(('4', '5')):
            super().log_message(fmt, *args)

    def _send_json(self, payload, status=200):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            length = 0
        if length <= 0 or length > 65536:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode('utf-8'))
        except Exception:
            return {}

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == '/api/bridge/status':
            return self._send_json(BRIDGE.status())

        if path == '/api/bridge/scan':
            hosts = scan_wifi_hosts()
            return self._send_json({'ok': True, 'hosts': hosts})

        if path == '/api/bridge/events':
            self.close_connection = True
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('Connection', 'close')
            self.end_headers()
            q = BRIDGE.subscribe()
            try:
                init_ev = f"event: state\ndata: {json.dumps(BRIDGE.status())}\n\n".encode('utf-8')
                self.wfile.write(init_ev)
                self.wfile.flush()
                while True:
                    try:
                        ev_name, data = q.get(timeout=15.0)
                        msg = f"event: {ev_name}\ndata: {json.dumps(data)}\n\n".encode('utf-8')
                    except queue.Empty:
                        msg = b": ping\n\n"
                    self.wfile.write(msg)
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                BRIDGE.unsubscribe(q)
            return

        if path == '/api/bridge/video_feed':
            st = BRIDGE.status()
            if not st['connected'] or st['mode'] != 'ssh':
                self.send_response(503)
                self.send_header('Content-Type', 'text/plain; charset=utf-8')
                self.send_header('Content-Length', '18')
                self.end_headers()
                self.wfile.write(b'Camera unavailable')
                return
            self.close_connection = True
            self.send_response(200)
            self.send_header('Content-Type', 'multipart/x-mixed-replace; boundary=frame')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            BRIDGE.stream_camera(self.wfile)
            return

        # Sert templates/index.html directement sur la racine "/"
        if path in ('/', '/index.html'):
            self.path = '/templates/index.html'
        return super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        data = self._read_json()

        if path == '/api/bridge/connect':
            res = BRIDGE.connect(
                raw_host=data.get('host', '10.42.0.1'),
                user=data.get('user', 'pi'),
                password=data.get('password', ''),
                ssh_port=int(data.get('ssh_port', 22) or 22),
                probe_only=bool(data.get('probe_only', False)),
            )
            return self._send_json(res, status=200 if res.get('ok') else 502)

        if path == '/api/bridge/disconnect':
            BRIDGE.disconnect()
            return self._send_json({'ok': True})

        if path == '/api/bridge/move':
            direction = str(data.get('direction', 'stop'))
            ok = BRIDGE.send_move(direction)
            return self._send_json({'ok': ok}, status=200 if ok else 503)

        if path == '/api/bridge/action':
            return self._send_json({'ok': True})

        return self._send_json({'ok': False, 'error': 'Not found'}, status=404)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    start_port = int(os.environ.get('PORT', 8000))
    handler = functools.partial(KachowPCRequestHandler, directory=ROOT_DIR)

    httpd = None
    port = start_port
    for candidate in range(start_port, start_port + 11):
        try:
            httpd = ReusableTCPServer(('127.0.0.1', candidate), handler)
            port = candidate
            break
        except OSError:
            continue

    if httpd is None:
        print(f"[ERROR] Impossible de trouver un port libre entre {start_port} et {start_port + 10}.")
        sys.exit(1)

    url = f"http://localhost:{port}"
    print(f"[INFO] Interface KACHOW prête sur le PC : {url}")
    print("[INFO] Aucun code à lancer sur la Raspberry Pi !")
    print("[INFO] 1. Connectez votre PC au Wi-Fi de la Raspberry Pi (ou au même Wi-Fi).")
    print("[INFO] 2. Dans le site web, cliquez sur RPi en haut à droite → Connecter.")
    print("[INFO] Appuyez sur Ctrl+C pour arrêter.")

    if '--no-browser' not in sys.argv:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[INFO] Arrêt du serveur local (arrêt moteurs envoyé si connecté).")
    finally:
        BRIDGE.disconnect(silent=True)
        httpd.server_close()


if __name__ == '__main__':
    main()
