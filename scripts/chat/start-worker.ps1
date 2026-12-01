param([switch]$InstallStartup, [switch]$Restart)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$bun = (Get-Command bun -ErrorAction Stop).Source
Push-Location -LiteralPath $repo
try {
    $rawPaths = & $bun run scripts/chat/worker-paths.ts
    if ($LASTEXITCODE -ne 0) { throw 'Unable to read local Worker paths' }
} finally { Pop-Location }
$workerPaths = $rawPaths | ConvertFrom-Json
$data = $workerPaths.data
$logs = Join-Path $repo 'data/logs'
New-Item -ItemType Directory -Path $data, $logs -Force | Out-Null
$tokenFile = $workerPaths.token
New-Item -ItemType Directory -Path (Split-Path -Parent $tokenFile) -Force | Out-Null
if (-not (Test-Path -LiteralPath $tokenFile)) {
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = New-Object byte[] 32
        $random.GetBytes($bytes)
        [IO.File]::WriteAllText($tokenFile, [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant())
    } finally { $random.Dispose() }
}
# Windows mode=0600 does not set an ACL. Only this owner and the bot service read it.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
& icacls.exe $tokenFile /inheritance:r /grant:r ('*' + $identity.User.Value + ':(R,W)') '*S-1-5-18:(R)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Unable to restrict Worker token ACL' }
Push-Location -LiteralPath $repo
try {
    if ($Restart) {
        $pidFile = Join-Path $data 'worker-broker.pid'
        if (Test-Path -LiteralPath $pidFile) {
            $workerProcessId = [int](Get-Content -LiteralPath $pidFile)
            $previousWorker = Get-Process -Id $workerProcessId -ErrorAction SilentlyContinue
            if ($null -ne $previousWorker) {
                $pidStamp = (Get-Item -LiteralPath $pidFile).LastWriteTimeUtc
                if ($previousWorker.ProcessName -ne 'bun' -or $previousWorker.Path -ne $bun -or [Math]::Abs(($pidStamp - $previousWorker.StartTime.ToUniversalTime()).TotalSeconds) -gt 30) {
                    throw 'Worker PID file no longer matches the original Bun process; no process was stopped'
                }
                Stop-Process -Id $workerProcessId -ErrorAction Stop
                $previousWorker.WaitForExit(5000) | Out-Null
                Write-Output ('Stopped verified local Worker PID=' + $workerProcessId)
            }
        }
    }
    $ErrorActionPreference = 'Continue'
    try { & $bun run scripts/chat/probe-worker.ts *> $null; $alreadyRunning = $LASTEXITCODE -eq 0 }
    finally { $ErrorActionPreference = 'Stop' }
    if ($alreadyRunning) {
        Write-Output 'Local Worker already running and boundary probe passed.'
    } else {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $closedInput = Join-Path $data 'worker.stdin'
        [IO.File]::WriteAllText($closedInput, '')
        $worker = Start-Process -FilePath $bun -ArgumentList @('run', 'scripts/chat/worker-broker.ts') -WorkingDirectory $repo -WindowStyle Hidden -PassThru -RedirectStandardInput $closedInput -RedirectStandardOutput (Join-Path $logs "worker-$stamp.out.log") -RedirectStandardError (Join-Path $logs "worker-$stamp.err.log")
        [IO.File]::WriteAllText((Join-Path $data 'worker-broker.pid'), [string]$worker.Id)
        Start-Sleep -Seconds 2
        if ($worker.HasExited) { throw 'Broker exited; inspect data/logs/worker-*.err.log' }
        & $bun run scripts/chat/probe-worker.ts
        if ($LASTEXITCODE -ne 0) { throw 'Broker boundary probe failed; task execution remains unavailable' }
        Write-Output ('Local Worker running, PID=' + $worker.Id)
    }
    if ($InstallStartup) {
        $shell = (Get-Command powershell.exe -ErrorAction Stop).Source
        $arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"'
        $startup = [Environment]::GetFolderPath('Startup')
        $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'coc-bot-local-worker.lnk'))
        $shortcut.TargetPath = $shell
        $shortcut.Arguments = $arguments
        $shortcut.WorkingDirectory = $repo
        $shortcut.WindowStyle = 7
        $shortcut.Save()
        Write-Output 'Installed current-user startup shortcut: coc-bot-local-worker.lnk'
    }
} finally { Pop-Location }
