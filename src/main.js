'use strict'

/**
 * Desktop shell for the DeepSeek Harness web UI.
 *
 * The shell owns exactly one thing: the lifetime of a `dsh web` host process
 * and the window pointed at it. It deliberately does NOT own workspaces —
 * `dsh-workspace` already keeps a durable, ordered workspace registry and the
 * UI ships its own directory picker, so pinning a working directory here would
 * only fight the app. The spawn cwd seeds the first session's default folder
 * and nothing more.
 */

const { app, BrowserWindow, Tray, Menu, shell, dialog, nativeImage, ipcMain } = require('electron')
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { resolveDshFile, DSH_BIN } = require('./dsh-paths')

/** Boot is slow on a cold plugin tree; give it room before calling it dead. */
const BOOT_TIMEOUT_MS = 180_000
/** The line the web app prints once the server is listening. */
const READY_PATTERN = /dsh web:\s*(https?:\/\/[^\s(]+)/
const LOG_MAX_BYTES = 5 * 1024 * 1024

const paths = {
  userData: app.getPath('userData'),
  get config() { return path.join(paths.userData, 'config.json') },
  get state() { return path.join(paths.userData, 'window-state.json') },
  get logDir() { return path.join(paths.userData, 'logs') },
  get logFile() { return path.join(paths.logDir, 'dsh-web.log') },
}

/** @type {import('node:child_process').ChildProcess | null} */
let child = null
/** @type {BrowserWindow | null} */
let splashWindow = null
/** @type {BrowserWindow | null} */
let mainWindow = null
/** @type {Tray | null} */
let tray = null
let serverUrl = null
let quitting = false
/** Recent host output, kept for the failure panel. */
const outputTail = []

// ── config ───────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  /** cwd for the host process. null → the user's home directory. */
  startDir: null,
  /** 0 lets the OS pick a free port, which is what makes double-launch safe. */
  port: 0,
  /** 0.0.0.0 is rejected by the web app on purpose; keep it on loopback. */
  host: '127.0.0.1',
  /** Extra arguments appended verbatim after `web`. */
  extraArgs: [],
  /** Absolute path to @deepseek-ai/dsh's lib/bin.js. null → autodetect. */
  dshEntry: null,
  /** Absolute path to node.exe. null → autodetect from PATH. */
  nodePath: null,
}

function readJson(file, fallback) {
  try {
    return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch {
    return { ...fallback }
  }
}

function loadConfig() {
  const config = readJson(paths.config, DEFAULT_CONFIG)
  if (!fs.existsSync(paths.config)) {
    try {
      fs.mkdirSync(paths.userData, { recursive: true })
      fs.writeFileSync(paths.config, JSON.stringify(DEFAULT_CONFIG, null, 2))
    } catch { /* a read-only profile still runs on defaults */ }
  }
  return config
}

// ── logging ──────────────────────────────────────────────────────────────────

function log(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`
  outputTail.push(stamped)
  if (outputTail.length > 400) outputTail.splice(0, outputTail.length - 400)
  try {
    fs.mkdirSync(paths.logDir, { recursive: true })
    if (fs.existsSync(paths.logFile) && fs.statSync(paths.logFile).size > LOG_MAX_BYTES) {
      fs.renameSync(paths.logFile, `${paths.logFile}.1`)
    }
    fs.appendFileSync(paths.logFile, `${stamped}\n`)
  } catch { /* logging must never break boot */ }
}

// ── resolving node and the dsh entry point ───────────────────────────────────

function resolveNode(config) {
  if (config.nodePath && fs.existsSync(config.nodePath)) return config.nodePath

  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir.replace(/^"|"$/g, ''), exe)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* keep scanning */ }
  }
  return null
}

/** Every place a globally- or npx-installed dsh could be, best first. */
function resolveDshEntry(config, nodeExe) {
  if (config.dshEntry && fs.existsSync(config.dshEntry)) return config.dshEntry
  return resolveDshFile(DSH_BIN, nodeExe)
}

// ── the host process ─────────────────────────────────────────────────────────

/**
 * Environment for the child. Electron's own markers are stripped because the
 * native directory picker re-spawns `process.execPath` for its Win32 dialog
 * worker — under ELECTRON_RUN_AS_NODE that grandchild would boot a second
 * Electron GUI instead of the COM dialog.
 */
function childEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('ELECTRON_')) delete env[key]
  }
  delete env.NODE_OPTIONS
  return env
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
}

function startServer(config) {
  return new Promise((resolve, reject) => {
    const nodeExe = resolveNode(config)
    if (!nodeExe) {
      reject(new Error('找不到 node.exe。请确认 Node.js 已安装并在 PATH 中，或在 config.json 里设置 nodePath。'))
      return
    }

    const entry = resolveDshEntry(config, nodeExe)
    if (!entry) {
      reject(new Error(
        '找不到 @deepseek-ai/dsh。\n\n请先运行：\n    npm i -g @deepseek-ai/dsh\n\n' +
        '或在 config.json 里把 dshEntry 指向它的 lib/bin.js。',
      ))
      return
    }

    const cwd = config.startDir && fs.existsSync(config.startDir) ? config.startDir : os.homedir()
    const args = [
      entry, 'web',
      '--host', String(config.host ?? '127.0.0.1'),
      '--port', String(config.port ?? 0),
      ...(Array.isArray(config.extraArgs) ? config.extraArgs : []),
    ]

    log(`spawn: ${nodeExe} ${args.join(' ')}`)
    log(`cwd: ${cwd}`)

    let settled = false
    const proc = spawn(nodeExe, args, {
      cwd,
      env: childEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child = proc

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`等待 dsh web 就绪超时（${BOOT_TIMEOUT_MS / 1000} 秒）。下方是主机输出。`))
    }, BOOT_TIMEOUT_MS)

    const consume = (chunk) => {
      const text = stripAnsi(String(chunk))
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) log(line)
      }
      const match = READY_PATTERN.exec(text)
      if (match && !settled) {
        settled = true
        clearTimeout(timer)
        resolve(match[1])
      }
    }

    proc.stdout.on('data', consume)
    proc.stderr.on('data', consume)

    proc.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`无法启动 dsh web：${error.message}`))
    })

    proc.on('exit', (code, signal) => {
      log(`host exited (code=${code} signal=${signal})`)
      if (child === proc) child = null
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`dsh web 在就绪前退出（退出码 ${code}）。下方是主机输出。`))
        return
      }
      if (!quitting) handleUnexpectedExit(code)
    })
  })
}

function stopServer() {
  const proc = child
  if (!proc || proc.exitCode !== null) return
  child = null
  log('stopping host process')
  if (process.platform === 'win32' && proc.pid) {
    // dsh spawns its own workers; kill the tree, not just the root.
    spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
  } else {
    proc.kill('SIGTERM')
  }
}

function handleUnexpectedExit(code) {
  const choice = dialog.showMessageBoxSync({
    type: 'error',
    title: 'DeepSeek Harness',
    message: 'dsh web 主机进程已退出',
    detail: `退出码 ${code}。窗口已经失去后端连接。`,
    buttons: ['重新启动', '查看日志', '退出'],
    defaultId: 0,
    cancelId: 2,
  })
  if (choice === 0) { void restart(); return }
  if (choice === 1) shell.showItemInFolder(paths.logFile)
  quitting = true
  app.quit()
}

// ── windows ──────────────────────────────────────────────────────────────────

function appIcon() {
  for (const file of [
    path.join(__dirname, '..', 'build', 'icon.ico'),
    path.join(process.resourcesPath ?? '', 'icon.ico'),
  ]) {
    try {
      if (fs.existsSync(file)) {
        const image = nativeImage.createFromPath(file)
        if (!image.isEmpty()) return image
      }
    } catch { /* fall through to the Electron default */ }
  }
  return undefined
}

function sendStatus(payload) {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.send('boot:status', payload)
  }
}

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 460,
    height: 340,
    resizable: false,
    frame: false,
    show: false,
    backgroundColor: '#111318',
    icon: appIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  splashWindow.loadFile(path.join(__dirname, 'splash.html'))
  splashWindow.once('ready-to-show', () => splashWindow?.show())
  splashWindow.on('closed', () => { splashWindow = null })
}

function loadWindowState() {
  const state = readJson(paths.state, { width: 1360, height: 900, x: undefined, y: undefined, maximized: false })
  return state
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try {
    const bounds = mainWindow.getNormalBounds()
    fs.mkdirSync(paths.userData, { recursive: true })
    fs.writeFileSync(paths.state, JSON.stringify({ ...bounds, maximized: mainWindow.isMaximized() }, null, 2))
  } catch { /* window geometry is not worth failing a quit over */ }
}

function createMainWindow(url) {
  const state = loadWindowState()
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 820,
    minHeight: 600,
    show: false,
    backgroundColor: '#111318',
    title: 'DeepSeek Harness',
    icon: appIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  if (state.maximized) mainWindow.maximize()

  // Anything that is not our own local server opens in the real browser.
  const isOwnOrigin = (target) => {
    try { return new URL(target).origin === new URL(url).origin } catch { return false }
  }
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) void shell.openExternal(target)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (isOwnOrigin(target)) return
    event.preventDefault()
    if (/^https?:/i.test(target)) void shell.openExternal(target)
  })

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    log(`renderer gone: ${details.reason}`)
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
    splashWindow?.close()
  })
  mainWindow.on('close', saveWindowState)
  mainWindow.on('closed', () => { mainWindow = null })

  void mainWindow.loadURL(url)
}

// ── tray and menu ────────────────────────────────────────────────────────────

function showWindow() {
  const target = mainWindow ?? splashWindow
  if (!target) return
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
}

async function restart() {
  log('restarting host process')
  // The splash has to exist before the main window goes away, or closing the
  // last window trips `window-all-closed` and quits the app mid-restart.
  if (!splashWindow) createSplash()
  const previous = mainWindow
  mainWindow = null
  previous?.destroy()
  stopServer()
  serverUrl = null
  await boot()
}

function buildTray() {
  const icon = appIcon()
  if (!icon) return
  tray?.destroy()
  tray = new Tray(icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('DeepSeek Harness')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: showWindow },
    { type: 'separator' },
    { label: '重启 dsh web', click: () => { void restart() } },
    { label: '在浏览器中打开', enabled: Boolean(serverUrl), click: () => { if (serverUrl) void shell.openExternal(serverUrl) } },
    { type: 'separator' },
    { label: '打开日志目录', click: () => { void shell.openPath(paths.logDir) } },
    { label: '打开配置文件', click: () => { void shell.openPath(paths.config) } },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit() } },
  ]))
  tray.on('double-click', showWindow)
}

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: '应用',
      submenu: [
        { label: '重启 dsh web', click: () => { void restart() } },
        { label: '在浏览器中打开', click: () => { if (serverUrl) void shell.openExternal(serverUrl) } },
        { type: 'separator' },
        { label: '打开日志目录', click: () => { void shell.openPath(paths.logDir) } },
        { label: '打开配置文件', click: () => { void shell.openPath(paths.config) } },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
        { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
  ]))
}

// ── boot ─────────────────────────────────────────────────────────────────────

async function boot() {
  const config = loadConfig()
  sendStatus({ phase: 'starting', message: '正在启动 dsh web…' })
  try {
    serverUrl = await startServer(config)
    log(`ready at ${serverUrl}`)
    sendStatus({ phase: 'ready', message: '已就绪，正在加载界面…' })
    buildTray()
    createMainWindow(serverUrl)
  } catch (error) {
    log(`boot failed: ${error.message}`)
    stopServer()
    sendStatus({
      phase: 'error',
      message: error.message,
      tail: outputTail.slice(-40).join('\n'),
    })
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showWindow)

  app.setAppUserModelId('com.deepseek.harness.desktop')

  ipcMain.on('boot:retry', () => { void restart() })
  ipcMain.on('boot:open-logs', () => { void shell.openPath(paths.logDir) })
  ipcMain.on('boot:quit', () => { quitting = true; app.quit() })

  app.whenReady().then(() => {
    buildMenu()
    createSplash()
    void boot()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createSplash()
    })
  })

  app.on('window-all-closed', () => { quitting = true; app.quit() })
  app.on('before-quit', () => { quitting = true })
  app.on('will-quit', stopServer)
  process.on('exit', stopServer)
}
