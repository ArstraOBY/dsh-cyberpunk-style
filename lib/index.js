/**
 * dsh-theme-cyberpunk2077 —— host half.
 *
 * The plugin is first of all a browser-side skin (`lib/client.js`). The host
 * half exists for two things the browser cannot do:
 *
 *   1. 开机自启 —— create/remove a shortcut in the Windows Startup folder.
 *   2. 启动后最大化 —— run a one-shot helper that calls ShowWindow(SW_MAXIMIZE)
 *      on the DSH main window once it exists.
 *
 * Both are pure side effects on the OS, so nothing here touches the UI; the
 * browser half talks to it over the plugin's own loopback routes:
 *
 *   GET /cyberpunk2077/system  → current state + what this host supports
 *   PUT /cyberpunk2077/system  → { autoStart?: boolean, autoMaximize?: boolean }
 *
 * DESKTOP DSH does not ship either feature (no `setLoginItemSettings`, no
 * `maximize()` anywhere in `dsh/lib/main.js`), and its renderer is sandboxed,
 * so the plugin writes the OS state itself instead of driving Electron.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

/** Routes served by this plugin. The client half fetches the same origin. */
const ROUTE = "/cyberpunk2077/system";
const MAX_BODY_BYTES = 4096;

/** Where the toggles are persisted. Survives restarts and profile upgrades. */
const STATE_DIR = join(process.env.DSH_HOME || join(process.env.USERPROFILE || process.cwd(), ".dsh"), "cyberpunk2077");
const STATE_FILE = join(STATE_DIR, "system.json");

/** Windows Startup folder —— resolved from APPDATA, never from a shell. */
const STARTUP_DIR = process.env.APPDATA
	? join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
	: "";
const SHORTCUT_NAME = "DeepSeek Harness.lnk";

/** The helper that waits for the main window and maximises it. */
const HELPER_NAME = "maximize-window.ps1";
const HELPER_LOG = "maximize.log";
const LOG_LIMIT = 32 * 1024;

const isWin = process.platform === "win32";

/* ── state ───────────────────────────────────────────────────────────── */

const DEFAULT_STATE = { autoStart: false, autoMaximize: false, desktopExe: "" };

function readState() {
	try {
		const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
		return {
			autoStart: parsed.autoStart === true,
			autoMaximize: parsed.autoMaximize === true,
			desktopExe: typeof parsed.desktopExe === "string" ? parsed.desktopExe : ""
		};
	} catch {
		return Object.assign({}, DEFAULT_STATE);
	}
}

function writeState(state) {
	try {
		mkdirSync(STATE_DIR, { recursive: true });
		writeFileSync(STATE_FILE, JSON.stringify(state, null, "\t") + "\n", "utf8");
		return true;
	} catch {
		return false;
	}
}

/* ── exe / shortcut ──────────────────────────────────────────────────── */

/**
 * The Electron binary that should be launched at logon.
 *
 * `process.execPath` is whatever started this host process. Inside DSH
 * Desktop that is the app executable itself, but when the host is spawned
 * through a bundled node the name differs, so the parent directories and the
 * `DSH_INSTALL_DIR` tree are walked as well.
 */
function climbForExe(start, depth = 8) {
	let dir = start;
	for (let step = 0; step < depth; step++) {
		const candidate = join(dir, "DeepSeek Harness.exe");
		try {
			if (existsSync(candidate)) return candidate;
		} catch { /* an unreadable directory simply is not it */ }
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return "";
}

function desktopExe(state) {
	const candidates = [];
	if (state.desktopExe) candidates.push(state.desktopExe);
	candidates.push(process.execPath);
	for (const base of [dirname(process.execPath), join(dirname(process.execPath), "..")]) {
		candidates.push(join(base, "DeepSeek Harness.exe"));
	}
	// DSH runs this process from inside `<install>/resources/app.asar/...`,
	// so climbing from there always reaches the desktop executable.
	for (const seed of [process.env.DSH_INSTALL_DIR, process.env.DSH_PROFILE_DIR, process.cwd()]) {
		if (!seed) continue;
		const found = climbForExe(seed);
		if (found) candidates.push(found);
	}
	for (const candidate of candidates) {
		try {
			if (candidate && existsSync(candidate) && /deepseek harness\.exe$/i.test(candidate)) return candidate;
		} catch { /* an unreadable candidate is simply not it */ }
	}
	return process.execPath;
}

function shortcutPath() {
	return STARTUP_DIR ? join(STARTUP_DIR, SHORTCUT_NAME) : "";
}

function shortcutExists() {
	const path = shortcutPath();
	if (!path) return false;
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** PowerShell literal — single quotes, doubled inside. */
function psQuote(text) {
	return "'" + String(text).replace(/'/g, "''") + "'";
}

function runPowerShell(script, timeout = 20000) {
	try {
		const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
			windowsHide: true,
			timeout,
			encoding: "utf8"
		});
		return {
			ok: result.status === 0,
			code: result.status,
			error: result.status === 0 ? "" : String(result.stderr || result.error || "").trim().slice(0, 400)
		};
	} catch (error) {
		return { ok: false, code: -1, error: String(error && error.message ? error.message : error).slice(0, 400) };
	}
}

function setAutoStart(on, state) {
	if (!isWin) return { ok: false, error: "仅支持 Windows" };
	const path = shortcutPath();
	if (!path) return { ok: false, error: "找不到启动文件夹（APPDATA 未设置）" };
	if (!on) {
		try {
			rmSync(path, { force: true });
			return { ok: true, error: "" };
		} catch (error) {
			return { ok: false, error: String(error).slice(0, 300) };
		}
	}
	const exe = desktopExe(state);
	try {
		// The folder exists on a normal profile, but creating it costs nothing
		// and keeps the PowerShell call from failing on a fresh account.
		mkdirSync(STARTUP_DIR, { recursive: true });
	} catch { /* let the shortcut call report the real problem */ }
	const script = [
		"$ws = New-Object -ComObject WScript.Shell",
		"$lnk = $ws.CreateShortcut(" + psQuote(path) + ")",
		"$lnk.TargetPath = " + psQuote(exe),
		"$lnk.WorkingDirectory = " + psQuote(dirname(exe)),
		"$lnk.WindowStyle = 3",
		"$lnk.Description = 'DeepSeek Harness'",
		"$lnk.Save()"
	].join("; ");
	return runPowerShell(script);
}

/* ── maximise helper ─────────────────────────────────────────────────── */

/*
 * Why this is more than one ShowWindow call: the window is created hidden
 * (`show: false`) and shown a moment later, and calling SW_MAXIMIZE on a
 * hidden window does nothing. So the helper waits for a *visible* window,
 * maximises it, then keeps watching for a few seconds — if the app shows (or
 * restores) the window in normal state afterwards, it is maximised again.
 */
const HELPER_SOURCE = `# Written by dsh-theme-cyberpunk2077. Waits for the DSH main window, then maximises it.
param([string]$Log = "")
$ErrorActionPreference = 'Continue'
Add-Type -Namespace Cp2077 -Name Win32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
'@
function Note([string]$text) {
  if ($Log -ne '') {
    try { ((Get-Date -Format 'HH:mm:ss') + '  ' + $text) | Add-Content -Path $Log -Encoding UTF8 } catch { }
  }
}
function Find-DshWindow {
  $all = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -eq 'DeepSeek Harness' })
  foreach ($p in $all) {
    if ([Cp2077.Win32]::IsWindowVisible($p.MainWindowHandle)) { return $p }
  }
  return $null
}
function Maximize-Dsh {
  $p = Find-DshWindow
  if ($null -eq $p) { return $false }
  $h = $p.MainWindowHandle
  if ([Cp2077.Win32]::IsZoomed($h)) { Note ('already maximized pid=' + $p.Id); return $true }
  $null = [Cp2077.Win32]::ShowWindow($h, 9)
  $null = [Cp2077.Win32]::ShowWindow($h, 3)
  $null = [Cp2077.Win32]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 260
  $ok = [Cp2077.Win32]::IsZoomed($h)
  Note ('maximize pid=' + $p.Id + ' ok=' + $ok)
  return $ok
}
Note 'helper start'
$done = $false
for ($i = 0; $i -lt 120; $i++) {
  if (Maximize-Dsh) { $done = $true; break }
  Start-Sleep -Milliseconds 500
}
if (-not $done) { Note 'no visible window within 60s'; exit 1 }
for ($j = 0; $j -lt 20; $j++) {
  Start-Sleep -Milliseconds 300
  $p = Find-DshWindow
  if ($null -eq $p) { continue }
  if (-not [Cp2077.Win32]::IsZoomed($p.MainWindowHandle)) {
    $null = [Cp2077.Win32]::ShowWindow($p.MainWindowHandle, 3)
    Note ('re-maximized after revert pid=' + $p.Id)
  }
}
Note 'helper done'
exit 0
`;

function helperLogPath() {
	return join(STATE_DIR, HELPER_LOG);
}

/** Last lines of the helper log, for the settings panel. */
function readHelperLog(lines = 3) {
	try {
		const text = readFileSync(helperLogPath(), "utf8");
		return text.split(/\r?\n/).filter(Boolean).slice(-lines).join(" · ").slice(0, 400);
	} catch {
		return "";
	}
}

function writeHelper() {
	try {
		mkdirSync(STATE_DIR, { recursive: true });
		const path = join(STATE_DIR, HELPER_NAME);
		writeFileSync(path, HELPER_SOURCE, "utf8");
		return path;
	} catch {
		return "";
	}
}

/** Fire-and-forget: the helper polls for up to 60 s, so the caller can return. */
function applyMaximize() {
	if (!isWin) return;
	const path = writeHelper();
	if (!path) return;
	const log = helperLogPath();
	// Keep the log bounded: it is read back into a settings row.
	try {
		if (statSync(log).size > LOG_LIMIT) rmSync(log, { force: true });
	} catch { /* no log yet */ }
	try {
		const child = spawn(
			"powershell.exe",
			[
				// `-ExecutionPolicy Bypass` is required: on a stock Windows profile
				// `-File` is refused with "running scripts is disabled".
				"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
				"-WindowStyle", "Hidden",
				"-File", path,
				"-Log", log
			],
			// NOT detached: with DETACHED_PROCESS (no console) powershell.exe
			// exits immediately without running the script. A normal, hidden,
			// unref'd child does the work and cannot keep DSH alive.
			{ stdio: "ignore", windowsHide: true }
		);
		child.on("error", () => { /* nothing to do — the toggle stays available */ });
		child.unref();
		return true;
	} catch {
		return false;
	}
}

/* ── HTTP ────────────────────────────────────────────────────────────── */

function snapshot(state) {
	const exe = desktopExe(state);
	return {
		ok: true,
		platform: process.platform,
		supported: isWin,
		autoStart: shortcutExists(),
		autoMaximize: state.autoMaximize,
		exe,
		exeKnown: /deepseek harness\.exe$/i.test(exe),
		startupDir: STARTUP_DIR,
		shortcut: shortcutPath(),
		helper: join(STATE_DIR, HELPER_NAME),
		maximizeLog: readHelperLog(),
		note: isWin ? "" : "这两个功能只在 Windows 桌面版可用。"
	};
}

function sendJson(res, code, payload) {
	let text;
	try {
		text = JSON.stringify(payload);
	} catch {
		text = '{"ok":false,"error":"serialize failed"}';
	}
	res.statusCode = code;
	res.setHeader("Content-Type", "application/json; charset=utf-8");
	res.setHeader("Content-Length", Buffer.byteLength(text));
	res.setHeader("Cache-Control", "no-store");
	res.end(text);
}

function handle(req, res) {
	const method = String(req.method || "GET").toUpperCase();
	const state = readState();

	if (method === "GET") {
		sendJson(res, 200, snapshot(state));
		return;
	}
	if (method !== "PUT") {
		res.statusCode = 405;
		res.end("method not allowed");
		return;
	}

	let body = "";
	let tooLarge = false;
	req.on("data", (chunk) => {
		body += chunk;
		if (body.length > MAX_BODY_BYTES) {
			tooLarge = true;
			body = "";
		}
	});
	req.on("error", () => {
		if (!tooLarge) sendJson(res, 400, { ok: false, error: "request error" });
	});
	req.on("end", () => {
		if (tooLarge) {
			sendJson(res, 413, { ok: false, error: "payload too large" });
			return;
		}
		let parsed;
		try {
			parsed = JSON.parse(body || "{}");
		} catch {
			sendJson(res, 400, { ok: false, error: "invalid JSON body" });
			return;
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			sendJson(res, 400, { ok: false, error: "body must be an object" });
			return;
		}

		let error = "";
		const next = Object.assign({}, state);

		if (typeof parsed.autoStart === "boolean") {
			const result = setAutoStart(parsed.autoStart, next);
			if (!result.ok) error = error || result.error;
			next.autoStart = parsed.autoStart;
		}
		if (typeof parsed.autoMaximize === "boolean") {
			next.autoMaximize = parsed.autoMaximize;
			if (parsed.autoMaximize && isWin) applyMaximize();
		}
		// Manual test from the settings panel: maximise now, without touching
		// the persisted preference.
		if (parsed.action === "maximize" && isWin) applyMaximize();

		writeState(next);
		const payload = snapshot(next);
		if (error) payload.error = error;
		sendJson(res, 200, payload);
	});
}

/* ── plugin entry ────────────────────────────────────────────────────── */

/** The routes are handed to the host web server, so wait for it. */
export const inject = ["webServer"];

export function apply(ctx) {
	const disposers = [];

	// Registered as a prefix so a future `/system/<field>` path can extend it
	// without a second route (duplicate exact routes throw on hot reload).
	try {
		disposers.push(ctx.webServer.register({ kind: "prefix", path: ROUTE, handler: handle }));
	} catch (error) {
		console.error("dsh-theme-cyberpunk2077: system route unavailable", error);
	}

	// Maximise once per launch when the toggle is on. Two attempts: the first
	// shortly after boot, the second once the window has certainly been shown
	// (the helper itself also re-maximises for a few seconds after acting).
	const state = readState();
	if (state.autoMaximize && isWin) {
		for (const delay of [1200, 9000]) {
			const timer = setTimeout(applyMaximize, delay);
			disposers.push(() => clearTimeout(timer));
		}
	}

	return () => {
		for (const dispose of disposers) {
			try {
				dispose();
			} catch { /* a route that is already gone needs no cleanup */ }
		}
	};
}
