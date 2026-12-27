[CmdletBinding()]
param(
    [switch]$Build
)

$ErrorActionPreference = "Stop"
$repositoryRoot = Split-Path -Parent $PSScriptRoot
$environmentFile = Join-Path $repositoryRoot ".env"

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw "Docker CLI is not installed. Install Docker Desktop, start its engine, then run this script again."
}

docker info *> $null
if ($LASTEXITCODE -ne 0) {
    throw "Docker Desktop is installed but its engine is not running. Start Docker Desktop, wait for 'Engine running', then retry."
}

$lines = @()
if (Test-Path -LiteralPath $environmentFile) {
    $lines = @(Get-Content -LiteralPath $environmentFile)
}
$hostHome = $env:USERPROFILE.Replace('\', '/')
$webPort = '8080'
$hostHomeIndex = -1
$tokenIndex = -1
$portExists = $false
$tagExists = $false
for ($index = 0; $index -lt $lines.Count; $index++) {
    if ($lines[$index].StartsWith('SKILLSTUDIO_HOST_HOME=')) { $hostHomeIndex = $index }
    if ($lines[$index].StartsWith('SKILLSTUDIO_BOOTSTRAP_TOKEN=')) { $tokenIndex = $index }
    if ($lines[$index].StartsWith('SKILLSTUDIO_WEB_PORT=')) {
        $portExists = $true
        $configuredPort = $lines[$index].Substring('SKILLSTUDIO_WEB_PORT='.Length).Trim()
        if ($configuredPort) { $webPort = $configuredPort }
    }
    if ($lines[$index].StartsWith('SKILLSTUDIO_IMAGE_TAG=')) { $tagExists = $true }
}
if ($hostHomeIndex -lt 0) { $lines += "SKILLSTUDIO_HOST_HOME=$hostHome" }
elseif ($lines[$hostHomeIndex] -match '^SKILLSTUDIO_HOST_HOME=$|your-name/?$') { $lines[$hostHomeIndex] = "SKILLSTUDIO_HOST_HOME=$hostHome" }
if ($tokenIndex -lt 0 -or $lines[$tokenIndex] -match '^SKILLSTUDIO_BOOTSTRAP_TOKEN=(replace-with-.+)?$') {
    $randomBytes = New-Object byte[] 32
    $randomGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $randomGenerator.GetBytes($randomBytes) } finally { $randomGenerator.Dispose() }
    $token = [BitConverter]::ToString($randomBytes).Replace('-', '').ToLowerInvariant()
    $tokenLine = "SKILLSTUDIO_BOOTSTRAP_TOKEN=$token"
    if ($tokenIndex -lt 0) { $lines += $tokenLine } else { $lines[$tokenIndex] = $tokenLine }
}
if (-not $portExists) { $lines += "SKILLSTUDIO_WEB_PORT=8080" }
if (-not $tagExists) { $lines += "SKILLSTUDIO_IMAGE_TAG=edge" }
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllLines($environmentFile, [string[]]$lines, $utf8NoBom)

Push-Location $repositoryRoot
try {
    $connectorBefore = docker compose ps -q connector
    if ($Build) {
        docker compose up --build -d
        if ($LASTEXITCODE -ne 0) { throw "SkillStudio could not be built or started. Review the Docker output above." }
    } else {
        docker compose pull
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "A published image was unavailable; building SkillStudio from the checked-out source."
            docker compose up --build -d
        } else {
            docker compose up -d
        }
        if ($LASTEXITCODE -ne 0) { throw "SkillStudio could not be started. Review the Docker output above." }
    }

    $connectorAfter = docker compose ps -q connector
    if ($connectorBefore -and $connectorBefore -eq $connectorAfter) {
        docker compose restart connector
        if ($LASTEXITCODE -ne 0) { throw "SkillStudio started, but the Connector could not be restarted to open a pairing window." }
    }

    docker compose ps
    if ($LASTEXITCODE -ne 0) { throw "SkillStudio started, but container status could not be read." }
    $tokenLine = Get-Content -LiteralPath $environmentFile | Where-Object { $_ -match '^SKILLSTUDIO_BOOTSTRAP_TOKEN=' } | Select-Object -First 1
    if ($tokenLine) {
        $token = $tokenLine.Substring('SKILLSTUDIO_BOOTSTRAP_TOKEN='.Length)
        Write-Output "Open http://localhost:$webPort and enter this bootstrap token to pair within 60 seconds: $token"
    } else {
        Write-Output "Open http://localhost:$webPort. Read SKILLSTUDIO_BOOTSTRAP_TOKEN from .env to pair."
    }
} finally {
    Pop-Location
}
