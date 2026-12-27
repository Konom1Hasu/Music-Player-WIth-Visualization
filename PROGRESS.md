# 项目进度（音乐播放器）

## 当前
- 状态：idle
- 前台：DSH
- 会话：9a27f70a-92fc-48dd-b08c-fa8549ce1c1d
- 记忆会话：
- 任务：
- 开始时间：

## 记录
- 2026-12-27 16:00 · DSH · clean-dup-toggle · 做了什么：清理右侧面板重复的「可视化 / 歌词」切换按钮，删除频谱头部（.song-viz-head）里多余的 detailViewToggleMarkup()，只保留顶部工具栏 detailViewBarMarkup() 的 #p-view-toggle 唯一入口；同时删掉不再需要的 .song-viz.lyric-mode .song-viz-head .view-toggle 隐藏规则及注释；重新构建便携版并校验三处 index.html 一致；改了：app-rhine/src/player.ts, app-rhine/src/style.css, PROGRESS.md；下一步：运行态确认右侧只保留顶部一个切换开关
- 2026-12-27 15:49 · DSH · tune-viz-thin · 做了什么：默认档调薄频谱轮廓（headroom 2.65 / release 0.92 / steepq 118 / tilt 0.32 / leftPump 0.52 / agcFrom 0.52 / agcSlow 0.012 / timbrePow 1.45），宏观张力降为 0.05 并改为右侧只抬有音色/乐音支撑的次级峰；SM_STORE_VERSION 升到 4；改了：app-rhine/src/selfmusic-spectrum.ts, app-rhine/src/player.ts, PROGRESS.md；下一步：Electron 运行态确认后决定是否 push
- 2026-12-27 15:33 · DSH · 9a27f70a-92fc-48dd-b08c-fa8549ce1c1d · 做了什么：解耦播放条缩略频谱与详情页生命周期、调整 SelfMusic 频谱音色平衡与动态张力、清理 B 站导入等内部实现文案；改了：app-rhine/src/player.ts, app-rhine/src/selfmusic-spectrum.ts, app-rhine/src/selfmusic-viz.ts；下一步：Electron 运行态实测与确认后提交
- 2026-12-22 12:41 · 初始化 · 建立项目进度账本
