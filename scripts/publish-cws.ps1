[CmdletBinding()]
param(
  [ValidateSet("status", "upload", "publish")]
  [string]$Action = "status",

  [ValidateSet("default", "trustedTesters")]
  [string]$PublishTarget = "default",

  [string]$ExtensionId = "",

  [string]$EnvDirectory = "V:\env",

  [string]$OAuthJsonPath = "",

  [string]$EnvFilePath = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot "release-common.ps1")

function Read-DotEnvMap {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  $map = @{}
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    return $map
  }

  foreach ($line in Get-Content -LiteralPath $Path -Encoding UTF8) {
    $trimmed = $line.Trim()
    if ([string]::IsNullOrEmpty($trimmed) -or $trimmed.StartsWith("#")) {
      continue
    }
    $eqIndex = $trimmed.IndexOf("=")
    if ($eqIndex -lt 1) {
      continue
    }
    $key = $trimmed.Substring(0, $eqIndex).Trim()
    $value = $trimmed.Substring($eqIndex + 1).Trim().Trim('"').Trim("'")
    $map[$key] = $value
  }

  return $map
}

function Resolve-WebOAuthClient {
  param(
    [string]$ExplicitJsonPath,
    [string]$SearchDirectory
  )

  if (-not [string]::IsNullOrWhiteSpace($ExplicitJsonPath)) {
    if (-not (Test-Path -LiteralPath $ExplicitJsonPath -PathType Leaf)) {
      throw "OAuth client JSON not found: $ExplicitJsonPath"
    }
    $parsed = Get-Content -LiteralPath $ExplicitJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -eq $parsed.PSObject.Properties["web"]) {
      throw "OAuth client JSON must contain a top-level 'web' object: $ExplicitJsonPath"
    }
    return $parsed.web
  }

  if (-not (Test-Path -LiteralPath $SearchDirectory -PathType Container)) {
    throw "Env directory not found: $SearchDirectory"
  }

  $candidates = @(
    Get-ChildItem -LiteralPath $SearchDirectory -Filter "client_secret_*.json" -File |
      Sort-Object LastWriteTime -Descending
  )
  foreach ($candidate in $candidates) {
    try {
      $parsed = Get-Content -LiteralPath $candidate.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
      if (
        $null -ne $parsed.PSObject.Properties["web"] -and
        -not [string]::IsNullOrWhiteSpace([string]$parsed.web.client_id) -and
        -not [string]::IsNullOrWhiteSpace([string]$parsed.web.client_secret)
      ) {
        return $parsed.web
      }
    }
    catch {
      continue
    }
  }

  throw "No valid Web OAuth client JSON (client_secret_*.json with 'web.client_id' and 'web.client_secret') found in $SearchDirectory."
}

function Get-HttpErrorDetail {
  param(
    [Parameter(Mandatory = $true)]
    [System.Management.Automation.ErrorRecord]$ErrorRecord
  )

  if ($ErrorRecord.ErrorDetails -and -not [string]::IsNullOrWhiteSpace($ErrorRecord.ErrorDetails.Message)) {
    return $ErrorRecord.ErrorDetails.Message
  }
  return $ErrorRecord.Exception.Message
}

$repositoryRoot = Get-RepositoryRoot
$version = Get-ExtensionVersion -RepositoryRoot $repositoryRoot
$releaseBaseName = Get-ReleaseBaseName -Version $version
$archivePath = Join-Path (Join-Path $repositoryRoot "dist") "$releaseBaseName.zip"

$resolvedEnvFile = if (-not [string]::IsNullOrWhiteSpace($EnvFilePath)) {
  $EnvFilePath
}
elseif (-not [string]::IsNullOrWhiteSpace($env:CHROME_STORE_ENV_FILE)) {
  $env:CHROME_STORE_ENV_FILE
}
else {
  Join-Path $EnvDirectory "chrome_store.env"
}

$envMap = Read-DotEnvMap -Path $resolvedEnvFile

$resolvedExtensionId = @(
  $ExtensionId,
  $env:CHROME_EXTENSION_ID,
  $(if ($envMap.ContainsKey("CHROME_EXTENSION_ID")) { $envMap["CHROME_EXTENSION_ID"] } else { "" }),
  "icefjegmejnoiphepipcclhjjnnglegj"
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1

$clientId = $env:CHROME_CLIENT_ID
$clientSecret = $env:CHROME_CLIENT_SECRET
$tokenUri = "https://oauth2.googleapis.com/token"

if ([string]::IsNullOrWhiteSpace($clientId) -or [string]::IsNullOrWhiteSpace($clientSecret)) {
  $resolvedJsonPath = if (-not [string]::IsNullOrWhiteSpace($OAuthJsonPath)) {
    $OAuthJsonPath
  }
  else {
    $env:CHROME_OAUTH_JSON
  }
  $oauthWeb = Resolve-WebOAuthClient -ExplicitJsonPath $resolvedJsonPath -SearchDirectory $EnvDirectory
  if ([string]::IsNullOrWhiteSpace($clientId)) {
    $clientId = [string]$oauthWeb.client_id
  }
  if ([string]::IsNullOrWhiteSpace($clientSecret)) {
    $clientSecret = [string]$oauthWeb.client_secret
  }
  if (-not [string]::IsNullOrWhiteSpace([string]$oauthWeb.token_uri)) {
    $tokenUri = [string]$oauthWeb.token_uri
  }
}

$refreshToken = @(
  $env:CHROME_REFRESH_TOKEN,
  $(if ($envMap.ContainsKey("CHROME_REFRESH_TOKEN")) { $envMap["CHROME_REFRESH_TOKEN"] } else { "" })
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1

if ([string]::IsNullOrWhiteSpace($refreshToken)) {
  throw "Missing CHROME_REFRESH_TOKEN (checked environment variable and $resolvedEnvFile)."
}

if ($Action -in @("upload", "publish")) {
  & (Join-Path $PSScriptRoot "verify-release.ps1")
  if ($LASTEXITCODE -ne 0) {
    throw "Release verification failed; aborting Chrome Web Store $Action."
  }
  if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf)) {
    throw "Release archive not found: $archivePath"
  }
}

try {
  $tokenResponse = Invoke-RestMethod -Uri $tokenUri -Method Post -ContentType "application/x-www-form-urlencoded" -Body @{
    client_id     = $clientId
    client_secret = $clientSecret
    refresh_token = $refreshToken
    grant_type    = "refresh_token"
  }
}
catch {
  throw "Failed to exchange OAuth refresh token: $(Get-HttpErrorDetail -ErrorRecord $_)"
}

$accessToken = [string]$tokenResponse.access_token
if ([string]::IsNullOrWhiteSpace($accessToken)) {
  throw "OAuth token endpoint did not return an access_token."
}

$authHeaders = @{
  Authorization = "Bearer $accessToken"
  "x-goog-api-version" = "2"
}

if ($Action -eq "status") {
  $statusUrl = "https://www.googleapis.com/chromewebstore/v1.1/items/${resolvedExtensionId}?projection=DRAFT"
  try {
    $item = Invoke-RestMethod -Uri $statusUrl -Method Get -Headers $authHeaders
  }
  catch {
    throw "Failed to fetch Chrome Web Store status: $(Get-HttpErrorDetail -ErrorRecord $_)"
  }

  Write-Host "Extension ID: $($item.id)"
  Write-Host "Store crxVersion: $($item.crxVersion)"
  Write-Host "Upload state: $($item.uploadState)"
  Write-Host "Local manifest version: $version"
  exit 0
}

Write-Host "Uploading $releaseBaseName.zip to Chrome Web Store ($resolvedExtensionId)..."
$uploadUrl = "https://www.googleapis.com/upload/chromewebstore/v1.1/items/${resolvedExtensionId}"
try {
  $uploadResponse = Invoke-RestMethod -Uri $uploadUrl -Method Put -Headers $authHeaders -InFile $archivePath -ContentType "application/zip"
}
catch {
  throw "Failed to upload release archive: $(Get-HttpErrorDetail -ErrorRecord $_)"
}

Write-Host "Upload state: $($uploadResponse.uploadState)"
if ($uploadResponse.PSObject.Properties["itemError"] -and $uploadResponse.itemError) {
  $errorJson = $uploadResponse.itemError | ConvertTo-Json -Depth 5 -Compress
  Write-Host "Item errors: $errorJson"
}
if ($uploadResponse.uploadState -ne "SUCCESS") {
  throw "Chrome Web Store upload did not succeed (uploadState=$($uploadResponse.uploadState))."
}

if ($Action -eq "upload") {
  Write-Host "Draft updated for version $version. Review or submit in https://chrome.google.com/webstore/devconsole"
  exit 0
}

Write-Host "Submitting $resolvedExtensionId for Chrome Web Store publish (target=$PublishTarget)..."
$publishUrl = "https://www.googleapis.com/chromewebstore/v1.1/items/${resolvedExtensionId}/publish?publishTarget=${PublishTarget}"
try {
  $publishResponse = Invoke-RestMethod -Uri $publishUrl -Method Post -Headers $authHeaders -ContentType "application/json" -Body "{}"
}
catch {
  throw "Failed to publish extension: $(Get-HttpErrorDetail -ErrorRecord $_)"
}

Write-Host "Publish status: $($publishResponse.status -join ', ')"
if ($publishResponse.PSObject.Properties["statusDetail"] -and $publishResponse.statusDetail) {
  Write-Host "Status detail: $($publishResponse.statusDetail -join '; ')"
}
