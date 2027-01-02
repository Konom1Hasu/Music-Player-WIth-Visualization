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
   数据是主可视化的轻量副本（主窗已用 SelfMusic 引擎做完起落/平滑，再下采样成
   64 根发过来）；这边只做很轻的跟随插值，避免双重平滑把干脆的起伏拖糊。
   主窗口在有歌词 / 暂停时停发；没收到新数据（或播放态为假）时
   柱子平滑回落到一条极细的呼吸基线，不空转。 */
const VIZ_BARS = 64;
const vizTarget = new Float32Array(VIZ_BARS);
const vizCur = new Float32Array(VIZ_BARS);
const vizCaps = new Float32Array(VIZ_BARS);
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

interface VizPalette {
  base: string;
  mid: string;
  top: string;
  cap: string;
  capGlow: string;
  baseline: string;
}

const VIZ_PALETTE_DARK: VizPalette = {
  base: "rgba(217, 173, 125, 0.20)",
  mid: "rgba(228, 190, 140, 0.62)",
  top: "rgba(248, 232, 208, 0.95)",
  cap: "rgba(255, 244, 226, 0.95)",
  capGlow: "rgba(240, 205, 150, 0.55)",
  baseline: "rgba(233, 238, 242, 0.42)",
};
const VIZ_PALETTE_LIGHT: VizPalette = {
  base: "rgba(150, 116, 72, 0.22)",
  mid: "rgba(138, 100, 56, 0.55)",
  top: "rgba(74, 56, 34, 0.90)",
  cap: "rgba(190, 146, 86, 0.95)",
  capGlow: "rgba(190, 146, 86, 0.45)",
  baseline: "rgba(35, 39, 34, 0.40)",
};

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
  let maxCur = 0;
  for (let i = 0; i < VIZ_BARS; i++) {
    const t = vizTarget[i];
    vizCur[i] += (t - vizCur[i]) * (t > vizCur[i] ? kUp : kDown);
    if (vizCur[i] < 0.004) vizCur[i] = 0;
    if (vizCur[i] >= vizCaps[i]) vizCaps[i] = vizCur[i];
    else vizCaps[i] = Math.max(0, vizCaps[i] - dt * 0.85);
    if (vizCur[i] > maxCur) maxCur = vizCur[i];
  }

  const pal = state.dark ? VIZ_PALETTE_DARK : VIZ_PALETTE_LIGHT;
  /* 64 根细柱：按等间距节拍铺满可用宽度，柱宽占 ~66%、缝占 ~34%，
     小窗 ~590px 时每根约 6px、缝约 3px，再窄也保底 1px 缝，不糊成一团；
     节拍下限 2px 只在极窄窗生效（小窗最小宽 340px，实际节拍 ≥4.6px） */
  const padX = Math.max(6, w * 0.015);
  const pitch = Math.max(2, (w - padX * 2) / VIZ_BARS);
  const gap = Math.max(1, pitch * 0.34);
  const bw = Math.max(1, pitch - gap);
  const baseY = h - 2;
  const maxH = Math.max(8, h - 10);

  if (stale && maxCur < 0.02) {
    /* 暂停 / 静音：只剩一条极细的呼吸基线 */
    const breath = 0.28 + 0.22 * Math.sin(now / 1400);
    ctx.globalAlpha = Math.max(0.08, Math.min(0.55, breath));
    ctx.fillStyle = pal.baseline;
    ctx.beginPath();
    ctx.roundRect(padX, baseY - 1.2, w - padX * 2, 1.2, 0.6);
    ctx.fill();
    ctx.globalAlpha = 1;
    return;
  }

  for (let i = 0; i < VIZ_BARS; i++) {
    const x = padX + i * (bw + gap);
    const v = Math.max(0.016, vizCur[i]);
    const bh = Math.max(2.4, v * maxH);
    const top = baseY - bh;
    const g = ctx.createLinearGradient(0, top, 0, baseY);
    g.addColorStop(0, pal.top);
    g.addColorStop(0.55, pal.mid);
    g.addColorStop(1, pal.base);
    ctx.fillStyle = g;
    ctx.beginPath();
    const r = Math.min(bw * 0.42, 2.2);
    ctx.roundRect(x, top, bw, bh, [r, r, 1, 1]);
    ctx.fill();
    /* 顶部微光小帽：峰值稳稳悬在柱顶上方一点点 */
    if (vizCaps[i] > 0.03) {
      const cy = baseY - Math.min(maxH, vizCaps[i] * maxH) - 3.2;
      ctx.fillStyle = pal.cap;
      ctx.shadowColor = pal.capGlow;
      ctx.shadowBlur = 6;
      ctx.beginPath();
      ctx.arc(x + bw / 2, cy, Math.min(bw * 0.5, Math.max(0.9, Math.min(1.6, bw * 0.2))), 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
  }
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
