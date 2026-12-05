# requires: Docker and the running surface-export-controller container; INIT_CLUSTERIO_ADMIN in the repository .env
#           (default admin) only names the user in the output
# produces: the controller token from /clusterio/tokens/config-control.json printed to the console and, when a clipboard is
#           available, copied to it
# does not: keep the token out of captured output (it is for a human pasting into the login form; automated logins use
#           serve-admin-token.mjs), read another cluster's controller, or check that the token is accepted
$ErrorActionPreference = "Stop"

$EnvFile = Join-Path $PSScriptRoot "../../.env"
$AdminUser = "admin"
if (Test-Path $EnvFile) {
    $EnvContent = Get-Content $EnvFile
    foreach ($line in $EnvContent) {
        if ($line -match "^INIT_CLUSTERIO_ADMIN=(.+)$") {
            $AdminUser = $Matches[1].Trim()
            break
        }
    }
}

Write-Host ""
Write-Host "Retrieving admin token for user: $AdminUser" -ForegroundColor Cyan

$ConfigJson = docker exec surface-export-controller cat /clusterio/tokens/config-control.json 2>&1

if ($LASTEXITCODE -ne 0) {
    Write-Host "Failed to read token. Is the controller running?" -ForegroundColor Red
    Write-Host $ConfigJson -ForegroundColor Yellow
    exit 1
}

try {
    $Config = $ConfigJson | ConvertFrom-Json
    $Token = $Config.'ctl.controller_token'
    if ([string]::IsNullOrWhiteSpace($Token)) { $Token = $Config.'control.controller_token' }
    if ([string]::IsNullOrWhiteSpace($Token)) {
        throw "Token not found in config"
    }
} catch {
    Write-Host "Failed to parse token from config file" -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Yellow
    exit 1
}

Write-Host ""
Write-Host "Admin Token:" -ForegroundColor Yellow
Write-Host $Token -ForegroundColor White
Write-Host ""

try {
    $Token | Set-Clipboard
    Write-Host "(Copied to clipboard)" -ForegroundColor Green
} catch {
    Write-Host "(Clipboard unavailable — copy the token above manually)" -ForegroundColor DarkGray
}

