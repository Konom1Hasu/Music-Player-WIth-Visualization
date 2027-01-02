import { InspectionOverlay } from "./inspection-overlay";
import { DocumentDecryption } from "./document-decryption";
import "./document-decryption.css";
import "./decryption.css";
import { escapeHtml } from "./html";
import { normalizeQuality, matchingPreset, presetLabels, qualityPresets, type QualityPreset, type RenderQuality } from "./render-quality";
import { qualityMarkup, syncQualityUI } from "./quality-settings";
import "@kitlangton/rolling-number/styles.css";
import "./style.css";
import "./quality-settings.css";
import { createRollingNumber, createRollingText } from "@kitlangton/rolling-number";
import { ArchiveScene } from "./scene";
import { ModelViewer } from "./model-viewer";
import { ContentTransition, SurfaceTransition } from "./ui-transitions";
import { BootSequence } from "./boot";
import { wrap, type ArchiveNavigation } from "./archive-loop";
import {
  records,
  categories,
  archiveColumns,
  columnFiles,
  fileLocation,
  onRecordsChange,
} from "./data";
import {
  initPlayer,
  onLibraryChange,
  getSongs,
  togglePlay,
  playAt,
  focusTrack,
  hasSongs,
  songAt,
  currentIndex,
  songDetailMarkup,
  mountSongDetail,
  setDetailView,
  songEditMarkup,
  mountSongEdit,
  applySongEdit,
  playbackSettingsMarkup,
  setPlaybackPref,
  setSortMode,
  coverToolsMarkup,
  rereadAllCovers,
  localAudioMarkup,
  fillLocalAudioInfo,
  solidifyAllMissing,
  audioQualityMarkup,
  fillAudioQualityInfo,
  crossfadeMarkup,
  setCrossfadeEnabled,
  setCrossfadeSeconds,
  setCoverAccent,
  setBeatmapPref,
  mediaKeyStatusMarkup,
  startMediaKeyWatch,
  type PlaybackPrefs,
  toggleFavAt,
  importFiles,
  disposeDetailViz,
  setVizMinimized,
  toggleLyricTrans,
  fetchCurrentOnlineLyrics,
} from "./player";
import { TerminalAudio } from "./audio";
import { audioSettingsMarkup } from "./audio-settings";
import { selfmusicVizMarkup, handleSelfmusicVizInput, handleSelfmusicDecor, resetSelfmusicViz, installVizPreviewMode, disposeVizPreviewMode } from "./selfmusic-viz";
import "./selfmusic-viz.css";

const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
import { logo, brandHeading } from "./brand";
import { getOperator, setOperator } from "./operator";

$("#stage").innerHTML = `
  <div id="three-scene" class="three-scene"></div>
  <div class="scene-atmosphere archive-atmosphere"></div>
  <div class="scene-atmosphere archive-atmosphere-night" aria-hidden="true"></div>
  <div id="boot-background" class="boot-background"><svg viewBox="0 0 1920 1080" preserveAspectRatio="none"><g fill="none" stroke="#fff" stroke-width="3"><path d="M-210 705C-45 705 182 704 247 567C337 377 99 306 4 435S27 680 169 631C309 584 227 314 279 111S568-113 568-113"/><path d="M1560-80C1374 114 1671 168 1601 323S1371 367 1431 480S1692 666 1559 787S1329 886 1498 1130"/><circle cx="1450" cy="648" r="346"/><circle cx="1450" cy="648" r="348"/></g></svg></div>
  <header class="brand">${brandHeading}</header>
  <nav class="system-nav" aria-label="系统导航">
    <button data-action="search"><span class="nav-glyph">⌕</span> TRACK INDEX <span class="key">/</span></button>
    <button data-action="saved" aria-label="查看收藏曲目" title="收藏曲目">＋ SAVED <span id="saved-count">00</span></button>
    <button data-action="settings" aria-label="系统设置" title="系统设置"><span class="settings-glyph">◷</span></button>
  </nav>
  <button id="skip" class="skip" data-action="skip">ENTER SYSTEM <span>↗</span></button>
  <section id="boot" class="boot" aria-label="系统启动">
    <div class="access-text">ACCESS</div>
    <div class="boot-logo">${logo}</div>
    <div class="auth-status"><span>▪</span> <span id="auth-message"></span><i></i></div>
    <div class="scan"><svg viewBox="0 0 1920 1080" aria-hidden="true"><g fill="none" stroke="#080a08" stroke-width="2" stroke-linecap="round"><path/><path stroke="#fff"/><path/><path/><path/><path/><circle class="orbit-dot" r="8" fill="#ed821b" stroke="none"/><circle class="orbit-dot" r="8" fill="#ed821b" stroke="none"/><circle class="scan-core" cx="960" cy="540" r="5" fill="#080a08" stroke="none"/></g></svg><span>PERMISSION AUTHORIZED</span></div>
    <div class="welcome"><div class="welcome-panel"></div><div class="welcome-heading">WELCOME TO</div><div class="welcome-company"><strong>RHINE LAB.LLC.</strong><strong class="welcome-highlight" aria-hidden="true">RHINE LAB.LLC.</strong></div><div class="welcome-database">INTERNAL DATABASE</div><div class="welcome-logo">${logo}</div></div>
  </section>
  <div id="cinema-caption" class="cinema-caption"></div>
  <svg id="inspection-marks" viewBox="0 0 1920 1080" aria-hidden="true"><path id="inspection-lines"/><g id="inspection-corners"></g><circle id="inspection-point" r="1.8"/></svg>
  <section id="archive-ui" class="archive-ui" aria-label="曲目选择">
    <div class="archive-callout"><div class="eyebrow">NOW SELECTED <span>／</span> <span id="archive-category">音乐档案</span></div><button class="file-title" data-action="open">TRACK NUMBER: <span id="selected-id">X-<span id="selected-code">001</span></span><span class="file-open">↗</span></button><div class="callout-rule"><i></i></div><div class="file-summary"><span id="selected-title">尚无曲目</span><span id="selected-clearance">等待导入</span></div><button class="read-file" data-action="open">PLAY TRACK <span>→</span></button></div>
    <div id="hover-label" class="hover-label" hidden>X-<span id="hover-code">001</span> / <span id="hover-title"></span></div>
    <div class="archive-counter"><span class="tiny-label">TRACK / SELECT</span><div><span id="selected-number">01</span><i>/</i><span class="count-total">12</span></div></div>
    <div class="archive-navigation"><button data-action="prev" aria-label="上一个曲目">↑</button><div id="file-ticks" class="file-ticks"></div><button data-action="next" aria-label="下一个曲目">↓</button></div>
    <div class="column-navigation"><button data-action="column-prev" aria-label="上一组">←</button><div><span id="column-number">GROUP <span id="column-index">03</span> / 05</span><strong id="column-name">音乐档案</strong></div><button data-action="column-next" aria-label="下一组">→</button></div>
  </section>
  <section id="detail-ui" class="detail-ui" aria-label="档案内容" hidden>
    <button class="back-button" data-action="back">← <span>TRACK OVERVIEW</span><small>ESC</small></button>
    <div class="object-caption"><span id="object-id">NO.001</span><div>INTERNAL DATABASE</div><small>DRAG TO INSPECT <span>↔</span></small><button class="viewer-open" data-action="model-viewer">360° 查看文档模型 <span>↗</span></button></div>
    <article id="detail-content" class="detail-content"></article>
  </section>
  <div class="powered">POWERED BY <b>RHINE LAB</b><i></i></div>
  <footer class="system-footer"><span><i class="status-light"></i> SESSION AUTHORIZED</span><span><span class="operator-name">${getOperator()}</span> <i>／</i> <span id="clock">00:00:00</span></span><button data-action="replay" title="重播启动流程">REINITIALIZE ↗</button></footer>
  <div id="modal-root"></div><div id="toast" class="toast" role="status"></div>
  <div id="loading" class="loading"><div class="loading-mark">${logo}</div><span>CONNECTING TO INTERNAL DATABASE</span><i></i></div>
`;

$("#boot-background").insertAdjacentHTML(
  "beforeend",
  '<div class="boot-white"></div>',
);
const bootSequence = new BootSequence($("#stage"));

type Mode = "boot" | "archive" | "detail";
let mode: Mode = "boot",
  selected = 0,
  bootOrigin = 0,
  bootApp0 = 0,
  lastStep = "",
  ready = false;
let modal: "search" | "saved" | "settings" | null = null,
  searchQuery = "",
  filter = categories[0];
const reviewParams = import.meta.env.DEV
  ? new URLSearchParams(location.search)
  : new URLSearchParams();
let frozenTime =
  import.meta.env.DEV && reviewParams.get("freeze") === "1"
    ? Number(reviewParams.get("time") ?? 0)
    : null;
if (import.meta.env.DEV && reviewParams.get("review") === "1") {
  $("#stage").dataset.review = "true";
  window.addEventListener("message", (event) => {
    if (
      event.origin !== location.origin ||
      event.source !== window.parent ||
      event.data?.type !== "rhine-review-frame"
    )
      return;
    const t = Number(event.data.time);
    if (!Number.isFinite(t) || t < 0 || t >= 35) return;
    frozenTime = t;
    if (ready && mode !== "boot") setMode("boot");
  });
}
let toastTimer: ReturnType<typeof setTimeout>;
let previousFocus: HTMLElement | null = null;
const detailTransition = new SurfaceTransition($("#detail-ui"), undefined, 180, 180);
const tabTransition = new ContentTransition();
let modalTransition: SurfaceTransition | undefined;
let modalClosing = false;
/* 收尾兜底的计时器与"关完之后要做什么"：关弹窗必须一定会收尾，
   所以把待执行的回调存下来，由 finishModalClose 统一执行（见那里的注释）。 */
let modalCloseTimer: number | undefined;
let pendingModalClose: (() => void) | undefined;
let modalSiblings: { node: HTMLElement; inert: boolean }[] = [];
let pendingDetailFocus = false;
let bookmarkFeedback: Animation | undefined;
function readLocal<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
/* 收藏以播放器曲目的 fav 字段为准（saved-count 也按它统计）。 */
const storedPrefs = readLocal<Partial<{ sound: boolean; music: boolean; soundVolume: number; musicVolume: number; reduced: boolean; quality: boolean; rendering: RenderQuality }>>("rhine-settings", {});
const prefs = {
  sound: true,
  music: storedPrefs.sound ?? true,
  soundVolume: .55,
  musicVolume: .5,
  reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
  quality: true,
  ...storedPrefs,
  rendering: normalizeQuality(storedPrefs.rendering, storedPrefs.quality !== false),
};
const rollingMotion = {
  duration: 460,
  motionBlur: true,
  animated: !prefs.reduced,
};
const numberOptions = {
  ...rollingMotion,
  locales: "en-US",
  format: { minimumIntegerDigits: 2, useGrouping: false },
};
const fileCounter = createRollingNumber($("#selected-number"), {
  ...numberOptions,
  value: 1,
});
const columnCounter = createRollingNumber($("#column-index"), {
  ...numberOptions,
  value: 3,
});
const codeOptions = {
  ...numberOptions,
  format: { minimumIntegerDigits: 3, useGrouping: false },
  value: 1,
};
const textOptions = {
  ...rollingMotion,
  transition: "direct" as const,
  stagger: "none" as const,
};
const selectionTitle = createRollingText($("#selected-title"), {
  ...textOptions,
  text: $("#selected-title").textContent ?? "",
});
const columnTitle = createRollingText($("#column-name"), {
  ...textOptions,
  text: $("#column-name").textContent ?? "",
});
const hoverTitle = createRollingText($("#hover-title"), { ...textOptions, text: "" });
const categoryTitle = createRollingText($("#archive-category"), {
  ...textOptions,
  text: $("#archive-category").textContent ?? "",
});
const clearanceTitle = createRollingText($("#selected-clearance"), {
  ...textOptions,
  text: $("#selected-clearance").textContent ?? "",
});
const rollingTitles = [selectionTitle, columnTitle, hoverTitle, categoryTitle, clearanceTitle];
const selectedCode = createRollingNumber($("#selected-code"), codeOptions);
const hoverCode = createRollingNumber($("#hover-code"), codeOptions);
const audio = new TerminalAudio();
audio.configure(prefs);
let audioPreview = false, audioPreviewRequest = 0;
let scene: ArchiveScene | null = null;
/* scene 是模块末尾才 new 出来的，而 updateSelection() 在模块加载期就会被调用一次；
   用它挡一下，避免在三维场景就绪前访问 scene。 */
let sceneReady = false;
let viewer: ModelViewer | undefined;
const accessLog: { id: string; time: string }[] = [];
let columnMemory: (number | undefined)[] = archiveColumns.map((_, lane) => columnFiles(lane)[0]);
function recordAccess() {
  accessLog.unshift({
    id: records[selected].id,
    time: new Date().toLocaleTimeString("en-GB"),
  });
}
function saveAudioPrefs() {
  try {
    localStorage.setItem("rhine-settings", JSON.stringify(prefs));
  } catch {}
  audio.configure(prefs);
}
function savePrefs() {
  saveAudioPrefs();
  if (prefs.reduced) {
    rollingTitles.forEach(title => title.finish());
    detailTransition.finish();
    modalTransition?.finish();
    tabTransition.cancel();
    bookmarkFeedback?.cancel();
  }
  scene?.setReduced(prefs.reduced);
  scene?.setQuality(prefs.rendering);
  viewer?.setQuality(prefs.rendering);
  syncQualityUI(prefs.rendering);
  updateQualitySummary();
  fileCounter.update({ animated: !prefs.reduced && mode === "archive" });
  rollingTitles.forEach(title => title.update({ animated: !prefs.reduced && mode === "archive" }));
  columnCounter.update({ animated: !prefs.reduced && mode === "archive" });
  selectedCode.update({ animated: !prefs.reduced && mode === "archive" });
  hoverCode.update({ animated: !prefs.reduced && mode === "archive" });
  $("#stage").classList.toggle("reduce-motion", prefs.reduced);
}
/* 等比适应窗口，但允许一点横向"过扫描"，把上下那两条空带收窄。
   contain（Math.min）在比 16:9 更高的窗口上会在上下各留一条空带（默认 1380×920 就是各 72px），
   用户看到的就是"顶部和底端太空、界面没有上下拉开"。改成：
     · 纵向按高度装得下 —— 上下永不裁切，空带归零；
     · 横向最多裁掉 SAFE_CROP=40 基准像素/侧（≈4% 宽）：播放条左边距是 59，
       左右两侧的文字与面板也都在 40 以外，所以不会裁到有用内容；
     · 再留一个 1.2 倍上限，窄窗口里不至于放大过头。
   实测（默认窗口 1380×920）：旧 scale 0.7188 → 上下各空 72px；
   新 scale 0.75 → 空带各 55px，横向各裁 30 屏幕像素（= 40 基准像素）。 */
const SAFE_CROP = 40;
const MAX_OVERSCAN = 1.2;
function fit() {
  const contain = Math.min(innerWidth / 1920, innerHeight / 1080);
  let scale = Math.min(innerHeight / 1080, innerWidth / (1920 - SAFE_CROP * 2), contain * MAX_OVERSCAN);
  /* ★ 2027-01-02：非 16:9 窗口会在 #stage 上下（偏高）或左右（超宽）留一条空带，
     style.css 里的「空带羽化」已经把硬切线抹平；但 #stage 经过 scale 变换后，
     朝向空带的那条边如果落在半个设备像素上，浏览器给图层边缘做抗锯齿时会在接缝
     处留下 1 物理像素的亮线（实测 1600×1000、DPR 1.5 时上下各一条）。这里把整段
     尺寸和位置吸附到设备像素整数边界：先把该方向的显示尺寸取整到设备像素（高度
     方向误差 < 0.5 物理像素，宽度方向 ≤ 0.9 物理像素），再用 dx/dy 把起点也对到
     整数像素；起点和长度都是整数，所以空带两侧的两条边都会落在整数像素上。
     1920×1080 内部逻辑坐标不变，整体缩放与居中最多挪动不到 1 个设备像素。 */
  const dpr = window.devicePixelRatio || 1;
  let dx = 0;
  let dy = 0;
  if (innerWidth * 1080 < innerHeight * 1920) {
    // 偏高窗口：上下有空带 → 纵向对齐
    const hPx = Math.max(1, Math.round(1080 * scale * dpr));
    scale = hPx / (1080 * dpr);
    const top = (innerHeight - 1080 * scale) / 2;
    dy = (Math.round(top * dpr) - top * dpr) / dpr;
  } else if (innerWidth * 1080 > innerHeight * 1920) {
    // 超宽窗口：左右有空带 → 横向对齐
    const wPx = Math.max(1, Math.round(1920 * scale * dpr));
    scale = wPx / (1920 * dpr);
    const left = (innerWidth - 1920 * scale) / 2;
    dx = (Math.round(left * dpr) - left * dpr) / dpr;
  }
  /* 实际裁掉多少（换算成 1920 基准像素），交给 CSS：
     贴右边缘的面板（.archive-callout 从 970 一直到 1920）会按这个值补一条右内边距，
     免得它右侧的文字被裁掉。16:9 的窗口上这个值是 0，参考版式一点不动。 */
  const crop = Math.max(0, Math.round((1920 * scale - innerWidth) / 2 / scale));
  $("#stage").style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(${scale})`;
  $("#stage").style.setProperty("--edge-crop", crop + "px");
  $("#viewport").style.setProperty("--scale", String(scale));
  scene?.resize();
  viewer?.resize();
  updateQualitySummary();
}
let fitRaf = 0;
window.addEventListener("resize", () => {
  if (fitRaf) return;
  fitRaf = requestAnimationFrame(() => {
    fitRaf = 0;
    fit();
  });
});
fit();
let fileTicks: HTMLButtonElement[] = [];
function rebuildTicks() {
  $("#file-ticks").innerHTML = columnFiles(fileLocation(selected).lane)
    .map(
      (index) => `<button data-select="${index}"></button>`,
    )
    .join("");
  fileTicks = [...$("#file-ticks").querySelectorAll<HTMLButtonElement>("button")];
}
/* 音乐库变化（导入/删除）后：重排档案阵列数据、刷新刻度与选中态、重绘详情。 */
function refreshArchive() {
  if (!records.length) selected = 0;
  else selected = Math.min(selected, records.length - 1);
  columnMemory = archiveColumns.map((_, lane) => columnFiles(lane)[0]);
  rebuildTicks();
  updateSelection();
  /* 库变动（导入 / 删除 / 改标签）：内容换掉即可，不要再涂黑一次 */
  if (mode === "detail") renderDetail(true);
}
onLibraryChange(refreshArchive);
rebuildTicks();

/* 把终端的选中态挪到第 index 份档案：刻度、文字与**三维阵列**一起走。
   换歌（rhine-track）与"起播即打开档案"（rhine-open-track）都走这里，
   免得两处各写一份、还漏掉阵列那一步。 */
function focusArchive(index: number) {
  selected = index;
  columnMemory[fileLocation(selected).lane] = selected;
  rebuildTicks();
  /* ★ 三维阵列必须一起走 —— 这一步以前漏了：换歌只刷了刻度与文字，
     左边那张卡片原地不动，于是"换歌"没有换来档案的升降与波浪动画
     （用户反馈的"没有做到换歌的同时切换档案的动画"）。
     scene.select() 负责抬起新卡片 / 归位旧卡片 / 发出波浪与脉冲；
     不传方向时它取"最近的那一份"，正是"从当前这张换成那一张"的最短一条路。 */
  scene?.select(selected);
  updateSelection();
}

/* 正在播放的曲目变化：三维档案阵列与右侧详情一起跟过去，保持一致 */
window.addEventListener("rhine-track", (event) => {
  const index = Number((event as CustomEvent).detail);
  /* ★ 必须同时确认 records 里有这一条：启动时"恢复上次播放的曲目"会在曲库刚读完、
     而档案记录还没重建的那一瞬间派发这个事件，此时 records 还是空的 ——
     直接往下走会去读 records[i].title 而抛 TypeError，整个启动流程就断在这里。 */
  if (!Number.isFinite(index) || !getSongs().length || !records[index]) return;
  if (index === selected) return;
  focusArchive(index);
  /* 换歌：右侧换成新的一首，但**不再涂黑**（否则每换一首都要等解密动画走完才能看清） */
  if (mode === "detail") renderDetail(true);
});
/* 歌词由 player.ts 自己维护：详情区只有一行"当前歌词"字幕，不需要终端重绘 */

/* 起播时把"这首歌的档案"打开（播放器里的 openOnPlay，默认开）。
   ★ 用户要求：点开某首歌就要打开它的档案，无论入口是列表里点一行、
     还是按档案上的播放 —— 播放器两个入口都派发同一件事，这里统一处理。 */
window.addEventListener("rhine-open-track", (event) => {
  const index = Number((event as CustomEvent).detail);
  /* 和 rhine-track 同样的保护：曲库刚读完、档案记录还没重建的那一瞬间不能读 records[i]。
     开屏 / 弹窗 / 编辑态 / 360° 查看器各自占着画面，也不去抢。 */
  if (!Number.isFinite(index) || !getSongs().length || !records[index]) return;
  if (!ready || mode === "boot" || modal || modalClosing || editing || viewer?.isOpen) return;
  const changed = index !== selected;
  if (changed) focusArchive(index);
  if (mode === "detail") {
    /* 已经在详情里就只把内容换成这一首（换歌时才有必要重绘；而且换歌不再涂黑） */
    if (changed) renderDetail(true);
    return;
  }
  setMode("detail");
  audio.play("open");
});
/* 点播放条（按钮之外的区域）= 回到档案阵列。
   用户要求"添加点击播放栏重新回到档案功能"：在详情里想回去，原来只能按 ESC 或点左上角
   返回键，现在点播放条本身就行。弹窗开着时先把弹窗收掉（和上一次点击的意图一致）。 */
window.addEventListener("rhine-back-archive", () => {
  if (!ready || mode === "boot") return;
  if (modal) {
    closeModal();
    return;
  }
  if (mode === "detail") {
    setMode("archive");
    audio.play("back");
  }
});
/* 点播放条上的**曲名那一块** = 打开当前这首歌的档案（用户要求"点击歌曲名打开对应的歌曲档案"）。
   只切画面与选中态，**不碰播放状态** —— 歌本来就在放，点名字只是想看它的档案。 */
window.addEventListener("rhine-open-current", () => {
  if (!ready || mode === "boot" || viewer?.isOpen || editing) return;
  const index = currentIndex();
  if (index < 0 || !records[index]) return;
  const enter = () => {
    if (index !== selected) focusArchive(index);
    if (mode !== "detail") setMode("detail");
    audio.play("open");
  };
  if (modal) closeModal(enter);
  else enter();
});

function setMode(next: Mode) {
  const previousMode = mode;
  rollingTitles.forEach(title => title.update({ animated: !prefs.reduced && next === "archive" }));
  if (next !== "archive") {
    rollingTitles.forEach(title => title.finish());
    hoverCode.finish();
    $("#hover-label").hidden = true;
  }
  if (next === "detail" && mode !== "detail") recordAccess();
  mode = next;
  audio.setScene(next);
  if (next !== "boot" && audioPreview) {
    audioPreview = false;
    audioPreviewRequest++;
    audio.configure(prefs);
  }
  $("#stage").dataset.mode = next;
  $("#boot").inert = next !== "boot";
  $("#boot").setAttribute("aria-hidden", String(next !== "boot"));
  $("#archive-ui").inert = next !== "archive" || Boolean(modal);
  $("#archive-ui").setAttribute("aria-hidden", String(next !== "archive"));
  $(".system-nav").inert = next === "boot" || Boolean(modal);
  $(".system-footer").inert = next === "boot" || Boolean(modal);
  if (next === "detail") {
    if (previousMode !== "detail") detailTransition.show(prefs.reduced);
  } else if (previousMode === "detail" || (next === "boot" && !$("#detail-ui").hidden)) {
    pendingDetailFocus = false;
    tabTransition.cancel();
    detailTransition.hide(prefs.reduced || next === "boot");
    /* ★ 详情页一收起就把频谱循环停掉。原来那条 rAF 只在详情页里可见时有用，
       可它并不知道自己已经不在页上了 —— 详情页关掉之后还在按帧算 FFT 画柱子，
       等于回到档案页 / 开屏时白烧一块 CPU。reduced 模式下这个开销最明显。 */
    disposeDetailViz();
    if (!modal && next === "archive") $(".read-file").focus({ preventScroll: true });
  }
  $("#detail-ui").inert = next !== "detail" || Boolean(modal);
  scene?.setMode(next === "boot" ? "hidden" : next);
  if (next !== "boot") {
    bootSequence.reset();
    $(".file-title").firstChild!.textContent = "TRACK NUMBER: ";
    $("#stage").dataset.boot = "done";
    $("#cinema-caption").textContent = "";
  }
  if (next === "detail" && previousMode !== "detail") {
    renderDetail();
    pendingDetailFocus = true;
  }
}
function select(index: number, navigation?: ArchiveNavigation) {
  selected = (index + records.length) % records.length;
  columnMemory[fileLocation(selected).lane] = selected;
  if (mode === "detail") setMode("archive");
  scene?.select(selected, navigation);
  updateSelection(navigation);
  const columnMove = navigation && "axis" in navigation && navigation.axis === "lane";
  audio.play(columnMove ? "column" : "tick", columnMove ? navigation.direction * .45 : 0);
}
function stepFile(direction: number) {
  const files = columnFiles(fileLocation(selected).lane);
  if (files.length < 2) return;
  select(
    files[(files.indexOf(selected) + direction + files.length) % files.length],
    { axis: "row", direction },
  );
}
function stepColumn(direction: number) {
  const lane = fileLocation(selected).lane;
  const next = wrap(lane + direction, archiveColumns.length);
  select(columnMemory[next] ?? 0, { axis: "lane", direction });
}
function updateSelection(navigation?: ArchiveNavigation) {
  const r = records[selected];
  const { lane } = fileLocation(selected);
  const files = columnFiles(lane);
  syncCover();
  selectionTitle.update({ text: r.title, animated: !prefs.reduced && mode === "archive" });
  clearanceTitle.update({ text: r.clearance, animated: !prefs.reduced && mode === "archive" });
  categoryTitle.update({ text: r.category, animated: !prefs.reduced && mode === "archive" });
  const direction =
    navigation && "axis" in navigation
      ? navigation.direction > 0
        ? "up"
        : "down"
      : "auto";
  selectedCode.update({
    value: Number(r.id.slice(2)),
    animated: !prefs.reduced && mode === "archive",
    direction,
  });
  fileCounter.update({
    value: files.indexOf(selected) + 1,
    animated: !prefs.reduced && mode === "archive",
    direction:
      navigation && "axis" in navigation && navigation.axis === "row"
        ? direction
        : "auto",
  });
  $(".count-total").textContent = String(files.length).padStart(2, "0");
  columnCounter.update({
    value: lane + 1,
    animated: !prefs.reduced && mode === "archive",
    direction:
      navigation && "axis" in navigation && navigation.axis === "lane"
        ? direction
        : "auto",
  });
  columnTitle.update({ text: archiveColumns[lane], animated: !prefs.reduced && mode === "archive" });
  $<HTMLButtonElement>('[data-action="column-prev"]').disabled = false;
  $<HTMLButtonElement>('[data-action="column-next"]').disabled = false;
  fileTicks.forEach((button, slot) => {
    const index = files[slot], record = records[index];
    button.dataset.select = String(index);
    button.setAttribute("aria-label", `选择档案 ${record.id} ${record.title}`);
    button.title = `${record.id} · ${record.title}`;
    button.classList.toggle("selected", index === selected);
    button.setAttribute("aria-pressed", String(index === selected));
  });
  // 收藏计数 = 播放器里的收藏曲目数（不再是档案收藏集合）
  $("#saved-count").textContent = String(getSongs().filter((s) => s.fav).length).padStart(2, "0");
}
function replayBoot(forcePreview = false) {
  if (!ready) return;
  closeModal(() => replayBootAfterModal(forcePreview));
}
function replayBootAfterModal(forcePreview: boolean) {
  bootOrigin = performance.now() / 1000;
  bootApp0 = BOOT_START_APP;
  bootSpeed = BOOT_SPEED;
  frozenTime = null;
  lastStep = "";
  setMode(prefs.reduced && !forcePreview ? "archive" : "boot");
  audio.restartBoot();
  /* 重播开屏同样停在**当前这一首**的档案上：开屏结束时镜头推进的是这一档，
     拉回第 0 档的话又会和播放条上的曲目对不上（与启动时同一处坑）。 */
  select(currentIndex() >= 0 ? currentIndex() : 0);
  if (!forcePreview) audio.play("ui-tick");
}
function openFile() {
  if (!ready) return;
  /* 回车 / 点击 = 打开档案（进详情）：现在**同时起播**这一首，见下面的说明 */
  closeModal(() => {
    /* ★ 打开档案 = 打开并播放（用户最新要求："按 Enter 打开档案但没有播放"）。
       走 playAt：它装载音源、记住位置，并把三维阵列与详情一起跟过去；
       曲库为空时才退回"只切曲目"。开屏结束是终端直接 setMode，不走这里，启动不会自己出声。 */
    if (hasSongs()) playAt(selected);
    else focusTrack(selected);
    setMode("detail");
    audio.play("open");
  });
}
/* 重绘右侧面板。
   ★ instantRedaction：**换歌 / 库变动 / 编辑态刷新**时要把"涂黑条"直接判为已擦除。
     那些黑条（document-redaction-window/ink）是跟着三维玻璃的"变清晰"播的：
     每次换歌，新卡片从阵列升起 → 玻璃重新磨砂 → 解密进度归零，
     于是黑条又盖回曲目信息上，要等整套解密动画走完才散 ——
     用户反馈的"切换歌曲后，覆盖歌曲信息的黑块迟迟没有被擦去"。
     只在**从阵列第一次进入详情**时才播这套解密；换歌时三维那边照旧演，
     但文字不再被盖（overlay 直接置为完成）。 */
function renderDetail(instantRedaction = false) {
  tabTransition.cancel();
  $("#object-id").textContent = "NO." + String(selected + 1).padStart(3, "0");
  // 右侧这一栏就是曲目面板：封面 / 曲目信息 / 大尺寸实时频谱 / 当前歌词字幕。
  // 页签（曲目·歌词·播放记录）已按用户要求删掉，那一块竖向空间全部让给可视化。
  // 空库时用同一套版式的占位态，界面上不出现"科室 / 编目范围 / 相关人物"这类档案词条。
  const content = $("#detail-content");
  content.classList.add("song-mode");
  if (editing) {
    /* 编辑态：不重放解密动画（否则每敲一次都盖一层），只换内容挂事件 */
    content.classList.add("edit-mode");
    content.innerHTML = songEditMarkup(selected);
    content.setAttribute("tabindex", "-1");
    mountSongEdit(content);
    return;
  }
  content.classList.remove("edit-mode");
  content.innerHTML = songDetailMarkup(selected);
  content.setAttribute("tabindex", "-1");
  documentDecryption.reset(
    content,
    instantRedaction || prefs.reduced || scene?.decryptionFrame.phase === "clear",
  );
  mountSongDetail(content);
}
/* ---------- 歌曲信息编辑：进入 / 保存 / 放弃 ----------
   编辑态只是一个开关，真正的表单由 player.ts 出（它才拿得到曲库里的那一条）。
   保存后要顺手把"档案阵列 + 三维封面板 + 播放条"一起刷新，否则改了标题只有详情区变。 */
let editing = false;
function startEditing() {
  if (editing || !hasSongs()) return;
  editing = true;
  /* 进编辑态也不涂黑：用户是来改字的，不是来看解密动画的 */
  renderDetail(true);
  audio.play("page-open");
  requestAnimationFrame(() => {
    document.querySelector<HTMLInputElement>("#p-edit-title")?.focus({ preventScroll: true });
  });
}
function stopEditing(save: boolean) {
  if (!editing) return;
  editing = false;
  if (save) {
    const r = applySongEdit();
    notify(r.message);
    audio.play(r.ok ? "confirm" : "back");
  } else {
    audio.play("back");
  }
  refreshArchive();
  syncCover();
  renderDetail(true);
}
/** 封面变了：三维模型正面那块标签板与详情区都换掉 */
window.addEventListener("rhine-cover", () => {
  refreshArchive();
  syncCover();
  /* 封面变了（换歌/读封面）也走"不涂黑"这条路 */
  if (mode === "detail" && !editing) renderDetail(true);
});
/* 深浅主题切换（player.ts 的 toggleNight / 启动同步派发 rhine-theme）：
   三维档案场景跟着换灯、换背景、换星空与材质（夜间「月影」深海蓝 / 日间暖米白）。 */
window.addEventListener("rhine-theme", (event) => {
  const dark = Boolean((event as CustomEvent<{ dark?: boolean }>).detail?.dark);
  scene?.setTheme(dark);
});
/** 把当前选中曲目的封面与信息交给三维场景，印到左边那块文档模型的正面标签板上。 */
function syncCover() {
  if (!sceneReady || !scene) return;
  const song = getSongs()[selected];
  scene.setCover(song?.cover ?? null, {
    no: String(selected + 1).padStart(3, "0"),
    title: song?.title ?? "尚无曲目",
    artist: song?.artist ?? "音乐库为空",
    album: song?.album ?? "把音乐文件拖进窗口，或按播放条上的 ＋ 导入",
  });
}
function notify(message: string) {
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  $("#toast").classList.add("visible");
  toastTimer = setTimeout(() => $("#toast").classList.remove("visible"), 2600);
}

function openModal(kind: NonNullable<typeof modal>) {
  if (!ready) return;
  if (!modal) {
    previousFocus = document.activeElement as HTMLElement;
    modalSiblings = [...$("#stage").children]
      .filter((node): node is HTMLElement => node instanceof HTMLElement && node.id !== "modal-root")
      .map((node) => ({ node, inert: node.inert }));
    modalSiblings.forEach(({ node }) => (node.inert = true));
  }
  modalClosing = false;
  modal = kind;
  searchQuery = "";
  filter = categories[0];
  audio.play("page-open");
  renderModal();
  /* 设置面板里那行"本地副本占用"要异步问主进程要一次（模板里只能先放占位）；
     "耳机 / 媒体键"那行还要顺带起一个轮询，实时显示最近按下的键 */
  if (kind === "settings") {
    void fillLocalAudioInfo();
    fillAudioQualityInfo();
    void startMediaKeyWatch();
  }
}
function closeModal(afterClose?: () => void) {
  if (afterClose) {
    const previous = pendingModalClose;
    pendingModalClose = previous ? () => (previous(), afterClose()) : afterClose;
  }
  if (!modal) {
    const run = pendingModalClose;
    pendingModalClose = undefined;
    run?.();
    return;
  }
  if (!modalClosing) {
    modalClosing = true;
    audio.play("page-close");
    modalTransition!.hide(prefs.reduced, finishModalClose);
  }
  /* ★ 兜底：退场动画没跑完（被下一次 renderModal 的 dispose() 顶掉、
     动画时间轴停住、或干脆没起来）也要收尾。少了这一步，modalClosing 会永远
     停在 true —— 之后 keydown 里那句 `if (modalClosing) return;` 会把所有按键
     整轮吞掉，弹窗节点也一直留着把整机 inert 住，用户看到的就是
     "回车失灵、档案 / 播放条全点不动"，只能重开程序。 */
  window.clearTimeout(modalCloseTimer);
  modalCloseTimer = window.setTimeout(finishModalClose, 620);
}
/** 收尾（幂等）：恢复被弹窗按住的节点、清掉节点、执行关完之后的动作。 */
function finishModalClose() {
  window.clearTimeout(modalCloseTimer);
  modalCloseTimer = undefined;
  if (!modalClosing) return;
  modalClosing = false;
  modal = null;
  disposeVizPreviewMode();   // 清掉「调参预览态」观察器（见 selfmusic-viz.ts）
  $("#modal-root").replaceChildren();
  modalTransition = undefined;
  modalSiblings.forEach(({ node, inert }) => (node.inert = inert));
  modalSiblings = [];
  $("#archive-ui").inert = mode !== "archive";
  $("#detail-ui").inert = mode !== "detail";
  previousFocus?.focus({ preventScroll: true });
  const run = pendingModalClose;
  pendingModalClose = undefined;
  run?.();
}
function renderModal() {
  if (!modal) return;
  modalTransition?.dispose();
  $("#modal-root").innerHTML =
    `<div class="modal-backdrop"><section class="terminal-modal ${modal === "settings" ? "settings-modal" : ""}" role="dialog" aria-modal="true" aria-label="${modal === "settings" ? "系统设置" : modal === "saved" ? "收藏曲目" : "曲目检索"}"><div class="modal-top"><span>RHINE LAB / ${modal === "settings" ? "SYSTEM PREFERENCES" : "TRACK DIRECTORY"}</span><button data-action="close-modal" aria-label="关闭窗口">CLOSE <span>×</span></button></div>${modal === "settings" ? settingsMarkup() : `<h2>${modal === "saved" ? "SAVED TRACKS" : "TRACK INDEX"}<small>${modal === "saved" ? "收藏曲目" : "音乐库检索"}</small></h2><div class="search-field"><span>⌕</span><input id="archive-search" type="search" autocomplete="off" placeholder="输入曲名、艺术家或专辑" aria-label="检索曲目"/><span class="key">ESC</span></div><div class="category-filters">${categories.map((c, i) => `<button data-filter="${escapeHtml(c)}" class="${c === filter ? "active" : ""}">${escapeHtml(c)}</button>`).join("")}</div><div class="result-header"><span>TRACK / 曲目</span><span>ARTIST / 艺术家</span><span>LENGTH / 时长</span></div><div id="search-results" class="search-results"></div><div class="modal-bottom"><span id="result-count"></span></div>`}</section></div>`;
  const backdrop = $(".modal-backdrop");
  backdrop.hidden = true;
  modalTransition = new SurfaceTransition(backdrop, $(".terminal-modal"));
  modalTransition.show(prefs.reduced);
  if (modal === "settings") {
    updateQualitySummary();
    /* 「调参预览态」：滚到可视化调节区块时弹层为频谱让位（见 selfmusic-viz.ts） */
    installVizPreviewMode($("#modal-root"));
  }
  if (modal !== "settings") {
    renderResults();
    requestAnimationFrame(() => {
      if (backdrop.isConnected && !modalClosing) $("#archive-search").focus();
    });
  } else
    requestAnimationFrame(() => {
      if (backdrop.isConnected && !modalClosing) $('[data-action="close-modal"]').focus();
    });
  $("#modal-root")
    .querySelector(".modal-backdrop")
    ?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeModal();
    });
}
function renderResults() {
  // 收藏弹窗列的是播放器里收藏过的曲目（不再是独立的档案收藏集合）
  const favIndexes = new Set<number>();
  getSongs().forEach((song, i) => {
    if (song.fav) favIndexes.add(i);
  });
  const results = records
    .map((r, i) => ({ r, i }))
    .filter(
      ({ r, i }) =>
        (modal !== "saved" || favIndexes.has(i)) &&
        (filter === categories[0] || r.category === filter) &&
        `${r.id} ${r.title} ${r.en} ${r.department} ${r.lead}`
          .toLowerCase()
          .includes(searchQuery.toLowerCase()),
    );
  $("#search-results").innerHTML = results.length
    ? results
        .map(
          ({ r, i }) =>
            `<button class="result-row" data-result="${i}"><span class="result-name"><b>${r.id}</b><span>${escapeHtml(r.title)}<small>${escapeHtml(r.en)}</small></span>${favIndexes.has(i) ? "<i>＋</i>" : ""}</span><span>${escapeHtml(r.department)}</span><span>${escapeHtml(r.date)} <i>↗</i></span></button>`,
        )
        .join("")
    : `<div class="empty-results"><span>∅</span><strong>${modal === "saved" && !searchQuery ? "尚无收藏曲目" : "没有匹配的曲目"}</strong><p>${modal === "saved" && !searchQuery ? "在播放条上点 ♡ 收藏，会出现在这里" : "换个关键词，或切换分组筛选"}</p><button data-action="reset-search">${modal === "saved" ? "查看全部曲目 →" : "重置检索 →"}</button></div>`;
  $("#result-count").textContent = `${String(results.length).padStart(2, "0")} TRACKS FOUND`;
}
function updateQualitySummary() {
  const summary = document.querySelector("#quality-summary");
  if (!summary || !scene) return;
  const canvas = scene.renderer.domElement;
  const metrics = JSON.parse(canvas.parentElement?.dataset.renderQuality ?? "{}");
  /* ★ 帧率也显示在这里：频谱与三维场景共用同一个 rAF，
     场景的帧率就是频谱的帧率 —— 用户"觉得帧率很低"时，这一行能给出确切的数。 */
  const fpsTxt = measuredFps > 0
    ? ` · 实测帧率 ${Math.round(measuredFps)} fps${measuredFps < 50 ? "（偏低：把上面的预设调到「性能」能明显改善）" : ""}`
    : " · 实测帧率 采集中…";
  summary.textContent = `实际渲染 ${canvas.width} × ${canvas.height} · ${prefs.rendering.antialias === "smaa" ? "SMAA" : "原始抗锯齿"} · 纹理 ${metrics.anisotropy ?? 1}×${metrics.limited ? " · 已达到缓冲上限" : ""}${fpsTxt}`;
}
function settingsMarkup() {
  return `<h2>SYSTEM SETTINGS<small>终端偏好设置</small></h2><p class="settings-intro"><span class="operator-name">${getOperator()}</span> <span>·</span> SESSION AUTHORIZED</p><div class="settings-list"><label class="operator-field" for="operator-input"><div><strong>OPERATOR ID</strong><span>页脚显示的身份标识</span></div><input type="text" id="operator-input" maxlength="40" value="${escapeHtml(getOperator())}" autocomplete="off" spellcheck="false"/></label>${audioSettingsMarkup(prefs)}<label><div><strong>REDUCED MOTION</strong><span>减少镜头移动与过渡动效</span></div><input type="checkbox" data-pref="reduced" ${prefs.reduced ? "checked" : ""}/><i class="toggle"></i></label>${playbackSettingsMarkup()}${mediaKeyStatusMarkup()}${audioQualityMarkup()}${crossfadeMarkup()}${coverToolsMarkup()}${localAudioMarkup()}</div>${selfmusicVizMarkup()}${qualityMarkup(prefs.rendering)}<div class="settings-shortcuts"><span>KEYBOARD CONTROLS</span><p><kbd>←</kbd><kbd>→</kbd> 切列 <kbd>↑</kbd><kbd>↓</kbd> 选档 <kbd>ENTER</kbd> 读取 <kbd>/</kbd> 检索 <kbd>ESC</kbd> 返回</p></div><div class="settings-bottom"><button data-action="fullscreen">FULLSCREEN <span>↗</span></button><button data-action="restart">REINITIALIZE SYSTEM <span>↻</span></button></div><div class="modal-bottom"><span>ANALYSIS OS / 1.0 · 使用 MiSans 字体（小米） <a href="/fonts/MiSans-license.pdf" target="_blank" rel="noopener">字体许可</a></span><span>POWERED BY RHINE LAB</span></div>`;
}

document.addEventListener("input", (e) => {
  const slider = e.target as HTMLInputElement;
  if (slider.dataset.quality) {
    const output = document.querySelector<HTMLOutputElement>(`[data-quality-output="${slider.dataset.quality}"]`);
    if (output) output.value = `${slider.value}%`;
  }
  /* 「可视化调节」十六滑块：拖动实时写 SelfMusic 引擎（下一次分析 tick 生效）+ 持久化 */
  if (slider.dataset.smSlider) handleSelfmusicVizInput(slider);
  /* 绘制层档位（纯复刻 / 加饰 / 加饰+光幕）：select 改值同样走 input 事件 */
  if (slider.dataset.smDecor) handleSelfmusicDecor(slider);
  /* 切歌淡入淡出时长滑块：拖动实时落 localStorage，旁边的 output 跟着走 */
  if (slider.id === "aq-crossfade-sec") {
    const sec = setCrossfadeSeconds(Number(slider.value));
    const out = document.querySelector<HTMLOutputElement>("#aq-crossfade-sec-out");
    if (out) {
      out.value = `${sec.toFixed(1)} s`;
      out.textContent = `${sec.toFixed(1)} s`;
    }
  }
  const volume = e.target as HTMLInputElement;
  if (volume.dataset.volume === "musicVolume" || volume.dataset.volume === "soundVolume") {
    prefs[volume.dataset.volume] = Number(volume.value) / 100;
    volume.closest("label")?.querySelector("output")?.replaceChildren(`${volume.value}%`);
    saveAudioPrefs();
  }
  if ((e.target as HTMLElement).id === "archive-search") {
    searchQuery = (e.target as HTMLInputElement).value;
    renderResults();
  }
  if ((e.target as HTMLElement).id === "operator-input") {
    const name = setOperator((e.target as HTMLInputElement).value);
    document
      .querySelectorAll<HTMLElement>(".operator-name")
      .forEach((el) => (el.textContent = name));
  }
});
document.addEventListener("change", (e) => {
  const el = e.target as HTMLInputElement;
  /* 播放行为三项（记住进度 / 启动恢复 / 起播开档案）由播放器自己收口：
     关掉"记住进度"时它还要把已经存下来的进度清一遍，不是简单写个偏好就完事。 */
  if (el.dataset.playpref) {
    setPlaybackPref(el.dataset.playpref as keyof PlaybackPrefs, el.checked);
    audio.play("confirm");
    return;
  }
  if (el.id === "quality-preset" && Object.hasOwn(qualityPresets, el.value)) {
    prefs.rendering = { ...qualityPresets[el.value as QualityPreset] };
    qualityTouched = true; // 用户自己选了画质 → 本次会话不再自动降档
    savePrefs();
  } else if (el.id === "aq-cover-accent") {
    /* 封面强调色：开关落 localStorage 由播放器自己管（它要知道这个偏好去决定采不采样） */
    setCoverAccent(el.checked);
    audio.play("confirm");
  } else if (el.id === "aq-beatmap-toggle") {
    /* 节拍预分析：同样由播放器自己收口（关掉时要立刻把已装的乐谱撤掉） */
    setBeatmapPref(el.checked);
    audio.play("confirm");
  } else if (el.id === "aq-crossfade-toggle") {
    /* 切歌淡入淡出：偏好由播放器收口，关掉时顺手禁用时长滑块 */
    setCrossfadeEnabled(el.checked);
    const sl = document.querySelector<HTMLInputElement>("#aq-crossfade-sec");
    if (sl) sl.disabled = !el.checked;
    audio.play("confirm");
  } else if (el.dataset.quality) {
    const key = el.dataset.quality as keyof RenderQuality;
    prefs.rendering = normalizeQuality({ ...prefs.rendering, [key]: key === "antialias" ? el.value : Number(el.value) });
    qualityTouched = true;
    savePrefs();
  }
  if (el.dataset.pref) {
    const key = el.dataset.pref;
    if (key === "sound" || key === "music" || key === "reduced" || key === "quality") prefs[key] = el.checked;
    if (key === "sound" || key === "music") saveAudioPrefs(); else savePrefs();
    audio.play("confirm");
  }
});
document.addEventListener("click", (e) => {
  if (modalClosing) return;
  const el = (e.target as Element).closest<HTMLElement>("button");
  if (!el) return;
  if (el.dataset.select) {
    select(Number(el.dataset.select));
    return;
  }
  if (el.dataset.result) {
    const index = Number(el.dataset.result);
    closeModal(() => {
      select(index);
      openFile();
    });
    return;
  }
  if (el.dataset.filter) {
    filter = el.dataset.filter;
    document
      .querySelectorAll("[data-filter]")
      .forEach((b) =>
        b.classList.toggle(
          "active",
          (b as HTMLElement).dataset.filter === filter,
        ),
      );
    renderResults();
    return;
  }
  const action = el.dataset.action;
  if (action === "sound-preview") audio.play("confirm");
  if (action === "skip") {
    setMode("archive");
    audio.play("confirm");
  }
  if (action === "prev") stepFile(-1);
  if (action === "next") stepFile(1);
  if (action === "column-prev") stepColumn(-1);
  if (action === "column-next") stepColumn(1);
  if (action === "open") openFile();
  if (action === "model-viewer" && mode === "detail") {
    const sc = scene;
    if (!sc) return;
    viewer ??= new ModelViewer($("#stage"), () => { audio.setScene(mode); audio.play("page-close"); }, (sound) => audio.play(sound === "tick" ? "ui-tick" : sound));
    audio.setScene("viewer");
    viewer.setQuality(prefs.rendering);
    sc.finishDecryption();
    viewer.open(
      records[selected].id,
      records[selected].title,
      () => sc.createAssemblyModel(),
      prefs.reduced,
    );
    audio.play("page-open");
  }
  if (action === "back") {
    setMode("archive");
    audio.play("back");
  }
  if (action === "search" || action === "saved" || action === "settings")
    openModal(action);
  if (action === "close-modal") closeModal();
  if (action === "fav-track") {
    toggleFavAt(selected);
    const song = songAt(selected);
    const button = document.querySelector<HTMLButtonElement>('[data-action="fav-track"]');
    if (song && button) {
      button.firstChild!.textContent = song.fav ? "− REMOVE FROM SAVED" : "＋ SAVE TRACK";
      button.querySelector("span")!.textContent = song.fav ? "♥ 已收藏" : "♡ 收藏曲目";
      button.setAttribute("aria-pressed", String(song.fav));
      if (!prefs.reduced)
        bookmarkFeedback = button.animate(
          [{ backgroundColor: "#67634c" }, { backgroundColor: "#252820" }],
          { duration: 220, easing: "ease-out" },
        );
      audio.play("confirm");
    }
  }
  if (action === "import-music") importFiles();
  if (action === "play-now") togglePlay();
  /* 一键重读全部封面（系统设置里的按钮）：跑起来可能要几秒，别关弹窗，让 toast 报进度 */
  if (action === "reread-covers") void rereadAllCovers();
  /* 可视化调节 RESET：清掉存储、十六滑块回出厂默认（引擎立即回默认档） */
  if (action === "sm-viz-reset") {
    resetSelfmusicViz();
    notify("可视化调节已还原为默认档");
    audio.play("confirm");
  }
  /* 右侧显示在「可视化 / 歌词」之间切换 —— 只改状态与类名，不重绘详情区
     （重绘会重放解密动画、也会重建频谱实例）。 */
  if (action === "view-viz") setDetailView("viz");
  if (action === "view-lyric") setDetailView("lyric");
  /* 歌词译文开关：只改状态与 DOM 类名，列表/单行字幕在 player 内部重算 */
  if (action === "toggle-lyric-trans") toggleLyricTrans();
  /* 在线抓词：按详情区当前曲目联网搜歌拉原文+译文；连续点「搜词」轮换下一个候选版本 */
  if (action === "fetch-online-lyrics") void fetchCurrentOnlineLyrics();
  /* 把还没固化的 B 站曲目补齐到播放器内部（源缓存删掉也能播的保障） */
  if (action === "solidify-all") void solidifyAllMissing();
  if (action === "edit-track") startEditing();
  if (action === "edit-save") stopEditing(true);
  if (action === "edit-cancel") stopEditing(false);
  if (action === "reset-search") {
    modal = "search";
    searchQuery = "";
    filter = categories[0];
    renderModal();
  }
  if (action === "replay" || action === "restart") {
    replayBoot();
  }
  if (action === "fullscreen") {
    if (document.fullscreenElement) void document.exitFullscreen();
    else
      void document.documentElement
        .requestFullscreen()
        .catch(() => notify("请使用浏览器的全屏快捷键 F11"));
  }
});
/* 「正在打字」的判定：只有真的会吃掉字符的控件才算 —— 输入框（不含 range / checkbox
   这类没有文本的 input）、文本域、下拉框、可编辑区。
   ★ 旧写法是 `e.target instanceof HTMLInputElement`，于是进度条与音量条
     （都是 input[type=range]）也被当成"正在打字"：拖过一次进度条之后焦点就停在它上面，
     之后快捷键（回车、方向键、/）整轮失效 —— 用户反馈的"回车键有时候会失灵"就是这么来的。 */
const TEXTUAL_INPUT = new Set([
  "", "text", "search", "url", "tel", "email", "password", "number",
  "date", "datetime-local", "month", "week", "time",
]);
function isTypingTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  const field = el?.closest(
    "input, textarea, select, [contenteditable=''], [contenteditable='true']",
  ) as HTMLElement | null;
  if (!field) return false;
  if (field instanceof HTMLInputElement) return TEXTUAL_INPUT.has(field.type);
  return true;
}
document.addEventListener("keydown", (e) => {
  if (viewer?.isOpen) return;
  if (modalClosing) {
    e.preventDefault();
    return;
  }
  const typing = isTypingTarget(e.target);
  if (e.key === "Escape") {
    if (modal) closeModal();
    /* 编辑态优先：ESC 收起编辑面板回到曲目详情，而不是退出详情 */
    else if (editing && mode === "detail") stopEditing(false);
    else if (mode === "detail" || (mode === "boot" && ready)) { const sound = mode === "detail" ? "back" : "ui-tick"; setMode("archive"); audio.play(sound); }
    return;
  }
  if (modal && e.key === "Tab") {
    const focusables = [
      ...$("#modal-root").querySelectorAll<HTMLElement>(
        'button,input:not(:disabled),select:not(:disabled),summary,[tabindex="0"]',
      ),
    ];
    const visible = focusables.filter(el => el.getClientRects().length > 0);
    const first = visible[0],
      last = visible.at(-1);
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last?.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first?.focus();
    }
    return;
  }
  if (typing || modal || !ready) return;
  if (e.key === "/") {
    e.preventDefault();
    if (mode === "boot") setMode("archive");
    openModal("search");
  }
  if (e.key === "ArrowLeft" && mode !== "boot") {
    e.preventDefault();
    stepColumn(-1);
  }
  if (e.key === "ArrowRight" && mode !== "boot") {
    e.preventDefault();
    stepColumn(1);
  }
  if (["ArrowUp", "ArrowDown"].includes(e.key) && mode !== "boot") {
    e.preventDefault();
    stepFile(e.key === "ArrowUp" ? -1 : 1);
  }
  /* ★ 回车 = 当前这一层的主操作，不再依赖一份"焦点必须在哪儿"的白名单。
     旧写法只认 body / 详情面板 / 上一首下一首 / 档案刻度四种焦点，
     焦点一在别处（最典型的就是刚拖过进度条，activeElement 停在 input[type=range] 上）
     回车就整轮没有反应 —— "回车键有时候会失灵"指的就是它。
     现在：
       · 焦点在别的按钮 / 链接上 → 回车就是"按下这个按钮"，交给浏览器原生 click
         （播放条上的 ☰ / ▶、档案上的 PLAY TRACK、返回键都保持各自的原意）；
       · 其余一律按上下文执行：开屏 → 进入系统；档案阵列 → 读取档案进详情；
         详情 → 播放 / 暂停这一首（档案栏下面那行提示写的就是「ENTER 播放」，
         详情区的主按钮也是 PLAY；而"回车只读档案、不自动播放"说的是阵列那一层，没变）。 */
  if (e.key === "Enter" && !editing) {
    const active = document.activeElement as HTMLElement | null;
    const navAction = ["prev", "next", "column-prev", "column-next"].includes(
      active?.dataset.action ?? "",
    );
    const onArchiveNav = Boolean(active?.dataset.select) || navAction;
    const onOtherControl =
      !onArchiveNav &&
      e.target instanceof Element &&
      Boolean(e.target.closest("button, a[href], [role='button']"));
    if (onOtherControl) return;
    e.preventDefault();
    if (mode === "boot") setMode("archive");
    else if (mode === "archive") openFile();
    else if (mode === "detail") togglePlay();
  }
});

const ease = (t: number) => {
  t = Math.max(0, Math.min(1, t));
  return t * t * (3 - 2 * t);
};
function bootFrame(t: number) {
  audio.updateBoot(t, frozenTime !== null);
  const motion = bootSequence.update(t);
  let step: string = motion.step;
  let caption =
    motion.step === "auth"
      ? t < 9.52
        ? `身份信息确认：${getOperator()}`
        : t < 11.84
          ? "请求已接收"
          : "开始处理"
      : motion.step === "scan"
        ? "权限验证通过"
        : motion.step === "welcome"
          ? "欢迎访问莱茵生命内部资料档案"
          : "";
  if (t >= 22) {
    step = "array";
    caption = "选择档案";
  }
  if (t >= 25.68) {
    step = "select";
    caption = "编号：X-001";
  }
  if (t >= 28.3) {
    step = "inspect";
    caption = t >= 29.3 ? "保密级别：商业区" : "编号：X-001";
  }
  if (step !== lastStep) {
    $("#stage").dataset.boot = step;
    lastStep = step;
  }
  $("#cinema-caption").textContent = caption;
  $(".file-title").firstChild!.textContent =
    step === "array"
      ? "SELECTING FILES...".slice(0, Math.max(0, Math.floor((t - 21.94) * 18)))
      : "TRACK NUMBER: ";
  $("#stage").style.setProperty(
    "--entry-opacity",
    String(ease((t - 21.9) / 0.13)),
  );
  $(".callout-rule").style.transform = `scaleX(${ease((t - 22.08) / 0.9)})`;
  const reveal = ease((t - 22) / 0.4),
    lift = ease((t - 26) / 1.8),
    zoom = 0.55 * ease((t - 27.3) / 1.65) + 0.45 * ease((t - 29.0) / 5.0);
  if (t >= 35) {
    setMode("detail");
    return undefined;
  }
  return { reveal, lift, zoom, time: t };
}

const inspectionOverlay = new InspectionOverlay();
const documentDecryption = new DocumentDecryption();

let lastTime = 0,
  frameCount = 0,
  frameStart = performance.now(),
  fps = 0;
/* ---------- 帧率测量与自动降画质（用户："感觉帧率很低导致有延迟感"） ----------
   频谱画布和三维场景跑在同一个 rAF 队列里：**场景掉到 30fps，频谱就只有 30fps**，
   看起来就是"频谱慢半拍"。所以这里把实测帧率量出来，并在明显偏低时把渲染画质降一档
   （只降一次，而且只降预设；用户自己动过画质就不再干预），同时在设置页把帧率显示出来。 */
let measuredFps = 0;
/* 每帧要写 DOM 的那几处缓存起来（顺便把"值没变就不写"的比较状态放在一起） */
const detailContentEl = document.getElementById("detail-content") as HTMLElement;
const stageEl = document.getElementById("stage") as HTMLElement;
let lastDetailVis = -1;
let lastDetailInert: boolean | null = null;
let lastShade = -1;
let qualityTouched = false; // 用户本次会话里手动改过画质 → 不再自动降
let autoQualityDone = false;
let lowestWarned = false;
let lowWindows = 0; // 连续几个"偏低"的窗口（要连续两次才动手，避免一次抖动就降档）
const fpsSamples: number[] = [];
/** 每攒满 5 个采样（≈5 秒）判断一次；开屏与首次载入本身偏慢，不能据此降画质。
    判据故意保守：
      · 只统计**窗口可见**时的采样 —— 最小化 / 被别的窗口盖住时 rAF 会被系统压慢，
        拿那种数字降画质是误判；
      · 单个采样低于 15fps 视为"被节流/被挡住"，整窗作废；
      · 要**连续两个**偏低窗口才降档；
      · **只对本次会话生效、不落盘** —— 猜错的代价只是这一次；下次启动仍用你自己选的档位。
    本机是 Intel UHD 核显（见功能说明 §10.4），默认的「原始」档对它偏重。 */
function noteFpsForQuality(v: number) {
  if (autoQualityDone || qualityTouched) return;
  if (mode === "boot" || !ready) return;
  if (document.visibilityState !== "visible") return;
  if (!(v >= 15)) return;
  fpsSamples.push(v);
  if (fpsSamples.length < 5) return;
  const samples = fpsSamples.slice();
  fpsSamples.length = 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (median >= 50) {
    lowWindows = 0; // 够顺，什么都不动
    return;
  }
  lowWindows++;
  if (lowWindows < 2) return; // 再看一个窗口
  const preset = matchingPreset(prefs.rendering);
  const order: QualityPreset[] = ["ultra", "high", "original", "performance"];
  const at = order.indexOf(preset as QualityPreset);
  if (at < 0 || preset === "performance") {
    /* 已经是性能档（或自定义）还掉帧：只能是分辨率/硬件的问题，不再动画质，只提示一次 */
    if (!lowestWarned) {
      lowestWarned = true;
      notify(`实测帧率约 ${Math.round(median)} fps（已是最低画质档）；可在系统设置 → 渲染画质里再调渲染比例`);
    }
    return;
  }
  const next = order[at + 1];
  autoQualityDone = true;
  prefs.rendering = { ...qualityPresets[next] };
  scene?.setQuality(prefs.rendering);
  viewer?.setQuality(prefs.rendering);
  syncQualityUI(prefs.rendering);
  /* ★ 这里**故意不 savePrefs()**：自动降档只对本次会话生效 —— 它是个猜测，
     不该替用户把设置改掉（真要留下，用户在设置里自己选一次就会落盘）。 */
  updateQualitySummary();
  notify(
    `实测帧率约 ${Math.round(median)} fps，已把渲染画质从「${presetLabels[preset as QualityPreset]}」降到「${presetLabels[next]}」（仅本次运行）；想固定下来：系统设置 → RENDER QUALITY`,
  );
}
/* ============================ 开屏时间轴 ============================
   原片 25fps，bootMotion() 里的 t 就是视频秒数（app 时间 0 对应视频 5 秒）。
   参考片里白场扫过、`.boot-background` 归零发生在视频 26.16–26.88 秒
   （= appTime 21.16–21.88）。

   ★ 结论：整段**按原速完整播**。中间试过两版"压缩"都被否掉了：
     · 3 倍速整段播 → 用户："开屏动画太快了"；
     · 从片子后半段（appTime 15.2）进 → 用户："显示用户名的那段动画不要省略"
       （那段是鉴权行打字："ID CONFIRMED : <操作员名>"，在原片 321–339 帧
         = appTime 7.84–8.56，从 15.2 进就整段跳过了）。
   所以起点回到原代码的语义（1.76 − 0.6 = 1.16），倍速 1×。
   挡视线的那块（深色主题下曾经整屏是黑）已经由"开屏不跟随深色主题 + 跳过按钮可见"解决；
   原片里那块黑底 WELCOME 面板本身只存在 4.16 秒（appTime 17.76–21.92）。
   急着进系统就按 ENTER / ESC 或点右上角 `ENTER SYSTEM ↗`。
   `?time=` / `rhine.seek()` 的逐帧复核同样按 1× 走。 */
const BOOT_SPEED = 1;
/** 正常启动从片子的哪一秒进（appTime，= 视频秒数 − 5） */
const BOOT_START_APP = 1.16;
/** 当前生效的倍速：正常启动用 BOOT_SPEED，逐帧复核（?time=）保持原速 1× */
let bootSpeed = BOOT_SPEED;
/** 当前该喂给 bootFrame 的 appTime（秒，原片时间轴） */
function bootAppTime(now: number) {
  return bootApp0 + (now - bootOrigin) * bootSpeed;
}
/* ---------- 画面停摆（最小化 / 隐藏标签页） ----------
   原来 frame() 自己无限续 rAF：窗口最小化、切到别的标签、或者点了系统托盘隐藏，
   它照样每帧跑 scene.update() + viewer.update() + 一串 DOM 写。
   窗口看不见的时候这些全是白烧的 GPU/CPU，风扇照样转，笔记本照样掉电 ——
   用户反馈"最小化之后机器还是热的"就是这条。
   做法：门控 + 幂等拉起。
     · framesBlocked() 为真 → frame() 只把自己从队列里摘掉，不再挂下一帧（不轮询、不空转）；
     · 恢复可见由 visibilitychange / Electron 的 win-state 事件重新拉起；
     · frameScheduled 保证任何时候**最多只有一条** rAF 循环在飞，
       重复的拉起请求直接被吞掉（原来最容易踩的坑就是恢复时挂了第二条循环，帧率翻倍）。 */
let winMinimized = false;
let glLost = false;
let frameRaf = 0;
let frameScheduled = false;
function framesBlocked() {
  return document.hidden || winMinimized || glLost;
}
function requestFrame() {
  if (frameScheduled || framesBlocked()) return;
  frameScheduled = true;
  frameRaf = requestAnimationFrame(frame);
}
function stopFrames() {
  if (frameRaf) cancelAnimationFrame(frameRaf);
  frameRaf = 0;
  frameScheduled = false;
}
function resumeFrames() {
  if (framesBlocked()) return;
  /* 停摆期间 rAF 不跑，帧率统计窗口里攒的时间是假的：不重置的话恢复后第一帧会
     量出一个 0.x fps 写进设置页（顺带喂给自动降档逻辑）。 */
  frameStart = performance.now();
  frameCount = 0;
  requestFrame();
}
function frame(ms: number) {
  frameScheduled = false;
  frameRaf = 0;
  if (framesBlocked()) return;
  const time = ms / 1000;
  const cinema =
    mode === "boot" && ready
      ? bootFrame(frozenTime ?? bootAppTime(time))
      : undefined;
  if (!viewer?.isOpen) scene?.update(time, cinema);
  viewer?.update(time);
  if (scene && mode === "detail") {
    documentDecryption.update(time, scene.decryptionFrame, prefs.reduced);
    /* ★ 只在数值真的变了才写 DOM。原来每帧都写 opacity / transform / inert，
       等于每帧把详情页（频谱就在这一页）整片样式标脏 —— 帧率越低越明显。
       阈值 0.002 肉眼看不出来，但省掉了绝大多数帧的样式重算。 */
    const vis = scene.detailVisibility;
    if (Math.abs(vis - lastDetailVis) > 0.002) {
      lastDetailVis = vis;
      detailContentEl.style.opacity = String(vis);
      detailContentEl.style.transform = `translateY(${(1 - vis) * 18}px)`;
    }
    const inert = vis < 0.1;
    if (inert !== lastDetailInert) {
      lastDetailInert = inert;
      detailContentEl.inert = inert;
    }
    if (pendingDetailFocus && vis >= 0.1 && !modal && !viewer?.isOpen) {
      detailContentEl.focus({ preventScroll: true });
      pendingDetailFocus = false;
    }
  }
  const shade = mode === "boot" ? 0 : scene?.detailVisibility ?? 0;
  if (Math.abs(shade - lastShade) > 0.002) {
    lastShade = shade;
    stageEl.style.setProperty("--detail-shade", String(shade));
  }
  const sc = scene;
  if (sc) inspectionOverlay.render(sc.decryptionFrame,
    (x, y) => sc.projectCard(x, y), Boolean(cinema));
  if (Math.floor(time) !== lastTime) {
    lastTime = Math.floor(time);
    $("#clock").textContent = new Date().toLocaleTimeString("en-GB");
  }
  frameCount++;
  if (ms - frameStart > 1000) {
    fps = (frameCount * 1000) / (ms - frameStart);
    frameStart = ms;
    frameCount = 0;
    measuredFps = fps;
    $("#three-scene").dataset.fps = String(Math.round(fps));
    if (import.meta.env.DEV) {
      $("#three-scene").dataset.renderStats = JSON.stringify(scene?.getStats());
    }
    noteFpsForQuality(fps);
    /* 设置面板开着时把帧率一并刷出来（每秒一次，成本可忽略） */
    if (document.getElementById("quality-summary")) updateQualitySummary();
  }
  requestFrame();
}
document.addEventListener("visibilitychange", resumeFrames);
/* Electron 主进程在 minimize / restore / hide / show 时推 { minimized }（见 app/main.js 的
   pushWinState）。最小化的窗口 document.hidden 一直是 false —— 浏览器不认为它"不可见"，
   所以光靠 visibilitychange 抓不到，必须补这条 IPC。 */
(window as any).desktop?.on?.("win-state", (state: { minimized?: boolean }) => {
  const next = Boolean(state?.minimized);
  if (next === winMinimized) return;
  winMinimized = next;
  if (next) setVizMinimized(true);
  else {
    resumeFrames();
    setVizMinimized(false);
  }
});
async function start() {
  try {
    // 先加载音乐库（IndexedDB），让三维档案阵列一进来就显示歌曲
    await initPlayer();
    scene = new ArchiveScene($("#three-scene"));
    /* initPlayer 读出的夜间偏好可能早于场景创建，这里按 body 类补一次同步。 */
    scene.setTheme(document.body.classList.contains("theme-dark"));
    scene.onContextLost = () => {
      glLost = true;
      stopFrames();
    };
    scene.onContextRestored = () => {
      glLost = false;
      frameStart = performance.now();
      frameCount = 0;
      resumeFrames();
    };
    await Promise.all([
      scene.load(),
      document.fonts.load("400 20px MiSans"),
      document.fonts.load("700 20px MiSans"),
    ]);
    sceneReady = true;
    scene.select(selected);
    syncCover();
    scene.onSelect = (i, cell) => {
      if (mode === "boot") return;
      select(i, cell ? { cell } : undefined);
    };
    /* ★ 双击档案 = 选中 → 打开档案 → 起播（用户要求"双击档案时打开档案并播放"）。
       单击仍然只是选中；回车/PLAY TRACK 仍然只打开不播（那两条语义都没动）。 */
    scene.onActivate = (i, cell) => {
      if (mode === "boot") return;
      select(i, cell ? { cell } : undefined);
      playAt(i);
      /* playAt 会按"起播即打开档案"（openOnPlay）打开详情；用户把这个开关关掉时
         双击仍然要打开，所以这里再兜一次。已经在详情里就只换内容，不重放解密动画。 */
      if (mode !== "detail") openFile();
      else renderDetail(true);
    };
    scene.onHover = (i) => {
      const label = $("#hover-label");
      if (i === null) {
        label.hidden = true;
        hoverCode.finish();
        hoverTitle.finish();
        return;
      }
      const animated = !prefs.reduced && mode === "archive";
      hoverCode.update({
        value: Number(records[i].id.slice(2)),
        animated: !label.hidden && animated,
      });
      hoverTitle.update({ text: records[i].title, animated: !label.hidden && animated });
      label.hidden = false;
      // Prepare the first visible value so the next hover can animate immediately.
      hoverCode.update({ animated });
      hoverTitle.update({ animated });
    };
    savePrefs();
    ready = true;
    const params = new URLSearchParams(location.search);
    bootOrigin = performance.now() / 1000;
    /* 起始 appTime：正常启动从片子后半段进（BOOT_START_APP，见上面的说明）；
       带 ?time= 的逐帧复核按参数指定值起。 */
    bootApp0 = params.has("time") ? Number(params.get("time")) : BOOT_START_APP;
    bootSpeed = params.has("time") ? 1 : BOOT_SPEED;
    setMode("boot");
    /* ★ 开屏的"第一档"必须落在**当前这一首**上。启动时"恢复上次在听的那一首"只把播放条
       填了出来（player 侧的 currentId），档案阵列却在这里被硬拉回第 0 档 ——
       于是右侧档案信息写着 X-001、播放条上是另一首，用户反馈的
       "刚打开时显示的档案信息与歌曲栏歌曲不匹配"就是这里。
       曲库为空时才退回第 0 档。 */
    select(currentIndex() >= 0 ? currentIndex() : 0);
    $("#loading").classList.add("loaded");
    setTimeout(() => $("#loading").remove(), 600);
    if (params.get("scene") === "archive") setMode("archive");
    if (params.get("scene") === "detail") setMode("detail");
    if (prefs.reduced && !params.has("time")) setMode("archive");
    requestFrame();
  } catch (error) {
    console.error(error);
    $("#loading").innerHTML =
      '<div class="error-state"><strong>CONNECTION INTERRUPTED</strong><p>三维档案资源未能载入。请确认浏览器已启用硬件加速，然后重新连接。</p><button onclick="location.reload()">RECONNECT →</button></div>';
  }
}
updateSelection();
void start();
// Deterministic review controls: dev-only, stripped from production builds.
if (import.meta.env.DEV) {
  Object.assign(window, {
    rhine: {
      // The review button supplies a real user activation. Preferences stay local to this preview.
      playBootPreview: async (music = false) => {
        if (!ready || !navigator.userActivation.isActive) return false;
        const request = ++audioPreviewRequest;
        audioPreview = true;
        audio.configure({ ...prefs, sound: true, music });
        const unlocked = await audio.unlock();
        if (request !== audioPreviewRequest) return false;
        if (!unlocked) {
          audioPreview = false;
          audio.configure(prefs);
          return false;
        }
        replayBoot(true);
        return true;
      },
      seek: (t: number) => {
        setMode("boot");
        bootOrigin = performance.now() / 1000;
        bootApp0 = t;
        bootSpeed = 1; // 复核用：从这一帧起按原速走，方便对着原片看
        lastStep = "";
      },
      archive: () => setMode("archive"),
      detail: () => openFile(),
      select: (i: number) => select(i),
      /* 排列顺序：与播放列表下拉框走同一条路（复核 / 脚本化核对用） */
      sort: (mode: string) => setSortMode(mode),
      stats: () => ({
        ...scene?.getStats(),
        fps: Math.round(fps),
        mode,
        ready,
        bootTime: mode === "boot" ? (frozenTime ?? bootAppTime(performance.now() / 1000)) + 5 : null,
        selected: records[selected].id,
        // 收藏统一以播放器曲目的 fav 字段为准（原来的档案收藏集合已废弃）
        saved: getSongs().filter((s) => s.fav).map((s) => s.title),
        audio: audio.stats(),
      }),
    },
  });
}
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    stopFrames();
    scene?.dispose();
    scene = null;
    audio.dispose();
  });
}
window.addEventListener("pagehide", (event) => {
  /* 进 bfcache 的页面还会 pageshow 回来：此时拆掉场景就再也建不回来了，留给真正的卸载。 */
  if (event.persisted) return;
  stopFrames();
  scene?.dispose();
  scene = null;
});
