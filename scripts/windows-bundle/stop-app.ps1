# Stop ZhiPane processes belonging ONLY to this install directory.
# Never kills by process name (postgres.exe / node.exe are shared runtimes).
param([string]$InstallDir)
$ErrorActionPreference = 'SilentlyContinue'

if ([string]::IsNullOrWhiteSpace($InstallDir)) { exit 0 }
$root = $InstallDir.TrimEnd('\') + '\'

function Get-OwnProcesses {
  return @(Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
  })
}

# 1) Graceful: signal the named quit event so a running launcher shuts down
#    cleanly (stops server + postgres via pg_ctl stop -m fast).
try {
  $evt = [System.Threading.EventWaitHandle]::OpenExisting('Local\ZhiPaneLauncherQuit')
  [void]$evt.Set()
  $evt.Dispose()
} catch {}

# 2) Wait up to 8 seconds for processes under our install dir to exit.
for ($i = 0; $i -lt 16; $i++) {
  $procs = Get-OwnProcesses
  if ($procs.Count -eq 0) { exit 0 }
  Start-Sleep -Milliseconds 500
}

# 3) Fallback: force-stop only the exact PIDs whose executable is under $root.
foreach ($p in $procs) {
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Milliseconds 500
