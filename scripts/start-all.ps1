# Windows PowerShell 5.1. Run from any working directory.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $root 'config.local.json') -PathType Leaf)) {
    [Console]::Error.WriteLine('Missing config.local.json. From the repo root run: node bin/fastphide-bot.mjs setup --verify-feishu')
    exit 1
}

function Test-FastPhidePort {
    param([int]$Port)
    $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    try { $probe.Start() } finally { $probe.Stop() }
}

function Wait-FastPhideService {
    param([System.Diagnostics.Process]$Process, [string]$Url)
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        Start-Sleep -Milliseconds 250
        if ($Process.HasExited) { throw 'Service exited during startup.' }
        try {
            $result = Invoke-RestMethod -Uri $Url -UseBasicParsing -TimeoutSec 2 -MaximumRedirection 0
            if ($result.ok -or $null -ne $result.status) { return }
        } catch {
            # The listener may not be bound yet.
        }
    }
    throw 'Service did not become ready.'
}

$adapter = $null
$started = @()
Push-Location -LiteralPath $root
try {
    $node = (Get-Command node.exe -CommandType Application).Source
    # Use the same environment overrides as the bot, without printing the config.
    $settings = & $node --input-type=module -e "import {loadConfig} from './src/config.mjs'; const c = loadConfig(); console.log(JSON.stringify({ port: c.server.port, type: c.defaultAi.type, inbox: c.defaultAi.endpointUrl === 'http://127.0.0.1:3790/chat' }));" 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Invalid config.' }
    $settings = $settings | ConvertFrom-Json
    $port = [int]$settings.port
    $launch = @{ FilePath = $node; WorkingDirectory = $root; WindowStyle = 'Hidden'; PassThru = $true }

    Test-FastPhidePort $port
    if ($settings.type -eq 'custom-http' -and $settings.inbox) {
        Test-FastPhidePort 3790
        $adapter = Start-Process @launch -ArgumentList 'src/antigravity-adapter.mjs'
        $started += $adapter
        Wait-FastPhideService $adapter 'http://127.0.0.1:3790/health'
    }
    $bot = Start-Process @launch -ArgumentList 'src/index.mjs'
    $started += $bot
    Wait-FastPhideService $bot "http://127.0.0.1:$port/api/logs"

    Write-Output "FastPhide admin: http://127.0.0.1:$port"
    Write-Output 'Check Feishu: node bin/fastphide-bot.mjs status'
    if ($adapter) { Write-Output 'In the host conversation: node src/wait-next-message.mjs' }
    Write-Output ('Stop these processes: Stop-Process -Id ' + ($started.Id -join ','))
} catch {
    foreach ($process in $started) {
        if (-not $process.HasExited) { Stop-Process -InputObject $process -ErrorAction SilentlyContinue }
    }
    [Console]::Error.WriteLine('Startup failed. Check Node.js >= 20, config.local.json and available local ports. Run npm start in the foreground for details.')
    exit 1
} finally {
    Pop-Location
}
