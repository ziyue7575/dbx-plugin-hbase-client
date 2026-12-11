param(
    [string]$JdkBin = 'D:\software\jdk-21\bin',
    [switch]$SkipPackage
)

# 实现计划
# 1. 用 Maven 打包 HBase 客户端依赖，再编译 Java 后端。
# 2. 使用 DBX 官方 CLI 生成开发安装包。
$ErrorActionPreference = 'Stop'
$clientProject = Join-Path $PSScriptRoot 'backend/client'
$jdk = (Resolve-Path -LiteralPath $JdkBin).Path
$target = Join-Path $PSScriptRoot 'lib'
$classes = Join-Path $PSScriptRoot 'build/classes'
New-Item -ItemType Directory -Path $target, $classes -Force | Out-Null

function Assert-Command([string]$Name) {
    if ($LASTEXITCODE -ne 0) {
        throw "$Name failed (exit code $LASTEXITCODE)."
    }
}

$previousJavaHome = $env:JAVA_HOME
try {
    $env:JAVA_HOME = Split-Path -Parent $jdk
    & mvn.cmd -B -q -f (Join-Path $clientProject 'pom.xml') clean package -DskipTests
    Assert-Command Maven
} finally {
    $env:JAVA_HOME = $previousJavaHome
}
$source = Join-Path $clientProject 'target/hbase-client.jar'

& (Join-Path $jdk 'javac.exe') --release 21 -encoding UTF-8 -classpath $source -d $classes (Join-Path $PSScriptRoot 'backend/Sidecar.java')
Assert-Command javac
& (Join-Path $jdk 'jar.exe') cf (Join-Path $target 'hbase-rpc.jar') -C $classes local/hbase
Assert-Command jar
Copy-Item -LiteralPath $source -Destination (Join-Path $target 'hbase-client.jar')

if (!$SkipPackage) {
    Push-Location -LiteralPath $PSScriptRoot
    try {
        & npx.cmd --yes @dbx-app/plugin-cli@0.1.11 package . --target windows-x64
        Assert-Command dbx-plugin
    } finally {
        Pop-Location
    }
}
