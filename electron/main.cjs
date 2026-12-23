const { app, BrowserWindow, Menu, dialog, ipcMain } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

let backend;
let backendPort;
let mainWindow;
let pendingDeepLinks = [];
let quitting = false;

const PROTOCOL = "chrono";
// Packaged builds keep server/, dist/ and public/ (plus ws/node-pty) in
// app.asar.unpacked so the backend can run as plain files with real
// node_modules next to it.
const root = () => (app.isPackaged ? path.join(process.resourcesPath, "app.asar.unpacked") : path.resolve(__dirname, ".."));

// `chrono --tui [repository]`: the terminal UI instead of a window (used by the
// AppImage's `chrono-tui`). It runs this same binary as Node; no window opens.
if (process.argv.includes("--tui")) {
  const { spawnSync } = require("node:child_process");
  const args = process.argv.slice(process.argv.indexOf("--tui") + 1);
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", path.join(root(), "tui", "main.ts"), ...args], { stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  app.exit(result.status ?? 1);
}

// --- GitKraken RE §11.2: chrono:// deep-link protocol -----------------------
if (process.defaultApp) {
  if (process.argv.length >= 2) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient(PROTOCOL);
}

// Shell integration: the OS file-manager menu starts Chrono as
//   Chrono --tgit=<action> <absolute path> [<absolute path> …]
// (or passes a ready chrono:// URI). Both become a chrono://tgit deep link.
function argvToDeepLink(argv) {
  const uri = argv.find((arg) => typeof arg === "string" && arg.startsWith(`${PROTOCOL}://`));
  if (uri) return uri;
  const index = argv.findIndex((arg) => typeof arg === "string" && arg.startsWith("--tgit"));
  if (index < 0) return null;
  let action = argv[index].includes("=") ? argv[index].slice(argv[index].indexOf("=") + 1) : argv[index + 1];
  const rest = argv.slice(argv[index].includes("=") ? index + 1 : index + 2);
  if (!/^[a-z]+$/.test(action || "")) action = "explore";
  const params = new URLSearchParams({ action });
  for (const arg of rest) if (arg && !arg.startsWith("-") && path.isAbsolute(arg)) params.append("path", arg);
  return params.getAll("path").length ? `${PROTOCOL}://tgit?${params.toString()}` : null;
}

const launchLink = argvToDeepLink(process.argv);
if (launchLink) pendingDeepLinks.push(launchLink);

function forwardDeepLink(uri) {
  if (!mainWindow || mainWindow.isDestroyed()) { pendingDeepLinks.push(uri); return; }
  mainWindow.webContents.send("chrono:deep-link", uri);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_event, argv) => {
    const uri = argvToDeepLink(argv);
    if (uri) forwardDeepLink(uri);
    if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
  app.on("open-url", (event, url) => { event.preventDefault(); forwardDeepLink(url); }); // macOS
}

// The first start can be slow: Node strips the TypeScript types of the whole
// server, and a checkout on a slow or network drive (NTFS via FUSE) reads
// those files slowly. CHRONO_BACKEND_TIMEOUT_MS overrides the 90 s limit.
const BACKEND_TIMEOUT_MS = Number(process.env.CHRONO_BACKEND_TIMEOUT_MS) || 90_000;
async function wait(url, child) {
  const deadline = Date.now() + BACKEND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("The backend exited before it was ready");
    try { if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`The backend did not start within ${Math.round(BACKEND_TIMEOUT_MS / 1000)} s (set CHRONO_BACKEND_TIMEOUT_MS to wait longer)`);
}

async function launch() {
  backendPort = String(14210 + Math.floor(Math.random() * 1000));
  backend = spawn(process.execPath, ["--experimental-strip-types", path.join(root(), "server", "index.ts")], { cwd: root(), env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", CHRONO_PORT: backendPort, CHRONO_HOST: "127.0.0.1", CHRONO_PARENT_PIPE: "1", CHRONO_APP_PACKAGED: app.isPackaged ? "1" : "0", CHRONO_EXEC_PATH: process.execPath, ...(app.isPackaged ? { CHRONO_APP_VERSION: app.getVersion() } : {}) }, stdio: ["pipe", "pipe", "pipe"] });
  // stdin is a lifeline: closing it asks the backend to shut down (and unload
  // the local AI model). It also closes if this app crashes.
  backend.stdin.on("error", () => {});
  let backendLog = "";
  // Keep the backend's output on disk too (<userData>/logs/backend.log), so a
  // crash can be investigated after the app has closed.
  const logFile = path.join(app.getPath("userData"), "logs", "backend.log");
  let logStream = null;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    try { if (fs.statSync(logFile).size > 2_000_000) fs.renameSync(logFile, `${logFile}.1`); } catch {}
    logStream = fs.createWriteStream(logFile, { flags: "a" });
    logStream.write(`\n--- ${new Date().toISOString()} Chrono ${app.getVersion()} backend on port ${backendPort} ---\n`);
  } catch {}
  const capture = (chunk) => { backendLog = (backendLog + chunk).slice(-4000); logStream?.write(chunk); };
  backend.stdout.on("data", capture);
  backend.stderr.on("data", capture);
  backend.on("exit", (code, signal) => {
    logStream?.write(`--- backend exited: code ${code} signal ${signal} ---\n`);
    if (quitting) return;
    dialog.showErrorBox("Chrono backend stopped", `exit code ${code}${signal ? ` (${signal})` : ""}\n\nLog: ${logFile}\n\n${backendLog}`);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
  await wait(`http://127.0.0.1:${backendPort}/api/health`, backend);
  mainWindow = new BrowserWindow({ width: 1440, height: 900, minWidth: 860, minHeight: 600, backgroundColor: "#111318", title: "Chrono", autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true } });
  await mainWindow.loadURL(`http://127.0.0.1:${backendPort}`);
  for (const uri of pendingDeepLinks.splice(0)) forwardDeepLink(uri);
  mainWindow.on("closed", () => { mainWindow = null; });
  mainWindow.webContents.on("context-menu", (_event, params) => textMenu(mainWindow, params));
  // A crashed or killed renderer leaves a blank window: record why, then reload.
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    logStream?.write(`--- window renderer gone: ${details.reason} (exit ${details.exitCode}) ---\n`);
    if (details.reason !== "clean-exit" && mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
  });
}

// Attach the native dialog to the calling window so it opens modal and in
// front. If it fails (e.g. GTK cannot start), return null; the renderer's
// in-app folder picker stays open as the fallback.
ipcMain.handle("chrono:pick-directory", async (event) => {
  try {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const options = { properties: ["openDirectory", "createDirectory"] };
    const r = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    return r.canceled ? null : r.filePaths[0];
  } catch (error) {
    console.error("folder dialog failed:", error);
    return null;
  }
});

// Spell checking as you type, in the languages the user writes in. Without a
// choice: the system's languages and English. macOS finds the language itself.
ipcMain.handle("chrono:spell-languages", (event, wanted) => {
  const { session } = event.sender;
  const available = session.availableSpellCheckerLanguages;
  if (process.platform === "darwin") return { available, active: [] };
  const known = (list) => [...new Set(list.map((code) => (available.includes(code) ? code : available.find((other) => other === String(code).split("-")[0]))).filter(Boolean))];
  const chosen = known(Array.isArray(wanted) ? wanted : []);
  const active = chosen.length ? chosen : known([...app.getPreferredSystemLanguages(), "en-US"]);
  if (active.join() !== session.getSpellCheckerLanguages().join()) session.setSpellCheckerLanguages(active);
  return { available, active };
});

/** Right-click in a text field: spelling suggestions and the usual editing. */
function textMenu(window, params) {
  if (!params.isEditable || !window || window.isDestroyed()) return;
  const { webContents } = window;
  const items = [];
  if (params.misspelledWord) {
    for (const word of params.dictionarySuggestions.slice(0, 8)) items.push({ label: word, click: () => webContents.replaceMisspelling(word) });
    if (!params.dictionarySuggestions.length) items.push({ label: "No suggestions", enabled: false });
    items.push({ type: "separator" }, { label: `Add "${params.misspelledWord}" to the dictionary`, click: () => webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord) }, { type: "separator" });
  }
  const { canCut, canCopy, canPaste, canSelectAll } = params.editFlags;
  items.push({ role: "cut", enabled: canCut }, { role: "copy", enabled: canCopy }, { role: "paste", enabled: canPaste }, { type: "separator" }, { role: "selectAll", enabled: canSelectAll });
  Menu.buildFromTemplate(items).popup({ window });
}

// After an update (server/src/updater.ts): start the new version. An
// AppImage restarts from its file, which now holds the new version; a git
// checkout restarts with the same arguments and loads the new code.
ipcMain.handle("chrono:relaunch", () => {
  const options = process.env.APPIMAGE ? { execPath: process.env.APPIMAGE, args: process.argv.slice(1) } : undefined;
  app.relaunch(options);
  app.quit();
});
ipcMain.handle("chrono:quit", () => { app.quit(); });

// GitKraken RE §11.2 — renderer may invoke registered sagas through the shell.
ipcMain.handle("chrono:invoke-saga", async (_event, name, payload) => {
  try {
    const res = await fetch(`http://127.0.0.1:${backendPort}/api/sagas/${encodeURIComponent(String(name))}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload ?? {}) });
    return await res.json();
  } catch (error) { return { ok: false, error: String(error) }; }
});

// Linux WM_CLASS follows the app name; keep it equal to StartupWMClass=Chrono.
if (process.platform === "linux") {
  const userData = app.getPath("userData"); // keep existing settings/localStorage where they are
  app.setName("Chrono");
  app.setPath("userData", userData);
}
app.whenReady().then(launch).catch((e) => { dialog.showErrorBox("Chrono failed to start", String(e)); app.quit(); });
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
// Ask the backend to stop instead of killing it: on Windows kill() ends it at
// once, with no chance to unload the local AI model. Quit once it has exited,
// or after 26 s at the latest: it waits up to 20 s for a git action that is
// still running, because one cut off halfway leaves index.lock files behind.
let backendStopped = false;
app.on("before-quit", (event) => {
  quitting = true;
  if (backendStopped || !backend || backend.exitCode !== null || backend.signalCode !== null) return;
  event.preventDefault();
  const done = () => { if (backendStopped) return; backendStopped = true; app.quit(); };
  backend.once("exit", done);
  setTimeout(() => { backend.kill(); done(); }, 26_000);
  backend.stdin.end();
});
