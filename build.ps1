param(
    [string]$JdkBin,
    [string]$Target,
    [string]$ArtifactUrl,
    [switch]$SkipPackage
)

# 实现计划
# 1. 用 Maven 打包 HBase 客户端依赖，再编译 Java 后端。
# 2. 使用 DBX 官方 CLI 生成开发安装包。
$ErrorActionPreference = 'Stop'
$windows = [Environment]::OSVersion.Platform -eq 'Win32NT'
if (!$JdkBin) {
    if ($env:JAVA_HOME) {
        $JdkBin = Join-Path $env:JAVA_HOME 'bin'
    } elseif ($windows -and (Test-Path -LiteralPath 'D:\software\jdk-21\bin\javac.exe')) {
        $JdkBin = 'D:\software\jdk-21\bin'
    } else {
        $JdkBin = Split-Path -Parent (Get-Command javac -CommandType Application).Source
    }
}
$clientProject = Join-Path $PSScriptRoot 'backend/client'
$jdk = (Resolve-Path -LiteralPath $JdkBin).Path
$extension = if ($windows) { '.exe' } else { '' }
$maven = if ($windows) { 'mvn.cmd' } else { 'mvn' }
$npx = if ($windows) { 'npx.cmd' } else { 'npx' }
$libDirectory = Join-Path $PSScriptRoot 'lib'
$classes = Join-Path $PSScriptRoot 'build/classes'
New-Item -ItemType Directory -Path $libDirectory, $classes -Force | Out-Null

function Assert-Command([string]$Name) {
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed (exit code $LASTEXITCODE)."
    }
}

function Invoke-MavenPackage {
    # 限流时等待并重试，其他 Maven 错误保持原样返回。
    $PSNativeCommandUseErrorActionPreference = $false
    $arguments = @('-B', '-q', '-f', (Join-Path $clientProject 'pom.xml'), 'clean', 'package', '-DskipTests')
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $log = @()
        $attemptArguments = $arguments
        if ($attempt -gt 1) { $attemptArguments = @('-U') + $arguments }
        & $maven @attemptArguments 2>&1 | Tee-Object -Variable log | ForEach-Object { Write-Host $_ }
        if ($LASTEXITCODE -eq 0) { return }
        if ($attempt -eq 3 -or !($log -match '(?i)\b(?:HTTP(?:\s+Status)?\s*:?\s*|status code\s*:?\s*)429\b|\b429\s+Too Many Requests\b')) {
            Assert-Command Maven
        }
        $delay = 15 * $attempt
        Write-Warning "Maven Central 返回 HTTP 429，${delay} 秒后重试。"
        Start-Sleep -Seconds $delay
    }
}

$previousJavaHome = $env:JAVA_HOME
try {
    $env:JAVA_HOME = Split-Path -Parent $jdk
    Invoke-MavenPackage
} finally {
    $env:JAVA_HOME = $previousJavaHome
}
$source = Join-Path $clientProject 'target/hbase-client.jar'

& (Join-Path $jdk "javac$extension") --release 21 -encoding UTF-8 -classpath $source -d $classes (Join-Path $PSScriptRoot 'backend/Sidecar.java')
Assert-Command javac
& (Join-Path $jdk "jar$extension") cf (Join-Path $libDirectory 'hbase-rpc.jar') -C $classes local/hbase
Assert-Command jar
Copy-Item -LiteralPath $source -Destination (Join-Path $libDirectory 'hbase-client.jar')

if (!$SkipPackage) {
    Push-Location -LiteralPath $PSScriptRoot
    try {
        $packageArgs = @('--yes', '@dbx-app/plugin-cli@0.1.11', 'package', '.')
        if ($Target) { $packageArgs += @('--target', $Target) }
        if ($ArtifactUrl) { $packageArgs += @('--artifact-url', $ArtifactUrl) }
        & $npx @packageArgs
        Assert-Command dbx-plugin
    } finally {
        Pop-Location
    }
}
