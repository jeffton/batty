$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([System.IO.Path]::GetTempPath()) "batty-deploy-$([guid]::NewGuid())"
New-Item -ItemType Directory (Join-Path $fixture 'scripts') | Out-Null
try {
    $script = Join-Path $fixture 'scripts\deploy-windows.ps1'
    Copy-Item (Join-Path $PSScriptRoot 'deploy-windows.ps1') $script
    $updated = @'
param([string]$AppRoot, [switch]$StageOnly)
if (-not $StageOnly -or $AppRoot -ne 'fixture-app') { throw 'Deployment parameters were lost' }
Set-Content (Join-Path $PSScriptRoot '..\result') 'updated deployment'
'@
    Set-Content (Join-Path $fixture 'updated.ps1') $updated
    function git {
        if (($args -join ' ') -ne 'pull --ff-only') { throw "Unexpected git command: $args" }
        Copy-Item (Join-Path $fixture 'updated.ps1') (Join-Path $fixture 'scripts\deploy-windows.ps1')
        $global:LASTEXITCODE = 0
    }
    & $script -AppRoot 'fixture-app' -StageOnly
    if ((Get-Content (Join-Path $fixture 'result') -Raw).Trim() -ne 'updated deployment') {
        throw 'Deployment continued with stale packaging logic'
    }
    Write-Output 'Windows deployment reload after pull passed'

    Copy-Item (Join-Path $PSScriptRoot 'deploy-windows.ps1') $script
    $dataRoot = 'E:\custom data root'
    $serviceXml = Join-Path $fixture 'service.xml'
    $escaped = [System.Security.SecurityElement]::Escape($dataRoot)
    Set-Content $serviceXml @"
<service><startarguments>"C:\Program Files\Batty\dist\server\main.mjs" "$escaped"</startarguments></service>
"@
    foreach ($name in @('retained', 'candidate')) {
        $release = Join-Path $fixture $name
        $server = Join-Path $release 'dist\server'
        New-Item -ItemType Directory $server -Force | Out-Null
        foreach ($entry in @('main', 'cron-cli', 'stop-service')) {
            New-Item -ItemType File (Join-Path $server "$entry.mjs") | Out-Null
        }
        Set-Content (Join-Path $release 'BUILD_ID') $name
    }
    $candidate = Join-Path $fixture 'candidate'
    $check = Join-Path $candidate 'dist\server\check-legacy-codemode.mjs'
    New-Item -ItemType File $check | Out-Null
    function node {
        if ($args.Count -ne 2 -or $args[0] -ne $check -or $args[1] -ne $dataRoot) {
            throw 'The preflight missed the WinSW data root.'
        }
        $global:LASTEXITCODE = 1
    }
    function Import-Module { throw 'Activation reached.' }
    try {
        & $script -ReleasePath $candidate -ServiceXml $serviceXml
        throw 'Expected legacy Codemode upgrade rejection.'
    } catch {
        if ($_.Exception.Message -ne 'node failed with exit code 1') { throw }
    }
    try {
        & $script -ReleasePath (Join-Path $fixture 'retained') -ServiceXml $serviceXml
        throw 'Expected activation of retained release.'
    } catch {
        if ($_.Exception.Message -ne 'Activation reached.') { throw }
    }
    Write-Output 'Windows Codemode preflight aborts before activation and permits retained releases'
} finally {
    Remove-Item Function:\git,Function:\node,Function:\Import-Module -ErrorAction SilentlyContinue
    Remove-Item $fixture -Recurse -Force
}
