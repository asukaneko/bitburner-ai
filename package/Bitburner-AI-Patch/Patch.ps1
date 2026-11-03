param(
    [ValidateSet('Install', 'Restore', 'Status')][string]$Mode = 'Status',
    [Parameter(Mandatory = $true)][string]$GameDir
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-BytesHash([byte[]]$Bytes) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($algorithm.ComputeHash($Bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
}
function Get-Hash([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) { return Get-BytesHash ([IO.File]::ReadAllBytes($Path)) }
    return $null
}
function Get-SafePath([string]$Root, [string]$Relative) {
    $basePath = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
    if ([IO.Path]::IsPathRooted($Relative)) { throw "Invalid relative path: $Relative" }
    $targetPath = [IO.Path]::GetFullPath((Join-Path $basePath $Relative))
    if (-not $targetPath.StartsWith($basePath, [StringComparison]::OrdinalIgnoreCase)) { throw "Invalid relative path: $Relative" }
    return $targetPath
}
function Write-Bytes([string]$Path, [byte[]]$Bytes) {
    New-Item -ItemType Directory -Path (Split-Path $Path -Parent) -Force | Out-Null
    $temp = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllBytes($temp, $Bytes)
        if (Test-Path -LiteralPath $Path -PathType Leaf) { [IO.File]::Replace($temp, $Path, [System.Management.Automation.Language.NullString]::Value) }
        else { [IO.File]::Move($temp, $Path) }
    } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
}
function Save-State($Value) {
    Write-Bytes $statePath ([Text.UTF8Encoding]::new($false).GetBytes(($Value | ConvertTo-Json -Depth 8)))
}
function Get-PreviousHashes($Entry) {
    if ($Entry.PSObject.Properties.Name -contains 'previousSha256') { return @($Entry.previousSha256) }
    return @()
}
function Assert-RecordedFile($Entry) {
    $current = Get-Hash (Get-SafePath $gameRoot $Entry.path)
    $allowed = @($Entry.sha256, $Entry.originalSha256) + @(Get-PreviousHashes $Entry)
    if ($null -ne $current -and $current -notin $allowed) { throw "Game file changed; refusing to overwrite: $($Entry.path)" }
    if ($null -ne $Entry.originalSha256 -and (Get-Hash (Get-SafePath $backupRoot $Entry.path)) -ne $Entry.originalSha256) {
        throw "Backup verification failed: $($Entry.path)"
    }
}
function New-PatchedBytes([byte[]]$Bytes, $Patch, [string]$Snippet) {
    $hasBom = $Bytes.Length -ge 3 -and $Bytes[0] -eq 239 -and $Bytes[1] -eq 187 -and $Bytes[2] -eq 191
    $offset = 0
    if ($hasBom) { $offset = 3 }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $text = $utf8.GetString($Bytes, $offset, $Bytes.Length - $offset)
    if ($text -match 'Bitburner AI assistant|BitburnerAIBridge|dist/bb-ai/|bb-ai/main\.cjs') {
        throw "AI hooks already exist without a usable original backup: $($Patch.path). Restore with the previous installer first."
    }
    $newline = "`n"
    if ($text.Contains("`r`n")) { $newline = "`r`n" }
    $hook = ($Snippet -replace "`r`n", "`n").TrimEnd("`r", "`n").Replace("`n", $newline)
    switch ($Patch.kind) {
        'renderer-head' {
            if ([regex]::Matches($text, '(?i)</head\s*>').Count -ne 1 -or $text -notmatch 'dist/main\.bundle\.js') {
                throw "Unsupported HTML entry structure: $($Patch.path)"
            }
            $text = [regex]::Replace($text, '(?i)</head\s*>', [Text.RegularExpressions.MatchEvaluator]{ param($m) $hook + $newline + $m.Value })
        }
        'main-entry' {
            if ($text -notmatch 'require\(["'']electron["'']\)' -or $text -notmatch '\bapp\b' -or $text -notmatch '\bipcMain\b' -or $text -notmatch '\bnet\b') {
                throw "Unsupported Electron main entry structure: $($Patch.path)"
            }
            $text += $newline + $hook + $newline
        }
        'preload-entry' {
            if ($text -notmatch 'require\(["'']electron["'']\)' -or $text -notmatch '\bcontextBridge\b' -or $text -notmatch '\bipcRenderer\b') {
                throw "Unsupported Electron preload entry structure: $($Patch.path)"
            }
            $text += $newline + $hook + $newline
        }
        default { throw "Unknown patch kind: $($Patch.kind)" }
    }
    $encoded = $utf8.GetBytes($text)
    if ($hasBom) { $encoded = [byte[]](@(239, 187, 191) + $encoded) }
    return ,$encoded
}

try {
    $gameRoot = [IO.Path]::GetFullPath($GameDir).TrimEnd('\')
    $payloadRoot = Join-Path $PSScriptRoot 'payload'
    $backupRoot = Join-Path $PSScriptRoot 'backup'
    $statePath = Join-Path $PSScriptRoot 'install-state.json'
    $manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not (Test-Path -LiteralPath (Join-Path $gameRoot 'bitburner.exe') -PathType Leaf)) { throw 'Game directory must contain bitburner.exe.' }
    $state = $null
    $recorded = @{}
    if (Test-Path -LiteralPath $statePath) {
        $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($state.gameRoot -ne $gameRoot) { throw 'Backup belongs to another game directory.' }
        foreach ($entry in $state.files) {
            if ($recorded.ContainsKey($entry.path)) { throw 'Duplicate installation record.' }
            $recorded[$entry.path] = $entry
        }
    }
    if ($Mode -eq 'Status') {
        if ($null -eq $state) { Write-Host 'No installation record.'; exit 0 }
        $changed = @($state.files | Where-Object { (Get-Hash (Get-SafePath $gameRoot $_.path)) -ne $_.sha256 })
        Write-Host "Installed: $($state.installed); Matching patch files: $($state.files.Count - $changed.Count)/$($state.files.Count)"
        exit 0
    }
    if (@(Get-Process -Name 'bitburner' -ErrorAction SilentlyContinue).Count -gt 0) {
        Write-Host 'Bitburner is running. Changes will take effect after a full restart.' -ForegroundColor Yellow
    }
    if ($Mode -eq 'Restore') {
        if ($null -eq $state) { throw 'No backup record; nothing to restore.' }
        foreach ($entry in $state.files) { Assert-RecordedFile $entry }
        foreach ($entry in $state.files) {
            $target = Get-SafePath $gameRoot $entry.path
            if ($null -ne $entry.originalSha256) { Write-Bytes $target ([IO.File]::ReadAllBytes((Get-SafePath $backupRoot $entry.path))) }
            elseif (Test-Path -LiteralPath $target -PathType Leaf) { Remove-Item -LiteralPath $target }
            if ((Get-Hash $target) -ne $entry.originalSha256) { throw "Restore verification failed: $($entry.path)" }
        }
        $state.installed = $false
        Save-State $state
        Write-Host 'Original game files restored and verified. Existing localization is preserved.' -ForegroundColor Green
        exit 0
    }

    foreach ($guard in $manifest.guardFiles) {
        if ((Get-Hash (Get-SafePath $gameRoot $guard.path)) -ne $guard.sha256) { throw 'Unsupported game build; the AI adapter has not been verified for it.' }
    }
    $version = (Get-Content -LiteralPath (Join-Path $gameRoot 'resources/app/package.json') -Raw | ConvertFrom-Json).version
    if ($version -ne $manifest.gameVersion) { throw "Unsupported game version: $version" }
    if ($manifest.schemaVersion -ne 2) { throw 'Unsupported package format.' }
    if ($null -eq $state -and (Test-Path -LiteralPath $backupRoot)) { throw 'Unmanaged backup already exists; preserve it before retrying.' }

    # Preflight every source, original and target before creating backups or changing the game.
    $plans = @()
    $seen = @{}
    foreach ($entry in @($manifest.files) + @($manifest.patches)) {
        if ($seen.ContainsKey($entry.path)) { throw 'Duplicate package target.' }
        $seen[$entry.path] = $true
        $target = Get-SafePath $gameRoot $entry.path
        $old = $recorded[$entry.path]
        $originalHash = Get-Hash $target
        $basePath = $target
        if ($null -ne $old) {
            Assert-RecordedFile $old
            $originalHash = $old.originalSha256
            $basePath = Get-SafePath $backupRoot $entry.path
        }
        if ($entry.PSObject.Properties.Name -contains 'snippet') {
            $source = Get-SafePath $PSScriptRoot $entry.snippet
            if ((Get-Hash $source) -ne $entry.sha256) { throw "Damaged patch snippet: $($entry.snippet)" }
            if ($null -eq $originalHash) { throw "Missing original game entry: $($entry.path)" }
            $bytes = New-PatchedBytes ([IO.File]::ReadAllBytes($basePath)) $entry ([IO.File]::ReadAllText($source))
        } else {
            $source = Get-SafePath $payloadRoot $entry.path
            if ((Get-Hash $source) -ne $entry.sha256) { throw "Damaged patch file: $($entry.path)" }
            $bytes = [IO.File]::ReadAllBytes($source)
        }
        $previous = @()
        if ($null -ne $old) { $previous = @(@($old.sha256) + @(Get-PreviousHashes $old) | Select-Object -Unique) }
        $record = [pscustomobject]@{ path = $entry.path; sha256 = (Get-BytesHash $bytes); originalSha256 = $originalHash; previousSha256 = $previous }
        $plans += [pscustomobject]@{ target = $target; bytes = $bytes; record = $record; needsBackup = ($null -eq $old -and $null -ne $originalHash) }
    }
    foreach ($oldPath in $recorded.Keys) { if (-not $seen.ContainsKey($oldPath)) { throw "Previous package has an unhandled file: $oldPath" } }

    foreach ($plan in $plans) {
        if ($plan.needsBackup) {
            $backup = Get-SafePath $backupRoot $plan.record.path
            Write-Bytes $backup ([IO.File]::ReadAllBytes($plan.target))
            if ((Get-Hash $backup) -ne $plan.record.originalSha256) { throw 'Backup verification failed.' }
        }
    }
    # Persist actual local hashes before changes so interrupted installs can be restored.
    $state = [pscustomobject]@{ schemaVersion = 2; gameRoot = $gameRoot; installed = $false; source = $manifest.source; commit = $manifest.commit; files = @($plans | ForEach-Object { $_.record }) }
    Save-State $state
    foreach ($plan in $plans) {
        Write-Bytes $plan.target $plan.bytes
        if ((Get-Hash $plan.target) -ne $plan.record.sha256) { throw "Installation verification failed: $($plan.record.path)" }
    }
    $state.installed = $true
    Save-State $state
    Write-Host 'AI assistant installed and verified. Fully restart Bitburner to enable it.' -ForegroundColor Green
    Write-Host "Original files: $backupRoot"
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
