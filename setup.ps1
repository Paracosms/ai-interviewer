$ErrorActionPreference = 'Stop'

$RepositoryRoot = $PSScriptRoot
$HostRoot = Join-Path $RepositoryRoot 'host'
$VenvPath = Join-Path $HostRoot '.venv'
$PythonPath = Join-Path $VenvPath 'Scripts\python.exe'
$RequirementsPath = Join-Path $HostRoot 'requirements.txt'
$ExamplePath = Join-Path $HostRoot '.env.example'
$EnvPath = Join-Path $HostRoot '.env'

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    throw "Python was not found on PATH. Install Python 3.11+ and rerun this script."
}

if (-not (Test-Path -LiteralPath $PythonPath -PathType Leaf)) {
    & python -m venv $VenvPath
    if ($LASTEXITCODE -ne 0) { throw "Could not create host virtual environment." }
}

& $PythonPath -m pip install --upgrade pip
& $PythonPath -m pip install -r $RequirementsPath
if ($LASTEXITCODE -ne 0) { throw "Could not install host dependencies." }

if (-not (Test-Path -LiteralPath $EnvPath -PathType Leaf)) {
    Copy-Item -LiteralPath $ExamplePath -Destination $EnvPath
    Write-Host "Created host/.env from .env.example. Add GEMINI_API_KEY before starting the host."
} else {
    Write-Host "Keeping existing host/.env."
}

& $PythonPath -I (Join-Path $RepositoryRoot 'native\install.py')
if ($LASTEXITCODE -ne 0) { throw "Could not register the Firefox launcher." }
Write-Host "Setup complete. Use Start Interview in Firefox or run .\run.ps1 manually."
