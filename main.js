const {
  app, BrowserWindow, ipcMain, desktopCapturer, session, systemPreferences, shell, Menu, Tray, nativeImage,
} = require('electron');
const path = require('path');

// Permite rodar duas cópias no mesmo PC (útil para testar): MEUDISC_PROFILE=b npm start
if (process.env.MEUDISC_PROFILE) {
  app.setPath('userData', path.join(app.getPath('appData'), `MeuDisc-${process.env.MEUDISC_PROFILE}`));
}

// O app continua capturando/enviando a tela em velocidade total mesmo minimizado
// ou atrás de um jogo em tela cheia.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('force_high_performance_gpu');

let win = null;
let pendingShare = null; // fonte escolhida no seletor, consumida pelo getDisplayMedia
let tray = null;
let quitting = false;    // true só quando o app vai fechar de verdade (menu da bandeja, desligar o PC)
let trayHintShown = false;
const hintedRooms = new Set();

// O app fica vivo na bandeja, então abrir de novo só mostra a janela que já existe.
// Cada MEUDISC_PROFILE é uma cópia separada (a trava é por pasta de dados).
const isFirstCopy = app.requestSingleInstanceLock();
if (!isFirstCopy) app.quit();
else {
  app.on('second-instance', (_e, argv) => {
    showWindow();
    receiveInvite(inviteFromArgs(argv));
  });
}

// Link de convite: meudisc://entrar/CODIGO abre o app e entra na sala.
// A página do convite (docs/entrar) chama este endereço.
const PROTOCOL = 'meudisc';
let pendingInvite = '';
function inviteFromUrl(url) {
  const s = String(url || '');
  if (!s.toLowerCase().startsWith(`${PROTOCOL}:`)) return '';
  // O código é o último pedaço do endereço: meudisc://entrar/ABC234 (ou ...?sala=ABC234).
  const rest = s.slice(PROTOCOL.length + 1).toUpperCase().replace(/[/\s]+$/, '');
  const m = /(?:ENTRAR\/|SALA=)([A-HJ-NP-Z2-9]{6})$/.exec(rest);
  return m ? m[1] : '';
}
function inviteFromArgs(argv) {
  for (const a of argv || []) {
    const code = inviteFromUrl(a);
    if (code) return code;
  }
  return '';
}
// Guarda o código e avisa a página, que busca com invite:take (assim não se perde se a
// página ainda estiver carregando).
function receiveInvite(code) {
  if (!code) return;
  pendingInvite = code;
  if (win && !win.isDestroyed()) win.webContents.send('invite');
}
if (isFirstCopy) {
  pendingInvite = inviteFromArgs(process.argv);
  // Mac: o sistema entrega o link por este evento (antes ou depois do app abrir).
  app.on('open-url', (e, url) => {
    e.preventDefault();
    const code = inviteFromUrl(url);
    if (!code) return;
    if (app.isReady()) showWindow();
    receiveInvite(code);
  });
  // Cópias de teste (MEUDISC_PROFILE) não tomam o link da cópia principal.
  if (!process.env.MEUDISC_PROFILE) {
    if (process.defaultApp) {
      // npm start: o Windows precisa abrir o electron com a pasta do projeto.
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1] || '.')]);
    } else {
      app.setAsDefaultProtocolClient(PROTOCOL);
    }
  }
}
ipcMain.handle('invite:take', () => {
  const code = pendingInvite;
  pendingInvite = '';
  return code;
});

function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  // No Windows o .ico traz o tamanho certo para cada escala de tela.
  const icon = process.platform === 'win32'
    ? nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.ico'))
    : nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png')).resize({ width: 18, height: 18 });
  tray = new Tray(icon);
  tray.setToolTip('MeuDisc');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir o MeuDisc', click: showWindow },
    { type: 'separator' },
    { label: 'Fechar o MeuDisc', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
}

// Fechar a janela só esconde: a chamada e as transmissões continuam.
function hideToTray() {
  win.hide();
  if (!tray || process.platform !== 'win32') return;
  // O título da janela é "MeuDisc — Sala CÓDIGO" enquanto você está numa sala.
  const room = /Sala (\S+)/.exec(win.getTitle());
  // Avisa uma vez e de novo a cada sala: fechar a janela não tira ninguém da chamada.
  if (room ? hintedRooms.has(room[1]) : trayHintShown) return;
  trayHintShown = true;
  if (room) hintedRooms.add(room[1]);
  tray.displayBalloon({
    title: room ? `Você continua na sala ${room[1]}` : 'O MeuDisc continua aberto',
    content: `${room ? 'A chamada segue, com o microfone como estava. ' : ''}Para fechar de vez, clique com o botão direito neste ícone e escolha Fechar o MeuDisc.`,
    noSound: true,
    respectQuietTime: true,
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#1b2029',
    title: 'MeuDisc',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    hideToTray();
  });
  // Desligar ou reiniciar o PC não pode ficar esperando o app.
  win.on('query-session-end', () => { quitting = true; });
  win.on('session-end', () => { quitting = true; });
  win.on('page-title-updated', (_e, title) => { if (tray) tray.setToolTip(title); });

  // Links externos abrem no navegador, nunca dentro do app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
}

function setupPermissions() {
  const allowed = new Set([
    'media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write',
    'notifications', 'speaker-selection', 'screen-wake-lock', 'clipboard-read',
  ]);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));

  ses.setDisplayMediaRequestHandler(async (_request, callback) => {
    const choice = pendingShare;
    pendingShare = null;
    if (!choice) return callback(null);
    // Som do navegador compartilhado: captura o áudio dele. Quem abriu ouve pelo app
    // (com controle de volume), não direto do navegador escondido.
    if (choice.browserAudio) {
      const frame = sharedBrowser && sharedBrowser.win && !sharedBrowser.win.isDestroyed()
        ? sharedBrowser.win.webContents.mainFrame : null;
      if (!frame) return callback(null);
      try {
        return callback({ video: frame, audio: frame, enableLocalEcho: false });
      } catch (err) {
        console.error('som do navegador', err);
        return callback(null);
      }
    }
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const source = sources.find((s) => s.id === choice.id);
      if (!source) return callback(null);
      const streams = { video: source };
      if (choice.audio && process.platform === 'win32') streams.audio = 'loopback';
      callback(streams);
    } catch (err) {
      console.error('display media', err);
      callback(null);
    }
  });
}

ipcMain.handle('sources:list', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 400, height: 225 },
    fetchWindowIcons: true,
  });
  return sources
    .filter((s) => !s.name.startsWith('MeuDisc'))
    .map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.id.startsWith('screen:') ? 'screen' : 'window',
      thumb: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
    }));
});

ipcMain.handle('sources:choose', (_e, choice) => {
  if (choice && choice.browserAudio) pendingShare = { browserAudio: true };
  else pendingShare = choice && typeof choice.id === 'string' ? { id: choice.id, audio: !!choice.audio } : null;
  return true;
});

// Captura direta da tela inteira (Windows, DXGI): chega à taxa do monitor (120/144/165 Hz).
let nativeCapture = null;
function nativeModule() {
  try { return require('./native/screen-capture'); } catch (e) { console.warn('[captura]', e.message); return null; }
}
ipcMain.handle('native:available', () => {
  const m = nativeModule();
  return !!(m && m.available());
});
ipcMain.handle('native:start', async (e, opts) => {
  const m = nativeModule();
  if (nativeCapture) { nativeCapture.stop(); nativeCapture = null; }
  if (!m || !m.available()) return { ok: false, error: 'indisponível' };
  const cap = new m.NativeCapture(e.sender);
  try {
    const info = await cap.start({ sourceId: String(opts && opts.sourceId), fps: Number(opts && opts.fps) || 60 });
    nativeCapture = cap;
    return { ok: true, ...info };
  } catch (err) {
    cap.stop();
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('native:stop', () => {
  if (nativeCapture) { nativeCapture.stop(); nativeCapture = null; }
});
ipcMain.handle('native:stats', () => (nativeCapture ? { ...nativeCapture.stats, inflight: nativeCapture.inflight } : null));

// Som do compartilhamento (Windows): só o programa da janela escolhida, ou o PC
// inteiro menos o próprio MeuDisc (assim a voz da sala não volta como eco).
let appAudio = null;
function stopAppAudio() {
  const w = appAudio;
  appAudio = null;
  if (w) {
    w.postMessage({ cmd: 'stop' });
    setTimeout(() => w.terminate().catch(() => {}), 1500);
  }
}
ipcMain.handle('native:audioStart', (e, opts) => {
  stopAppAudio();
  if (process.platform !== 'win32') return { ok: false, error: 'só no Windows' };
  const sourceId = String((opts && opts.sourceId) || '');
  const isWindow = sourceId.startsWith('window:');
  const workerData = isWindow
    ? { mode: 'include', hwnd: Number(sourceId.split(':')[1]) || 0 }
    : { mode: 'exclude', pid: process.pid };
  const { Worker } = require('worker_threads');
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { stopAppAudio(); done({ ok: false, error: 'sem resposta' }); }, 6000);
    let w;
    try {
      w = new Worker(path.join(__dirname, 'native', 'audio-worker.js'), { workerData });
    } catch (err) {
      done({ ok: false, error: err.message });
      return;
    }
    appAudio = w;
    let failed = false;
    const fail = (message) => {
      if (failed) return;
      failed = true;
      const wasReady = settled;
      done({ ok: false, error: message });
      if (wasReady && appAudio === w && !e.sender.isDestroyed()) e.sender.send('native:audioError', message);
      if (appAudio === w) appAudio = null;
    };
    w.on('message', (m) => {
      if (m.type === 'ready') done({ ok: true, mode: workerData.mode, pid: m.pid });
      else if (m.type === 'pcm') { if (appAudio === w && !e.sender.isDestroyed()) e.sender.send('native:audio', m.data); }
      else if (m.type === 'error') { console.warn('[som]', m.message); fail(m.message); }
    });
    w.on('error', (err) => fail(err.message));
    w.on('exit', (code) => { if (appAudio === w) fail(`captura de som encerrada (${code})`); });
  });
});
ipcMain.handle('native:audioStop', () => stopAppAudio());

// Navegador compartilhado da sala.
let sharedBrowser = null;
ipcMain.handle('browser:open', async (e, opts) => {
  if (sharedBrowser) { sharedBrowser.close(); sharedBrowser = null; }
  try {
    const { SharedBrowser } = require('./native/shared-browser');
    const b = new SharedBrowser(e.sender, { width: 1280, height: 720, fps: 60 });
    sharedBrowser = b;
    await b.open(opts && opts.url);
    if (sharedBrowser !== b) { b.close(); return { ok: false, error: 'fechado' }; }
    return { ok: true, width: b.width, height: b.height, adblock: b.adblock };
  } catch (err) {
    if (sharedBrowser) { sharedBrowser.close(); sharedBrowser = null; }
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('browser:adblock', async (_e, on) => {
  if (sharedBrowser) await sharedBrowser.setAdblock(!!on);
  return sharedBrowser ? sharedBrowser.state() : null;
});
ipcMain.handle('browser:close', () => {
  if (sharedBrowser) { sharedBrowser.close(); sharedBrowser = null; }
});
ipcMain.handle('browser:state', () => (sharedBrowser ? sharedBrowser.state() : null));
ipcMain.handle('browser:audioSourceId', (e) => (sharedBrowser ? sharedBrowser.audioSourceId(e.sender) : null));
ipcMain.handle('browser:stats', () => (sharedBrowser ? { ...sharedBrowser.stats, inflight: sharedBrowser.inflight } : null));
ipcMain.on('browser:input', (_e, ev) => { if (sharedBrowser) sharedBrowser.input(ev); });
ipcMain.on('browser:nav', (_e, action, url) => { if (sharedBrowser) sharedBrowser.nav(String(action), url); });
ipcMain.on('browser:text', (_e, text) => { if (sharedBrowser) sharedBrowser.insertText(text); });

ipcMain.handle('access:status', (_e, kind) => {
  if (process.platform !== 'darwin') return 'granted';
  return systemPreferences.getMediaAccessStatus(kind);
});

ipcMain.handle('access:ask', async (_e, kind) => {
  if (process.platform !== 'darwin') return true;
  if (kind !== 'microphone' && kind !== 'camera') return false;
  return systemPreferences.askForMediaAccess(kind);
});

ipcMain.handle('access:openScreenSettings', () => {
  if (process.platform === 'darwin') {
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
});

if (isFirstCopy) {
  app.whenReady().then(() => {
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    setupPermissions();
    createWindow();
    createTray();
    app.on('activate', showWindow);
  });
}

// Fechar de verdade (menu da bandeja, Cmd+Q, desligar o PC).
app.on('before-quit', () => {
  quitting = true;
  if (nativeCapture) { nativeCapture.stop(); nativeCapture = null; }
  if (sharedBrowser) { sharedBrowser.close(); sharedBrowser = null; }
  stopAppAudio();
});
app.on('will-quit', () => {
  if (tray) { tray.destroy(); tray = null; }
});
app.on('window-all-closed', () => app.quit());
