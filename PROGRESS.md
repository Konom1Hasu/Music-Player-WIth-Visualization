# 项目进度（音乐播放器）

## 当前
- 状态：idle
- 前台：DSH
- 会话：9a27f70a-92fc-48dd-b08c-fa8549ce1c1d
- 记忆会话：
- 任务：
- 开始时间：

## 记录
- 2026-12-27 16:27 · DSH · smooth-viz-tips · 做了什么：频谱去毛刺 + 顶端软膝修整微调——SELFMUSIC_DISPLAY_DEFAULTS：tintAmp 0.16→0.08、spreadPasses 0→1、knee 0.95→0.80、kneeWidth 0.60→0.45、kneeMax 2.0→1.40；SELFMUSIC_SLIDER_DEFAULTS：smooth 0→1、knee 95→80、tint 16→8（smSliderPatch 换算核对一致）；SM_STORE_VERSION 6→7 并同步 v7 注释（含 readSmDisplayValues 里残留的 v5 注释）；compute 公式未动；tsc --noEmit exit 0；DeepSeek 冷审两轮意见逐条核查均为 diff 上下文局限或既有代码风格建议，无真实缺陷；关闭 6 个残留进程后 build-portable.ps1 exit 0、哈希校验通过；三处 index.html SHA256 一致（980CB4A4…EEC00F）；改了：app-rhine/src/selfmusic-spectrum.ts, app-rhine/src/player.ts, PROGRESS.md；下一步：Electron 运行态实测毛刺是否磨圆、顶端高墙是否被软膝压住且焦点轮廓仍在（本次未跑运行态）
- 2026-12-27 16:23 · DSH · tune-viz-focus · 做了什么：回调到 c4f1243 干净基础并温和微调默认档——headroom 2.45 / surgeAmp 0.90 / release 0.92 / contrast 1.14 / contrastFloor 0.05 / steep 0.14 / peakExpand 1.0 / valleyKeep 1.0 / tilt 0.20 / leftPump 0.52 / agcFrom 0.42 / agcSlow 0.012 / rightHf 0.85 / rightFrom 0.56 / timbre 0.95 / timbreFloor 0.25 / timbrePow 1.40，滑块默认同步（leftpump 52 / head 245 / right 85 / agc 100 / steepq 114 / tilt 20 / timbre 95 / tint 16 / expanda 100 / surge 90 / release 92 / valley 100）；compute 第 7 步去掉 pow(shaped,0.72) 与 0.02 阈值，改为 hiW 乘性音色突出（u≥0.35 起，hiLift = 1 + hiW×(0.08·macroT + 0.32·secPeak)）；SM_STORE_VERSION 5→6 并同步注释；tsc --noEmit exit 0，DeepSeek 冷审意见逐条核查（仅修正注释措辞），build-portable.ps1 exit 0，三处 index.html SHA256 一致（9A7355B7…7705427）；改了：app-rhine/src/selfmusic-spectrum.ts, app-rhine/src/player.ts, PROGRESS.md；下一步：运行态实测确认毛刺与满屏高墙消失且中高频次级音色仍在
- 2026-12-27 16:22 · DSH · fix-midhi-timbre · 做了什么：平衡中高频次级音色并保持轮廓薄锐——默认档改为 headroom 2.10 / surgeAmp 0.68 / release 0.90 / contrast 1.14 / steep 0.14 / peakExpand 1.32 / valleyKeep 0.80 / tilt 0.08 / leftPump 0.45 / agcFrom 0.22 / agcSlow 0.025 / rightFrom 0.52 / timbreFloor 0.22 / timbrePow 1.35，滑块默认同步（head 210 / surge 68 / release 90 / steepq 114 / expanda 132 / valley 80 / tilt 8 / leftpump 45 / right 85 / timbre 95）；compute 第 7 步改为 u≥0.18 起对 shaped>0.02 的 bin 做 pow(shaped,0.72) 提升并按 emphasis×tonal 抬次级峰，谷底不抬；SM_STORE_VERSION 4→5 并更新注释；DeepSeek 冷审已跑、意见逐条核查；构建便携版且三处 index.html SHA256 一致；改了：app-rhine/src/selfmusic-spectrum.ts, app-rhine/src/player.ts, PROGRESS.md；下一步：运行态实测《Disruptor Array》等电音曲目确认中高频次级音色是否可见
- 2026-12-27 16:00 · DSH · clean-dup-toggle · 做了什么：清理右侧面板重复的「可视化 / 歌词」切换按钮，删除频谱头部（.song-viz-head）里多余的 detailViewToggleMarkup()，只保留顶部工具栏 detailViewBarMarkup() 的 #p-view-toggle 唯一入口；同时删掉不再需要的 .song-viz.lyric-mode .song-viz-head .view-toggle 隐藏规则及注释；重新构建便携版并校验三处 index.html 一致；改了：app-rhine/src/player.ts, app-rhine/src/style.css, PROGRESS.md；下一步：运行态确认右侧只保留顶部一个切换开关
- 2026-12-27 15:49 · DSH · tune-viz-thin · 做了什么：默认档调薄频谱轮廓（headroom 2.65 / release 0.92 / steepq 118 / tilt 0.32 / leftPump 0.52 / agcFrom 0.52 / agcSlow 0.012 / timbrePow 1.45），宏观张力降为 0.05 并改为右侧只抬有音色/乐音支撑的次级峰；SM_STORE_VERSION 升到 4；改了：app-rhine/src/selfmusic-spectrum.ts, app-rhine/src/player.ts, PROGRESS.md；下一步：Electron 运行态确认后决定是否 push
- 2026-12-27 15:33 · DSH · 9a27f70a-92fc-48dd-b08c-fa8549ce1c1d · 做了什么：解耦播放条缩略频谱与详情页生命周期、调整 SelfMusic 频谱音色平衡与动态张力、清理 B 站导入等内部实现文案；改了：app-rhine/src/player.ts, app-rhine/src/selfmusic-spectrum.ts, app-rhine/src/selfmusic-viz.ts；下一步：Electron 运行态实测与确认后提交
- 2026-12-22 12:41 · 初始化 · 建立项目进度账本
