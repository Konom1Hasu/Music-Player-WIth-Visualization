import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createArchiveLighting, type LightingLook } from "./archive-lighting";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { SSAOPass } from "three/addons/postprocessing/SSAOPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { BokehPass } from "three/addons/postprocessing/BokehPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { normalizeQuality, type RenderQuality } from "./render-quality";
import { applyTextureQuality, resizeQuality } from "./quality-renderer";
import { CardAppearance } from "./appearance";
import { configureInternalOptics } from "./internal-optics";
import { DecryptionController } from "./decryption";
import { fileAtSlot, fileLocation } from "./data";
import {
  sameCell,
  selectionCell,
  fileAtCell,
  poolCell,
  poolCellInto,
  visibleCellInto,
  LOOP_COLUMNS,
  LOOP_ROWS,
  COLUMN_SPACING,
  ROW_SPACING,
  type ArchiveCell,
  type ArchiveNavigation,
} from "./archive-loop";
import { labelMarkSvg } from "./brand";
import {
  archiveWave,
  extraction,
  baselineSelectionWave,
  rippleEnvelope,
  settlingWave,
  damp,
  columnStrength,
  idleWave,
  cinematicField,
  INSPECTION_LIFT,
  returnStep,
} from "./motion";

const ease = (t: number) => {
  t = THREE.MathUtils.clamp(t, 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
};
/* ---- 环境光遮蔽（SSAO）：软化缝隙里的死黑 ----
   原来的 kernelRadius 0.38–0.44 / maxDistance 0.09 在紧密阵列的卡片缝里叠出大片纯黑，
   这里收窄采样半径（0.22）与作用距离（0.045），并把遮蔽量按 AO_STRENGTH 打折
   （SSAO 输出是 1 - occlusion，直接乘到画面上就是压黑；0.78 只留层次，不糊洞）。 */
const AO_KERNEL_RADIUS = 0.22;
const AO_MIN_DISTANCE = 0.001;
const AO_MAX_DISTANCE = 0.045;
const AO_STRENGTH = 0.78;
/* ultra 档的 64 采样才按「拉满」处理；high（32 采样 + 景深 + 全量透射）同样算 full */
const AO_FULL_SAMPLES = 64;
/* ---- 画质分级：质感做多深由当前渲染档位决定（用户："视性能而决定要不要做深一点"） ----
   lite     = performance（无 SSAO / 低阴影 / 无景深）：关掉 transmission 全屏透射 pass、
              压低 clearcoat / envMapIntensity、关掉焦点聚光灯；
   standard = original：保留透射与铜版层次，聚光灯中档；
   full     = high / ultra：透射全量、clearcoat / 环境反射拉满、聚光灯全量。
   判定不按档位名（用户可自定义数值），只看几个真正决定开销的字段。 */
type DetailTier = "lite" | "standard" | "full";
function detailTierFor(q: RenderQuality): DetailTier {
  if (q.aoSamples === 0 && q.depthOfField === 0 && q.transmission < 1) return "lite";
  if (q.transmission >= 1 && (q.depthOfField > 0 || q.aoSamples >= AO_FULL_SAMPLES))
    return "full";
  return "standard";
}
function createSoftAoPass(
  scene: THREE.Scene,
  camera: THREE.Camera,
  width: number,
  height: number,
  samples: number,
) {
  const ao = new SSAOPass(scene, camera, width, height, samples);
  ao.kernelRadius = AO_KERNEL_RADIUS;
  ao.minDistance = AO_MIN_DISTANCE;
  ao.maxDistance = AO_MAX_DISTANCE;
  /* SSAOShader 原文是 `vec4( vec3( 1.0 - occlusion ), 1.0 )`；先确认命中再替换，
     命中后置 needsUpdate，确保首次编译读到改过的 shader。 */
  const occlusionOutput = "vec3( 1.0 - occlusion )";
  if (ao.ssaoMaterial.fragmentShader.includes(occlusionOutput)) {
    ao.ssaoMaterial.fragmentShader = ao.ssaoMaterial.fragmentShader.replace(
      occlusionOutput,
      `vec3( 1.0 - occlusion * ${AO_STRENGTH.toFixed(2)} )`,
    );
    ao.ssaoMaterial.needsUpdate = true;
  }
  return ao;
}
/* ---- 主题材质色表 ----
   日间基准在 load() 里逐材质拍快照（保留 lightingLook 带来的差异）；
   夜间只换颜色/衰减色到「月影」冷夜石板蓝，其余（几何、粗糙度）沿用日间。 */
type SurfaceLook = {
  color: THREE.Color;
  attenuationColor?: THREE.Color;
  transmission: number;
  clearcoat: number;
  clearcoatRoughness: number;
  envMapIntensity: number;
};
type ResolvedLook = SurfaceLook;
type SurfaceEntry = {
  high: THREE.MeshPhysicalMaterial;
  low?: THREE.MeshPhysicalMaterial;
  dayHigh: SurfaceLook;
  dayLow?: SurfaceLook;
};
const NIGHT_SURFACE_COLORS: Record<
  string,
  {
    high: string;
    low?: string;
    highAttenuation?: string;
    lowAttenuation?: string;
  }
> = {
  /* 夜间「月影」冷夜石板蓝：主体压到 #4c5f76 / #3e4f64 / #304054 档，
     内部嵌件与标签留 #8aa4c2 / #a8bed6 冷银蓝高光点缀，
     靠聚光灯拉开明暗层次，不再用整片冷白反光吃掉中间文字。 */
  Frosted_Polymer: {
    high: "#4c5f76",
    low: "#3e4f64",
    highAttenuation: "#6f8cb0",
    lowAttenuation: "#3a4f68",
  },
  Internal_Ceramic: { high: "#304054" },
  Printed_Label: { high: "#8aa4c2" },
  /* 棱线与透光边缘（Ivory_Edges / Optical_Edges / Optical_Glass_Edge）夜间再提亮半档：
     详情特写里盒体靠它们勾出斜边轮廓，太暗就和深海蓝底糊成一团死黑。 */
  Ivory_Edges: { high: "#b8cce3", low: "#7d96b3" },
  Optical_Diffuser: { high: "#3e4f64", low: "#2a3a4e" },
  Subsurface_Optics: { high: "#3e4f64" },
  Optical_Edges: { high: "#9db8d8" },
  Index_Inlay: { high: "#8aa4c2", low: "#8aa4c2" },
  Optical_Glass_Body: { high: "#3e4f64" },
  Optical_Glass_Roof: { high: "#4c5f76" },
  Optical_Glass_Edge: { high: "#b8cce3" },
  Optical_Bridge_Glass: { high: "#3e4f64" },
  Titanium_Fasteners: { high: "#8aa4c2", low: "#8aa4c2" },
};
function snapshotSurface(mat: THREE.MeshPhysicalMaterial): SurfaceLook {
  return {
    color: mat.color.clone(),
    attenuationColor: mat.attenuationColor
      ? mat.attenuationColor.clone()
      : undefined,
    transmission: mat.transmission,
    clearcoat: mat.clearcoat,
    clearcoatRoughness: mat.clearcoatRoughness,
    envMapIntensity: mat.envMapIntensity,
  };
}
function resolveSurfaceLook(
  day: SurfaceLook,
  nightColor: string | undefined,
  nightAttenuation: string | undefined,
  night: boolean,
  tier: DetailTier,
): ResolvedLook {
  const lite = tier === "lite";
  const full = tier === "full";
  /* 夜间直接取夜景色，日间用构造时拍下的基准色；
     透射/清漆/环境反射强度只跟画质档位走。 */
  const color = day.color.clone();
  if (night && nightColor) color.set(nightColor);
  let attenuationColor = day.attenuationColor
    ? day.attenuationColor.clone()
    : undefined;
  if (attenuationColor && night && nightAttenuation) {
    attenuationColor.set(nightAttenuation);
  }
  return {
    color,
    attenuationColor,
    // 性能档把透射归零：材质不再进透射队列，整条全屏 transmission pass 直接跳过
    transmission: day.transmission * (lite ? 0 : 1),
    clearcoat: Math.min(1, day.clearcoat * (lite ? 0.55 : full ? 1.35 : 1)),
    clearcoatRoughness: Math.max(
      0.04,
      day.clearcoatRoughness * (full ? 0.82 : 1),
    ),
    envMapIntensity:
      day.envMapIntensity * (lite ? 0.7 : full ? 1.5 : 1.1),
  };
}
/* ---- 焦点聚光灯：投向当前选中 / 抽出的那盘磁带 ---- */
const SPOT_OFFSET = new THREE.Vector3(-2.4, 6.4, 9.6);
const SPOT_TARGET_OFFSET = new THREE.Vector3(0, 1.86, 0);
/* 月光聚光：距离目标约 11m、decay 2，60cd 打在目标上约 0.5 的照度，压暗后才能看出勾边 */
const SPOT_INTENSITY_STANDARD = 60;
const SPOT_INTENSITY_FULL = 110;
/* ---- 夜间星空：140 颗固定大小的小点，只随主题显隐 ---- */
const STAR_COUNT = 140;
/* ---- 夜间「月影」场景参数常量（与日间基准成对，setTheme 即时切换，不做插值） ---- */
const THEME_DAY_BG = new THREE.Color("#eae5e1");
const THEME_NIGHT_BG = new THREE.Color("#07111f");
const THEME_DAY_FLOOR = new THREE.Color("#d8c9b9");
const THEME_NIGHT_FLOOR = new THREE.Color("#0b1828");
const THEME_NIGHT_KEY = new THREE.Color("#cfe0ff");
const THEME_NIGHT_HEMI_SKY = new THREE.Color("#c6d9f5");
const THEME_NIGHT_HEMI_GROUND = new THREE.Color("#29405c");
const THEME_NIGHT_FILL = new THREE.Color("#c8daf7");
const THEME_DAY_SPOT = new THREE.Color("#ffe3b2");
const THEME_NIGHT_SPOT = new THREE.Color("#dbe9ff");
export class ArchiveScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  private static readonly UP = new THREE.Vector3(0, 1, 0);
  private static readonly DETAIL_VIEW = new THREE.Vector3(-0.277, 0.238, 0.931);
  private static readonly FOCAL_OFFSET = new THREE.Vector3(0, 2, 0);
  private static readonly ANCHOR_OFFSET = new THREE.Vector3(-2.5, 3.7, 0);
  private static readonly DETAIL_OFFSET = new THREE.Vector3(0, 1.85, 0);
  private disposed = false;
  private listeners = new AbortController();
  // The reference uses a long lens 72–140 units from the cassette. A 0.1 near
  // plane quantizes adjacent optical layers to the same depth (visible shimmer).
  // All visible foreground geometry is beyond 5; retain the framing and lens.
  readonly camera = new THREE.PerspectiveCamera(34, 16 / 9, 5, 300);
  private composer: EffectComposer;
  private ao: SSAOPass | null = null;
  private bokeh: BokehPass | null = null;
  private smaa: SMAAPass | null = null;
  private aoActive = false;
  private bokehActive = false;
  private smaaActive = false;
  private instances: THREE.InstancedMesh[] = [];
  private model = new THREE.Group();
  private appearance = new CardAppearance();
  private decryption = new DecryptionController();
  private cursor = new THREE.Vector2();
  private raycaster = new THREE.Raycaster();
  private dummy = new THREE.Object3D();
  private _tmpA = new THREE.Vector3();
  private _tmpB = new THREE.Vector3();
  private _tmpC = new THREE.Vector3();
  private _tmpD = new THREE.Vector3();
  private _tmpE = new THREE.Vector3();
  private _projTmp = new THREE.Vector3();
  private _focal = new THREE.Vector3();
  private positions: THREE.Vector3[] = [];
  private cells: ArchiveCell[] = [];
  private selectedCell: ArchiveCell = { lane: 2, row: 12 };
  private looping = false;
  private coordinateOrigin: ArchiveCell = { lane: 0, row: 0 };
  private lift = { value: 0, velocity: 0 };
  private rail = { value: 0, velocity: 0 };
  private shoulder = { value: 12, velocity: 0 };
  private laneFocus = { value: 2, velocity: 0 };
  private columnCamera = { value: 0, velocity: 0 };
  private returnY: number | null = null;
  private canInspect = false;
  private clearance = 0;
  private pulseGain = 1;
  private idleGain = 0;
  private lastInteraction = 0;
  private scanTime = 29.1;
  private scanBlend = 0;
  private cameraAim = new THREE.Vector3();
  private outgoing: {
    group: THREE.Group;
    slot: number;
    cell: ArchiveCell;
    lift: { value: number; velocity: number };
    returnY: number | null;
    clarity: number;
  }[] = [];
  private pulses: { row: number; lane: number; time: number }[] = [];
  private pendingPulse: ArchiveCell | null = null;
  private selectedSlot = 76;
  private detail = 0;
  private targetDetail = 0;
  private reveal = 0;
  private targetReveal = 0;
  private last = 0;
  private pointer = new THREE.Vector2();
  private dragging = false;
  private cachedRect: DOMRect | null = null;
  private hoverRaf = 0;
  private hoverX = 0;
  private hoverY = 0;
  private lastHover: number | null | undefined = undefined;
  private lastCursor = "";
  private lastInspection = "";
  private rotation = 0;
  private targetRotation = 0;
  private light: THREE.DirectionalLight;
  private hemi!: THREE.HemisphereLight;
  private fill!: THREE.DirectionalLight;
  /* 日间基准（构造完成后拍快照）：切回浅色主题时原样恢复 */
  private dayExposure = 1.05;
  private dayEnvironmentIntensity = 0.48;
  private dayKey = { color: new THREE.Color("#fff7ed"), intensity: 1.4 };
  private dayHemi = {
    sky: new THREE.Color("#fffaf5"),
    ground: new THREE.Color("#b4a18c"),
    intensity: 0.65,
  };
  private dayFill = { color: new THREE.Color("#ffffff"), intensity: 0.6 };
  private floorMaterial!: THREE.MeshStandardMaterial;
  /* 焦点聚光灯与目标：跟随 this.model（选中 / 抽出的磁带）平滑移动 */
  private spot!: THREE.SpotLight;
  private spotTarget = new THREE.Object3D();
  private spotSnapped = false;
  private _spotPos = new THREE.Vector3();
  private _spotTarget = new THREE.Vector3();
  /* 夜间星空 */
  private stars!: THREE.Points;
  /* 主题 + 画质档位：材质外观由 applyMaterialLook() 统一重算 */
  private themeDark = false;
  private materialTier: DetailTier = "standard";
  private surfaceEntries = new Map<string, SurfaceEntry>();
  private clock = 0;
  private loaded = false;
  private labelCanvas = document.createElement("canvas");
  private labelTexture?: THREE.CanvasTexture;
  private labelMark = new Image();
  /* 最近一次画到编号铭牌上的曲目序号（0 基）。切换主题重绘铭牌时用它，
     不能拿 selectedSlot 顶替 —— 槽位是 lane*32+row，和曲目序号不是一回事。 */
  private labelIndex = 0;
  /* 曲目封面标签：印在正面那块大标签板上（封面方块 + 编号 / 曲名 / 艺术家 / 专辑） */
  private coverCanvas = document.createElement("canvas");
  private coverTexture?: THREE.CanvasTexture;
  private coverImage?: HTMLImageElement;
  /* 封面请求序号：每次 setCover 自增，图片 onload 回调对不上号就直接丢弃。
     快速切歌时上一首的 onload 常常比本首晚到，没有这个计数器封面就会错配。 */
  private coverSeq = 0;
  private coverMeta = { no: "000", title: "尚无曲目", artist: "音乐库为空", album: "" };
  /* 画布上"封面方块"区域的平均色（低分辨率抽样），用于自检封面是否真的画上去了 */
  private coverSample: number[] = [0, 0, 0];
  private reduced = false;
  private quality = normalizeQuality(undefined);
  private appliedQuality = "";
  /** WebGL 上下文是否已丢失（GPU 重置 / 驱动崩溃 / 休眠唤醒）。丢失期间 update() 直接空转。 */
  private contextLost = false;
  private aoKernelSize = 32;
  onSelect?: (index: number, cell?: ArchiveCell) => void;
  onHover?: (index: number | null) => void;
  /** WebGL 上下文丢失时在事件监听器内同步调用。 */
  onContextLost?: () => void;
  /** WebGL 上下文恢复时在事件监听器内同步调用。 */
  onContextRestored?: () => void;
  /** 双击某一档：打开档案并播放（用户要求）。单击仍然只是 onSelect（选中）。 */
  onActivate?: (index: number, cell?: ArchiveCell) => void;
  /** 双击判定：上一次点到的档位与时间 */
  private lastClickSlot = -1;
  private lastClickAt = 0;
  constructor(
    private container: HTMLElement,
    private readonly selectionPulse = baselineSelectionWave,
    private readonly deferSelectionPulse = false,
    private readonly lightingLook: LightingLook = "baseline",
  ) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: false,
      alpha: false,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(
      Math.min(devicePixelRatio, 1.5) *
        Math.min(innerWidth / 1920, innerHeight / 1080),
    );
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.info.autoReset = false;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.domElement.setAttribute(
      "aria-label",
      "三维研究档案阵列，可点击选择档案",
    );
    container.appendChild(this.renderer.domElement);
    /* ---------- WebGL 上下文丢失 / 恢复 ----------
       GPU 重置（驱动崩溃、显存被系统回收、休眠唤醒）会静默丢掉这个 context。
       没有这两个监听时：context 死掉的每一帧都还在发 draw call，Chrome 刷
       "CONTEXT_LOST_WEBGL" 警告、主线程被拖慢，而画面永远不回来。
       · lost：preventDefault() 是 restored 能触发的**前提**，不调就永远收不到恢复事件。
       · restored：composer 的 render target / shadow map 都跟着 context 一起没了，
         必须重跑 resize() 让 three 重建它们，光把 flag 打回去画面会是一整块黑。 */
    const glCanvas = this.renderer.domElement;
    glCanvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.contextLost = true;
      this.onContextLost?.();
    }, { signal: this.listeners.signal });
    glCanvas.addEventListener("webglcontextrestored", () => {
      this.contextLost = false;
      this.last = 0; // 丢掉旧时间基准，回来第一帧的 dt 交给 update() 自己钳
      this.resize();
      this.onContextRestored?.();
    }, { signal: this.listeners.signal });
    this.scene.background = new THREE.Color("#eae5e1");
    this.scene.fog = new THREE.Fog("#eae5e1", 22, 47);
    const lighting = createArchiveLighting(this.renderer, this.scene, lightingLook);
    this.light = lighting.key;
    this.hemi = lighting.hemi;
    this.fill = lighting.fill;
    this.dayExposure = this.renderer.toneMappingExposure;
    this.dayEnvironmentIntensity = this.scene.environmentIntensity;
    this.dayKey = {
      color: this.light.color.clone(),
      intensity: this.light.intensity,
    };
    this.dayHemi = {
      sky: this.hemi.color.clone(),
      ground: this.hemi.groundColor.clone(),
      intensity: this.hemi.intensity,
    };
    this.dayFill = {
      color: this.fill.color.clone(),
      intensity: this.fill.intensity,
    };
    this.light.castShadow = true;
    Object.assign(this.light.shadow.camera, {
      left: -16,
      right: 16,
      top: 15,
      bottom: -15,
      near: 0.1,
      far: 45,
    });
    this.light.shadow.mapSize.set(2048, 2048);
    this.light.shadow.normalBias = lightingLook === "refined" ? 0.018 : 0.035;
    this.light.shadow.bias = lightingLook === "refined" ? -0.00012 : -0.0003;
    this.light.shadow.radius = 4;
    this.floorMaterial = new THREE.MeshStandardMaterial({
      color: "#d8c9b9",
      roughness: 0.95,
    });
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(200, 200),
      this.floorMaterial,
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -4.63;
    floor.receiveShadow = true;
    this.scene.add(floor);
    this.camera.position.set(-62.26, 35.98, 43.28);
    this.cameraAim.set(-0.5, 1.1, 0.4);
    this.camera.fov = 6.15;
    this.camera.lookAt(this.cameraAim);
    /* 焦点聚光灯：默认暖白，夜间在 setTheme 里切冷白；强度由画质档位决定 */
    this.spot = new THREE.SpotLight(
      "#ffe3b2",
      0,
      40,
      0.34,
      0.75,
      2,
    );
    this.spot.position.copy(SPOT_OFFSET);
    this.spot.target = this.spotTarget;
    this.spot.visible = false;
    this.scene.add(this.spot);
    this.scene.add(this.spotTarget);
    this.stars = this.createStars();
    this.scene.add(this.stars);
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    const ao = createSoftAoPass(
      this.scene,
      this.camera,
      container.clientWidth,
      container.clientHeight,
      32,
    );
    this.ao = ao;
    this.aoActive = true;
    this.composer.addPass(ao);
    const bokeh = new BokehPass(this.scene, this.camera, {
      focus: 25,
      aperture: 0.0018,
      maxblur: 0.011,
    });
    this.bokeh = bokeh;
    this.bokehActive = true;
    this.composer.addPass(bokeh);
    const smaa = new SMAAPass();
    smaa.enabled = false;
    this.smaa = smaa;
    this.smaaActive = true;
    this.composer.addPass(smaa);
    this.composer.addPass(new OutputPass());
    this.bindPointer();
  }
  /* ---------- 夜间星空（140 颗，固定像素大小） ---------- */
  private createStars() {
    const positions = new Float32Array(STAR_COUNT * 3);
    let seed = 20260102;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < STAR_COUNT; i++) {
      const theta = rand() * Math.PI * 2;
      const y = 0.05 + rand() * 0.95; // 只铺上半球
      const ring = Math.sqrt(Math.max(0, 1 - y * y));
      const radius = 78 + rand() * 42; // 相机 far=300，最远也落在视锥内
      positions[i * 3] = Math.cos(theta) * ring * radius;
      positions[i * 3 + 1] = y * radius + 6;
      positions[i * 3 + 2] = Math.sin(theta) * ring * radius - 12;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({
      color: "#dbeaff",
      size: 1.5,
      sizeAttenuation: false,
      opacity: 0.6,
      transparent: true,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const points = new THREE.Points(geometry, material);
    points.name = "archive-stars";
    points.frustumCulled = false;
    points.visible = false;
    return points;
  }
  /* ---------- 深浅主题：灯光 / 背景 / 雾 / 地面 / 星空 / 材质 ----------
     夜间 =「月影」深海蓝：底与雾 #07111f、地面 #0b1828、曝光 0.78、环境 0.22、
     主光冷白 #cfe0ff × 0.62、半球 #c6d9f5/#29405c × 0.3、补光 #c8daf7 × 0.26；
     材质压成冷夜石板蓝，磁带呈深邃暗蓝带冷色边缘光，靠聚光灯照亮当前焦点盘。
     星空 + 冷蓝透光材质；日间 = 原样恢复构造时拍下的基准。 */
  /* 即时切主题（不做过渡）：日间 = 构造时拍下的基准，夜间 =「月影」整套参数。
     底与雾 #07111f、地面 #0b1828、曝光 0.78、环境 0.22、
     主光冷白 #cfe0ff × 0.62、半球 #c6d9f5/#29405c × 0.3、补光 #c8daf7 × 0.26、
     聚光灯 #dbe9ff、星空 0.6 透明度、tint 冷蓝、材质冷灰蓝。 */
  setTheme(dark: boolean) {
    if (this.disposed) return;
    const night = dark === true;
    this.themeDark = night;
    this.applyTheme();
    /* 磁带正面两张 Canvas 贴纸（封面标签板 + 编号铭牌）跟着重绘，
       否则深色场景里还贴着两张亮纸膏药。铭牌序号用最近一次绘制的曲目号，不用槽位号。 */
    if (this.loaded) {
      this.drawLabel(this.labelIndex);
      this.drawCover();
    }
  }
  /* ---------- 按当前主题即时落地整套场景参数 ---------- */
  private applyTheme() {
    if (this.disposed) return;
    const night = this.themeDark;
    (this.scene.background as THREE.Color).copy(
      night ? THEME_NIGHT_BG : THEME_DAY_BG,
    );
    (this.scene.fog as THREE.Fog).color.copy(
      night ? THEME_NIGHT_BG : THEME_DAY_BG,
    );
    this.floorMaterial.color.copy(
      night ? THEME_NIGHT_FLOOR : THEME_DAY_FLOOR,
    );
    /* 夜间「月影」曝光和环境光压得更低：石板蓝材质不再整片反白，
       留冷色主光勾边 + 很薄的半球光兜底，焦点盘靠聚光灯提亮。 */
    /* 夜间详情提亮（update() 里按 detail 每帧续算）在这里先按当前 detail 落到位，
       切到夜间时不会先闪一帧阵列基线再被下一帧拉高。 */
    const lift = night ? ease(this.detail) : 0;
    this.renderer.toneMappingExposure = night ? 0.78 : this.dayExposure;
    this.scene.environmentIntensity = night
      ? 0.22 + 0.16 * lift
      : this.dayEnvironmentIntensity;
    this.light.color.copy(night ? THEME_NIGHT_KEY : this.dayKey.color);
    this.light.intensity = night ? 0.62 : this.dayKey.intensity;
    this.hemi.color.copy(night ? THEME_NIGHT_HEMI_SKY : this.dayHemi.sky);
    this.hemi.groundColor.copy(
      night ? THEME_NIGHT_HEMI_GROUND : this.dayHemi.ground,
    );
    this.hemi.intensity = night ? 0.3 + 0.14 * lift : this.dayHemi.intensity;
    this.fill.color.copy(night ? THEME_NIGHT_FILL : this.dayFill.color);
    this.fill.intensity = night ? 0.26 + 0.2 * lift : this.dayFill.intensity;
    this.spot.color.copy(night ? THEME_NIGHT_SPOT : THEME_DAY_SPOT);
    if (night) {
      this.appearance.tintLow.value.setRGB(0.2, 0.3, 0.48);
      this.appearance.tintHigh.value.setRGB(0.85, 0.93, 1.0);
    } else {
      this.appearance.tintLow.value.setRGB(0.4, 0.3, 0.2);
      this.appearance.tintHigh.value.setRGB(1.0, 0.98, 0.94);
    }
    const starMat = this.stars.material as THREE.PointsMaterial;
    starMat.opacity = night ? 0.6 : 0;
    this.stars.visible = night;
    this.applyMaterialLook();
  }
  /* ---------- 按「当前主题 × 当前画质档位」重算所有磁带材质 ----------
     调色板（高/低两档，appearance.apply 每帧从这里插值）与已克隆进场景的单体 /
     回退中卡片一起刷新；透射 0 ↔ 正数切换会让 three 的 program 宏失效，必须 needsUpdate。 */
  private applyMaterialLook() {
    if (this.disposed || !this.surfaceEntries.size) return;
    const tier = this.materialTier;
    const nightMode = this.themeDark;
    const assign = (
      mat: THREE.MeshPhysicalMaterial,
      look: ResolvedLook,
    ) => {
      const hadTransmission = mat.transmission > 0;
      const hadClearcoat = mat.clearcoat > 0;
      mat.color.copy(look.color);
      if (mat.attenuationColor && look.attenuationColor)
        mat.attenuationColor.copy(look.attenuationColor);
      mat.transmission = look.transmission;
      mat.clearcoat = look.clearcoat;
      mat.clearcoatRoughness = look.clearcoatRoughness;
      mat.envMapIntensity = look.envMapIntensity;
      if ((look.transmission > 0) !== hadTransmission) mat.needsUpdate = true;
      /* clearcoat 0 ↔ 正数同样切换 USE_CLEARCOAT 宏，一并重编译 */
      if ((look.clearcoat > 0) !== hadClearcoat) mat.needsUpdate = true;
    };
    const highLooks = new Map<string, ResolvedLook>();
    const lowLooks = new Map<string, ResolvedLook>();
    for (const [name, entry] of this.surfaceEntries) {
      const night = NIGHT_SURFACE_COLORS[name];
      const highLook = resolveSurfaceLook(
        entry.dayHigh,
        night?.high,
        night?.highAttenuation,
        nightMode,
        tier,
      );
      assign(entry.high, highLook);
      highLooks.set(name, highLook);
      if (entry.low && entry.dayLow) {
        const lowLook = resolveSurfaceLook(
          entry.dayLow,
          night?.low ?? night?.high,
          night?.lowAttenuation ?? night?.highAttenuation,
          nightMode,
          tier,
        );
        assign(entry.low, lowLook);
        lowLooks.set(name, lowLook);
      }
    }
    const syncGroup = (group: THREE.Object3D) => {
      group.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        const name = child.userData.surface as string | undefined;
        if (!name || !this.surfaceEntries.has(name)) return;
        const material = child.material;
        if (!material) return;
        const look = highLooks.get(name) ?? lowLooks.get(name);
        if (!look) return;
        /* 阵列模型里有多 material 的 mesh（userData.surface 一样），逐项刷 */
        const materials = Array.isArray(material) ? material : [material];
        for (const m of materials) {
          if (m) assign(m as THREE.MeshPhysicalMaterial, look);
        }
      });
    };
    syncGroup(this.model);
    for (const old of this.outgoing) syncGroup(old.group);
  }
  /* 聚光灯强度 / 显隐只跟画质档位走（性能档不点灯，省一次逐像素光照） */
  private syncSpotLight() {
    if (!this.spot) return;
    const wasVisible = this.spot.visible;
    this.spot.visible = this.materialTier !== "lite" && this.loaded;
    this.spot.intensity =
      this.materialTier === "full"
        ? SPOT_INTENSITY_FULL
        : this.materialTier === "standard"
          ? SPOT_INTENSITY_STANDARD
          : 0;
    /* 第一次点亮时直接落到目标位置（不从原点飞过去）；只是切强度时保持平滑跟随 */
    if (this.spot.visible && !wasVisible) this.spotSnapped = false;
  }
  private updateSpotlight(dt: number) {
    if (!this.spot.visible) return;
    this._spotTarget.copy(this.model.position).add(SPOT_TARGET_OFFSET);
    this._spotPos.copy(this.model.position).add(SPOT_OFFSET);
    if (!this.spotSnapped) {
      this.spot.position.copy(this._spotPos);
      this.spotTarget.position.copy(this._spotTarget);
      this.spotSnapped = true;
    } else {
      const blend = 1 - Math.exp(-dt * (this.reduced ? 24 : 3.2));
      this.spot.position.lerp(this._spotPos, blend);
      this.spotTarget.position.lerp(this._spotTarget, blend);
    }
    this.spotTarget.updateMatrixWorld();
  }
  async load(assetUrl = "/assets/archive-cassette.glb") {
    if (this.disposed) return;
    this.labelMark.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(labelMarkSvg)}`;
    await this.labelMark.decode();
    if (this.disposed) return;
    const gltf = await new GLTFLoader().loadAsync(
      assetUrl,
    );
    if (this.disposed) return;
    gltf.scene.updateMatrixWorld(true);
    const meshes: THREE.Mesh[] = [];
    gltf.scene.traverse((o) => {
      if (o instanceof THREE.Mesh) meshes.push(o);
    });
    const count = LOOP_COLUMNS * LOOP_ROWS;
    for (let index = 0; index < count; index++) {
      const cell = poolCell(index);
      this.cells.push(cell);
      this.positions.push(this.cellPosition(cell));
    }
    for (const mesh of meshes) {
      const geom = mesh.geometry
        .clone()
        .applyMatrix4(mesh.matrixWorld)
        .scale(1, 1, 1);
      const source = mesh.material as THREE.MeshStandardMaterial;
      const name = source.name.replace(/\.\d+$/, "");
      const mat = source.clone() as THREE.MeshPhysicalMaterial;
      mat.envMapIntensity = 0.6;
      if (name === "Frosted_Polymer") {
        mat.color.set("#fffdfa");
        mat.transmission = 0.9;
        mat.thickness = 0.12;
        mat.roughness = 0.21;
        mat.ior = 1.46;
        mat.clearcoat = 0.35;
        mat.clearcoatRoughness = 0.22;
        mat.attenuationColor = new THREE.Color("#eee6df");
        mat.attenuationDistance = 2;
      }
      if (name === "Internal_Ceramic") {
        mat.color.set(this.lightingLook === "refined" ? "#c4baae" : "#c7beb6");
        mat.roughness = 0.6;
      }
      if (name === "Printed_Label") mat.color.set("#eae5dc");
      if (name === "Ivory_Edges") {
        mat.color.set("#f0e7df");
        mat.roughness = 0.31;
        mat.transmission = 0.65;
        mat.thickness = 0.04;
        mat.ior = 1.46;
        mat.clearcoat = 0.3;
        mat.clearcoatRoughness = 0.22;
      }
      if (name === "Optical_Diffuser") {
        mat.color.set("#e2dad4");
        mat.transmission = 0;
        mat.roughness = 0.7;
      }
      if (name === "Subsurface_Optics") {
        mat.color.set(this.lightingLook === "refined" ? "#b9a796" : "#b9aba1");
        mat.roughness = 0.48;
        mat.metalness = 0.05;
      }
      if (name === "Optical_Edges") {
        // Internal refractive shoulders must be in the opaque capture: WebGL's
        // screen-space transmission cannot recursively sample another glass mesh.
        mat.transmission = 0;
        mat.color.set(this.lightingLook === "refined" ? "#d8c7b5" : "#d4c7be");
        mat.roughness = 0.26;
        mat.metalness = 0.08;
      }
      configureInternalOptics(name, mat);
      if (name === "Carbon_Ink") continue;
      const selectedMesh = new THREE.Mesh(geom, mat);
      selectedMesh.userData.surface = name;
      selectedMesh.castShadow = name === "Optical_Diffuser";
      selectedMesh.receiveShadow = true;
      this.model.add(selectedMesh);
      // Only the shell, edge and fasteners remain visible within tightly packed rows.
      // Keep sub-millimetre optical/typographic geometry on the extracted cassette.
      if (
        ![
          "Frosted_Polymer",
          "Ivory_Edges",
          "Titanium_Fasteners",
          "Index_Inlay",
          "Optical_Diffuser",
        ].includes(name)
      ) {
        this.surfaceEntries.set(name, {
          high: mat,
          dayHigh: snapshotSurface(mat),
        });
        this.appearance.register(name, mat);
        continue;
      }
      const arrayMat = mat.clone();
      if (name === "Frosted_Polymer") {
        arrayMat.transmission = 0.78;
        if (this.lightingLook === "refined") {
          // Longer oblique paths pick up the warm body tint, while the thin
          // edges and the extracted clear cover retain a brighter response.
          arrayMat.thickness = 0.28;
          arrayMat.attenuationColor.set("#d4c7b4");
          arrayMat.attenuationDistance = 1.2;
        }
        arrayMat.transparent = false;
        arrayMat.color.set("#fff7ed");
        arrayMat.onBeforeCompile = (shader) => {
          shader.uniforms.archiveTintLow = this.appearance.tintLow;
          shader.uniforms.archiveTintHigh = this.appearance.tintHigh;
          shader.vertexShader =
            "varying float vPanelHeight;\n" + shader.vertexShader;
          shader.vertexShader = shader.vertexShader.replace(
            "#include <begin_vertex>",
            "#include <begin_vertex>\nvPanelHeight = position.y / 3.7;",
          );
          shader.fragmentShader =
            "varying float vPanelHeight;\nuniform vec3 archiveTintLow;\nuniform vec3 archiveTintHigh;\n" +
            shader.fragmentShader;
          shader.fragmentShader = shader.fragmentShader.replace(
            "#include <color_fragment>",
            "#include <color_fragment>\ndiffuseColor.rgb *= mix(archiveTintLow, archiveTintHigh, smoothstep(0.1, 1.0, vPanelHeight));",
          );
        };
        arrayMat.roughness = 0.28;
        arrayMat.clearcoat = 0.32;
        arrayMat.clearcoatRoughness = 0.22;
        arrayMat.ior = 1.46;
      }
      if (name === "Optical_Diffuser") arrayMat.color.set("#806447");
      if (name === "Ivory_Edges") {
        arrayMat.transmission = 0;
        arrayMat.color.set(
          this.lightingLook === "refined" ? "#dcc9b0" : "#fff5e9",
        );
        arrayMat.roughness = 0.38;
      }
      if (name === "Index_Inlay") {
        arrayMat.color.set("#e4d6c5");
        arrayMat.metalness = 0.05;
        arrayMat.clearcoat = 0.22;
        arrayMat.clearcoatRoughness = 0.24;
        arrayMat.ior = 1.46;
      }
      this.surfaceEntries.set(name, {
        high: mat,
        low: arrayMat,
        dayHigh: snapshotSurface(mat),
        dayLow: snapshotSurface(arrayMat),
      });
      this.appearance.register(name, mat, arrayMat);
      const inst = new THREE.InstancedMesh(geom, arrayMat, count);
      inst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      inst.castShadow = name === "Optical_Diffuser";
      inst.receiveShadow = true;
      inst.frustumCulled = false;
      this.instances.push(inst);
      this.scene.add(inst);
    }
    this.labelCanvas.width = 1024;
    this.labelCanvas.height = 440;
    /* 封面标签板：加在 label 之前，保证 label 仍然是最后一个子节点
       （select() 里换选时按"最后一个子节点"复制标签，顺序不能变）。
       正面标签板 z 约 0.246，这里放 0.252。 */
    this.coverCanvas.width = 1536;
    this.coverCanvas.height = 1216;
    this.coverTexture = new THREE.CanvasTexture(this.coverCanvas);
    this.coverTexture.colorSpace = THREE.SRGBColorSpace;
    this.coverTexture.anisotropy =
      this.renderer.capabilities.getMaxAnisotropy();
    const coverPlate = new THREE.Mesh(
      new THREE.PlaneGeometry(3.62, 2.87),
      new THREE.MeshBasicMaterial({
        map: this.coverTexture,
        toneMapped: false,
        transparent: true,
        depthWrite: false,
      }),
    );
    coverPlate.name = "cover-plate";
    coverPlate.position.set(0.05, 1.86, 0.252);
    this.model.add(coverPlate);
    this.drawCover();
    this.labelTexture = new THREE.CanvasTexture(this.labelCanvas);
    this.labelTexture.colorSpace = THREE.SRGBColorSpace;
    this.labelTexture.anisotropy =
      this.renderer.capabilities.getMaxAnisotropy();
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(0.99, 0.46),
      new THREE.MeshBasicMaterial({
        map: this.labelTexture,
        toneMapped: false,
        transparent: true,
        depthWrite: false,
      }),
    );
    label.position.set(-1.36, 3.04, 0.255);
    this.model.add(label);
    this.appearance.prepare(this.model);
    this.appearance.apply(this.model, 0);
    this.drawLabel(0);
    this.scene.add(this.model);
    this.model.position.copy(this.positions[this.selectedSlot]);
    this.loaded = true;
    /* 载入完成后再套一次当前主题 / 画质档位：刚进页面就可能是夜间 + 性能档 */
    this.applyMaterialLook();
    this.syncSpotLight();
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.abort();
    this.coverSeq++;
    this.labelMark.onload = null;
    if (this.hoverRaf) {
      cancelAnimationFrame(this.hoverRaf);
      this.hoverRaf = 0;
    }
    for (const old of this.outgoing) this.disposeCard(old.group);
    this.outgoing = [];
    this.appearance.dispose(this.model);
    // Only resources owned by this.scene are released; the shared
    // assemblyTemplate lives outside the scene and is never touched here.
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const textures = new Set<THREE.Texture>();
    this.scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      if (object.geometry) geometries.add(object.geometry);
      const entries = Array.isArray(object.material)
        ? object.material
        : [object.material];
      for (const entry of entries) {
        if (!entry) continue;
        materials.add(entry);
        for (const value of Object.values(entry)) {
          if (value instanceof THREE.Texture) textures.add(value);
        }
      }
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    for (const texture of textures) texture.dispose();
    /* 星空是 Points，不在上面只认 Mesh 的遍历里；聚光灯自带 dispose */
    this.stars.geometry.dispose();
    (this.stars.material as THREE.Material).dispose();
    this.spot.dispose();
    for (const pass of this.composer.passes) {
      (pass as { dispose?: () => void }).dispose?.();
    }
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss?.();
    this.renderer.domElement.remove();
    this.scene.clear();
    this.instances.length = 0;
    this.positions.length = 0;
    this.cells.length = 0;
    this.pulses.length = 0;
  }

  private assemblyTemplate?: Promise<THREE.Group>;
  async createAssemblyModel() {
    this.assemblyTemplate ??= new GLTFLoader()
      .loadAsync("/assets/archive-assembly.glb")
      .then((gltf) => {
        gltf.scene.updateMatrixWorld(true);
        return gltf.scene;
      })
      .catch((error) => {
        this.assemblyTemplate = undefined;
        throw error;
      });
    const template = await this.assemblyTemplate;
    const model = new THREE.Group();
    const meshes: THREE.Mesh[] = [];
    template.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const name = (object.material as THREE.Material).name.replace(
        /\.\d+$/,
        "",
      );
      /* ★ 材质必须 clone，不能直接拿模板的引用：
         这份模板缓存在 this.assemblyTemplate 里、第二次打开 360° 会再遍历一遍，
         而 dispose() 会 dispose 掉每个 mesh 的材质 —— 直接把模板材质传下去，
         第一次关闭就把模板材质连它的 shader program 一起释放了，
         再打开只能全量重编译（切一下卡一下，正是"二次打开变卡"的来源）。
         数组材质（多 material 的 mesh）也要逐项 clone，否则还是共享。 */
      const source = object.material;
      const material = Array.isArray(source)
        ? source.map((entry) => entry.clone())
        : source.clone();
      const mesh = new THREE.Mesh(
        object.geometry.clone().applyMatrix4(object.matrixWorld),
        material,
      );
      mesh.userData.surface = name;
      mesh.userData.assemblyPart = object.userData.assemblyPart;
      model.add(mesh);
      meshes.push(mesh);
    });
    this.appearance.prepare(model);
    this.appearance.apply(model, 1);
    this.appearance.setClarity(model, this.decryption.clarity);
    const canvas = document.createElement("canvas");
    canvas.width = this.labelCanvas.width;
    canvas.height = this.labelCanvas.height;
    canvas.getContext("2d")!.drawImage(this.labelCanvas, 0, 0);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(0.99, 0.46),
      new THREE.MeshBasicMaterial({
        map: texture,
        toneMapped: false,
        transparent: true,
        depthWrite: false,
      }),
    );
    label.position.set(-1.36, 3.04, 0.255);
    label.userData.assemblyPart = "cover";
    model.add(label);
    meshes.push(label);
    return {
      model,
      setClarity: (value: number) => this.appearance.setClarity(model, value),
      dispose: () => {
        for (const mesh of meshes) {
          mesh.geometry.dispose();
          /* 上面每个 mesh 拿到的都是自己的材质克隆，数组材质也一样 —— 
             所以这里可以放心一次全释放，不会波及缓存模板。 */
          for (const entry of Array.isArray(mesh.material)
            ? mesh.material
            : [mesh.material])
            entry.dispose();
        }
        texture.dispose();
      },
    };
  }
  setMode(mode: "hidden" | "archive" | "detail") {
    if (mode === "detail") this.decryption.enter(this.scanBlend > .9 && this.decryption.clarity > .999);
    else this.decryption.leave();
    if (mode === "hidden") this.decryption.select();
    if (mode !== "archive") this.pendingPulse = null;
    this.looping = mode !== "hidden";
    if (!this.looping) {
      const canonical = fileLocation(fileAtSlot(this.selectedSlot));
      this.selectedCell = { lane: canonical.lane, row: canonical.row };
      this.coordinateOrigin = { lane: 0, row: 0 };
      for (const old of this.outgoing) this.disposeCard(old.group);
      this.outgoing = [];
    }
    this.lastInteraction = this.clock;
    this.targetReveal = mode === "hidden" ? 0 : 1;
    this.targetDetail = mode === "detail" ? 1 : 0;
    this.dragging = false;
    if (mode !== "detail") {
      this.targetRotation = 0;
      if (this.rotation !== 0) this.returnY = this.model.position.y;
    } else this.returnY = null;
  }
  setReduced(value: boolean) {
    this.reduced = value;
  }
  setQuality(value: RenderQuality | boolean) {
    const quality =
      typeof value === "boolean"
        ? normalizeQuality(undefined, value)
        : normalizeQuality(value);
    const key = JSON.stringify(quality);
    if (this.appliedQuality === key) return;
    this.appliedQuality = key;
    this.quality = quality;
    /* 质感深浅跟随画质档位（performance → lite，original → standard，high/ultra → full） */
    const nextTier = detailTierFor(quality);
    if (nextTier !== this.materialTier) {
      this.materialTier = nextTier;
      this.syncSpotLight();
      this.applyMaterialLook();
    }
    const aoSamples = quality.aoSamples;
    if (aoSamples > 0) {
      if (!this.aoActive || aoSamples !== this.aoKernelSize) {
        const old = this.ao;
        if (old) {
          this.composer.removePass(old);
          old.dispose();
        }
        const ao = createSoftAoPass(
          this.scene,
          this.camera,
          1,
          1,
          aoSamples,
        );
        const renderIndex = this.composer.passes.findIndex(
          (pass) => pass instanceof RenderPass,
        );
        if (renderIndex >= 0) this.composer.insertPass(ao, renderIndex + 1);
        this.ao = ao;
        this.aoActive = renderIndex >= 0;
        this.aoKernelSize = aoSamples;
      }
    } else if (this.aoActive) {
      const old = this.ao;
      if (old) {
        this.composer.removePass(old);
        old.dispose();
      }
      this.ao = null;
      this.aoActive = false;
    }
    if (quality.depthOfField > 0) {
      if (!this.bokehActive) {
        const bokeh = new BokehPass(this.scene, this.camera, {
          focus: 25,
          aperture: 0.0018,
          maxblur: 0.011,
        });
        const outputIndex = this.composer.passes.findIndex(
          (pass) => pass instanceof OutputPass,
        );
        if (outputIndex >= 0) this.composer.insertPass(bokeh, outputIndex);
        this.bokeh = bokeh;
        this.bokehActive = outputIndex >= 0;
      }
    } else if (this.bokehActive) {
      const old = this.bokeh;
      if (old) {
        this.composer.removePass(old);
        old.dispose();
      }
      this.bokeh = null;
      this.bokehActive = false;
    }
    if (quality.antialias === "smaa") {
      if (!this.smaaActive) {
        const smaa = new SMAAPass();
        const outputIndex = this.composer.passes.findIndex(
          (pass) => pass instanceof OutputPass,
        );
        if (outputIndex >= 0) this.composer.insertPass(smaa, outputIndex);
        this.smaa = smaa;
        this.smaaActive = outputIndex >= 0;
      }
      if (this.smaa) this.smaa.enabled = true;
    } else if (this.smaaActive) {
      const old = this.smaa;
      if (old) {
        this.composer.removePass(old);
        old.dispose();
      }
      this.smaa = null;
      this.smaaActive = false;
    }
    this.renderer.shadowMap.enabled = quality.shadows > 0;
    const size = Math.min(
      quality.shadows || 1024,
      this.renderer.capabilities.maxTextureSize,
    );
    if (this.light.shadow.mapSize.x !== size) {
      this.light.shadow.map?.dispose();
      this.light.shadow.map = null;
      this.light.shadow.mapSize.set(size, size);
    }
    this.light.shadow.needsUpdate = true;
    applyTextureQuality(this.scene, this.renderer, quality);
    this.resize();
  }
  private cellPosition(cell: ArchiveCell) {
    return new THREE.Vector3(
      (cell.lane - 2) * COLUMN_SPACING,
      -4.6,
      (cell.row - 15.5) * ROW_SPACING,
    );
  }
  private rebaseCoordinates() {
    // Periodically reduce the logical coordinates while preserving every
    // relative position, spring velocity, ripple and idle phase.
    const shift = {
      lane:
        Math.abs(this.selectedCell.lane) > 2048
          ? Math.round((this.selectedCell.lane - 2) / 5) * 5
          : 0,
      row:
        Math.abs(this.selectedCell.row) > 2048
          ? Math.floor((this.selectedCell.row - 12) / 8) * 8
          : 0,
    };
    if (!shift.lane && !shift.row) return;
    this.selectedCell.lane -= shift.lane;
    this.selectedCell.row -= shift.row;
    this.coordinateOrigin.lane += shift.lane;
    this.coordinateOrigin.row += shift.row;
    this.laneFocus.value -= shift.lane;
    this.shoulder.value -= shift.row;
    this.columnCamera.value -= shift.lane * COLUMN_SPACING;
    this.rail.value += shift.row * ROW_SPACING;
    for (const old of this.outgoing) {
      old.cell.lane -= shift.lane;
      old.cell.row -= shift.row;
    }
    for (const pulse of this.pulses) {
      pulse.lane -= shift.lane;
      pulse.row -= shift.row;
    }
    if (this.pendingPulse) {
      this.pendingPulse.lane -= shift.lane;
      this.pendingPulse.row -= shift.row;
    }
  }
  /** 释放一张"收回中的卡片"克隆体。
      几何是 this.model.clone(true) 共享来的（同一批 BufferGeometry），**绝不 dispose**，
      放了主模型就没得画。能放的是 prepare() 克隆出来的材质，以及 select() 给这张卡片
      单独烤的两张 CanvasTexture（正面标签 / 封面板）—— 后者漏掉的正是显存碎片。 */
  private disposeCard(group: THREE.Group) {
    this.scene.remove(group);
    group.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      for (const entry of Array.isArray(child.material)
        ? child.material
        : [child.material]) {
        const map = (entry as THREE.MeshBasicMaterial).map;
        if (map && map !== this.coverTexture && map !== this.labelTexture)
          map.dispose();
      }
    });
    this.appearance.dispose(group);
  }
  select(index: number, navigation?: ArchiveNavigation) {
    this.lastInteraction = this.clock;
    const next = fileLocation(index).slot;
    const canonical = fileLocation(index);
    const cell = this.looping
      ? selectionCell(index, this.selectedCell, navigation)
      : { lane: canonical.lane, row: canonical.row };
    const changed = !sameCell(cell, this.selectedCell);
    if (this.looping && changed && this.loaded && this.lift.value > 0.0001) {
      const group = this.model.clone(true);
      this.appearance.prepare(group);
      const label = group.children[group.children.length - 1] as THREE.Mesh;
      const canvas = document.createElement("canvas");
      canvas.width = 1024;
      canvas.height = 440;
      canvas.getContext("2d")!.drawImage(this.labelCanvas, 0, 0);
      const map = new THREE.CanvasTexture(canvas);
      map.colorSpace = THREE.SRGBColorSpace;
      label.material = new THREE.MeshBasicMaterial({
        map,
        toneMapped: false,
        transparent: true,
        depthWrite: false,
      });
      /* 收回中的那张卡片要留住它自己的封面：给它的封面标签板也复制一份画布，
         否则克隆体共用同一张纹理，换曲时旧卡片上的封面会跟着变。 */
      const coverPlate = group.getObjectByName("cover-plate") as THREE.Mesh | undefined;
      if (coverPlate) {
        const coverCopy = document.createElement("canvas");
        coverCopy.width = this.coverCanvas.width;
        coverCopy.height = this.coverCanvas.height;
        coverCopy.getContext("2d")!.drawImage(this.coverCanvas, 0, 0);
        const coverMap = new THREE.CanvasTexture(coverCopy);
        coverMap.colorSpace = THREE.SRGBColorSpace;
        coverPlate.material = new THREE.MeshBasicMaterial({
          map: coverMap,
          toneMapped: false,
          transparent: true,
          depthWrite: false,
        });
      }
      this.appearance.apply(group, ease(this.lift.value / 0.4));
      this.appearance.setClarity(group, this.decryption.clarity);
      this.scene.add(group);
      this.outgoing.push({
        group,
        slot: this.selectedSlot,
        cell: { ...this.selectedCell },
        lift: { ...this.lift },
        returnY: group.rotation.y !== 0 ? group.position.y : null,
        clarity: this.decryption.clarity,
      });
      /* ★ 上限 4 张。卡片在下落途中被点回来时要"复活"（下面的 returning 分支），
         所以不能一推完就扔；但一路点下去不回头时这个数组只会一直变长，
         而每张卡片都攥着一整套材质克隆 + 1024×440 的标签纹理 + 1536×1216 的封面纹理
         —— 攒十几张就是实打实的显存。超限立刻释放最旧那张。 */
      while (this.outgoing.length > 4) {
        const stale = this.outgoing.shift()!;
        this.disposeCard(stale.group);
      }
      this.lift.value = 0;
      this.lift.velocity = 0;
    }
    this.selectedSlot = next;
    this.selectedCell = cell;
    if (changed) {
      this.decryption.select();
      this.rotation = 0;
      this.returnY = null;
    }
    const returning = this.outgoing.findIndex((o) => sameCell(o.cell, cell));
    if (returning >= 0) {
      const o = this.outgoing[returning];
      this.lift = { ...o.lift };
      this.rotation = o.group.rotation.y;
      this.returnY = o.returnY;
      this.decryption.select(o.clarity);
      this.disposeCard(o.group);
      this.outgoing.splice(returning, 1);
    }
    if (this.deferSelectionPulse) {
      this.pendingPulse = this.looping ? { ...cell } : null;
    } else this.emitPulse(cell);
    this.targetRotation = 0;
    this.drawLabel(index);
  }
  private emitPulse(cell: ArchiveCell) {
    this.pulses.push({ ...cell, time: this.clock });
    this.pulses = this.pulses.slice(-6);
  }
  /** 把当前曲目的封面与信息印到正面标签板上（cover 为 data URL 或 null）。 */
  setCover(cover: string | null, meta: { no: string; title: string; artist: string; album: string }) {
    this.coverMeta = meta;
    /* ★ 请求序号。切歌时封面是异步解码的，上一张的 onload 经常比本张晚到 ——
       回调里不校验就写 this.coverImage，快切几首之后大标签板上印的是**上一首**的封面
       （档案编号已经换成新的，图还是旧的，看起来就是"封面错配"）。
       这里每次调用自增，回调只认自己那一张，序号对不上直接丢弃。 */
    const seq = ++this.coverSeq;
    if (!cover) {
      this.coverImage = undefined;
      this.drawCover();
      return;
    }
    if (this.coverImage && this.coverImage.src === cover) return;
    const img = new Image();
    img.onload = () => {
      if (seq !== this.coverSeq) return;
      this.coverImage = img;
      this.drawCover();
    };
    img.onerror = () => {
      if (seq !== this.coverSeq) return;
      this.coverImage = undefined;
      this.drawCover();
    };
    img.src = cover;
  }
  /** 按字符宽度折行，最多 lines 行，超出补省略号。 */
  private wrapText(
    c: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    maxWidth: number,
    lineHeight: number,
    lines = 2,
  ) {
    const chars = [...(text || "")];
    let line = "";
    let row = 0;
    for (let i = 0; i < chars.length; i++) {
      const next = line + chars[i];
      if (c.measureText(next).width > maxWidth && line) {
        c.fillText(row === lines - 1 ? line.slice(0, -1) + "…" : line, x, y + row * lineHeight);
        row++;
        if (row >= lines) return;
        line = chars[i];
      } else line = next;
    }
    if (line) c.fillText(line, x, y + row * lineHeight);
  }
  private drawCover() {
    const c = this.coverCanvas.getContext("2d");
    if (!c) return;
    const W = this.coverCanvas.width;
    const H = this.coverCanvas.height;
    const g = this.coverMeta;
    /* 夜间「月影」：正面贴纸换成半透深海蓝玻璃卡面（冷白主字 + 月光金编号），
       四周羽化融进磨砂磁带壳里，不再切出硬邦邦的深黑矩形；日间保持原来的暖纸色不变。 */
    const night = this.themeDark;
    const paper = night ? "rgba(14, 26, 44, 0.56)" : "#e6e2d9";
    const ink = night ? "#e9eef2" : "#171713";
    const sub = night ? "#9caabd" : "#878476";
    const accent = night ? "#d9ad7d" : "#171713";
    const frame = night ? "rgba(176, 204, 232, 0.24)" : "#171713";
    const hairline = night ? "rgba(176, 204, 232, 0.24)" : "#cdc7bb";
    const meta = night ? "#9caabd" : "#5a584e";
    const emptyPaper = night ? "#17263a" : paper;
    const emptyInk = night ? "#5b7696" : "#9a9487";
    /* 夜间贴纸内容向内收 8%：文字与框线全部落在四周 4% 羽化带以内的不透明芯里 */
    const inset = night ? 0.92 : 1;
    c.clearRect(0, 0, W, H);
    c.fillStyle = paper;
    c.fillRect(0, 0, W, H);
    c.save();
    if (night) {
      c.translate(W / 2, H / 2);
      c.scale(inset, inset);
      c.translate(-W / 2, -H / 2);
    }
    c.fillStyle = frame;
    c.fillRect(34, 34, W - 68, 6);
    c.fillRect(34, H - 40, W - 68, 6);
    /* 左上角被标牌（label，约盖住画布左上 x<380、y<206）压住，品牌标题右移进安全区 */
    c.fillStyle = ink;
    c.font = "bold 54px MiSans";
    c.fillText("RHINE LAB, LLC.", 400, 120);
    c.fillStyle = sub;
    c.font = "30px MiSans";
    c.fillText("MUSIC ARCHIVE ／ 曲目标签", 402, 164);
    const box = { x: 46, y: 214, s: 690 };
    c.fillStyle = hairline;
    c.fillRect(box.x - 6, box.y - 6, box.s + 12, box.s + 12);
    if (this.coverImage) {
      const img = this.coverImage;
      const scale = Math.max(box.s / img.width, box.s / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      c.save();
      c.beginPath();
      c.rect(box.x, box.y, box.s, box.s);
      c.clip();
      c.drawImage(img, box.x + (box.s - dw) / 2, box.y + (box.s - dh) / 2, dw, dh);
      c.restore();
    } else {
      c.fillStyle = emptyPaper;
      c.fillRect(box.x, box.y, box.s, box.s);
      c.fillStyle = emptyInk;
      c.font = "bold 200px MiSans";
      c.textAlign = "center";
      c.fillText("♪", box.x + box.s / 2, box.y + box.s / 2 + 70);
      c.textAlign = "left";
    }
    const tx = box.x + box.s + 56;
    const tw = W - tx - 46;
    c.fillStyle = sub;
    c.font = "30px MiSans";
    c.fillText("TRACK", tx, 258);
    c.fillStyle = accent;
    c.font = "bold 104px MiSans";
    c.fillText("NO." + g.no, tx, 358);
    c.fillStyle = ink;
    c.font = "bold 58px MiSans";
    this.wrapText(c, g.title, tx, 456, tw, 68, 2);
    c.fillStyle = meta;
    c.font = "40px MiSans";
    this.wrapText(c, g.artist, tx, 626, tw, 50, 1);
    c.fillStyle = sub;
    c.font = "32px MiSans";
    this.wrapText(c, g.album, tx, 692, tw, 42, 2);
    if (this.labelMark.complete && this.labelMark.naturalWidth) {
      /* 品牌标识是深墨线条的 SVG；夜间卡面是深蓝底，先反色再画，画完立刻恢复上下文 */
      if (night) {
        c.save();
        c.filter = "invert(1) brightness(1.15)";
        c.drawImage(this.labelMark, tx, 850, 200, 94);
        c.restore();
      } else c.drawImage(this.labelMark, tx, 850, 200, 94);
    }
    c.restore();
    const sampleBox = night
      ? {
          x: Math.round(W / 2 + (box.x - W / 2) * inset),
          y: Math.round(H / 2 + (box.y - H / 2) * inset),
          s: Math.round(box.s * inset),
        }
      : box;
    this.coverSample = this.sampleCoverBox(c, sampleBox);
    if (night) this.featherSticker(c, W, H);
    if (this.coverTexture) this.coverTexture.needsUpdate = true;
  }
  /** 夜间贴纸边缘羽化：四周 4% 从 alpha 1 用 smoothstep 渐隐到 0，边界自然融进磁带壳。 */
  private featherSticker(c: CanvasRenderingContext2D, W: number, H: number) {
    const fx = W * 0.04;
    const fy = H * 0.04;
    /* destination-in 会按源 alpha 乘掉画布：每次铺满整张画布，只把对应的那条边压淡 */
    const edges: [number, number, number, number, number, number][] = [
      [0, 0, 0, H, fy, H],
      [0, H, 0, 0, fy, H],
      [0, 0, W, 0, fx, W],
      [W, 0, 0, 0, fx, W],
    ];
    c.save();
    c.globalCompositeOperation = "destination-in";
    for (const [x0, y0, x1, y1, f, len] of edges) {
      const gr = c.createLinearGradient(x0, y0, x1, y1);
      for (let i = 0; i <= 8; i++) {
        const u = i / 8;
        const s = u * u * (3 - 2 * u);
        gr.addColorStop((f / len) * u, `rgba(0,0,0,${s})`);
      }
      gr.addColorStop(1, "rgba(0,0,0,1)");
      c.fillStyle = gr;
      c.fillRect(0, 0, W, H);
    }
    c.restore();
  }
  /** 取封面方块的平均色（16×16 抽样），既能自检，也不会每帧扫 190 万像素。 */
  private sampleCoverBox(c: CanvasRenderingContext2D, box: { x: number; y: number; s: number }) {
    try {
      const data = c.getImageData(box.x, box.y, box.s, box.s).data;
      const step = Math.max(1, Math.floor(box.s / 16));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = 0; y < box.s; y += step) {
        for (let x = 0; x < box.s; x += step) {
          const i = (y * box.s + x) * 4;
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          n++;
        }
      }
      return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
    } catch {
      return [0, 0, 0];
    }
  }
  private drawLabel(index: number) {
    this.labelIndex = index;
    if (!this.labelTexture) return;
    const c = this.labelCanvas.getContext("2d")!;
    const W = this.labelCanvas.width;
    const H = this.labelCanvas.height;
    /* 与 drawCover 同一套日 / 夜配色：夜间半透深海蓝玻璃卡面，冷白主字，编号用月光金 */
    const night = this.themeDark;
    const paper = night ? "rgba(14, 26, 44, 0.56)" : "#e6e2d9";
    const ink = night ? "#e9eef2" : "#171713";
    const sub = night ? "#9caabd" : "#878476";
    const accent = night ? "#d9ad7d" : "#171713";
    const frame = night ? "rgba(176, 204, 232, 0.24)" : "#171713";
    const hairline = night ? "rgba(176, 204, 232, 0.24)" : "#171713";
    const badgeBg = night ? "rgba(176, 204, 232, 0.18)" : frame;
    const badgeInk = night ? "#e9eef2" : "#eee9de";
    c.clearRect(0, 0, W, H);
    c.fillStyle = paper;
    c.fillRect(0, 0, W, H);
    c.save();
    if (night) {
      c.translate(W / 2, H / 2);
      c.scale(0.92, 0.92);
      c.translate(-W / 2, -H / 2);
    }
    c.fillStyle = frame;
    c.fillRect(12, 12, 1000, 6);
    c.fillStyle = hairline;
    c.fillRect(12, 419, 1000, 3);
    c.fillStyle = ink;
    c.font = "bold 81px MiSans";
    c.fillText("RHINE LAB, LLC.", 22, 116);
    c.font = "32px MiSans";
    c.fillStyle = sub;
    c.fillText("INTERNAL DATABASE", 25, 174);
    c.fillStyle = accent;
    c.font = "bold 130px MiSans";
    c.fillText("NO." + String(index + 1).padStart(3, "0"), 22, 360);
    c.fillStyle = badgeBg;
    c.fillRect(782, 32, 221, 39);
    c.fillStyle = badgeInk;
    c.font = "24px MiSans";
    c.fillText("R L / I S", 809, 61);
    c.fillStyle = ink;
    c.font = "bold 64px MiSans";
    c.fillText("INFO", 830, 143);
    if (night) {
      c.save();
      c.filter = "invert(1) brightness(1.15)";
      c.drawImage(this.labelMark, 790, 242, 210, 98);
      c.restore();
    } else c.drawImage(this.labelMark, 790, 242, 210, 98);
    c.restore();
    if (night) this.featherSticker(c, W, H);
    this.labelTexture.needsUpdate = true;
  }
  resize() {
    const w = this.container.clientWidth,
      h = this.container.clientHeight;
    this.cachedRect = null;
    const dimensions = resizeQuality(
      this.renderer,
      this.composer,
      this.container,
      this.quality,
    );
    if (this.ao && this.aoActive) {
      this.ao.setSize(
        Math.max(1, Math.floor(dimensions.width * this.quality.aoResolution)),
        Math.max(1, Math.floor(dimensions.height * this.quality.aoResolution)),
      );
    }
    const degenerate = w === 0 || h === 0;
    const aoActive = this.aoActive && !degenerate && this.ao !== null;
    this.container.dataset.renderQuality = JSON.stringify({
      ...JSON.parse(this.container.dataset.renderQuality!),
      aoSamples: this.aoActive ? this.aoKernelSize : 0,
      aoWidth: aoActive ? this.ao!.width : 0,
      aoHeight: aoActive ? this.ao!.height : 0,
      shadows: this.renderer.shadowMap.enabled
        ? this.light.shadow.mapSize.x
        : 0,
      depthOfField: this.bokehActive ? this.quality.depthOfField : 0,
    });
    this.camera.aspect = w > 0 && h > 0 ? w / h : 16 / 9;
    this.camera.updateProjectionMatrix();
  }
  private updateHover = () => {
    this.hoverRaf = 0;
    if (this.disposed) return;
    if (this.reveal < 0.8 || this.detail > 0.2 || !this.loaded) return;
    const canvas = this.renderer.domElement;
    const r = (this.cachedRect ??= canvas.getBoundingClientRect());
    this.cursor.set(
      ((this.hoverX - r.left) / r.width) * 2 - 1,
      (-(this.hoverY - r.top) / r.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.cursor, this.camera);
    const hit = this.raycaster.intersectObjects(
      [this.instances[0], this.model],
      true,
    )[0];
    const cursor = hit ? "pointer" : "default";
    if (cursor !== this.lastCursor) {
      this.lastCursor = cursor;
      canvas.style.cursor = cursor;
    }
    const hovered = hit
      ? hit.instanceId !== undefined
        ? fileAtCell(this.cells[hit.instanceId])
        : fileAtSlot(this.selectedSlot)
      : null;
    if (hovered !== this.lastHover) {
      this.lastHover = hovered;
      this.onHover?.(hovered);
    }
  };
  private bindPointer() {
    const canvas = this.renderer.domElement;
    let startX = 0,
      startY = 0;
    canvas.addEventListener("pointerdown", (e) => {
      startX = e.clientX;
      startY = e.clientY;
      if (this.canInspect) {
        this.dragging = true;
        canvas.setPointerCapture(e.pointerId);
      }
    }, { signal: this.listeners.signal });
    canvas.addEventListener("pointermove", (e) => {
      const r = (this.cachedRect ??= canvas.getBoundingClientRect());
      this.pointer.set(
        (e.clientX - r.left) / r.width - 0.5,
        (e.clientY - r.top) / r.height - 0.5,
      );
      if (this.dragging) {
        if (!this.canInspect) {
          this.dragging = false;
          return;
        }
        this.targetRotation = THREE.MathUtils.clamp(
          this.targetRotation + e.movementX * 0.004,
          -0.8,
          0.8,
        );
        return;
      }
      if (this.reveal < 0.8 || this.detail > 0.2 || !this.loaded) return;
      this.hoverX = e.clientX;
      this.hoverY = e.clientY;
      if (!this.hoverRaf) {
        this.hoverRaf = requestAnimationFrame(this.updateHover);
      }
    }, { signal: this.listeners.signal });
    canvas.addEventListener("pointerup", (e) => {
      this.dragging = false;
      if (
        Math.hypot(e.clientX - startX, e.clientY - startY) > 6 ||
        this.reveal < 0.8 ||
        !this.loaded
      )
        return;
      const r = (this.cachedRect ??= canvas.getBoundingClientRect());
      this.cursor.set(
        ((e.clientX - r.left) / r.width) * 2 - 1,
        (-(e.clientY - r.top) / r.height) * 2 + 1,
      );
      this.raycaster.setFromCamera(this.cursor, this.camera);
      const hit = this.raycaster.intersectObjects(
        [this.instances[0], this.model],
        true,
      )[0];
      if (!hit) return;
      const slot =
        hit.instanceId !== undefined
          ? fileAtCell(this.cells[hit.instanceId])
          : fileAtSlot(this.selectedSlot);
      if (!Number.isFinite(slot)) return;
      const cellAt = () =>
        hit.instanceId !== undefined
          ? { ...this.cells[hit.instanceId] }
          : { ...this.selectedCell };
      /* ★ 双击 = 打开档案并播放（用户要求）。单击照旧只走 onSelect（选中），
         两次点击落在**同一档**、间隔 < 400ms 才算双击。
         这一段刻意放在下面"详情里点特写那张就早退"之前：特写那张被打开之后是暂停的，
         双击它正是"打开并播放"最自然的入口，不能被那道闸挡掉。 */
      const now = performance.now();
      const dbl = this.lastClickSlot === slot && now - this.lastClickAt < 400;
      this.lastClickAt = dbl ? 0 : now;
      this.lastClickSlot = dbl ? -1 : slot;
      if (dbl) {
        this.onActivate?.(slot, cellAt());
        return;
      }
      /* ★ 详情展开期间不再整轮挡掉点击。原来这里带一句 `this.detail > 0.2` 就 return，
         于是"先在播放列表里点歌（详情跟着打开）、再去点别的档案"整轮没有反应 ——
         用户反馈的切换失灵。终端那边的 select() 本来就写了"详情里选中 → 退回阵列"，
         这里把这条路上最后一道闸去掉，行为才自洽。
         点在正在特写的那一张上不算"切换"：那多半是想拖拽看它，保持原样。
         ★ 比的是**曲目序号**：fileAtCell / fileAtSlot 返回的都是曲目序号，
         selectedSlot 是阵列槽位（lane*32+row），两者不是一回事。 */
      if (this.detail > 0.2 && slot === fileAtSlot(this.selectedSlot)) return;
      this.onSelect?.(slot, cellAt());
    }, { signal: this.listeners.signal });
    canvas.addEventListener("pointercancel", () => (this.dragging = false), { signal: this.listeners.signal });
    canvas.addEventListener("pointerleave", () => {
      if (this.hoverRaf) {
        cancelAnimationFrame(this.hoverRaf);
        this.hoverRaf = 0;
      }
      this.pointer.set(0, 0);
      this.lastHover = null;
      this.onHover?.(null);
    }, { signal: this.listeners.signal });
  }
  private fieldAt(
    row: number,
    lane: number,
    cinematic: boolean,
    shot: number,
    time: number,
  ) {
    if (cinematic)
      return cinematicField(
        row,
        lane,
        shot,
        this.shoulder.value,
        this.laneFocus.value,
      );
    let height =
      archiveWave(
        row + this.coordinateOrigin.row,
        lane + this.coordinateOrigin.lane,
        this.scanTime,
      ) *
        this.scanBlend +
      idleWave(
        row + this.coordinateOrigin.row,
        lane + this.coordinateOrigin.lane,
        time,
      ) *
        this.idleGain;
    if (!this.reduced) {
      let ripple = 0;
      for (const p of this.pulses) {
        const distance = Math.hypot(row - p.row, (lane - p.lane) * 2.2);
        const age = time - p.time;
        ripple +=
          this.selectionPulse(distance, age) *
          (this.deferSelectionPulse ? rippleEnvelope(distance, age) : 1);
      }
      height += THREE.MathUtils.clamp(ripple, -0.6, 0.6) * this.pulseGain;
    }
    const distance = row - this.shoulder.value;
    return (
      height +
      settlingWave(distance, 26.56) *
        columnStrength(lane, this.laneFocus.value)
    );
  }
  private isHiddenCell(cell: ArchiveCell) {
    if (sameCell(cell, this.selectedCell)) return true;
    for (const o of this.outgoing) {
      if (sameCell(o.cell, cell)) return true;
    }
    return false;
  }
  update(
    time: number,
    cinematic?: { reveal: number; lift: number; zoom: number; time: number },
  ) {
    if (this.disposed || this.contextLost) return;
    const raw = time - this.last;
    const dt = Math.min(Math.max(0, raw), 0.05) || 0.016;
    this.last = time;
    this.clock = time;
    if (!this.loaded) return;
    const blend = 1 - Math.exp(-dt * (this.reduced ? 35 : 2.8));
    this.reveal = cinematic
      ? cinematic.reveal
      : THREE.MathUtils.lerp(this.reveal, this.targetReveal, blend);
    this.rotation = this.targetDetail
      ? THREE.MathUtils.lerp(this.rotation, this.targetRotation, blend)
      : returnStep(this.rotation, dt, this.reduced);
    const shot = cinematic?.time ?? 29.1;
    if (cinematic) {
      this.scanTime = shot;
      this.scanBlend = 1;
    } else {
      this.scanTime += dt;
      this.scanBlend *= Math.exp(-dt * 3);
    }
    if (this.looping && !cinematic) this.rebaseCoordinates();
    const chosen = this.cellPosition(this.selectedCell);
    const selectedRow = this.selectedCell.row;
    const selectedLane = this.selectedCell.lane;
    damp(this.shoulder, selectedRow, this.reduced ? 35 : 5, dt);
    damp(this.laneFocus, selectedLane, this.reduced ? 35 : 4, dt);
    damp(this.columnCamera, chosen.x, this.reduced ? 35 : 3.7, dt);
    damp(
      this.rail,
      cinematic ? 0 : -2.17 - chosen.z,
      this.reduced ? 35 : 3.7,
      dt,
    );
    if (cinematic) {
      this.rail.value = 0;
      this.rail.velocity = 0;
      this.lift.value = extraction(shot);
      this.lift.velocity = 0;
      this.shoulder.value = selectedRow;
      this.laneFocus.value = selectedLane;
      this.laneFocus.velocity = 0;
      this.columnCamera.value = chosen.x;
      this.columnCamera.velocity = 0;
    }
    // Keep the illuminated set near the origin. Lateral navigation is a track
    // movement of the whole array, just like the existing front/back rail.
    const trackX = cinematic ? 0 : this.columnCamera.value;
    const centerLane = this.columnCamera.value / COLUMN_SPACING + 2;
    const centerRow = (-this.rail.value - 2.17) / ROW_SPACING + 15.5;
    for (let i = 0; i < this.positions.length; i++) {
      const cell = this.cells[i];
      if (cinematic || !this.looping) poolCellInto(i, cell);
      else visibleCellInto(i, centerLane, centerRow, cell);
      this.positions[i].set(
        (cell.lane - 2) * COLUMN_SPACING,
        -4.6,
        (cell.row - 15.5) * ROW_SPACING,
      );
    }
    let pulseWrite = 0;
    for (let i = 0; i < this.pulses.length; i++) {
      const p = this.pulses[i];
      if (time - p.time < 3.2) this.pulses[pulseWrite++] = p;
    }
    this.pulses.length = pulseWrite;
    const aligningCopy = this.outgoing.some((o) => o.returnY !== null);
    const idle =
      !cinematic &&
      !this.reduced &&
      this.targetReveal > 0 &&
      !this.targetDetail &&
      this.detail < 0.01 &&
      this.returnY === null &&
      !aligningCopy &&
      time - this.lastInteraction > 2.5;
    this.idleGain = cinematic
      ? 0
      : THREE.MathUtils.lerp(
          this.idleGain,
          idle ? 1 : 0,
          1 - Math.exp(-dt * (idle ? 0.8 : 4)),
        );
    this.pulseGain = THREE.MathUtils.lerp(
      this.pulseGain,
      this.targetDetail || this.returnY !== null || aligningCopy ? 0 : 1,
      1 - Math.exp(-dt * 8),
    );
    const selectedBase =
      chosen.y +
      this.fieldAt(selectedRow, selectedLane, Boolean(cinematic), shot, time);
    if (!cinematic) {
      if (this.returnY !== null && this.rotation !== 0) {
        this.lift.value = this.returnY - selectedBase;
        this.lift.velocity = 0;
      } else {
        this.returnY = null;
        damp(
          this.lift,
          this.targetDetail
            ? INSPECTION_LIFT
            : this.outgoing.some(
                  (o) =>
                    o.returnY !== null &&
                    o.cell.lane === selectedLane &&
                    Math.abs(o.cell.row - selectedRow) < 5,
                )
              ? 0
              : 0.4 * this.targetReveal,
          this.reduced
            ? 35
            : this.deferSelectionPulse &&
                !this.targetDetail &&
                this.lift.value < 0.4
              ? 7.6
              : 4.2,
          dt,
        );
      }
    }
    const cameraTarget = this.targetDetail
      ? ease((this.lift.value - 0.8) / 2.4)
      : this.returnY !== null
        ? this.detail
        : ease((this.lift.value - 0.4) / (INSPECTION_LIFT - 0.4));
    this.detail = cinematic
      ? cinematic.zoom
      : THREE.MathUtils.lerp(this.detail, cameraTarget, blend);
    const detail = this.detail;
    /* 夜间详情：磁带抽出到前景后，把环境反射与半球 / 补光柔和提一档，
       让深海蓝盒体的斜边、棱线与透光层在暗底上仍看得出结构，不再糊成一团死黑。
       拉回阵列（detail → 0）时自动回落，夜间阵列基线保持 setTheme 里的 0.22 / 0.3 / 0.26。 */
    if (this.themeDark) {
      const lift = ease(detail);
      this.scene.environmentIntensity = 0.22 + 0.16 * lift;
      this.hemi.intensity = 0.3 + 0.14 * lift;
      this.fill.intensity = 0.26 + 0.2 * lift;
    }
    this.decryption.update(dt, detail > .78 && this.lift.value > 3.3, this.reduced,
      cinematic ? shot + 5 : undefined);
    this.appearance.apply(this.model, ease(this.lift.value / 0.4));
    this.appearance.setClarity(this.model, this.decryption.clarity);
    // Reference 26.92–27.76: the array travels horizontally into a white field.
    const entry = cinematic ? ease((shot - 21.9) / 0.86) : this.reveal;
    const entranceTime = THREE.MathUtils.clamp((shot - 21.92) / 0.75, 0, 1);
    const entryZ = cinematic
      ? -23 * (1 - entranceTime) ** 2
      : -28 * (1 - entry);
    for (let i = this.outgoing.length - 1; i >= 0; i--) {
      const o = this.outgoing[i];
      const p = this.cellPosition(o.cell);
      const baseY =
        p.y +
        this.fieldAt(o.cell.row, o.cell.lane, Boolean(cinematic), shot, time);
      o.group.rotation.y = returnStep(o.group.rotation.y, dt, this.reduced);
      if (o.returnY !== null) {
        o.lift.value = o.returnY - baseY;
        o.lift.velocity = 0;
        if (o.group.rotation.y === 0) o.returnY = null;
      } else damp(o.lift, 0, this.reduced ? 35 : 4.5, dt);
      o.group.position.set(
        p.x - trackX,
        baseY + o.lift.value,
        p.z + entryZ + this.rail.value,
      );
      const quality = ease(o.lift.value / 0.4);
      this.appearance.apply(o.group, quality);
      o.clarity = this.reduced ? 0 : o.clarity * Math.exp(-dt * 9);
      this.appearance.setClarity(o.group, o.clarity);
      const { row, lane } = o.cell;
      o.group.rotation.x =
        (this.fieldAt(row + 0.5, lane, Boolean(cinematic), shot, time) -
          this.fieldAt(row - 0.5, lane, Boolean(cinematic), shot, time)) *
        0.024 *
        (1 - detail) *
        (1 - quality);
      if (o.lift.value < 0.0001 && Math.abs(o.group.rotation.y) < 0.0001) {
        this.scene.remove(o.group);
        this.appearance.dispose(o.group);
        this.outgoing.splice(i, 1);
      }
    }
    if (
      this.pendingPulse &&
      !cinematic &&
      !this.targetDetail &&
      this.targetReveal
    ) {
      const selectedY = selectedBase + this.lift.value;
      const oldCardsLower = this.outgoing.every(
        (old) =>
          old.cell.lane !== selectedLane ||
          Math.abs(old.cell.row - selectedRow) > 4 ||
          old.group.position.y + 0.015 < selectedY,
      );
      // The new file causes the wave: finish most of its rise and let nearby
      // outgoing files get below it before starting the outward pulse.
      if (this.lift.value >= 0.35 && this.returnY === null && oldCardsLower) {
        if (!this.reduced) this.emitPulse(this.pendingPulse);
        this.pendingPulse = null;
      }
    }
    // Resolve returning copies before restoring their array instances, avoiding
    // a missing file for one frame at the ownership handoff.
    for (let i = 0; i < this.positions.length; i++) {
      const p = this.positions[i];
      const { row, lane } = this.cells[i];
      const slope =
        this.fieldAt(row + 0.5, lane, Boolean(cinematic), shot, time) -
        this.fieldAt(row - 0.5, lane, Boolean(cinematic), shot, time);
      this.dummy.position.set(
        p.x - trackX,
        p.y + this.fieldAt(row, lane, Boolean(cinematic), shot, time),
        p.z + entryZ + this.rail.value,
      );
      this.dummy.rotation.set(slope * 0.024 * (1 - detail), 0, 0);
      this.dummy.scale.setScalar(
        this.isHiddenCell(this.cells[i]) ||
          ((cinematic || !this.looping) && i >= 160)
          ? 0
          : 1,
      );
      this.dummy.updateMatrix();
      for (const inst of this.instances) inst.setMatrixAt(i, this.dummy.matrix);
    }
    for (const inst of this.instances) inst.instanceMatrix.needsUpdate = true;
    this.model.position.set(
      chosen.x - trackX,
      chosen.y +
        this.fieldAt(selectedRow, selectedLane, Boolean(cinematic), shot, time) +
        this.lift.value,
      chosen.z + entryZ + this.rail.value,
    );
    this.updateSpotlight(dt);
    // Extraction only changes elevation. Reframing belongs to the camera.
    this.model.rotation.set(
      (this.fieldAt(
        selectedRow + 0.5,
        selectedLane,
        Boolean(cinematic),
        shot,
        time,
      ) -
        this.fieldAt(
          selectedRow - 0.5,
          selectedLane,
          Boolean(cinematic),
          shot,
          time,
        )) *
        0.024 *
        (1 - detail) *
        (1 - ease(this.lift.value / 0.4)),
      cinematic ? 0 : this.rotation,
      0,
    );
    // Measured from frame 787: X edge (382,-204), adjacent row (78,38).
    // The label vertical edge constrains height; the file base is occluded.
    // Do not calibrate field of view from the visible fragment of a file.
    const orbit = ease((shot - 22.6) / 1.6);
    const settle = ease((shot - 24.25) / 2.25);
    const yaw = THREE.MathUtils.degToRad(89 - 22 * orbit - 8 * settle);
    const elevation = THREE.MathUtils.degToRad(
      3 + 40 * ease((shot - 21.96) / 0.22) - 8 * orbit - 16 * settle,
    );
    const span = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(10.8, 10.3, orbit),
      7.33,
      settle,
    );
    const distance = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(28 + 7 * orbit, 140, settle),
      72,
      detail,
    );
    const cameraAim = this._tmpB.set(
      -1.091,
      THREE.MathUtils.lerp(-2.55 + 0.4 * orbit, -0.045, settle),
      THREE.MathUtils.lerp(2.48, 0.481, settle),
    );
    const viewDirection = this._tmpA.set(
      -Math.sin(yaw) * Math.cos(elevation),
      Math.sin(elevation),
      Math.cos(yaw) * Math.cos(elevation),
    );
    if (cinematic) {
      const earlyTurn = ease((shot - 27.3) / 1.3);
      const finalTurn = ease((shot - 28.6) / 5.4);
      const shotYaw =
        yaw - THREE.MathUtils.degToRad(9 * earlyTurn + 32 * finalTurn);
      const shotElevation =
        elevation - THREE.MathUtils.degToRad(1.5 * earlyTurn + 3.7 * finalTurn);
      viewDirection.set(
        -Math.sin(shotYaw) * Math.cos(shotElevation),
        Math.sin(shotElevation),
        Math.cos(shotYaw) * Math.cos(shotElevation),
      );
    } else {
      viewDirection.lerp(ArchiveScene.DETAIL_VIEW, detail).normalize();
    }
    if (cinematic) {
      const pan = ease((shot - 25.4) / 0.95);
      const right = this._tmpC
        .crossVectors(ArchiveScene.UP, viewDirection)
        .normalize();
      cameraAim.addScaledVector(
        right,
        -2.05 * (1 - pan) * ease((shot - 24.2) / 0.8),
      );
    }
    if (cinematic && shot >= 25.05 && shot <= 27.3) {
      // Frames 760–785: the camera carries the same physical column from the
      // right into the selected position while the neighboring crests subside.
      const pan = ease((shot - 25.4) / 1.05);
      const right = this._tmpC
        .crossVectors(ArchiveScene.UP, viewDirection)
        .normalize();
      const up = this._tmpD
        .crossVectors(viewDirection, right)
        .normalize();
      const pixelScale = 1080 / span;
      const anchorAim = this._tmpE
        .copy(this.model.position)
        .add(ArchiveScene.ANCHOR_OFFSET);
      anchorAim.addScaledVector(
        right,
        -(THREE.MathUtils.lerp(840, 518, pan) - 960) / pixelScale,
      );
      anchorAim.addScaledVector(
        up,
        -(540 - THREE.MathUtils.lerp(340, 288, pan)) / pixelScale,
      );
      cameraAim.lerp(anchorAim, ease((shot - 25.05) / 0.35));
    }
    if (cinematic && shot > 27.3) {
      const close = ease((shot - 27.3) / 6.7);
      const extractionCamera = ease((shot - 27.3) / 1.25);
      const screenX = THREE.MathUtils.lerp(
        518 - 98 * extractionCamera,
        618,
        close,
      );
      const screenY = THREE.MathUtils.lerp(
        296 + 34 * extractionCamera,
        287,
        close,
      );
      const pixelScale = 1080 / THREE.MathUtils.lerp(span, 5.9, detail);
      const right = this._tmpC
        .crossVectors(ArchiveScene.UP, viewDirection)
        .normalize();
      const up = this._tmpD
        .crossVectors(viewDirection, right)
        .normalize();
      const anchorAim = this._tmpE
        .copy(this.model.position)
        .add(ArchiveScene.ANCHOR_OFFSET);
      anchorAim.addScaledVector(right, -(screenX - 960) / pixelScale);
      anchorAim.addScaledVector(up, -(540 - screenY) / pixelScale);
      cameraAim.lerp(anchorAim, ease((shot - 27.3) / 0.5));
    }
    if (!cinematic) {
      const right = this._tmpC
        .crossVectors(ArchiveScene.UP, viewDirection)
        .normalize();
      const up = this._tmpD
        .crossVectors(viewDirection, right)
        .normalize();
      const pixelScale = 1080 / THREE.MathUtils.lerp(span, 5.9, detail);
      const detailAim = this._tmpE
        .copy(this.model.position)
        .add(ArchiveScene.DETAIL_OFFSET);
      detailAim.addScaledVector(right, (960 - 550) / pixelScale);
      detailAim.addScaledVector(up, (560 - 540) / pixelScale);
      cameraAim.lerp(detailAim, detail);
    }
    const cameraPosition = this._tmpD
      .copy(cameraAim)
      .addScaledVector(viewDirection, distance);
    if (!cinematic && !this.reduced) {
      cameraPosition.x += this.pointer.x * 0.12;
      cameraPosition.y -= this.pointer.y * 0.12;
    }
    const cameraBlend = cinematic ? 1 : 1 - Math.exp(-dt * 5);
    this.camera.position.lerp(cameraPosition, cameraBlend);
    this.cameraAim.lerp(cameraAim, cameraBlend);
    this.camera.lookAt(this.cameraAim);
    this.camera.fov = THREE.MathUtils.lerp(
      this.camera.fov,
      THREE.MathUtils.radToDeg(
        2 * Math.atan(THREE.MathUtils.lerp(span, 5.9, detail) / (2 * distance)),
      ),
      cameraBlend,
    );
    const fog = this.scene.fog as THREE.Fog;
    // The camera position is damped after its target distance changes. Anchor
    // fog to the rendered camera, or entry puts the array behind the far plane
    // until the camera catches up (a brief white wash that exit never showed).
    const renderedDistance = this.camera.position.distanceTo(this.cameraAim);
    fog.near = renderedDistance + THREE.MathUtils.lerp(5, -1, detail);
    fog.far = renderedDistance + THREE.MathUtils.lerp(25, 12, detail);

    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    let neighborTop = -Infinity;
    const lane = selectedLane,
      row = selectedRow;
    for (let r = row - 5; r <= row + 5; r++) {
      if (r !== row)
        neighborTop = Math.max(
          neighborTop,
          -4.6 + this.fieldAt(r, lane, Boolean(cinematic), shot, time) + 3.76,
        );
    }
    for (const o of this.outgoing) {
      if (o.cell.lane === lane && Math.abs(o.cell.row - row) <= 5) {
        neighborTop = Math.max(neighborTop, o.group.position.y + 3.76);
      }
    }
    this.clearance = this.model.position.y - neighborTop;
    this.canInspect =
      !cinematic &&
      Boolean(this.targetDetail) &&
      detail > 0.9 &&
      this.pulseGain < 0.01 &&
      this.clearance > 0.3;
    const inspection =
      this.returnY !== null
        ? "aligning"
        : this.canInspect
          ? "ready"
          : this.targetDetail
            ? "lifting"
            : "preview";
    if (inspection !== this.lastInspection) {
      this.lastInspection = inspection;
      this.container.dataset.inspection = inspection;
    }
    if (this.bokeh) {
      const focalPoint = this._focal
        .copy(this.model.position)
        .add(ArchiveScene.FOCAL_OFFSET)
        .applyMatrix4(this.camera.matrixWorldInverse);
      const bokehUniforms = this.bokeh.uniforms as Record<
        string,
        { value: number }
      >;
      bokehUniforms.focus.value = -focalPoint.z;
      bokehUniforms.aperture.value =
        (THREE.MathUtils.lerp(0.0003, 0.0008, detail) *
          this.quality.depthOfField) /
        100;
    }
    this.renderer.info.reset();
    this.composer.render();
  }
  projectCard(x: number, y: number) {
    this.model.updateMatrixWorld(true);
    const p = this.model
      .localToWorld(this._projTmp.set(x, y, 0.255))
      .project(this.camera);
    return [(p.x + 1) * 960, (1 - p.y) * 540];
  }
  get decryptionFrame() { return this.decryption.frame; }
  finishDecryption() { this.decryption.finish(); }
  get detailVisibility() {
    return ease((this.detail - 0.25) / 0.55);
  }
  getStats() {
    this.model.updateMatrixWorld(true);
    const project = (x: number, y: number, z: number) => {
      const p = this.model
        .localToWorld(new THREE.Vector3(x, y, z))
        .project(this.camera);
      return [Math.round((p.x + 1) * 960), Math.round((1 - p.y) * 540)];
    };
    return {
      decryption: { ...this.decryption.frame, clarity: this.decryption.clarity },
      topLeft: project(-2.5, 3.7, 0),
      topRight: project(2.5, 3.7, 0),
      labelTopLeft: project(-1.855, 3.27, 0.255),
      labelBottomLeft: project(-1.855, 2.81, 0.255),
      // 封面标签板的四角（用于验证"封面确实印在模型正面上"）
      coverTopLeft: project(-1.76, 3.295, 0.252),
      coverBottomRight: project(1.86, 0.425, 0.252),
      /* 封面链路自检：图片是否载入、画布是否真的画上了封面（抽样平均色）、
         以及标签板是否挂在当前模型上。 */
      cover: {
        plate: Boolean(this.model.getObjectByName("cover-plate")),
        imageLoaded: Boolean(this.coverImage),
        sample: this.coverSample,
        no: this.coverMeta.no,
        title: this.coverMeta.title,
      },
      modelPosition: this.model.position
        .toArray()
        .map((v) => Math.round(v * 10000) / 10000),
      cameraPosition: this.camera.position
        .toArray()
        .map((v) => Math.round(v * 10000) / 10000),
      fieldOfView: this.camera.fov,
      loaded: this.loaded,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      archiveCount: this.positions.length,
      returningFiles: this.outgoing.length,
      selectionPhase: this.pendingPulse
        ? "lifting"
        : this.pulses.length
          ? "wave"
          : "settled",
      pendingPulse: this.pendingPulse ? { ...this.pendingPulse } : null,
      pulses: this.pulses.map((pulse) => ({ ...pulse })),
      referenceTime: Math.round((this.scanTime + 5) * 100) / 100,
      theme: this.themeDark ? "night" : "day",
      materialTier: this.materialTier,
      spotlight: this.spot.visible
        ? { intensity: this.spot.intensity, color: this.spot.color.getHexString() }
        : null,
      stars: this.stars.visible,
      selectedSlot: this.selectedSlot,
      selectedLane: Math.floor(this.selectedSlot / 32),
      selectedCell: { ...this.selectedCell },
      coordinateOrigin: { ...this.coordinateOrigin },
      poolBounds: {
        minLane: Math.min(...this.cells.map((c) => c.lane)),
        maxLane: Math.max(...this.cells.map((c) => c.lane)),
        minRow: Math.min(...this.cells.map((c) => c.row)),
        maxRow: Math.max(...this.cells.map((c) => c.row)),
      },
      laneFocus: this.laneFocus.value,
      columnCamera: this.columnCamera.value,
      rotation: this.rotation,
      clearance: this.clearance,
      canInspect: this.canInspect,
      returnPhase: this.returnY !== null ? "aligning" : "lowering",
      extraction: Math.round(this.lift.value * 1000) / 1000,
      appearance: Math.round(ease(this.lift.value / 0.4) * 1000) / 1000,
      cameraDetail: Math.round(this.detail * 1000) / 1000,
      idleGain: this.idleGain,
      cameraDistance: this.camera.position.distanceTo(this.cameraAim),
      cameraNear: this.camera.near,
      cameraFar: this.camera.far,
      fogNear: (this.scene.fog as THREE.Fog).near,
      fogFar: (this.scene.fog as THREE.Fog).far,
      returningAppearance: this.outgoing.map((o) => ({
        slot: o.slot,
        cell: { ...o.cell },
        lift: o.lift.value,
        quality: ease(o.lift.value / 0.4),
        rotation: o.group.rotation.y,
        worldY: o.group.position.y,
        phase: o.returnY !== null ? "aligning" : "lowering",
      })),
      rail: Math.round(this.rail.value * 1000) / 1000,
    };
  }
}
