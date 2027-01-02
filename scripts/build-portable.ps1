#Requires -Version 5.1
<#
.SYNOPSIS
    构建「RhineMeow播放器」便携版。

.DESCRIPTION
    把 app/ 下的应用源码同步到一个完整的 Electron 便携运行时目录，
    产出可以直接双击运行、也可以整体拷贝带走的绿色版。

    运行时的获取顺序：
      1. -RuntimeDir 指定的目录
      2. 已经构建好的 dist\RhineMeow播放器-win32-x64\
      3. 从镜像下载 Electron 发行包并解压

.PARAMETER ElectronVersion
    Electron 版本号，默认 31.7.7。

.PARAMETER RuntimeDir
    已有的 Electron win32-x64 解压目录（含 electron.exe 或 RhineMeow播放器.exe）。

.PARAMETER OutDir
    输出目录，默认 dist\RhineMeow播放器-win32-x64。

.PARAMETER Mirror
    Electron 下载镜像前缀。

.PARAMETER Force
    即使运行时已存在，也重新下载 / 覆盖。

.EXAMPLE
    .\scripts\build-portable.ps1

.EXAMPLE
    .\scripts\build-portable.ps1 -RuntimeDir 'D:\electron\electron-v31.7.7-win32-x64'
#>
[CmdletBinding()]
param(
    [string]$ElectronVersion = '31.7.7',
    [string]$RuntimeDir,
    [string]$OutDir,
    [string]$Mirror = 'https://npmmirror.com/mirrors/electron',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ---------------------------------------------------------------- 路径
$Root   = Split-Path -Parent $PSScriptRoot
$AppDir = Join-Path $Root 'app'
if (-not $OutDir) { $OutDir = Join-Path $Root 'dist\RhineMeow播放器-win32-x64' }
$ExeName = 'RhineMeow播放器.exe'

function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Write-Warn2($msg){ Write-Host "    $msg" -ForegroundColor Yellow }

# ---------------------------------------------------------------- 1. 校验源码
Write-Step "校验应用源码：$AppDir"
if (-not (Test-Path $AppDir)) { throw "找不到 app 目录：$AppDir" }

$required = @('main.js', 'preload.js', 'package.json')
$missing  = @()
foreach ($f in $required) {
    if (-not (Test-Path (Join-Path $AppDir $f))) { $missing += $f }
}
if ($missing.Count -gt 0) { throw "app 目录缺少必需文件：$($missing -join ', ')" }
Write-Ok "必需文件齐全（$($required.Count) 个）"

$optional = @('bili.js', 'cover.js', 'ncmdump.exe', 'recover.html')
foreach ($f in $optional) {
    if (Test-Path (Join-Path $AppDir $f)) { Write-Ok "可选模块存在：$f" }
    else { Write-Warn2 "可选模块缺失：$f（对应功能会不可用）" }
}

# ---------------------------------------------------------------- 2. 准备运行时
Write-Step '准备 Electron 运行时'

function Test-Runtime([string]$dir) {
    if (-not $dir) { return $false }
    if (-not (Test-Path $dir)) { return $false }
    $hasPak = Test-Path (Join-Path $dir 'resources.pak')
    $hasExe = (Test-Path (Join-Path $dir $ExeName)) -or (Test-Path (Join-Path $dir 'electron.exe'))
    return ($hasPak -and $hasExe)
}

# 占用保护：目标目录里的 exe 正在运行时，清目录 / 删旧 exe / 改名都会失败。
# 事先按进程路径查一遍，给出明确提示后退出，而不是半路抛一个看不懂的占用异常。
function Get-RunningPlayer {
    param([string]$Dir)
    $full = [IO.Path]::GetFullPath($Dir).TrimEnd('\')
    $hits = @()
    foreach ($n in @([IO.Path]::GetFileNameWithoutExtension($ExeName), 'electron')) {
        foreach ($p in @(Get-Process -Name $n -ErrorAction SilentlyContinue)) {
            $procPath = $null
            try { $procPath = $p.Path } catch { }
            if (-not $procPath) { continue }
            if ((Split-Path -Parent $procPath).TrimEnd('\') -ieq $full) { $hits += $p }
        }
    }
    return $hits
}

$busy = @(Get-RunningPlayer $OutDir)
if ($busy.Count -gt 0) {
    $busyPids = ($busy | ForEach-Object { $_.Id }) -join ', '
    throw "目标 exe 正被占用，请先关闭 RhineMeow播放器再构建（$OutDir，PID: $busyPids）"
}

$runtimeReady = (-not $Force) -and (Test-Runtime $OutDir)

if ($runtimeReady) {
    Write-Ok "复用已有运行时：$OutDir"
}
else {
    # 2a. 从指定目录拿
    if (Test-Runtime $RuntimeDir) {
        Write-Step "从指定目录复制运行时：$RuntimeDir"
        New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
        Copy-Item (Join-Path $RuntimeDir '*') $OutDir -Recurse -Force
    }
    else {
        # 2b. 下载
        $zipName = "electron-v$ElectronVersion-win32-x64.zip"
        $url     = "$Mirror/$ElectronVersion/$zipName"
        $tmpZip  = Join-Path $env:TEMP $zipName
        if (Test-Path $tmpZip) { Remove-Item $tmpZip -Force }

        Write-Step "下载 Electron $ElectronVersion（约 100 MB）"
        Write-Ok $url
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        } catch { }
        $downloaded = $false
        try {
            Invoke-WebRequest -Uri $url -OutFile $tmpZip -UseBasicParsing
            $downloaded = $true
        }
        catch {
            Write-Warn2 "镜像下载失败：$($_.Exception.Message)"
        }

        if (-not $downloaded) {
            $alt = "https://github.com/electron/electron/releases/download/v$ElectronVersion/$zipName"
            Write-Step "改用 GitHub 官方源下载"
            Write-Ok $alt
            Invoke-WebRequest -Uri $alt -OutFile $tmpZip -UseBasicParsing
        }

        $sizeMB = [math]::Round((Get-Item $tmpZip).Length / 1MB, 1)
        Write-Ok "下载完成：$sizeMB MB"

        Write-Step '解压运行时'
        if (Test-Path $OutDir) { Remove-Item $OutDir -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
        Expand-Archive -Path $tmpZip -DestinationPath $OutDir -Force
        Remove-Item $tmpZip -Force
        Write-Ok '解压完成'
    }
}

# ---------------------------------------------------------------- 2c. 运行时入口规范化
# ★ 这一段原先在 else 分支里，复用已有运行时（$runtimeReady）时会被整段跳过：
#   目录里残留的 electron.exe 不会被改名，只剩 electron.exe 的目录复用后产品名 exe 直接缺失。
#   现在复用与新建两条路径都执行。
$rawExe    = Join-Path $OutDir 'electron.exe'
$targetExe = Join-Path $OutDir $ExeName
if (Test-Path -LiteralPath $rawExe) {
    if (Test-Path -LiteralPath $targetExe) {
        try { Remove-Item -LiteralPath $targetExe -Force }
        catch { throw "无法删除旧的目标 exe（可能正被占用，请先关闭 RhineMeow播放器再构建）：$targetExe；$($_.Exception.Message)" }
    }
    try { Rename-Item -LiteralPath $rawExe -NewName $ExeName }
    catch { throw "electron.exe 改名失败（可能正被占用，请先关闭 RhineMeow播放器再构建）：$rawExe；$($_.Exception.Message)" }
    Write-Ok "electron.exe -> $ExeName"
}
$defaultApp = Join-Path $OutDir 'resources\default_app.asar'
if (Test-Path -LiteralPath $defaultApp) {
    Remove-Item -LiteralPath $defaultApp -Force
    Write-Ok '移除 default_app.asar'
}

# ---------------------------------------------------------------- 3. 同步界面产物
# ★ 这一节是 2.0.1 补的教训：原来的脚本只把 app/ 同步进 resources/app/，
#   既不会重新构建 app-rhine/dist，也不会把它同步到 app/ui/ ——
#   于是 2.0.0 的便携版里界面还是上一个版本的 JS，播放器的改动一个都没进包。
#   现在这里强制"先构建、再同步"，并且核对 index.html 引用的产物确实换成了新的。
$RhineDir = Join-Path $Root 'app-rhine'
$DistDir  = Join-Path $RhineDir 'dist'
$UiDir    = Join-Path $AppDir 'ui'

if (Test-Path (Join-Path $RhineDir 'package.json')) {
    # ★ "只想装上用"的人不该被迫先装 Node + npm install。
    #   没有 node_modules 就跳过界面重建、沿用 app\ui 里已有的构建产物；
    #   只有连产物都没有时才当成错误。要拿到界面源码的最新改动，
    #   按下面的提示补一次 npm install 再重建即可。
    $rebuildUi = $true
    if (-not (Test-Path (Join-Path $RhineDir 'node_modules'))) {
        if (Test-Path (Join-Path $UiDir 'index.html')) {
            Write-Warn2 'app-rhine\node_modules 不存在：跳过界面重建，沿用 app\ui 里已有的构建产物'
            Write-Warn2 '（本次界面源码的改动不会进包；需要的话先 cd app-rhine; npm install 再重建）'
            $rebuildUi = $false
        }
        else {
            throw "app-rhine\node_modules 不存在，app\ui 里也没有构建产物：先执行 cd app-rhine; npm install"
        }
    }

    if ($rebuildUi) {
        Write-Step '构建界面产物：app-rhine（vite build）'
        Push-Location $RhineDir
        try {
            # ★ EAP 必须在调用前后放宽，退出码自己判：
            #   vite / npm 会把进度与告警写到 stderr，而本脚本开头是 $ErrorActionPreference='Stop'，
            #   PowerShell 5.1 会把原生命令的 stderr 当成**终止性错误**直接中断 ——
            #   表现为"vite build 一闪就失败，像是编译不过"，其实构建可能刚刚开始。
            # （被别的脚本以 `| Out-Null` 调用时更容易踩到这一点。）
            $oldEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try { & npm.cmd run build } finally { $ErrorActionPreference = $oldEap }
            if ($LASTEXITCODE -ne 0) {
                throw "vite build 失败（退出码 $LASTEXITCODE）：若报 spawn EPERM，说明当前环境不允许起子进程，请在普通终端重跑"
            }
        }
        finally { Pop-Location }
        if (-not (Test-Path (Join-Path $DistDir 'index.html'))) { throw "构建后找不到 $DistDir\index.html" }

        Write-Step "同步界面产物：app-rhine\dist -> app\ui"
        if (Test-Path $UiDir) { Remove-Item $UiDir -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $UiDir | Out-Null
        Copy-Item (Join-Path $DistDir '*') $UiDir -Recurse -Force
        # 观测探针（probe*.html / _probe*.html / perf.html 以及 .probe 目录）只用于
        # 自动化核对与帧耗时测量，不进发布包 —— 之前只挡了 _probe*.html，
        # probe.html / perf.html 就这么漏进了 resources\app\ui。
        Get-ChildItem -LiteralPath $UiDir -Filter '*.html' -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like '_probe*.html' -or $_.Name -like 'probe*.html' -or $_.Name -eq 'perf.html' } |
            ForEach-Object { Write-Warn2 "排除探针页：$($_.Name)"; Remove-Item -LiteralPath $_.FullName -Force }
        $probeDir = Join-Path $UiDir '.probe'
        if (Test-Path -LiteralPath $probeDir) {
            Remove-Item -LiteralPath $probeDir -Recurse -Force
            Write-Warn2 '排除探针目录：.probe'
        }
    }

    $uiJs  = @(Get-ChildItem (Join-Path $UiDir 'assets') -Filter 'index-*.js'  -File)
    $uiCss = @(Get-ChildItem (Join-Path $UiDir 'assets') -Filter 'index-*.css' -File)
    if ($uiJs.Count -ne 1) { throw "app\ui\assets 下的 index-*.js 不是恰好一个（$($uiJs.Count) 个）：可能残留了旧产物" }
    if ($uiCss.Count -ne 1) { throw "app\ui\assets 下的 index-*.css 不是恰好一个（$($uiCss.Count) 个）" }
    if (-not (Select-String -Path (Join-Path $UiDir 'index.html') -Pattern $uiJs[0].Name -Quiet)) {
        throw "app\ui\index.html 没有引用 $($uiJs[0].Name)（同步没生效）"
    }
    Write-Ok "界面产物：$($uiJs[0].Name)（$('{0:N0}' -f $uiJs[0].Length) B）+ $($uiCss[0].Name)（$('{0:N0}' -f $uiCss[0].Length) B）"
}
else {
    Write-Warn2 'app-rhine 不存在，跳过界面构建（沿用 app\ui 里已有的产物）'
    if (-not (Test-Path $UiDir)) { throw "既没有 app-rhine 也没有 $UiDir —— 便携版会没有界面" }
}

# ---------------------------------------------------------------- 4. 同步 app
$TargetApp = Join-Path $OutDir 'resources\app'
Write-Step "同步源码：app\ -> resources\app"

if (Test-Path $TargetApp) { Remove-Item $TargetApp -Recurse -Force }
New-Item -ItemType Directory -Force -Path $TargetApp | Out-Null
Copy-Item (Join-Path $AppDir '*') $TargetApp -Recurse -Force

$copied = Get-ChildItem $TargetApp -Recurse -File
Write-Ok "已复制 $($copied.Count) 个文件"

# 许可文本跟着分发件走：本程序 MIT，界面底座 RhineLabUI 也是 MIT，
# MIT 要求"分发时随附版权与许可声明"。安装包的向导里刻意没有许可页（少点一次），
# 所以这份声明必须落在装完之后用户能看到的目录里。
$licenseSrc = Join-Path $Root 'LICENSE'
if (Test-Path $licenseSrc) {
    Copy-Item $licenseSrc (Join-Path $TargetApp 'LICENSE.txt') -Force
    Write-Ok '附带 LICENSE.txt（MIT 声明）'
}
else { Write-Warn2 '仓库根目录没有 LICENSE，分发件里会缺许可声明' }

# 界面底座的来源署名（上游 RhineLabUI，MIT）—— 界面产物里已有 fonts/NOTICE.txt 等，
# 这里再补一份仓库级的来源说明，避免只留一个 LICENSE 看不出是给谁的。
$noticeSrc = Join-Path $Root 'app\ui\fonts\NOTICE.txt'
if (Test-Path $noticeSrc) { Write-Ok '界面字体 NOTICE 已在 app\ui\fonts\ 内' }

# 校验关键文件哈希一致
foreach ($f in $required) {
    $a = (Get-FileHash (Join-Path $AppDir $f) -Algorithm MD5).Hash
    $b = (Get-FileHash (Join-Path $TargetApp $f) -Algorithm MD5).Hash
    if ($a -ne $b) { throw "同步校验失败：$f" }
}
Write-Ok '哈希校验通过'

# ---------------------------------------------------------------- 5. 报告
$totalMB = [math]::Round((Get-ChildItem $OutDir -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1)
$appMB   = [math]::Round(($copied | Measure-Object Length -Sum).Sum / 1MB, 1)

Write-Host ''
Write-Host '构建完成' -ForegroundColor Green
Write-Host "  产物目录 : $OutDir"
Write-Host "  启动程序 : $(Join-Path $OutDir $ExeName)"
Write-Host "  应用体积 : $appMB MB"
Write-Host "  总体积   : $totalMB MB"
Write-Host ''
Write-Host '可执行 scripts\install.ps1 安装到本机，或直接把上面整个文件夹拷走使用。' -ForegroundColor DarkGray
