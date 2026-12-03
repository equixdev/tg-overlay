const { app, BrowserWindow, Menu, globalShortcut, ipcMain, screen } = require('electron');
const path = require('path');
const bot = require('./bot');

/* Демо-режим: окно видно при демонстрации экрана и попадает в таскбар. Только
   чтобы показать само приложение — в обычной работе это ровно то, чего быть
   не должно, поэтому включается явным флагом. */
const DEMO = process.argv.includes('--demo') || process.env.TG_DEMO === '1';

let mainWindow;
let currentOpacity = DEMO ? 1 : 0.85;
let isDragging = false;
let dragStart = { x: 0, y: 0 };
let windowStart = { x: 0, y: 0 };

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 420,
    height: 620,
    backgroundColor: '#00000000',
    opacity: currentOpacity,
    frame: false,
    hasShadow: false,
    transparent: true,
    resizable: false,                   // иначе у краёв окна курсор превращается в стрелку ресайза
    maximizable: false,
    skipTaskbar: !DEMO,
    webPreferences: {
      backgroundThrottling: false,
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.setContentProtection(!DEMO);
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.setOpacity(currentOpacity);

  setupWindowIPC();
  setupTelegramIPC();
  setupKeys();
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/* ── окно ───────────────────────────────────────────────────────────────── */

function setupWindowIPC() {
  ipcMain.on('start-drag', (_event, startPos) => {
    isDragging = true;
    dragStart = startPos;
    const [wx, wy] = mainWindow.getPosition();
    const [ww, wh] = mainWindow.getSize();
    windowStart = { x: wx, y: wy, width: ww, height: wh };
  });

  ipcMain.on('update-drag', (_event, currentPos) => {
    if (!isDragging) return;
    mainWindow.setBounds({
      x: Math.round(windowStart.x + (currentPos.x - dragStart.x)),
      y: Math.round(windowStart.y + (currentPos.y - dragStart.y)),
      width: windowStart.width,
      height: windowStart.height
    });
  });

  ipcMain.on('end-drag', () => { isDragging = false; });

  ipcMain.on('adjust-opacity', (_event, delta) => {
    currentOpacity = Math.max(0.1, Math.min(1, currentOpacity + delta));
    mainWindow.setOpacity(currentOpacity);
  });
}

/* Alt+Q закрывает, Alt+стрелки меняют размер шагом в 20px. Мышью окно не тянется
   (иначе у краёв появляется курсор ресайза), так что клавиши — единственный способ
   подогнать размер. Ловим через before-input-event, а не globalShortcut: глобальный
   перехват отобрал бы Alt+←/→ у всех остальных приложений. */
function setupKeys() {
  const STEP = 20;
  const MIN_W = 260;
  const MIN_H = 200;
  const RESIZE = {
    ArrowRight: [STEP, 0],
    ArrowLeft: [-STEP, 0],
    ArrowDown: [0, STEP],
    ArrowUp: [0, -STEP]
  };

  /* Alt+Q — глобально, а не только когда окно в фокусе. Оверлей фокус почти
     никогда и не держит: смотрят в него, а работают в другом приложении.
     В обычном режиме окна нет в таскбаре, так что это единственный выход. */
  globalShortcut.register('Alt+Q', () => mainWindow.close());

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.alt) return;

    // code, а не key: на русской раскладке та же клавиша даёт «й»
    if (input.code === 'KeyQ') {
      event.preventDefault();
      mainWindow.close();
      return;
    }

    const step = RESIZE[input.key];
    if (!step) return;
    event.preventDefault();

    const b = mainWindow.getBounds();
    const area = screen.getDisplayMatching(b).workAreaSize;   // не даём разрастись за экран
    mainWindow.setBounds({
      x: b.x,
      y: b.y,
      width: Math.min(area.width, Math.max(MIN_W, b.width + step[0])),
      height: Math.min(area.height, Math.max(MIN_H, b.height + step[1]))
    });
  });
}

/* ── telegram ───────────────────────────────────────────────────────────── */

function setupTelegramIPC() {
  bot.init(app.getPath('userData'), {
    state: state => send('tg:state', state),
    message: payload => send('tg:message', payload),
    topics: topics => send('tg:topics', topics)
  });

  // страница загрузилась — только теперь есть кому показывать экран с токеном
  mainWindow.webContents.on('did-finish-load', () => bot.start());

  ipcMain.on('tg:token', (_event, token) => bot.setToken(token));
  ipcMain.on('tg:forget', () => bot.forget());

  ipcMain.handle('tg:topics', () => bot.list());
  ipcMain.handle('tg:history', (_event, chatId, threadId) => bot.history(chatId, threadId));
}

app.on('before-quit', () => bot.stop());

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  globalShortcut.unregisterAll();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
