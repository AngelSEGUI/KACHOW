/* =====================================================================
 * KACHOW — interface : onglets, pilotage, indicateurs, réglages
 * ===================================================================== */
document.addEventListener('DOMContentLoaded', () => {
  'use strict';
  const R = window.Robot;
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const S = R.state;

  // ------------------------------------------------------------ journal
  const logs = [$('#log-drive'), $('#log-prog')];
  function log(msg, lvl) {
    const t = new Date().toLocaleTimeString('fr-FR', { hour12: false });
    logs.forEach(ol => {
      if (!ol) return;
      const li = document.createElement('li');
      li.className = 'lvl-' + (lvl || 'info');
      li.innerHTML = '<time>' + t + '</time><span></span>';
      li.lastChild.textContent = msg;
      ol.appendChild(li);
      while (ol.children.length > 200) ol.firstChild.remove();
      ol.scrollTop = ol.scrollHeight;
    });
  }
  $$('[data-clear-log]').forEach(b => b.onclick = () => logs.forEach(l => l && (l.innerHTML = '')));
  R.on('log', d => log(d.msg, d.lvl));

  let toastT;
  function toast(m) {
    const t = $('#toast'); t.textContent = m; t.classList.add('is-on');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('is-on'), 2200);
  }

  // ------------------------------------------------------------ onglets (#pilotage, #programmation, #reglages)
  const VIEW_HASH = { drive: 'pilotage', program: 'programmation', settings: 'reglages' };
  const HASH_VIEW = Object.fromEntries(Object.entries(VIEW_HASH).map(([a, b]) => [b, a]));
  let view = 'drive';
  function showView(v, push) {
    view = v;
    $$('.tab').forEach(t => t.classList.toggle('is-active', t.dataset.view === v));
    $$('.view').forEach(s => s.classList.toggle('is-active', s.id === 'view-' + v));
    if (push) { try { history.replaceState(null, '', '#' + VIEW_HASH[v]); } catch (e) { location.hash = VIEW_HASH[v]; } }
    if (v !== 'drive') releasePad();
    placeCamera();
  }
  $$('.tab').forEach(t => t.onclick = () => showView(t.dataset.view, true));
  window.addEventListener('hashchange', () => { const v = HASH_VIEW[location.hash.slice(1)]; if (v) showView(v); });

  // segmented controls
  function seg(id, fn) {
    const el = $(id);
    el.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      el.querySelectorAll('button').forEach(x => x.classList.toggle('is-active', x === b));
      fn(b.dataset.v);
    });
    return v => { el.querySelectorAll('button').forEach(x => x.classList.toggle('is-active', x.dataset.v === v)); fn(v); };
  }
  const setVision = seg('#vision-seg', v => { $('#cam-wrap').hidden = v !== 'cam'; $('#map-wrap').hidden = v !== 'map'; });
  let sideView = 'view';
  seg('#side-seg', v => { sideView = v; $('#side-view').hidden = v !== 'view'; $('#side-code').hidden = v !== 'code'; placeCamera(); });

  // un seul flux MJPEG (YOLO tourne une seule fois sur la RPi) : on déplace le même élément
  const camModule = $('#cam-module');
  function placeCamera() {
    const host = (view === 'program' && sideView === 'view' && S.mode === 'robot') ? $('#side-cam') : $('#cam-wrap');
    if (camModule.parentElement !== host) host.appendChild(camModule);
  }

  // thème clair / sombre (« auto » suit le réglage du système)
  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  let themePref = R.store.get('themePref', document.documentElement.dataset.defaultTheme || 'dark');
  function applyTheme(pref) {
    themePref = pref; R.store.set('themePref', pref);
    const t = pref === 'auto' ? (mq && mq.matches ? 'light' : 'dark') : pref;
    document.documentElement.dataset.theme = t;
    const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = t === 'light' ? '#f7efe4' : '#120a07';
    $$('#theme-pick button').forEach(b => b.classList.toggle('is-active', b.dataset.t === pref));
  }
  if (mq && mq.addEventListener) mq.addEventListener('change', () => { if (themePref === 'auto') applyTheme('auto'); });
  $('#theme-btn').onclick = () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next); toast(next === 'light' ? 'Thème clair' : 'Thème sombre');
  };
  $('#theme-pick').addEventListener('click', e => { const b = e.target.closest('button'); if (b) applyTheme(b.dataset.t); });
  applyTheme(themePref);

  // ------------------------------------------------------------ caméra
  const img = $('#camera-feed');
  let activeCamUrl = null;
  function setCamera(on) {
    if (on && S.mode === 'robot') {
      if (document.readyState !== 'complete') {      // flux MJPEG infini : on attend la fin du chargement de la page
        window.addEventListener('load', () => setCamera(S.mode === 'robot'), { once: true });
        return;
      }
      const feedUrl = R.getVideoUrl();
      if (!img.getAttribute('src') || activeCamUrl !== feedUrl) {
        activeCamUrl = feedUrl;
        img.onerror = () => { S.camera = 'off'; updateStatus(); camModule.classList.add('is-off'); };
        img.onload = () => { S.camera = 'live'; updateStatus(); camModule.classList.remove('is-off'); };
        img.src = feedUrl + '?t=' + Date.now();
        S.camera = 'wait';
      }
      camModule.classList.remove('is-off');
    } else {
      activeCamUrl = null;
      img.removeAttribute('src');
      S.camera = 'off';
      camModule.classList.add('is-off');
    }
  }

  // ------------------------------------------------------------ connexion RPi (popover + réglages)
  const connPopover = $('#conn-popover');
  const chipLink = $('#chip-link');
  const urlInputs = [$('#pop-rpi-url'), $('#set-rpi-url')];
  const userInputs = [$('#pop-ssh-user'), $('#set-ssh-user')];
  const passInputs = [$('#pop-ssh-pass'), $('#set-ssh-pass')];

  function displayTarget() {
    return S.bridgeAvailable ? S.rpiHost : S.serverUrl;
  }
  function syncInputs() {
    const target = displayTarget();
    urlInputs.forEach(inp => { if (inp && document.activeElement !== inp) inp.value = target; });
    userInputs.forEach(inp => { if (inp && document.activeElement !== inp) inp.value = R.getSshUser(); });
  }
  function mirrorPair(inputs) {
    inputs.forEach(inp => {
      if (!inp) return;
      inp.addEventListener('input', () => {
        inputs.forEach(other => { if (other && other !== inp) other.value = inp.value; });
      });
    });
  }
  mirrorPair(urlInputs);
  mirrorPair(userInputs);
  mirrorPair(passInputs);

  function setPopover(open) {
    connPopover.hidden = !open;
    chipLink.setAttribute('aria-expanded', String(open));
    if (open) {
      syncInputs();
      if (S.needPassword && S.bridgeAvailable && $('#pop-ssh-pass')) {
        $('#pop-ssh-pass').focus();
      } else {
        $('#pop-rpi-url').focus();
      }
    }
  }
  chipLink.addEventListener('click', e => { e.stopPropagation(); setPopover(connPopover.hidden); });
  $('#pop-close').addEventListener('click', () => setPopover(false));
  document.addEventListener('click', e => {
    if (!connPopover.hidden && !connPopover.contains(e.target) && !chipLink.contains(e.target)) {
      setPopover(false);
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !connPopover.hidden) setPopover(false);
  });

  function readCreds(prefix) {
    const uEl = $('#' + prefix + '-ssh-user');
    const pEl = $('#' + prefix + '-ssh-pass');
    return {
      user: uEl ? uEl.value.trim() : R.getSshUser(),
      password: pEl ? pEl.value : '',
    };
  }

  async function doConnect(targetRaw, prefix) {
    const target = S.bridgeAvailable ? R.extractHost(targetRaw) : R.normalizeUrl(targetRaw);
    urlInputs.forEach(inp => { if (inp) inp.value = target; });
    toast('Connexion Wi-Fi à ' + target + '…');
    const res = await R.connect(target, true, readCreds(prefix || 'pop'));
    if (res && res.ok) {
      setPopover(false);
      toast('Connecté à la Raspberry Pi !');
    } else if (res && res.need_password) {
      toast('Mot de passe SSH de la RPi requis');
      if (prefix !== 'set') {
        setPopover(true);
        const pw = $('#pop-ssh-pass');
        if (pw) { pw.focus(); pw.select(); }
      } else {
        const pw = $('#set-ssh-pass');
        if (pw) { pw.focus(); pw.select(); }
      }
    } else if (res && res.error) {
      toast(res.error);
    }
  }

  function handleConnSubmit(prefix) {
    if (S.connected) {
      R.disconnect();
      toast('Déconnecté de la Raspberry Pi');
    } else {
      const inp = $('#' + prefix + '-rpi-url');
      doConnect(inp ? inp.value : displayTarget(), prefix);
    }
  }
  $('#pop-conn-form').addEventListener('submit', e => { e.preventDefault(); handleConnSubmit('pop'); });
  $('#set-conn-form').addEventListener('submit', e => { e.preventDefault(); handleConnSubmit('set'); });

  function renderScanResults(hosts) {
    $$('[data-scan-results]').forEach(box => {
      box.innerHTML = '';
      if (!hosts.length) {
        box.hidden = false;
        box.innerHTML = '<span class="found-empty">Aucune Raspberry Pi détectée sur ce Wi-Fi.</span>';
        return;
      }
      box.hidden = false;
      hosts.forEach(h => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'found-btn';
        btn.dataset.foundHost = h.host;
        const tags = [];
        if (h.app) tags.push('<span class="found-tag tag-app">app.py</span>');
        if (h.ssh) tags.push('<span class="found-tag tag-ssh">SSH</span>');
        btn.innerHTML = '<span></span><span class="found-tags">' + tags.join('') + '</span>';
        btn.firstChild.textContent = h.label || h.host;
        box.appendChild(btn);
      });
    });
  }

  $$('[data-scan-results]').forEach(box => box.addEventListener('click', e => {
    const b = e.target.closest('[data-found-host]'); if (!b) return;
    const prefix = box.closest('#conn-popover') ? 'pop' : 'set';
    doConnect(b.dataset.foundHost, prefix);
  }));

  let scanning = false;
  async function runWifiScan() {
    if (scanning || !S.bridgeAvailable) return;
    scanning = true;
    $$('[data-scan]').forEach(b => { b.disabled = true; b.textContent = 'Scan…'; });
    try {
      const hosts = await R.scanWifi();
      renderScanResults(hosts);
      if (hosts.length) {
        toast(hosts.length + ' appareil(s) trouvé(s) sur le Wi-Fi');
      } else {
        toast('Aucune Raspberry Pi trouvée — vérifiez le Wi-Fi');
      }
    } finally {
      scanning = false;
      $$('[data-scan]').forEach(b => { b.disabled = false; b.textContent = 'Scanner Wi-Fi'; });
    }
  }

  $$('[data-presets]').forEach(box => box.addEventListener('click', e => {
    const scanBtn = e.target.closest('[data-scan]');
    if (scanBtn) { runWifiScan(); return; }
    const b = e.target.closest('[data-url]'); if (!b) return;
    const prefix = box.closest('#conn-popover') ? 'pop' : 'set';
    doConnect(b.dataset.url, prefix);
  }));

  $('#banner-connect').addEventListener('click', () => {
    doConnect(displayTarget(), 'pop');
  });
  $('#banner-config').addEventListener('click', e => { e.stopPropagation(); setPopover(true); });
  syncInputs();

  // ------------------------------------------------------------ statut
  function updateStatus() {
    const robot = S.mode === 'robot';
    const target = displayTarget();
    const connState = R.opts.forceDemo ? 'idle' : (S.connected ? 'connected' : S.connState === 'connecting' ? 'warn' : 'err');
    const connLabel = R.opts.forceDemo ? 'Démo' : (S.connected ? 'Connecté' : S.connState === 'connecting' ? 'Connexion…' : 'Déconnecté');
    const connLong = R.opts.forceDemo
      ? 'Mode démo forcé'
      : (S.connected ? 'Connecté · ' + target : S.connState === 'connecting' ? 'Connexion à ' + target + '…' : 'Déconnecté · ' + target);

    document.body.dataset.bridge = S.bridgeAvailable ? '1' : '0';
    chipLink.dataset.state = connState;
    $('#st-link').textContent = connLabel;
    chipLink.title = connLong + ' (cliquer pour gérer la connexion)';

    ['pop', 'set'].forEach(p => {
      const st = $('#' + p + '-status');
      if (st) st.dataset.state = connState;
      const txt = $('#' + p + '-status-text');
      if (txt) txt.textContent = connLong;
      const btn = $('#' + p + '-conn-btn');
      if (btn) {
        btn.dataset.connected = String(S.connected);
        btn.textContent = S.connected ? 'Déconnecter' : (S.connState === 'connecting' ? 'Connexion…' : 'Connecter');
      }
      const pw = $('#' + p + '-ssh-pass');
      if (pw) pw.classList.toggle('is-required', !!S.needPassword && !S.connected);
    });

    let metaText = '';
    if (S.connected) {
      const info = S.robotInfo;
      const parts = [S.transport || 'Wi-Fi'];
      if (info) {
        parts.push('ESP32 : ' + (info.esp32 ? ('OK' + (info.port ? ' ' + info.port : '')) : 'dry-run'));
        parts.push('Caméra : ' + (info.camera ? 'OK' : 'off'));
      }
      metaText = parts.join(' · ');
    } else if (S.lastError) {
      metaText = S.lastError;
    }
    ['#pop-meta', '#set-meta'].forEach(sel => {
      const el = $(sel);
      if (el) {
        el.textContent = metaText;
        el.dataset.state = S.connected ? 'ok' : (S.lastError ? 'err' : '');
      }
    });

    const b = S.battery;
    $('#st-batt').textContent = b == null ? '—' : Math.round(b) + ' %';
    $('#batt-fill').style.width = (b == null ? 0 : Math.max(4, Math.min(100, b))) + '%';
    $('#chip-batt').dataset.state = b == null ? 'idle' : b < 20 ? 'err' : b < 40 ? 'warn' : 'ok';

    const c = S.cpu;
    $('#st-cpu').textContent = c == null ? '—' : c.toFixed(1) + ' °C';
    $('#chip-cpu').dataset.state = c == null ? 'idle' : c >= 80 ? 'err' : c >= 70 ? 'warn' : 'ok';
    $('#chip-cpu').title = c == null
      ? 'Température CPU de la Raspberry Pi'
      : 'Température CPU RPi : ' + c.toFixed(2) + ' °C' + (S.throttled ? ' (bridage thermique/alim actif !)' : '');

    const v5 = S.voltage5v;
    const vc = S.voltageCore;
    const voltChip = $('#chip-volt');
    const stVolt = $('#st-volt');
    let voltDetail = '—';
    if (v5 != null) {
      stVolt.textContent = v5.toFixed(2) + ' V';
      voltChip.dataset.state = (S.undervoltage || v5 < 4.75 || v5 > 5.35)
        ? 'err'
        : (S.undervoltagePast || v5 < 4.90 || v5 > 5.25) ? 'warn' : 'ok';
      voltDetail = v5.toFixed(3) + ' V (5V EXT)' + (vc != null ? ' · Core ' + vc.toFixed(3) + ' V' : '');
      if (S.undervoltage) voltDetail += ' · SOUS-TENSION !';
      else if (S.undervoltagePast) voltDetail += ' · sous-tension détectée';
      voltChip.title = 'Tension reçue par la RPi : ' + voltDetail;
    } else if (vc != null) {
      stVolt.textContent = vc.toFixed(3) + ' V';
      voltChip.dataset.state = S.undervoltage ? 'err' : (S.undervoltagePast ? 'warn' : 'ok');
      voltDetail = vc.toFixed(3) + ' V (Core — pas de sonde 5V sur ce modèle)';
      if (S.undervoltage) voltDetail += ' · SOUS-TENSION !';
      voltChip.title = 'Tension RPi : ' + voltDetail;
    } else {
      stVolt.textContent = '—';
      voltChip.dataset.state = 'idle';
      if (S.connected && S.voltageError) {
        voltDetail = 'Indisponible (' + S.voltageError + ')';
        voltChip.title = 'Tension RPi : ' + voltDetail;
      } else if (S.connected && S.linkKind === 'socket') {
        voltDetail = '— (relancez app.py à jour sur la RPi ou utilisez le pont Wi-Fi SSH)';
        voltChip.title = 'Tension RPi : ' + voltDetail;
      } else {
        voltChip.title = "Tension d'alimentation reçue par la Raspberry Pi";
      }
    }

    $('#st-cam').textContent = S.camera === 'live' ? 'Live' : S.camera === 'wait' ? '…' : 'Off';
    $('#chip-cam').dataset.state = S.camera === 'live' ? 'ok' : S.camera === 'wait' ? 'warn' : 'idle';

    $('#mode-banner').hidden = robot;
    const bannerPill = $('#banner-pill');
    if (bannerPill) {
      bannerPill.textContent = R.opts.forceDemo ? 'Démo' : (S.connState === 'connecting' ? 'Connexion' : 'Hors ligne');
      bannerPill.dataset.state = R.opts.forceDemo ? 'demo' : 'err';
    }
    const bannerUrl = $('#banner-url');
    if (bannerUrl) bannerUrl.textContent = target;

    document.body.dataset.mode = S.mode;
    $('#sensor-src').textContent = 'source : ' + (robot ? (S.telemetry ? 'télémétrie robot' : 'odométrie estimée') : 'simulateur');
    $('#kv-rpi').textContent = target;
    $('#kv-status').textContent = connLabel;
    $('#kv-cpu').textContent = c == null ? '—' : c.toFixed(2) + ' °C' + (S.throttled ? ' (throttled)' : '');
    $('#kv-volt').textContent = voltDetail;
    $('#kv-mode').textContent = robot ? 'Robot réel (Wi-Fi → RPi → ESP32)' : 'Démo (simulateur local)';
    $('#kv-transport').textContent = robot ? (S.transport || 'Wi-Fi') : '—';
  }
  R.on('status', updateStatus);
  R.on('mode', m => {
    setCamera(m === 'robot');
    setVision(m === 'robot' ? 'cam' : 'map');   // en réel : caméra seule, pas de carte
    placeCamera();
    $('#opt-demo').checked = R.opts.forceDemo;
    if (m === 'demo') log('Mode démo : commandes envoyées au simulateur', 'info');
  });

  // ------------------------------------------------------------ pavé de commande
  const pad = $('#pad');
  let padCmd = null, padBtn = null, padPointer = null;

  function press(cmd, btn) {
    if (window.Blocks && Blocks.isRunning()) { toast('Un programme est en cours — arrêtez-le d\'abord'); return; }
    if (padCmd === cmd) return;
    if (padBtn) padBtn.classList.remove('is-pressed');
    padCmd = cmd; padBtn = btn;
    if (btn) btn.classList.add('is-pressed');
    if (R.opts.haptic && navigator.vibrate) { try { navigator.vibrate(15); } catch (e) { /* rien */ } }
    R.drive(cmd);
  }
  function releasePad() {
    if (padBtn) padBtn.classList.remove('is-pressed');
    if (padCmd && padCmd !== 'stop') R.drive('stop');
    padCmd = null; padBtn = null; padPointer = null;
  }

  pad.addEventListener('pointerdown', e => {
    const b = e.target.closest('.pad-btn'); if (!b) return;
    e.preventDefault();
    padPointer = e.pointerId;
    try { b.setPointerCapture(e.pointerId); } catch (_) { /* rien */ }
    if (b.dataset.cmd === 'stop') { emergencyStop(); return; }
    press(b.dataset.cmd, b);
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(ev =>
    pad.addEventListener(ev, e => { if (e.pointerId === padPointer) releasePad(); }));
  pad.addEventListener('contextmenu', e => e.preventDefault());

  // clavier
  // touches par caractère (AZERTY et QWERTY) + flèches
  const KEYS = {
    ArrowUp: 'forward', z: 'forward', w: 'forward',
    ArrowDown: 'backward', s: 'backward',
    ArrowLeft: 'left', q: 'left',
    ArrowRight: 'right', d: 'right',
  };
  const keyOf = e => e.key && e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const held = new Set();
  window.addEventListener('keydown', e => {
    if (e.target.closest && e.target.closest('input, select, textarea')) return;
    if (e.code === 'Space') { e.preventDefault(); emergencyStop(); return; }
    if (view !== 'drive' || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = keyOf(e), cmd = KEYS[k]; if (!cmd) return;
    e.preventDefault();
    if (e.repeat) return;
    held.add(k);
    press(cmd, pad.querySelector(`[data-cmd="${cmd}"]`));
  });
  window.addEventListener('keyup', e => {
    const k = keyOf(e);
    if (!held.has(k)) return;
    held.delete(k);
    if (!held.size) releasePad();
    else { const last = [...held].pop(); press(KEYS[last], pad.querySelector(`[data-cmd="${KEYS[last]}"]`)); }
  });
  // sécurité : on coupe si la page perd le focus
  window.addEventListener('blur', () => { held.clear(); releasePad(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { held.clear(); releasePad(); } });

  R.on('cmd', c => {
    $('#cmd-now').textContent = R.CMD_LABEL[c] || c;
    $('#cmd-now').dataset.moving = c !== 'stop';
  });

  function emergencyStop() {
    if (window.Blocks) Blocks.abort();
    held.clear();
    releasePad();
    R.stop();
    const b = $('#estop'); b.classList.add('is-hit'); setTimeout(() => b.classList.remove('is-hit'), 300);
    log('Arrêt d\'urgence', 'err');
  }
  $('#estop').onclick = emergencyStop;

  // collision
  const SIDE_FR = { front: 'avant', back: 'arrière', left: 'gauche', right: 'droite' };
  R.on('bump', side => {
    log('Collision ' + SIDE_FR[side] + ' — mouvement interrompu', 'err');
    R.beep(1000, 880);
    setTimeout(() => R.say('Collision ' + SIDE_FR[side]), 1050);
    if (padCmd) releasePad();
  });

  // ------------------------------------------------------------ capteurs
  let lastSensors = 0;
  function updateSensors() {
    const fmt = d => d == null ? '—' : (d >= 400 ? '> 400' : (d < 100 ? d.toFixed(1) : Math.round(d))) + ' cm';
    const pct = d => d == null ? 0 : Math.max(0, Math.min(100, 100 - d / 2));
    for (const [k, id] of [['front', 's-dfront'], ['left', 's-dleft']]) {
      const d = S.dist[k];
      const valEl = $('#' + id);
      if (valEl) valEl.textContent = fmt(d);
      const bar = $('#' + id + '-bar');
      if (bar) {
        bar.style.width = pct(d) + '%';
        bar.dataset.level = d == null ? '' : d < 15 ? 'err' : d < 35 ? 'warn' : 'ok';
      }
    }
    $$('#bumpers i').forEach(i => i.classList.toggle('is-on', !!S.bump[i.dataset.side]));
    const h = S.heading != null ? S.heading : ((S.pose.th * 180 / Math.PI) % 360 + 360) % 360;
    $('#s-heading').textContent = Math.round(h) + '°';
    $('#compass-needle').style.transform = `rotate(${h}deg)`;
    const det = S.objects.map(o => o.label + ' ' + Math.round(o.conf * 100) + '%').join(' · ');
    $('#hud-det').textContent = det || 'aucun objet';
    const pose = `x ${Math.round(S.pose.x)} · y ${Math.round(S.pose.y)} · θ ${Math.round(h)}°`;
    $('#pose-drive').textContent = pose; $('#pose-prog').textContent = pose;
  }
  R.on('sensors', updateSensors);

  const mapDrive = $('#map-drive'), mapProg = $('#map-prog');
  R.on('tick', () => {
    const now = performance.now();
    if (now - lastSensors > 100) { lastSensors = now; updateSensors(); }
    if (S.mode !== 'demo') return;               // pas de carte sur le robot réel
    if (view === 'drive' && !$('#map-wrap').hidden) R.drawMap(mapDrive);
    if (view === 'program' && sideView === 'view') R.drawMap(mapProg);
  });
  $('#reset-pose').onclick = () => { R.resetPose(); log('Position réinitialisée', 'info'); };

  // ------------------------------------------------------------ stimuli (tests des conditions)
  $('#stim-object').onchange = e => { S.stimObject = e.target.value; };
  $('#stim-words').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    R.heardWord(b.dataset.w);
    b.classList.add('is-hit'); setTimeout(() => b.classList.remove('is-hit'), 300);
  });

  // ------------------------------------------------------------ réglages
  $('#kv-url').textContent = location.protocol.startsWith('http') ? location.origin : '— (fichier local)';
  const wifi = R.store.get('wifi', 'ap');
  $$('#wifi-mode input').forEach(r => { r.checked = r.value === wifi; r.onchange = () => R.store.set('wifi', r.value); });

  for (const [id, k] of [['#cal-lin', 'lin'], ['#cal-rot', 'rot']]) {
    const el = $(id); el.value = R.cal[k];
    el.onchange = () => { const v = parseFloat(el.value); if (v > 0) { R.cal[k] = v; R.saveCal(); toast('Calibration enregistrée'); } else el.value = R.cal[k]; };
  }
  $('#cal-test').onclick = async () => {
    if (Blocks.isRunning()) return;
    const ms = 50 / R.cal.lin * 1000;
    log(`Test calibration : avance ${(ms / 1000).toFixed(2)} s — mesurez la distance réelle`, 'info');
    R.drive('forward');
    setTimeout(() => { R.drive('stop'); log('Test terminé. Ajustez la vitesse linéaire si la distance ≠ 50 cm.', 'ok'); }, ms);
  };

  const caps = $('#caps-table');
  caps.innerHTML = '<thead><tr><th>Fonction</th><th>Série</th><th>État</th></tr></thead><tbody>' +
    R.CAPS.map(c => `<tr><td>${c.label}</td><td><code>${c.serial}</code></td><td><span class="tag ${c.ok ? 'tag-ok' : 'tag-sim'}">${c.ok ? 'firmware' : 'à venir'}</span></td></tr>`).join('') +
    '</tbody>';

  $('#opt-demo').checked = R.opts.forceDemo;
  $('#opt-demo').onchange = e => R.setForceDemo(e.target.checked);
  $('#opt-haptic').checked = R.opts.haptic;
  $('#opt-haptic').onchange = e => { R.opts.haptic = e.target.checked; R.saveOpts(); };
  $('#opt-speech').checked = R.opts.speech;
  $('#opt-speech').onchange = e => { R.opts.speech = e.target.checked; R.saveOpts(); };

  // ------------------------------------------------------------ programmation
  Blocks.init({
    log,
    toast,
    setRunning(on) {
      $('#run-btn').disabled = on;
      $('#stop-btn').disabled = !on;
      $('#run-state').textContent = on ? 'En cours…' : 'Prêt';
      $('#run-state').dataset.on = on;
      document.body.classList.toggle('is-running', on);
    },
  });

  // ------------------------------------------------------------ démarrage
  setCamera(false);
  setVision('map');
  { const v = HASH_VIEW[location.hash.slice(1)]; if (v) showView(v); }
  updateStatus();
  R.start();
  log('Interface prête', 'ok');
});
