//go:build windows

// ZhiPane Desktop Launcher — starts a private PostgreSQL+pgvector instance,
// runs migrations, starts the Hono server, opens the browser, and lives in the
// system tray. Cross-compiled from Linux with CGO_ENABLED=0.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	appName         = "ZhiPane"
	appVersion      = "0.1.0"
	trayMsg         = 0x0400 + 1
	wmDestroy       = 0x0002
	wmRButtonUp     = 0x0205
	wmLButtonDblClk = 0x0203
	createNoWindow  = 0x08000000
	nimAdd          = 0
	nimDelete       = 2
	nifMessage      = 0x01
	nifIcon         = 0x02
	nifTip          = 0x04
	tpmReturnCmd    = 0x0100
	imageIcon       = 1
	lrLoadFromFile  = 0x00000010
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	shell32  = syscall.NewLazyDLL("shell32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procRegisterClassExW    = user32.NewProc("RegisterClassExW")
	procCreateWindowExW     = user32.NewProc("CreateWindowExW")
	procDefWindowProcW      = user32.NewProc("DefWindowProcW")
	procGetMessageW         = user32.NewProc("GetMessageW")
	procTranslateMessage    = user32.NewProc("TranslateMessage")
	procDispatchMessageW    = user32.NewProc("DispatchMessageW")
	procPostQuitMessage     = user32.NewProc("PostQuitMessage")
	procLoadIconW           = user32.NewProc("LoadIconW")
	procLoadImageW          = user32.NewProc("LoadImageW")
	procCreatePopupMenu     = user32.NewProc("CreatePopupMenu")
	procAppendMenuW         = user32.NewProc("AppendMenuW")
	procTrackPopupMenu      = user32.NewProc("TrackPopupMenu")
	procGetCursorPos        = user32.NewProc("GetCursorPos")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
	procDestroyMenu         = user32.NewProc("DestroyMenu")
	procMessageBoxW         = user32.NewProc("MessageBoxW")
	procShowWindow          = user32.NewProc("ShowWindow")
	procShellNotifyIconW    = shell32.NewProc("Shell_NotifyIconW")
	procGetConsoleWindow    = kernel32.NewProc("GetConsoleWindow")
	procCreateEventW        = kernel32.NewProc("CreateEventW")
	procWaitForSingleObject = kernel32.NewProc("WaitForSingleObject")
	procPostMessageW        = user32.NewProc("PostMessageW")
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type notifyIconDataW struct {
	cbSize            uint32
	hWnd              uintptr
	uID               uint32
	uFlags            uint32
	uCallbackMessage  uint32
	hIcon             uintptr
	szTip             [128]uint16
	dwState           uint32
	dwStateMask       uint32
	szInfo            [256]uint16
	uTimeoutOrVersion uint32
	szInfoTitle       [64]uint16
	dwInfoFlags       uint32
	guidItem          [16]byte
	hBalloonIcon      uintptr
}

type point struct{ x, y int32 }

var (
	installDir string
	dataDir    string
	logFile    *os.File
	pgCtl      string
	pgIsReady  string
	psqlExe    string
	initDB     string
	nodeExe    string
	serverMjs  string
	migrateMjs string
	pgPort     int
	appPort    int
	dbPassword string
	appSecret  string
	appProcess *exec.Cmd
	trayHwnd   uintptr
)

func logf(format string, args ...any) {
	line := fmt.Sprintf("[%s] %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, args...))
	fmt.Fprint(os.Stderr, line)
	if logFile != nil {
		fmt.Fprint(logFile, line)
		logFile.Sync()
	}
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func utf16Ptr(s string) *uint16 {
	p, err := syscall.UTF16PtrFromString(s)
	if err != nil {
		panic(err)
	}
	return p
}

func execQuiet(name string, args ...string) (string, error) {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%s failed: %w: %s", filepath.Base(name), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

func tcpOpen(port int) bool {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 400*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

func findFreePort(start int) int {
	for p := start; p < start+60; p++ {
		if !tcpOpen(p) {
			return p
		}
	}
	return start
}

func waitForTCP(port int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if tcpOpen(port) {
			return nil
		}
		time.Sleep(300 * time.Millisecond)
	}
	return fmt.Errorf("port %d did not open within %s", port, timeout)
}

func pgReady() bool {
	cmd := exec.Command(pgIsReady, "-h", "127.0.0.1", "-p", fmt.Sprintf("%d", pgPort), "-U", "zhipane")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	return cmd.Run() == nil
}

func waitForReady(timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pgReady() {
			return nil
		}
		time.Sleep(300 * time.Millisecond)
	}
	return fmt.Errorf("postgres did not become ready within %s", timeout)
}

func waitForHealth(port int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	url := fmt.Sprintf("http://127.0.0.1:%d/health", port)
	for time.Now().Before(deadline) {
		resp, err := client.Get(url)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == 200 {
				return nil
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	return fmt.Errorf("%s not healthy within %s", url, timeout)
}

type config struct {
	DBPassword string `json:"dbPassword"`
	AppSecret  string `json:"appSecret"`
	PGPort     int    `json:"pgPort"`
	AppPort    int    `json:"appPort"`
}

func loadOrCreateConfig() config {
	path := filepath.Join(dataDir, "config.json")
	if raw, err := os.ReadFile(path); err == nil {
		var c config
		if json.Unmarshal(raw, &c) == nil && c.DBPassword != "" && c.AppSecret != "" {
			logf("loaded existing config (pgPort=%d appPort=%d)", c.PGPort, c.AppPort)
			return c
		}
	}
	c := config{
		DBPassword: randomHex(18),
		AppSecret:  randomHex(24),
		PGPort:     findFreePort(55432),
		AppPort:    findFreePort(39280),
	}
	raw, _ := json.MarshalIndent(c, "", "  ")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		logf("FATAL write config: %v", err)
		os.Exit(1)
	}
	logf("created config (pgPort=%d appPort=%d)", c.PGPort, c.AppPort)
	return c
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}

func copyTree(src, dst string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0755)
		}
		return copyFile(path, target)
	})
}

func showError(title, msg string) {
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(msg)
	procMessageBoxW.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 0x00000010) // MB_ICONERROR
}

func ensurePostgres() {
	pgData := filepath.Join(dataDir, "pgdata")
	if _, err := os.Stat(filepath.Join(pgData, "PG_VERSION")); err == nil {
		logf("postgres data directory already initialized")
		return
	}
	logf("initializing postgres data directory for the first time...")
	if err := os.MkdirAll(pgData, 0700); err != nil {
		logf("FATAL mkdir pgdata: %v", err)
		os.Exit(1)
	}
	pwFile := filepath.Join(dataDir, ".pgpw")
	if err := os.WriteFile(pwFile, []byte(dbPassword), 0600); err != nil {
		logf("FATAL write pwfile: %v", err)
		os.Exit(1)
	}
	defer os.Remove(pwFile)
	args := []string{
		"-D", pgData,
		"-U", "zhipane",
		"--auth=md5",
		"--pwfile=" + pwFile,
		"--encoding=UTF8",
		"--locale=C",
		"--no-instructions",
	}
	out, err := execQuiet(initDB, args...)
	if err != nil {
		logf("FATAL initdb: %v\n%s", err, out)
		showError("数据库初始化失败", fmt.Sprintf("initdb 失败：\n%s", out))
		os.Exit(1)
	}
	logf("initdb ok")
}

// execDetached runs a command without piping stdout/stderr into a buffer.
// On Windows, pg_ctl spawns postgres via cmd and the child inherits the
// parent's stdout/stderr handles; CombinedOutput() would block forever waiting
// for EOF on a pipe the child never closes. Redirecting to a file (or nil)
// avoids the deadlock. A bounded context guards against any hang.
func execDetached(timeout time.Duration, name string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	logPath := filepath.Join(dataDir, "logs", "pgctl.log")
	if f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644); err == nil {
		cmd.Stdout = f
		cmd.Stderr = f
		defer f.Close()
	}
	return cmd.Run()
}

func startPostgres() {
	pgData := filepath.Join(dataDir, "pgdata")
	if pgReady() {
		logf("postgres already ready on 127.0.0.1:%d", pgPort)
		return
	}
	// Use a per-run log file name so a stale postgres process holding
	// "postgres.log" on Windows cannot cause "Permission denied".
	pgLog := filepath.Join(dataDir, "logs", fmt.Sprintf("postgres-%d.log", time.Now().UnixNano()))
	opts := fmt.Sprintf("-p %d -h 127.0.0.1", pgPort)
	err := execDetached(60*time.Second, pgCtl, "-D", pgData, "-l", pgLog, "-o", opts, "-w", "start")
	if err != nil {
		logf("pg_ctl start returned error: %v", err)
	}
	// pg_ctl may report "another server might be running" or log-file
	// contention while the database is in fact up. Trust pg_isready.
	if readyErr := waitForReady(45 * time.Second); readyErr != nil {
		logf("FATAL waiting postgres: %v", readyErr)
		showError("数据库启动失败", fmt.Sprintf("%v\n\n请查看 logs\\pgctl.log 与 logs\\postgres-*.log", readyErr))
		os.Exit(1)
	}
	logf("postgres ready on 127.0.0.1:%d", pgPort)
}

func ensureDatabase() {
	connArgs := []string{
		"-h", "127.0.0.1", "-p", strconv.Itoa(pgPort),
		"-U", "zhipane", "-d", "postgres", "-tAc",
	}
	// Check whether the "zhipane" database already exists.
	check := exec.Command(psqlExe, append(connArgs, "SELECT 1 FROM pg_database WHERE datname='zhipane'")...)
	check.Env = append(os.Environ(), "PGPASSWORD="+dbPassword)
	check.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	out, err := check.CombinedOutput()
	if err == nil && strings.TrimSpace(string(out)) == "1" {
		logf("database zhipane already exists")
		return
	}
	logf("creating database zhipane (check: %v %s)", err, strings.TrimSpace(string(out)))
	create := exec.Command(psqlExe, append(connArgs, "CREATE DATABASE zhipane")...)
	create.Env = append(os.Environ(), "PGPASSWORD="+dbPassword)
	create.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	out, err = create.CombinedOutput()
	if err != nil {
		logf("FATAL create database: %v\n%s", err, string(out))
		showError("数据库创建失败", string(out))
		os.Exit(1)
	}
	logf("created database zhipane")
}

func stopPostgres() {
	pgData := filepath.Join(dataDir, "pgdata")
	if err := execDetached(30*time.Second, pgCtl, "-D", pgData, "-m", "fast", "-w", "stop"); err != nil {
		logf("pg_ctl stop warning: %v", err)
	} else {
		logf("postgres stopped")
	}
}

// migrateLegacyData moves data from the old %LOCALAPPDATA%\ZhiPane location
// into <installDir>\data on upgrade, preserving the initialized database.
func migrateLegacyData() {
	legacy := os.Getenv("LOCALAPPDATA")
	if legacy == "" {
		legacy = filepath.Join(os.Getenv("USERPROFILE"), "AppData", "Local")
	}
	legacy = filepath.Join(legacy, appName)
	if legacy == dataDir {
		return
	}
	if _, err := os.Stat(filepath.Join(dataDir, "pgdata", "PG_VERSION")); err == nil {
		return // new data dir already initialized
	}
	if _, err := os.Stat(filepath.Join(legacy, "pgdata", "PG_VERSION")); err != nil {
		return // nothing to migrate
	}
	logf("migrating data from %s to %s", legacy, dataDir)
	if err := os.MkdirAll(dataDir, 0755); err != nil {
		logf("migrate warning: mkdir: %v", err)
		return
	}
	if err := copyTree(legacy, dataDir); err != nil {
		logf("migrate warning: %v", err)
		return
	}
	logf("migration complete")
}

func writeReadyMarker() {
	path := filepath.Join(dataDir, "ready")
	url := fmt.Sprintf("http://127.0.0.1:%d", appPort)
	if err := os.WriteFile(path, []byte(url), 0644); err != nil {
		logf("write ready marker warning: %v", err)
	}
}

func clearReadyMarker() {
	os.Remove(filepath.Join(dataDir, "ready"))
}

func runtimeEnv() []string {
	vals := map[string]string{
		"NODE_ENV":            "production",
		"PORT":                fmt.Sprintf("%d", appPort),
		"APP_SECRET":          appSecret,
		"DATABASE_URL":        fmt.Sprintf("postgres://zhipane:%s@127.0.0.1:%d/zhipane", dbPassword, pgPort),
		"PUBLIC_BASE_URL":     fmt.Sprintf("http://127.0.0.1:%d", appPort),
		"WEB_ORIGINS":         fmt.Sprintf("http://127.0.0.1:%d,http://localhost:%d", appPort, appPort),
		"ALLOW_SIGNUP":        "true",
		"AI_DRIVER":           "mock",
		"EMBEDDING_DIMENSION": "1536",
		"STORAGE_DRIVER":      "local",
		"UPLOAD_DIR":          filepath.Join(dataDir, "app", "data", "uploads"),
	}
	base := append([]string{}, os.Environ()...)
	for k, v := range vals {
		base = append(base, k+"="+v)
	}
	return base
}

func runMigrations() {
	appDir := filepath.Join(dataDir, "app")
	migSrc := filepath.Join(installDir, "runtime", "apps", "server", "src", "db", "migrations")
	migDst := filepath.Join(appDir, "src", "db", "migrations")
	if err := copyTree(migSrc, migDst); err != nil {
		logf("FATAL copy migrations: %v", err)
		os.Exit(1)
	}
	cmd := exec.Command(nodeExe, migrateMjs)
	cmd.Dir = appDir
	cmd.Env = runtimeEnv()
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	logf("migrate output: %s", strings.TrimSpace(string(out)))
	if err != nil {
		logf("FATAL migrate: %v", err)
		showError("数据库迁移失败", string(out))
		os.Exit(1)
	}
	logf("migrations complete")
}

func startServer() {
	appDir := filepath.Join(dataDir, "app")
	for _, d := range []string{
		filepath.Join(appDir, "data", "uploads"),
		filepath.Join(appDir, "data", "backups"),
	} {
		os.MkdirAll(d, 0755)
	}
	cmd := exec.Command(nodeExe, serverMjs)
	cmd.Dir = appDir
	cmd.Env = runtimeEnv()
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	srvLog, err := os.OpenFile(filepath.Join(dataDir, "logs", "server.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644)
	if err == nil {
		cmd.Stdout = srvLog
		cmd.Stderr = srvLog
	}
	if err := cmd.Start(); err != nil {
		logf("FATAL start server: %v", err)
		showError("服务启动失败", err.Error())
		os.Exit(1)
	}
	appProcess = cmd
	if err := waitForHealth(appPort, 60*time.Second); err != nil {
		logf("FATAL waiting health: %v", err)
		showError("服务启动失败", fmt.Sprintf("%v\n请查看 logs\\server.log", err))
		shutdown()
		os.Exit(1)
	}
	logf("server healthy on 127.0.0.1:%d", appPort)
}

func openBrowser() {
	url := fmt.Sprintf("http://127.0.0.1:%d", appPort)
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	if err := cmd.Start(); err != nil {
		logf("open browser warning: %v", err)
	}
	logf("opened browser: %s", url)
}

func shutdown() {
	logf("shutting down...")
	if appProcess != nil && appProcess.Process != nil {
		appProcess.Process.Kill()
		appProcess.Wait()
		logf("server stopped")
	}
	stopPostgres()
	if trayHwnd != 0 {
		nid := notifyIconDataW{cbSize: uint32(unsafe.Sizeof(notifyIconDataW{})), hWnd: trayHwnd, uID: 1}
		procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
	}
	if logFile != nil {
		logFile.Close()
	}
}

func showTrayMenu(hWnd uintptr) {
	menu, _, _ := procCreatePopupMenu.Call()
	appendItem := func(id uintptr, label string) {
		procAppendMenuW.Call(menu, 0, id, uintptr(unsafe.Pointer(utf16Ptr(label))))
	}
	appendItem(1, "打开 ZhiPane")
	appendItem(2, "打开数据目录")
	appendItem(3, "退出")
	procSetForegroundWindow.Call(hWnd)
	var p point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&p)))
	// TPM_RETURNCMD makes TrackPopupMenu return the selected item ID instead of TRUE.
	sel, _, _ := procTrackPopupMenu.Call(menu, tpmReturnCmd, uintptr(p.x), uintptr(p.y), 0, hWnd, 0)
	procDestroyMenu.Call(menu)
	switch sel {
	case 1:
		openBrowser()
	case 2:
		exec.Command("explorer.exe", dataDir).Start()
	case 3:
		procPostQuitMessage.Call(0)
	}
}

func wndProc(hWnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	switch msg {
	case trayMsg:
		if lParam == wmRButtonUp || lParam == wmLButtonDblClk {
			if lParam == wmLButtonDblClk {
				openBrowser()
			} else {
				showTrayMenu(hWnd)
			}
		}
		return 0
	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	default:
		ret, _, _ := procDefWindowProcW.Call(hWnd, uintptr(msg), wParam, lParam)
		return ret
	}
}

func setupTray() uintptr {
	className := utf16Ptr("ZhiPaneTrayClass")
	cb := syscall.NewCallback(wndProc)
	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   cb,
		lpszClassName: className,
	}
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
	hwnd, _, _ := procCreateWindowExW.Call(0, uintptr(unsafe.Pointer(className)), 0, 0, 0, 0, 0, 0, 0, 0, 0)
	if hwnd == 0 {
		logf("tray window creation failed")
		return 0
	}
	// Load the product icon from the install directory; fall back to default.
	icon, _, _ := procLoadImageW.Call(0, uintptr(unsafe.Pointer(utf16Ptr(filepath.Join(installDir, "ZhiPane.ico")))), imageIcon, 16, 16, lrLoadFromFile)
	if icon == 0 {
		icon, _, _ = procLoadIconW.Call(0, 32512) // IDI_APPLICATION
	}
	u, _ := syscall.UTF16FromString(appName + " " + appVersion)
	nid := notifyIconDataW{
		cbSize:           uint32(unsafe.Sizeof(notifyIconDataW{})),
		hWnd:             hwnd,
		uID:              1,
		uFlags:           nifMessage | nifIcon | nifTip,
		uCallbackMessage: trayMsg,
		hIcon:            icon,
	}
	copy(nid.szTip[:], u)
	if ok, _, _ := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid))); ok == 0 {
		logf("Shell_NotifyIcon(NIM_ADD) failed")
	}
	return hwnd
}

// watchQuitEvent creates a named event that the installer/uninstaller can set
// to request a graceful shutdown (stop server + postgres cleanly) before
// overwriting program files.
func watchQuitEvent() {
	name, _ := syscall.UTF16PtrFromString("Local\\ZhiPaneLauncherQuit")
	h, _, _ := procCreateEventW.Call(0, 0, 0, uintptr(unsafe.Pointer(name))) // auto-reset, initially non-signaled
	if h == 0 {
		logf("CreateEventW failed for quit event")
		return
	}
	go func() {
		procWaitForSingleObject.Call(h, 0xFFFFFFFF) // INFINITE
		logf("quit event signaled; shutting down")
		procPostMessageW.Call(trayHwnd, wmDestroy, 0, 0)
	}()
}

func messageLoop() {
	var msg [8]uintptr // Win32 MSG (64-bit: 8 * 8 bytes)
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg[0])), 0, 0, 0)
		if ret == 0 || ret == ^uintptr(0) {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg[0])))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg[0])))
	}
}

// acquireSingleInstance returns a mutex handle that stays owned for the
// process lifetime, or nil if another launcher instance is already running.
func acquireSingleInstance() uintptr {
	name, _ := syscall.UTF16PtrFromString("Local\\ZhiPaneLauncherSingleton")
	handle, _, err := kernel32.NewProc("CreateMutexW").Call(
		0, 0, uintptr(unsafe.Pointer(name)))
	if handle == 0 {
		logf("CreateMutexW failed: %v", err)
		return 0
	}
	lastErr, _, _ := kernel32.NewProc("GetLastError").Call()
	if lastErr == 183 { // ERROR_ALREADY_EXISTS
		kernel32.NewProc("CloseHandle").Call(handle)
		return 0
	}
	return handle
}

func main() {
	if hwnd, _, _ := procGetConsoleWindow.Call(); hwnd != 0 {
		procShowWindow.Call(hwnd, 0) // SW_HIDE
	}

	exe, err := os.Executable()
	if err != nil {
		panic(err)
	}
	installDir = filepath.Dir(exe)
	// All config, database and logs live under the install directory.
	dataDir = filepath.Join(installDir, "data")
	logsDir := filepath.Join(dataDir, "logs")
	if err := os.MkdirAll(logsDir, 0755); err != nil {
		panic(err)
	}
	logFile, _ = os.OpenFile(filepath.Join(logsDir, "launcher.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644)
	logf("=== %s %s starting ===", appName, appVersion)
	logf("installDir=%s dataDir=%s", installDir, dataDir)

	rt := filepath.Join(installDir, "runtime")
	pgBin := filepath.Join(rt, "pgsql", "bin")
	initDB = filepath.Join(pgBin, "initdb.exe")
	pgCtl = filepath.Join(pgBin, "pg_ctl.exe")
	pgIsReady = filepath.Join(pgBin, "pg_isready.exe")
	psqlExe = filepath.Join(pgBin, "psql.exe")
	nodeExe = filepath.Join(rt, "node", "node.exe")
	serverMjs = filepath.Join(rt, "apps", "server", "dist", "server.mjs")
	migrateMjs = filepath.Join(rt, "apps", "server", "dist", "migrate.mjs")

	for _, f := range []string{initDB, pgCtl, pgIsReady, psqlExe, nodeExe, serverMjs, migrateMjs} {
		if _, err := os.Stat(f); err != nil {
			logf("FATAL missing component: %s", f)
			showError("安装不完整", fmt.Sprintf("缺少文件：%s\n请重新安装。", f))
			os.Exit(1)
		}
	}

	c := loadOrCreateConfig()
	dbPassword, appSecret, pgPort, appPort = c.DBPassword, c.AppSecret, c.PGPort, c.AppPort

	// Prevent two launchers (e.g. installer auto-start + desktop shortcut)
	// from racing on initdb / pg_ctl / the same log file.
	mutex := acquireSingleInstance()
	if mutex == 0 {
		logf("another instance is already running; opening browser and exiting")
		openBrowser()
		writeReadyMarker()
		return
	}
	_ = mutex // intentionally never closed; released when the process exits

	clearReadyMarker()
	migrateLegacyData()
	ensurePostgres()
	startPostgres()
	ensureDatabase()
	runMigrations()
	startServer()
	openBrowser()
	writeReadyMarker()

	trayHwnd = setupTray()
	watchQuitEvent()
	defer shutdown()
	messageLoop()
}
