/* =====================================================================
 * KACHOW — couche robot
 * ---------------------------------------------------------------------
 * Fait le lien entre l'interface et :
 *   • le vrai robot, via Socket.IO vers app.py (événement 'move'),
 *   • un simulateur 2D (mode démo) qui sert aussi d'odométrie estimée.
 *
 * Contrat avec le back-end EXISTANT (inchangé) :
 *   client → serveur : 'move' { direction: forward|backward|left|right|stop }
 *   serveur → client : 'cpu_temp' { temp }
 *   flux vidéo       : GET /video_feed (MJPEG + YOLO)
 *
 * Événements OPTIONNELS écoutés (si app.py les émet un jour) :
 *   'telemetry'  { battery, dist_front, dist_back, heading,
 *                  bump: {front, back, left, right} }
 *   'detections' [ { label, conf } ]
 *   'voice'      { word }
 * Événement OPTIONNEL émis pour les fonctions pas encore câblées :
 *   'action'     { type, ... }   (ignoré sans danger par app.py actuel)
 * ===================================================================== */
(function () {
  'use strict';

  // Ce que le firmware ESP32 actuel sait faire (F/B/L/R/S).
  const FIRMWARE = { forward: 'F', backward: 'B', left: 'L', right: 'R', stop: 'S' };

  const CAPS = [
    { key: 'forward',  label: 'Avancer',              serial: 'F', ok: true },
    { key: 'backward', label: 'Reculer',              serial: 'B', ok: true },
    { key: 'left',     label: 'Rotation gauche',      serial: 'L', ok: true },
    { key: 'right',    label: 'Rotation droite',      serial: 'R', ok: true },
    { key: 'stop',     label: 'Arrêt',                serial: 'S', ok: true },
    { key: 'us',       label: 'Ultrasons HC-SR04 (Avant IO28/29 · Gauche IO37/38)', serial: 'D:av,g', ok: true },
    { key: 'gripper',  label: 'Pince ouvrir / fermer / lever', serial: '—', ok: false },
    { key: 'led',      label: 'LED témoin',           serial: '—', ok: false },
    { key: 'audio',    label: 'Haut-parleur / synthèse vocale', serial: '—', ok: false },
    { key: 'sensors',  label: 'Autres capteurs (chocs, IMU, batterie)', serial: '—', ok: false },
  ];

  const CMD_LABEL = {
    forward: 'F · avant', backward: 'B · arrière', left: 'L · rotation gauche',
    right: 'R · rotation droite', stop: 'S · arrêt',
  };

  // ---------- préférences ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem('kachow.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('kachow.' + k, JSON.stringify(v)); } catch (e) { /* stockage indisponible */ } },
  };

  // ---------- monde simulé (cm) ----------
  const ARENA = { w: 300, h: 200 };
  const OBSTACLES = [
    { kind: 'rect', x: 55, y: 25, w: 46, h: 26 },
    { kind: 'rect', x: -95, y: 45, w: 34, h: 34 },
    { kind: 'rect', x: -20, y: 85, w: 90, h: 10 },
  ];
  const BALL = { x: 105, y: -55, r: 4, label: 'balle' };
  const ROBOT_R = 14;
  const START = { x: -60, y: -55, th: 0 };

  const listeners = {};
  function on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); }
  function emit(ev, data) { (listeners[ev] || []).forEach(fn => { try { fn(data); } catch (e) { console.error(e); } }); }

  const DEFAULT_RPI_HOST = '10.42.0.1';
  const DEFAULT_RPI_URL = 'http://10.42.0.1:5000';
  const isLocalClient = (
    location.protocol === 'file:' ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1' ||
    location.hostname === '[::1]' ||
    location.hostname === ''
  );

  function extractHost(raw) {
    let s = String(raw || '').trim();
    if (!s) return DEFAULT_RPI_HOST;
    s = s.replace(/^https?:\/\//i, '').split('/')[0];
    return s.replace(/:\d+$/, '') || DEFAULT_RPI_HOST;
  }

  function normalizeUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) return DEFAULT_RPI_URL;
    const hasProto = /^https?:\/\//i.test(s);
    const withProto = hasProto ? s : 'http://' + s;
    try {
      const u = new URL(withProto);
      const hostPart = s.replace(/^https?:\/\//i, '').split('/')[0];
      const hasPort = /:\d+$/.test(hostPart);
      if (!hasPort && !u.port && u.protocol === 'http:') u.port = '5000';
      return u.origin;
    } catch (e) {
      return withProto.replace(/\/+$/, '');
    }
  }

  let serverUrl = normalizeUrl(
    store.get('serverUrl', isLocalClient ? DEFAULT_RPI_URL : location.origin)
  );
  let rpiHost = store.get('rpiHost', extractHost(serverUrl));
  let sshUser = store.get('sshUser', 'pi');
  let sshPass = '';          // jamais persisté dans localStorage (mémoire session uniquement)

  const state = {
    mode: 'demo',          // 'robot' | 'demo'
    connected: false,
    connState: 'disconnected', // 'disconnected' | 'connecting' | 'connected'
    bridgeAvailable: false,
    linkKind: null,        // 'bridge' | 'socket' | null
    serverUrl: serverUrl,
    rpiHost: rpiHost,
    sshUser: sshUser,
    lastError: null,
    needPassword: false,
    robotInfo: null,
    transport: '—',
    cpu: null,
    voltage5v: null,       // V (EXT5V_V sur RPi 5)
    voltageCore: null,     // V (VDD_CORE_V / core)
    undervoltage: false,
    undervoltagePast: false,
    throttled: false,
    rpiModel: '',
    voltageError: '',
    battery: null,         // %
    camera: 'off',         // 'live' | 'off'
    cmd: 'stop',
    pose: { ...START },
    trail: [],
    dist: { front: null, left: null, back: null },
    bump: { front: false, back: false, left: false, right: false },
    heading: null,
    objects: [],
    word: null,            // { w, t }
    stimObject: '',
    gripper: { open: true, up: false },
    led: null,
    telemetry: false,
    ballHeld: false,
  };

  const cal = Object.assign({ lin: 25, rot: 90 }, store.get('cal', {}));
  const opts = Object.assign({ forceDemo: false, haptic: true, speech: true }, store.get('opts', {}));

  let socket = null;
  let evtSource = null;
  let manualDisconnect = false;
  let loggedConnectErr = false;

  function teardownSocket() {
    if (!socket) return;
    try {
      socket.removeAllListeners();
      socket.disconnect();
    } catch (e) { /* rien */ }
    socket = null;
  }

  function teardownSSE() {
    if (!evtSource) return;
    try { evtSource.close(); } catch (e) { /* rien */ }
    evtSource = null;
  }

  function applyRpiStats(d) {
    if (!d) return;
    const prevUnder = state.undervoltage;
    if (typeof d.temp === 'number') state.cpu = d.temp;
    if (typeof d.voltage_5v === 'number') state.voltage5v = d.voltage_5v;
    if (typeof d.voltage_core === 'number') state.voltageCore = d.voltage_core;
    if (d.undervoltage != null) state.undervoltage = !!d.undervoltage;
    if (d.undervoltage_past != null) state.undervoltagePast = !!d.undervoltage_past;
    if (d.throttled != null) state.throttled = !!d.throttled;
    if (d.model) state.rpiModel = String(d.model);
    if (d.voltage_error != null) state.voltageError = String(d.voltage_error);
    if (state.undervoltage && !prevUnder) {
      const v = state.voltage5v != null ? ' (' + state.voltage5v.toFixed(3) + ' V)' : '';
      emit('log', { lvl: 'err', msg: 'Sous-tension détectée sur la Raspberry Pi' + v + ' — vérifiez la batterie / l\'alimentation 5V.' });
    }
  }

  function clearRpiStats() {
    state.cpu = null;
    state.voltage5v = null;
    state.voltageCore = null;
    state.undervoltage = false;
    state.undervoltagePast = false;
    state.throttled = false;
    state.rpiModel = '';
    state.voltageError = '';
  }

  function applyTelemetry(d) {
    if (!d) return;
    state.telemetry = true;
    if (d.battery != null) state.battery = d.battery;
    if ('dist_front' in d) state.dist.front = typeof d.dist_front === 'number' ? d.dist_front : null;
    if ('dist_left' in d) state.dist.left = typeof d.dist_left === 'number' ? d.dist_left : null;
    if ('dist_back' in d) state.dist.back = typeof d.dist_back === 'number' ? d.dist_back : null;
    if (d.heading != null) state.heading = d.heading;
    if (d.bump) Object.assign(state.bump, d.bump);
    emit('status'); emit('sensors');
  }

  function openBridgeSSE() {
    teardownSSE();
    if (typeof window.EventSource !== 'function') return;
    evtSource = new EventSource('/api/bridge/events');
    evtSource.addEventListener('state', e => {
      try {
        const d = JSON.parse(e.data);
        if (d && d.rpi_stats) { applyRpiStats(d.rpi_stats); emit('status'); }
        if (d && d.telemetry) { applyTelemetry(d.telemetry); }
      } catch (_) { /* rien */ }
    });
    evtSource.addEventListener('rpi_stats', e => {
      try {
        applyRpiStats(JSON.parse(e.data));
        emit('status');
      } catch (_) { /* rien */ }
    });
    evtSource.addEventListener('telemetry', e => {
      try {
        applyTelemetry(JSON.parse(e.data));
      } catch (_) { /* rien */ }
    });
    evtSource.addEventListener('cpu_temp', e => {
      try {
        const d = JSON.parse(e.data);
        state.cpu = d && typeof d.temp === 'number' ? d.temp : null;
        emit('status');
      } catch (_) { /* rien */ }
    });
    evtSource.addEventListener('log', e => {
      try {
        const d = JSON.parse(e.data);
        if (d && d.msg) emit('log', { lvl: d.lvl || 'info', msg: d.msg });
      } catch (_) { /* rien */ }
    });
    evtSource.addEventListener('disconnected', e => {
      const wasConnected = state.connected && state.linkKind === 'bridge';
      teardownSSE();
      if (state.linkKind === 'bridge') {
        state.connected = false;
        state.linkKind = null;
        state.connState = 'disconnected';
        clearRpiStats();
        state.robotInfo = null;
        setMode('demo');
        if (wasConnected && !manualDisconnect) {
          emit('log', { lvl: 'warn', msg: 'Liaison Wi-Fi perdue avec ' + state.rpiHost + ' — bascule en simulateur.' });
        }
      }
    });
  }

  function connectSocketDirect(targetUrl, userInitiated) {
    teardownSSE();
    teardownSocket();
    serverUrl = normalizeUrl(targetUrl);
    state.serverUrl = serverUrl;
    state.rpiHost = extractHost(serverUrl);
    store.set('serverUrl', serverUrl);
    store.set('rpiHost', state.rpiHost);

    if (typeof window.io !== 'function') {
      state.connected = false;
      state.linkKind = null;
      state.connState = 'disconnected';
      setMode('demo');
      return;
    }

    manualDisconnect = false;
    loggedConnectErr = false;
    state.connected = false;
    state.linkKind = 'socket';
    state.connState = 'connecting';
    state.lastError = null;
    state.needPassword = false;
    state.robotInfo = null;
    emit('status');

    if (userInitiated) {
      emit('log', { lvl: 'info', msg: 'Connexion directe à la Raspberry Pi (' + serverUrl + ')…' });
    }

    try {
      socket = window.io(serverUrl, {
        reconnection: true,
        reconnectionDelay: 1500,
        reconnectionDelayMax: 4000,
        timeout: 4000,
        transports: ['websocket', 'polling'],
      });
    } catch (e) {
      state.connState = 'disconnected';
      state.linkKind = null;
      state.lastError = 'Adresse invalide';
      setMode('demo');
      return;
    }

    socket.on('connect', () => {
      loggedConnectErr = false;
      state.connected = true;
      state.linkKind = 'socket';
      state.connState = 'connected';
      state.lastError = null;
      state.needPassword = false;
      state.transport = 'Socket.IO (' + (socket.io.engine && socket.io.engine.transport ? socket.io.engine.transport.name : 'websocket') + ')';
      setMode('robot');
      emit('log', { lvl: 'ok', msg: 'Connecté à la Raspberry Pi (' + serverUrl + ')' });
    });
    socket.on('disconnect', () => {
      const wasConnected = state.connected;
      state.connected = false;
      clearRpiStats();
      state.robotInfo = null;
      state.connState = 'disconnected';
      setMode('demo');
      if (wasConnected && !manualDisconnect) {
        emit('log', { lvl: 'warn', msg: 'Liaison perdue avec ' + serverUrl + ' — bascule en simulateur. Vérifiez que le robot est arrêté.' });
      }
    });
    socket.on('connect_error', () => {
      if (!state.connected) {
        state.connState = 'disconnected';
        state.lastError = 'Raspberry Pi injoignable (' + serverUrl + ')';
        if (!loggedConnectErr) {
          loggedConnectErr = true;
          emit('log', { lvl: 'warn', msg: 'Impossible de joindre la Raspberry Pi sur ' + serverUrl + ' — vérifiez la connexion au Wi-Fi du robot.' });
        }
        setMode('demo');
      }
    });

    socket.on('robot_info', d => {
      if (!d) return;
      state.robotInfo = d;
      emit('status');
    });
    socket.on('rpi_stats', d => { applyRpiStats(d); emit('status'); });
    socket.on('cpu_temp', d => { state.cpu = d && typeof d.temp === 'number' ? d.temp : null; emit('status'); });
    socket.on('telemetry', applyTelemetry);
    socket.on('detections', d => { state.objects = Array.isArray(d) ? d : []; emit('sensors'); });
    socket.on('voice', d => { if (d && d.word) heardWord(d.word); });
  }

  // ---------- Connexion unifiée (Pont PC Wi-Fi sans code RPi OU Socket.IO direct) ----------
  async function connect(targetHostOrUrl, userInitiated, creds) {
    creds = creds || {};
    if (targetHostOrUrl != null && String(targetHostOrUrl).trim() !== '') {
      rpiHost = extractHost(targetHostOrUrl);
      serverUrl = normalizeUrl(targetHostOrUrl);
      state.rpiHost = rpiHost;
      state.serverUrl = serverUrl;
      store.set('rpiHost', rpiHost);
      store.set('serverUrl', serverUrl);
    }
    if (creds.user != null && String(creds.user).trim() !== '') {
      sshUser = String(creds.user).trim();
      state.sshUser = sshUser;
      store.set('sshUser', sshUser);
    }
    if (creds.password != null) {
      sshPass = String(creds.password);
    }
    if (userInitiated && opts.forceDemo) {
      opts.forceDemo = false;
      store.set('opts', opts);
    }
    if (opts.forceDemo) {
      teardownSocket();
      teardownSSE();
      state.connected = false;
      state.linkKind = null;
      state.connState = 'disconnected';
      setMode('demo');
      return { ok: false };
    }

    // Si on tourne sur run_pc.py, on passe par le pont PC (détecte app.py OU connecte en Wi-Fi SSH sans code RPi)
    if (state.bridgeAvailable) {
      manualDisconnect = false;
      teardownSocket();
      teardownSSE();
      state.connected = false;
      state.linkKind = null;
      state.connState = 'connecting';
      state.lastError = null;
      state.needPassword = false;
      state.robotInfo = null;
      emit('status');

      if (userInitiated) {
        emit('log', { lvl: 'info', msg: 'Connexion Wi-Fi à la Raspberry Pi (' + rpiHost + ')…' });
      }

      try {
        const resp = await fetch('/api/bridge/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            host: rpiHost,
            user: sshUser,
            password: sshPass,
            probe_only: !!creds.probeOnly,
          }),
        });
        const data = await resp.json();

        if (data && data.ok && data.mode === 'direct') {
          connectSocketDirect(data.url, userInitiated);
          return data;
        }

        if (data && data.ok && data.mode === 'ssh') {
          state.connected = true;
          state.linkKind = 'bridge';
          state.connState = 'connected';
          state.lastError = null;
          state.needPassword = false;
          state.robotInfo = data.robot_info || null;
          state.transport = 'Wi-Fi SSH (sans code RPi)';
          openBridgeSSE();
          setMode('robot');
          const info = state.robotInfo;
          const espTxt = info ? (info.esp32 ? 'ESP32 OK (' + (info.port || 'USB') + ')' : 'ESP32 non détecté (dry-run)') : '';
          emit('log', { lvl: 'ok', msg: 'Connecté à la Raspberry Pi (' + rpiHost + ') en Wi-Fi' + (espTxt ? ' · ' + espTxt : '') });
          return data;
        }

        const errMsg = (data && data.error) || ('Raspberry Pi injoignable (' + rpiHost + ')');
        state.connected = false;
        state.linkKind = null;
        state.connState = 'disconnected';
        state.lastError = errMsg;
        state.needPassword = !!(data && data.need_password);
        setMode('demo');
        if (userInitiated) {
          emit('log', { lvl: 'warn', msg: errMsg });
        }
        return data || { ok: false, error: errMsg };
      } catch (e) {
        state.connected = false;
        state.linkKind = null;
        state.connState = 'disconnected';
        state.lastError = 'Serveur PC local injoignable';
        setMode('demo');
        return { ok: false, error: state.lastError };
      }
    }

    // Mode hors run_pc.py (page servie par la RPi ou fichier local file://)
    connectSocketDirect(serverUrl, userInitiated);
    return { ok: true, mode: 'direct' };
  }

  async function scanWifi() {
    if (!state.bridgeAvailable) return [];
    try {
      const r = await fetch('/api/bridge/scan', { cache: 'no-store' });
      const d = await r.json();
      return (d && Array.isArray(d.hosts)) ? d.hosts : [];
    } catch (e) {
      return [];
    }
  }

  function disconnect() {
    manualDisconnect = true;
    if (state.linkKind === 'bridge') {
      teardownSSE();
      fetch('/api/bridge/disconnect', { method: 'POST', keepalive: true }).catch(() => {});
    } else if (socket && socket.connected) {
      try { socket.emit('move', { direction: 'stop' }); } catch (e) { /* rien */ }
    }
    teardownSocket();
    state.connected = false;
    state.linkKind = null;
    state.connState = 'disconnected';
    clearRpiStats();
    state.robotInfo = null;
    state.lastError = null;
    state.needPassword = false;
    setMode('demo');
    emit('log', { lvl: 'info', msg: 'Déconnecté de la Raspberry Pi' });
  }

  function getServerUrl() { return serverUrl; }
  function getRpiHost() { return rpiHost; }
  function getSshUser() { return sshUser; }
  function getVideoUrl() {
    return state.linkKind === 'bridge' ? '/api/bridge/video_feed' : (serverUrl + '/video_feed');
  }

  function setMode(m) {
    if (opts.forceDemo) m = 'demo';
    if (state.mode === m) { emit('status'); return; }
    state.mode = m;
    if (m === 'robot') {
      // l'odométrie repart de zéro, sans obstacles connus
      state.pose = { x: 0, y: 0, th: 0 }; state.trail = [];
      state.dist = { front: null, left: null, back: null }; state.heading = null;
      state.telemetry = false;
    } else {
      state.pose = { ...START }; state.trail = []; state.ballHeld = false; state.telemetry = false;
    }
    emit('mode', m); emit('status');
  }

  // ---------- commandes ----------
  function sendMoveRaw(cmd) {
    if (state.mode !== 'robot') return;
    if (state.linkKind === 'bridge' && state.connected) {
      fetch('/api/bridge/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction: cmd }),
        keepalive: true,
      }).catch(() => {});
    } else if (socket && socket.connected) {
      socket.emit('move', { direction: cmd });
    }
  }

  function drive(cmd) {
    if (!FIRMWARE[cmd]) return;            // seulement F / B / L / R / S
    if (state.cmd === cmd) return;
    state.cmd = cmd;
    sendMoveRaw(cmd);
    emit('cmd', cmd);
  }

  function stop() {
    state.cmd = '__';               // force l'envoi même si déjà à l'arrêt
    drive('stop');
    if (state.mode === 'robot' && state.connected) {
      setTimeout(() => sendMoveRaw('stop'), 60);  // redondance de sécurité
    }
  }

  function action(type, data) {
    data = data || {};
    if (type === 'gripper') {
      if (data.op === 'open') { state.gripper.open = true; state.ballHeld = false; }
      if (data.op === 'close') {
        state.gripper.open = false;
        if (state.mode === 'demo' && ballInReach()) state.ballHeld = true;
      }
      if (data.op === 'up') state.gripper.up = true;
      if (data.op === 'down') state.gripper.up = false;
    }
    if (type === 'led') state.led = data.color || null;
    if (state.mode === 'robot' && state.connected) {
      if (state.linkKind === 'bridge') {
        fetch('/api/bridge/action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({ type }, data)),
          keepalive: true,
        }).catch(() => {});
      } else if (socket && socket.connected) {
        socket.emit('action', Object.assign({ type }, data));
      }
    }
    emit('action', { type, data });
  }

  function heardWord(w) {
    state.word = { w: String(w).toLowerCase(), t: performance.now() };
    emit('log', { lvl: 'info', msg: 'Mot entendu : « ' + state.word.w + ' »' });
    emit('word', state.word.w);
  }

  // ---------- simulateur ----------
  function hitsObstacle(x, y, r) {
    if (x - r < -ARENA.w / 2 || x + r > ARENA.w / 2 || y - r < -ARENA.h / 2 || y + r > ARENA.h / 2) {
      const cx = Math.max(-ARENA.w / 2, Math.min(ARENA.w / 2, x));
      const cy = Math.max(-ARENA.h / 2, Math.min(ARENA.h / 2, y));
      // point de contact sur le mur
      let px = x, py = y;
      if (x - r < -ARENA.w / 2) px = -ARENA.w / 2; else if (x + r > ARENA.w / 2) px = ARENA.w / 2; else px = cx;
      if (y - r < -ARENA.h / 2) py = -ARENA.h / 2; else if (y + r > ARENA.h / 2) py = ARENA.h / 2; else py = cy;
      return { x: px, y: py };
    }
    for (const o of OBSTACLES) {
      const px = Math.max(o.x - o.w / 2, Math.min(o.x + o.w / 2, x));
      const py = Math.max(o.y - o.h / 2, Math.min(o.y + o.h / 2, y));
      if ((px - x) ** 2 + (py - y) ** 2 < r * r) return { x: px, y: py };
    }
    if (!state.ballHeld && (BALL.x - x) ** 2 + (BALL.y - y) ** 2 < (r + BALL.r - 6) ** 2) return { x: BALL.x, y: BALL.y };
    return null;
  }

  function pointBlocked(x, y) {
    if (Math.abs(x) > ARENA.w / 2 || Math.abs(y) > ARENA.h / 2) return true;
    for (const o of OBSTACLES) if (Math.abs(x - o.x) <= o.w / 2 && Math.abs(y - o.y) <= o.h / 2) return true;
    if (!state.ballHeld && (BALL.x - x) ** 2 + (BALL.y - y) ** 2 <= BALL.r * BALL.r) return true;
    return false;
  }

  function ray(x, y, th) {
    const dx = Math.sin(th), dy = Math.cos(th);
    for (let d = 0; d <= 400; d += 1) if (pointBlocked(x + dx * d, y + dy * d)) return d;
    return 400;
  }

  function ballInReach() {
    const p = state.pose;
    const fx = p.x + Math.sin(p.th) * 17, fy = p.y + Math.cos(p.th) * 17;
    return Math.hypot(BALL.x - fx, BALL.y - fy) < 9;
  }

  function relSide(px, py) {
    const p = state.pose;
    let a = Math.atan2(px - p.x, py - p.y) - p.th;
    a = ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    const d = a * 180 / Math.PI;
    if (Math.abs(d) <= 45) return 'front';
    if (Math.abs(d) >= 135) return 'back';
    return d > 0 ? 'right' : 'left';
  }

  let last = performance.now();
  let bumpTimer = null;
  function step(now) {
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const p = state.pose;
    let vF = 0, vS = 0, w = 0;
    switch (state.cmd) {
      case 'forward': vF = cal.lin; break;
      case 'backward': vF = -cal.lin; break;
      case 'left': w = -cal.rot; break;
      case 'right': w = cal.rot; break;
    }
    if (vF || vS || w) {
      const th = p.th + (w * Math.PI / 180) * dt;
      const nx = p.x + (Math.sin(p.th) * vF + Math.cos(p.th) * vS) * dt;
      const ny = p.y + (Math.cos(p.th) * vF - Math.sin(p.th) * vS) * dt;
      const hit = state.mode === 'demo' ? hitsObstacle(nx, ny, ROBOT_R) : null;
      if (hit && (vF || vS)) {
        const side = relSide(hit.x, hit.y);
        state.cmd = 'stop';
        state.bump[side] = true;
        emit('cmd', 'stop');
        emit('bump', side);
        clearTimeout(bumpTimer);
        bumpTimer = setTimeout(() => { state.bump = { front: false, back: false, left: false, right: false }; emit('sensors'); }, 1200);
      } else {
        p.x = nx; p.y = ny; p.th = th;
        const lt = state.trail[state.trail.length - 1];
        if (!lt || Math.hypot(lt.x - p.x, lt.y - p.y) > 2) {
          state.trail.push({ x: p.x, y: p.y });
          if (state.trail.length > 600) state.trail.shift();
        }
      }
    }
    if (state.mode === 'demo') {
      state.dist.front = ray(p.x + Math.sin(p.th) * 13, p.y + Math.cos(p.th) * 13, p.th);
      state.dist.left = ray(p.x + Math.sin(p.th - Math.PI / 2) * 9, p.y + Math.cos(p.th - Math.PI / 2) * 9, p.th - Math.PI / 2);
      state.dist.back = ray(p.x - Math.sin(p.th) * 13, p.y - Math.cos(p.th) * 13, p.th + Math.PI);
      state.heading = ((p.th * 180 / Math.PI) % 360 + 360) % 360;
      // caméra simulée : cône de 60° devant le robot
      const objs = [];
      if (!state.ballHeld) {
        const d = Math.hypot(BALL.x - p.x, BALL.y - p.y);
        let a = Math.atan2(BALL.x - p.x, BALL.y - p.y) - p.th;
        a = Math.atan2(Math.sin(a), Math.cos(a));
        if (d < 220 && Math.abs(a) < Math.PI / 6) objs.push({ label: BALL.label, conf: Math.max(0.5, 0.97 - d / 600) });
      }
      if (state.stimObject) objs.push({ label: state.stimObject, conf: 0.9 });
      state.objects = objs;
    } else if (!state.telemetry) {
      if (state.stimObject) state.objects = [{ label: state.stimObject, conf: 0.9 }];
    }
    emit('tick');
    requestAnimationFrame(step);
  }

  function resetPose() {
    state.pose = state.mode === 'demo' ? { ...START } : { x: 0, y: 0, th: 0 };
    state.trail = []; state.ballHeld = false;
    emit('tick');
  }

  // ---------- rendu de la carte ----------
  function drawMap(canvas, opt) {
    opt = opt || {};
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (!cw || !ch) return;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr);
    }
    const css = getComputedStyle(document.documentElement);
    const col = n => css.getPropertyValue(n).trim();
    const demo = state.mode === 'demo';
    const p = state.pose;

    const viewW = ARENA.w + 24, viewH = ARENA.h + 24;
    const s = Math.min(cw / viewW, ch / viewH);
    // en mode robot (odométrie), la vue suit le robot
    const ox = demo ? 0 : p.x, oy = demo ? 0 : p.y;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.save();
    ctx.translate(cw / 2, ch / 2);
    ctx.scale(s, -s);
    ctx.translate(-ox, -oy);

    // grille 10 cm / 50 cm
    const gx0 = Math.floor((ox - cw / s / 2) / 10) * 10, gx1 = ox + cw / s / 2;
    const gy0 = Math.floor((oy - ch / s / 2) / 10) * 10, gy1 = oy + ch / s / 2;
    ctx.lineWidth = 1 / s;
    for (let x = gx0; x <= gx1; x += 10) {
      ctx.strokeStyle = x % 50 === 0 ? col('--grid-strong') : col('--grid');
      ctx.beginPath(); ctx.moveTo(x, gy0); ctx.lineTo(x, gy1); ctx.stroke();
    }
    for (let y = gy0; y <= gy1; y += 10) {
      ctx.strokeStyle = y % 50 === 0 ? col('--grid-strong') : col('--grid');
      ctx.beginPath(); ctx.moveTo(gx0, y); ctx.lineTo(gx1, y); ctx.stroke();
    }

    if (demo) {
      ctx.strokeStyle = col('--line-strong'); ctx.lineWidth = 2 / s;
      ctx.strokeRect(-ARENA.w / 2, -ARENA.h / 2, ARENA.w, ARENA.h);
      ctx.fillStyle = col('--obstacle');
      for (const o of OBSTACLES) {
        ctx.fillRect(o.x - o.w / 2, o.y - o.h / 2, o.w, o.h);
        ctx.strokeStyle = col('--line-strong'); ctx.lineWidth = 1 / s;
        ctx.strokeRect(o.x - o.w / 2, o.y - o.h / 2, o.w, o.h);
      }
      if (!state.ballHeld) {
        ctx.fillStyle = col('--ball');
        ctx.beginPath(); ctx.arc(BALL.x, BALL.y, BALL.r, 0, Math.PI * 2); ctx.fill();
      }
    } else {
      // origine de l'odométrie
      ctx.strokeStyle = col('--line-strong'); ctx.lineWidth = 1.5 / s;
      ctx.beginPath(); ctx.moveTo(-6, 0); ctx.lineTo(6, 0); ctx.moveTo(0, -6); ctx.lineTo(0, 6); ctx.stroke();
    }

    // trace
    if (state.trail.length > 1) {
      ctx.strokeStyle = col('--trail'); ctx.lineWidth = 2 / s; ctx.lineJoin = 'round';
      ctx.setLineDash([4 / s, 4 / s]);
      ctx.beginPath(); ctx.moveTo(state.trail[0].x, state.trail[0].y);
      for (const t of state.trail) ctx.lineTo(t.x, t.y);
      ctx.stroke(); ctx.setLineDash([]);
    }

    // robot
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(-p.th);
    // faisceaux ultrason (Avant + Gauche)
    if (demo) {
      ctx.fillStyle = col('--beam');
      if (state.dist.front != null) {
        const L = state.dist.front + 13;
        ctx.beginPath(); ctx.moveTo(0, 13);
        ctx.lineTo(Math.tan(0.13) * L, L); ctx.lineTo(-Math.tan(0.13) * L, L); ctx.closePath(); ctx.fill();
      }
      if (state.dist.left != null) {
        const L = state.dist.left + 9;
        ctx.beginPath(); ctx.moveTo(-9, 0);
        ctx.lineTo(-L, Math.tan(0.13) * L); ctx.lineTo(-L, -Math.tan(0.13) * L); ctx.closePath(); ctx.fill();
      }
      // cône caméra
      ctx.fillStyle = col('--cam-cone');
      ctx.beginPath(); ctx.moveTo(0, 12);
      ctx.arc(0, 12, 70, Math.PI / 2 - Math.PI / 6, Math.PI / 2 + Math.PI / 6); ctx.closePath(); ctx.fill();
    }
    // roues mecanum
    ctx.fillStyle = col('--wheel');
    for (const [wx, wy] of [[-12, 8], [12, 8], [-12, -8], [12, -8]]) {
      ctx.fillRect(wx - 3, wy - 5, 6, 10);
    }
    // châssis
    const bump = Object.values(state.bump).some(Boolean);
    ctx.fillStyle = bump ? col('--danger') : col('--robot');
    roundRect(ctx, -9, -13, 18, 26, 3); ctx.fill();
    // pince
    ctx.strokeStyle = col('--robot-accent'); ctx.lineWidth = 2 / s * 1.4; ctx.lineCap = 'round';
    const g = state.gripper.open ? 5 : 2;
    ctx.beginPath(); ctx.moveTo(-4, 13); ctx.lineTo(-g, 19); ctx.moveTo(4, 13); ctx.lineTo(g, 19); ctx.stroke();
    if (state.ballHeld) { ctx.fillStyle = col('--ball'); ctx.beginPath(); ctx.arc(0, 17, 3.5, 0, Math.PI * 2); ctx.fill(); }
    // flèche de cap
    ctx.fillStyle = col('--robot-accent');
    ctx.beginPath(); ctx.moveTo(0, 9); ctx.lineTo(4, 2); ctx.lineTo(-4, 2); ctx.closePath(); ctx.fill();
    // LED
    if (state.led) {
      ctx.fillStyle = ({ rouge: '#ff4d4d', vert: '#3ddc84', bleu: '#4da3ff', jaune: '#ffd23f', blanc: '#ffffff' })[state.led] || '#fff';
      ctx.beginPath(); ctx.arc(0, -7, 2.6, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    ctx.restore();

    if (!demo) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = col('--muted');
      ctx.font = '11px ' + col('--font-mono');
      ctx.fillText('Odométrie estimée (à partir des commandes envoyées)', 10, ch - 10);
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
  }

  // ---------- son ----------
  let actx = null;
  function beep(ms, freq) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'square'; o.frequency.value = freq || 880;
      g.gain.value = 0.04;
      o.connect(g); g.connect(actx.destination);
      o.start(); o.stop(actx.currentTime + (ms || 200) / 1000);
    } catch (e) { /* audio indisponible */ }
  }
  function say(text) {
    if (!opts.speech) return;
    try {
      const u = new SpeechSynthesisUtterance(text); u.lang = 'fr-FR';
      window.speechSynthesis.cancel(); window.speechSynthesis.speak(u);
    } catch (e) { /* synthèse indisponible */ }
  }

  async function detectBridgeAndStart() {
    if (isLocalClient && location.protocol.startsWith('http')) {
      try {
        const resp = await fetch('/api/bridge/status', { cache: 'no-store' });
        if (resp.ok) {
          const st = await resp.json();
          if (st && st.bridge) {
            state.bridgeAvailable = true;
            emit('status');
            if (st.connected && st.mode === 'ssh') {
              rpiHost = st.host || rpiHost;
              sshUser = st.user || sshUser;
              state.rpiHost = rpiHost;
              state.sshUser = sshUser;
              state.connected = true;
              state.linkKind = 'bridge';
              state.connState = 'connected';
              state.robotInfo = st.robot_info || null;
              if (st.rpi_stats) applyRpiStats(st.rpi_stats);
              else state.cpu = st.cpu_temp != null ? st.cpu_temp : null;
              if (st.telemetry) applyTelemetry(st.telemetry);
              state.transport = 'Wi-Fi SSH (sans code RPi)';
              openBridgeSSE();
              setMode('robot');
              emit('log', { lvl: 'ok', msg: 'Reconnecté à la session Wi-Fi RPi (' + rpiHost + ')' });
              return;
            }
            if (!opts.forceDemo) {
              connect(rpiHost, false, { probeOnly: true });
            }
            return;
          }
        }
      } catch (e) { /* pas de serveur pont local */ }
    }
    connect();
  }

  window.Robot = {
    state, cal, opts, CAPS, CMD_LABEL, FIRMWARE, DEFAULT_RPI_URL, DEFAULT_RPI_HOST, isLocalClient,
    on, emit, connect, disconnect, scanWifi, extractHost, normalizeUrl, getServerUrl, getRpiHost, getSshUser, getVideoUrl,
    drive, stop, action, heardWord, resetPose, drawMap, beep, say,
    saveCal() { store.set('cal', cal); },
    saveOpts() { store.set('opts', opts); },
    setForceDemo(v) {
      opts.forceDemo = v; store.set('opts', opts);
      if (v) {
        if (state.linkKind === 'bridge') {
          teardownSSE();
          fetch('/api/bridge/disconnect', { method: 'POST', keepalive: true }).catch(() => {});
        }
        teardownSocket();
        state.connected = false;
        state.linkKind = null;
        state.connState = 'disconnected';
        setMode('demo');
      } else {
        connect(state.bridgeAvailable ? rpiHost : serverUrl, true);
      }
    },
    get socket() { return socket; },
    store,
    start() { detectBridgeAndStart(); requestAnimationFrame(step); },
  };
})();
