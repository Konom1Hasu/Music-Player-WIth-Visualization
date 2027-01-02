/* 桌面迷你小窗（mini.html）前端：歌词 / 译文 / 迷你频谱 + 锁定态
   —— 独立入口，不 import 主界面模块（不进主 bundle）。
   状态与频谱都由主窗口经主进程转发（desktop.mini.onState / onViz），
   小窗只负责画和把按钮动作发回去（desktop.mini.control）。 */

interface MiniState {
  title: string;
  artist: string;
  lyric: string;
  trans: string;
  hasLyrics: boolean;
  playing: boolean;
  dark: boolean;
  locked: boolean;
  lyricSeq: number;
  unlockKey: string;
}

interface MiniApi {
  control?: (action: string) => void;
  onState?: (cb: (s: Partial<MiniState>) => void) => void;
  onViz?: (cb: (bars: number[]) => void) => void;
}

const mini = ((window as any).desktop as { mini?: MiniApi } | undefined)?.mini;

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const root = byId<HTMLDivElement>("mini-root");
const titleEl = byId<HTMLSpanElement>("mini-title");
const artistEl = byId<HTMLSpanElement>("mini-artist");
const lyricEl = byId<HTMLDivElement>("mini-lyric");
const transEl = byId<HTMLDivElement>("mini-trans");
const vizCanvas = byId<HTMLCanvasElement>("mini-viz");
const hintEl = byId<HTMLDivElement>("mini-hint");

const state: MiniState = {
  title: "",
  artist: "",
  lyric: "",
  trans: "",
  hasLyrics: false,
  playing: false,
  dark: false,
  locked: true,
  lyricSeq: -1,
  unlockKey: "",
};

let hintTimer = 0;
function lockHintText(): string {
  return state.unlockKey
    ? `已锁定防误触 · 按 ${state.unlockKey} 解锁`
    : "已锁定防误触 · 在主窗口右键小窗按钮解锁";
}
function showLockHint() {
  hintEl.textContent = lockHintText();
  hintEl.classList.add("show");
  window.clearTimeout(hintTimer);
  hintTimer = window.setTimeout(() => hintEl.classList.remove("show"), 2000);
}
function hideLockHint() {
  window.clearTimeout(hintTimer);
  hintEl.classList.remove("show");
}

let lastPaintedLock: boolean | null = null;
let lastPaintedLine = "";
let gotState = false;

function paint() {
  root.dataset.theme = state.dark ? "dark" : "light";
  root.dataset.lock = state.locked ? "1" : "0";
  root.dataset.mode = state.hasLyrics ? "lyrics" : "viz";
  root.dataset.playing = state.playing ? "1" : "0";

  if (titleEl.textContent !== state.title) titleEl.textContent = state.title;
  if (artistEl.textContent !== state.artist) artistEl.textContent = state.artist;

  /* 歌词行：文本 / 译文 / 曲目变了才动 DOM，并重放一次轻柔淡入 */
  const lineKey = `${state.title}\u0001${state.lyricSeq}\u0001${state.lyric}`;
  if (lineKey !== lastPaintedLine) {
    const hadPrev = lastPaintedLine !== "";
    lastPaintedLine = lineKey;
    if (lyricEl.textContent !== state.lyric) lyricEl.textContent = state.lyric;
    if (hadPrev && state.hasLyrics) {
      lyricEl.classList.remove("swap");
      transEl.classList.remove("swap");
      // 强制回流，让同一条动画重新触发
      void lyricEl.offsetWidth;
      lyricEl.classList.add("swap");
      transEl.classList.add("swap");
    }
  }
  if (transEl.textContent !== state.trans) transEl.textContent = state.trans;
  transEl.classList.toggle("empty", !state.trans);

  /* 锁定态切换：刚切到锁定时短时提示解锁方式；解锁时立刻收起提示。
     只有收到过主进程的真实状态才提示 —— 免得持久化成「未锁定」时首帧误闪提示。 */
  if (state.locked) {
    if (gotState && lastPaintedLock !== true) showLockHint();
    else if (hintEl.classList.contains("show")) hintEl.textContent = lockHintText();
  } else {
    hideLockHint();
  }
  /* 还没拿到主进程状态前的初始 paint 不改 lastPaintedLock：
     否则初始默认 locked=true 会把 lastPaintedLock 钉成 true，首次真实状态到达时就不弹解锁提示了 */
  if (gotState) lastPaintedLock = state.locked;

  /* 有歌词时停掉频谱的 rAF 循环；切回频谱模式时再启动（不空转） */
  if (state.hasLyrics) stopVizLoop();
  else startVizLoop();
}

function applyState(patch: Partial<MiniState> | null | undefined) {
  if (!patch || typeof patch !== "object") return;
  if (typeof patch.title === "string") state.title = patch.title;
  if (typeof patch.artist === "string") state.artist = patch.artist;
  if (typeof patch.lyric === "string") state.lyric = patch.lyric;
  if (typeof patch.trans === "string") state.trans = patch.trans;
  if (typeof patch.hasLyrics === "boolean") state.hasLyrics = patch.hasLyrics;
  if (typeof patch.playing === "boolean") state.playing = patch.playing;
  if (typeof patch.dark === "boolean") state.dark = patch.dark;
  if (typeof patch.locked === "boolean") state.locked = patch.locked;
  if (typeof patch.lyricSeq === "number" && isFinite(patch.lyricSeq)) state.lyricSeq = Math.floor(patch.lyricSeq);
  if (typeof patch.unlockKey === "string") state.unlockKey = patch.unlockKey;
  gotState = true;
  paint();
}

/* ================= 迷你频谱（无歌词时） =================
   和播放条 #p-spectrum 同一套长相：52 根 2px 超细竖条、不画粗柱、不加顶帽小圆点、
   不用渐变 —— 高度与透明度按 paintTicks 的比例缩放贴合小窗高度，横向从左到右
   铺满整个小窗（缝宽随窗宽自适应，竖条本身恒为 2px 不加粗）。
   数据是主可视化的轻量副本（主窗已用 SelfMusic 引擎做完起落/平滑，再按 52 组
   均值下采样发过来，与 paintTicks 同一套取样）；这边只做很轻的跟随插值，
   避免双重平滑把干脆的起伏拖糊。
   主窗口在有歌词 / 暂停时停发；没收到新数据（或播放态为假）时
   柱子平滑落回和播放栏静息态一样的 2px 短线（透明度 0.34），不空转。 */
const VIZ_BARS = 52;
const VIZ_BAR_W = 2;
const vizTarget = new Float32Array(VIZ_BARS);
const vizCur = new Float32Array(VIZ_BARS);
let vizLastMessageAt = 0;

function onViz(bars: unknown) {
  if (!Array.isArray(bars)) return;
  const n = Math.min(VIZ_BARS, bars.length);
  for (let i = 0; i < VIZ_BARS; i++) {
    const raw: unknown = i < n ? bars[i] : 0;
    const v = typeof raw === "number" && isFinite(raw) ? raw : 0;
    vizTarget[i] = Math.max(0, Math.min(1, v));
  }
  vizLastMessageAt = performance.now();
}

function resizeCanvas(): { w: number; h: number; dpr: number } {
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const w = Math.max(1, Math.floor(vizCanvas.clientWidth));
  const h = Math.max(1, Math.floor(vizCanvas.clientHeight));
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (vizCanvas.width !== pw || vizCanvas.height !== ph) {
    vizCanvas.width = pw;
    vizCanvas.height = ph;
  }
  return { w, h, dpr };
}

/* 竖条颜色 = 播放条 --p-strong（浅色 #252820 / 暗色 #e9eef2），透明度逐根按 paintTicks 的
   0.34 + v * 0.66 走（透明画布上纯色 fillRect 的 globalAlpha 和 CSS opacity 观感一致） */
const VIZ_BAR_COLOR_LIGHT = "rgb(37, 40, 32)";
const VIZ_BAR_COLOR_DARK = "rgb(233, 238, 242)";

let lastFrameAt = 0;
let vizRaf = 0;
function startVizLoop() {
  if (vizRaf) return;
  if (root.dataset.mode !== "viz") return;
  vizRaf = requestAnimationFrame(frame);
}
function stopVizLoop() {
  if (!vizRaf) return;
  cancelAnimationFrame(vizRaf);
  vizRaf = 0;
}
function frame(now: number) {
  vizRaf = 0;
  if (root.dataset.mode !== "viz") return;
  const dt = Math.min(0.05, Math.max(0.001, (now - (lastFrameAt || now)) / 1000));
  lastFrameAt = now;
  drawViz(now, dt);
  vizRaf = requestAnimationFrame(frame);
}

function drawViz(now: number, dt: number) {
  const { w, h, dpr } = resizeCanvas();
  const ctx = vizCanvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const stale = !state.playing || now - vizLastMessageAt > 320;
  if (stale) for (let i = 0; i < VIZ_BARS; i++) vizTarget[i] = 0;
  /* 主引擎的 attack/decay 已经做过一遍：这里只留 ~16ms / ~33ms 的跟随时间常数，
     保留干脆的涨落（旧值回落时间常数 1/6.5≈154ms，等于二次平滑把回落拖糊） */
  const kUp = 1 - Math.exp(-60 * dt);
  const kDown = 1 - Math.exp(-30 * dt);
  for (let i = 0; i < VIZ_BARS; i++) {
    const t = vizTarget[i];
    vizCur[i] += (t - vizCur[i]) * (t > vizCur[i] ? kUp : kDown);
    if (vizCur[i] < 0.004) vizCur[i] = 0;
  }

  /* 52 根 2px 细竖条从左到右铺满小窗：左右只留 2px 贴边，间距按窗宽均分
     （首根贴左、末根贴右；竖条宽度恒为 2px 不随窗宽变粗，缝宽自适应，
     窄窗最小 340px 时缝仍有 ~3px，不会糊成一团） */
  const padX = 2;
  const span = Math.max(0, w - padX * 2 - VIZ_BAR_W);
  const pitch = VIZ_BARS > 1 ? span / (VIZ_BARS - 1) : 0;
  const baseY = h - 1;
  const maxH = Math.max(2, h - 3);
  ctx.fillStyle = state.dark ? VIZ_BAR_COLOR_DARK : VIZ_BAR_COLOR_LIGHT;
  for (let i = 0; i < VIZ_BARS; i++) {
    const v = Math.max(0, Math.min(1, vizCur[i]));
    /* 照 paintTicks 的公式缩放：height = max(2, 2 + v * 24)（26px 满高）、opacity = 0.34 + v * 0.66；
       这里把 24px 的行程按小窗画布高度放大（-2 是那截固定的 2px 底线，不随高度变） */
    const bh = Math.max(2, Math.round(2 + v * (maxH - 2)));
    const x = Math.round(padX + i * pitch);
    ctx.globalAlpha = 0.34 + v * 0.66;
    ctx.fillRect(x, baseY - bh, VIZ_BAR_W, bh);
  }
  ctx.globalAlpha = 1;
}

/* ================= 按钮 ================= */
byId<HTMLButtonElement>("mini-prev").addEventListener("click", () => mini?.control?.("prev"));
byId<HTMLButtonElement>("mini-play").addEventListener("click", () => mini?.control?.("toggle"));
byId<HTMLButtonElement>("mini-next").addEventListener("click", () => mini?.control?.("next"));
byId<HTMLButtonElement>("mini-lock").addEventListener("click", () => mini?.control?.("lock"));
byId<HTMLButtonElement>("mini-close").addEventListener("click", () => mini?.control?.("close"));
window.addEventListener("contextmenu", (e) => e.preventDefault());

if (mini) {
  mini.onState?.(applyState);
  mini.onViz?.(onViz);
  mini.control?.("ready");
}
paint();
