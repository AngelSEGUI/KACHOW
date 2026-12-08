#!/usr/bin/env bash
# One-time setup, run ON THE RASPBERRY PI:  bash install_autostart.sh
# After this, app.py starts automatically at every boot (and restarts if it crashes).
set -e

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_USER="$(whoami)"

if [ -x "$APP_DIR/venv/bin/python3" ]; then
  PYTHON="$APP_DIR/venv/bin/python3"
else
  PYTHON="$(command -v python3)"
fi

echo "[INFO] App dir : $APP_DIR"
echo "[INFO] User    : $RUN_USER"
echo "[INFO] Python  : $PYTHON"

sudo tee /etc/systemd/system/kachow.service > /dev/null <<EOF
[Unit]
Description=KACHOW robot server (Flask + SocketIO)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$APP_DIR
ExecStart=$PYTHON $APP_DIR/app.py
Restart=always
RestartSec=3
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
EOF

# app.py resets the USB bus with sudo: allow that without a password prompt
echo "$RUN_USER ALL=(ALL) NOPASSWD: /usr/bin/tee /sys/bus/usb/drivers/usb/unbind, /usr/bin/tee /sys/bus/usb/drivers/usb/bind" \
  | sudo tee /etc/sudoers.d/kachow-usb > /dev/null
sudo chmod 440 /etc/sudoers.d/kachow-usb

sudo systemctl daemon-reload
sudo systemctl enable kachow.service
sudo systemctl restart kachow.service

echo ""
echo "[OK] KACHOW will now start automatically at boot."
echo "     Status : sudo systemctl status kachow"
echo "     Logs   : journalctl -u kachow -f"
echo "     Disable: sudo systemctl disable --now kachow"
