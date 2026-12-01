# Install the Multiplayer plugin into an Obsidian vault (Windows PowerShell 5.1+, PowerShell 7).
#
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/scripts/install.ps1))) -Vault "$HOME\Documents\MyVault"
#
# -Version 0.1.0 pins a release (default: latest). -BaseUrl overrides the download base (a mirror, or a local build).
param(
  [Parameter(Mandatory = $true)][string]$Vault,
  [string]$Version = $env:OBMP_VERSION,
  [string]$BaseUrl = $env:OBMP_BASE_URL
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo = 'abhaymettu/obsidian-multiplayer'
$Files = @('manifest.json', 'main.js', 'styles.css')

if (-not (Test-Path -LiteralPath $Vault -PathType Container)) { throw "install.ps1: no such folder: $Vault" }
if (-not (Test-Path -LiteralPath (Join-Path $Vault '.obsidian') -PathType Container)) {
  throw "install.ps1: $Vault is not an Obsidian vault (no .obsidian folder). Open it in Obsidian once, then rerun."
}

if ($BaseUrl) { $Base = $BaseUrl.TrimEnd('/') }
elseif ($Version) { $Base = "https://github.com/$Repo/releases/download/$Version" }
else { $Base = "https://github.com/$Repo/releases/latest/download" }

if ($PSVersionTable.PSVersion.Major -lt 6) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$Tmp = Join-Path ([IO.Path]::GetTempPath()) ("obmp-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Tmp | Out-Null
try {
  foreach ($f in $Files) {
    $out = Join-Path $Tmp $f
    Invoke-WebRequest -UseBasicParsing -Uri "$Base/$f" -OutFile $out
    if ((Get-Item -LiteralPath $out).Length -eq 0) { throw "install.ps1: empty download: $Base/$f" }
  }

  # The plugin folder is named by the manifest id, so a renamed id needs no edit here.
  $Manifest = Get-Content -LiteralPath (Join-Path $Tmp 'manifest.json') -Raw | ConvertFrom-Json
  if ($Manifest.id -notmatch '^[a-z0-9-]+$') { throw 'install.ps1: manifest.json has no valid plugin id' }

  $Dest = Join-Path (Join-Path (Join-Path $Vault '.obsidian') 'plugins') $Manifest.id
  New-Item -ItemType Directory -Path $Dest -Force | Out-Null
  foreach ($f in $Files) { Move-Item -LiteralPath (Join-Path $Tmp $f) -Destination (Join-Path $Dest $f) -Force }

  Write-Host "Installed Multiplayer $($Manifest.version) into $Dest"
  Write-Host 'Reload Obsidian, then enable Multiplayer under Settings, Community plugins.'
}
finally {
  Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}
