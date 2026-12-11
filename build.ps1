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

$previousJavaHome = $env:JAVA_HOME
try {
    $env:JAVA_HOME = Split-Path -Parent $jdk
    & $maven -B -q -f (Join-Path $clientProject 'pom.xml') clean package -DskipTests
    Assert-Command Maven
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
