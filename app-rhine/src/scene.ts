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
  private clock = 0;
  private loaded = false;
  private labelCanvas = document.createElement("canvas");
  private labelTexture?: THREE.CanvasTexture;
  private labelMark = new Image();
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
    this.light = createArchiveLighting(this.renderer, this.scene, lightingLook);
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
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(200, 200),
      new THREE.MeshStandardMaterial({ color: "#d8c9b9", roughness: 0.95 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -4.63;
    floor.receiveShadow = true;
    this.scene.add(floor);
    this.camera.position.set(-62.26, 35.98, 43.28);
    this.cameraAim.set(-0.5, 1.1, 0.4);
    this.camera.fov = 6.15;
    this.camera.lookAt(this.cameraAim);
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    const ao = new SSAOPass(
      this.scene,
      this.camera,
      container.clientWidth,
      container.clientHeight,
    );
    ao.kernelRadius = lightingLook === "refined" ? 0.44 : 0.38;
    ao.minDistance = 0.001;
    ao.maxDistance = 0.09;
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
          shader.vertexShader =
            "varying float vPanelHeight;\n" + shader.vertexShader;
          shader.vertexShader = shader.vertexShader.replace(
            "#include <begin_vertex>",
            "#include <begin_vertex>\nvPanelHeight = position.y / 3.7;",
          );
          shader.fragmentShader =
            "varying float vPanelHeight;\n" + shader.fragmentShader;
          shader.fragmentShader = shader.fragmentShader.replace(
            "#include <color_fragment>",
            "#include <color_fragment>\ndiffuseColor.rgb *= mix(vec3(0.40, 0.30, 0.20), vec3(1.0, 0.98, 0.94), smoothstep(0.1, 1.0, vPanelHeight));",
          );
        };
        arrayMat.roughness = 0.28;
        arrayMat.clearcoat = 0.3;
        arrayMat.clearcoatRoughness = 0.25;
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
      }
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
    const aoSamples = quality.aoSamples;
    if (aoSamples > 0) {
      if (!this.aoActive || aoSamples !== this.aoKernelSize) {
        const old = this.ao;
        const kernelRadius =
          old?.kernelRadius ?? (this.lightingLook === "refined" ? 0.44 : 0.38);
        const minDistance = old?.minDistance ?? 0.001;
        const maxDistance = old?.maxDistance ?? 0.09;
        if (old) {
          this.composer.removePass(old);
          old.dispose();
        }
        const ao = new SSAOPass(this.scene, this.camera, 1, 1, aoSamples);
        ao.kernelRadius = kernelRadius;
        ao.minDistance = minDistance;
        ao.maxDistance = maxDistance;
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
    c.clearRect(0, 0, W, H);
    c.fillStyle = "#e6e2d9";
    c.fillRect(0, 0, W, H);
    c.fillStyle = "#171713";
    c.fillRect(34, 34, W - 68, 6);
    c.fillRect(34, H - 40, W - 68, 6);
    c.font = "bold 54px MiSans";
    c.fillText("RHINE LAB, LLC.", 46, 120);
    c.fillStyle = "#878476";
    c.font = "30px MiSans";
    c.fillText("MUSIC ARCHIVE ／ 曲目标签", 48, 164);
    const box = { x: 46, y: 214, s: 690 };
    c.fillStyle = "#cdc7bb";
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
      c.fillStyle = "#9a9487";
      c.font = "bold 200px MiSans";
      c.textAlign = "center";
      c.fillText("♪", box.x + box.s / 2, box.y + box.s / 2 + 70);
      c.textAlign = "left";
    }
    const tx = box.x + box.s + 56;
    const tw = W - tx - 46;
    c.fillStyle = "#878476";
    c.font = "30px MiSans";
    c.fillText("TRACK", tx, 258);
    c.fillStyle = "#171713";
    c.font = "bold 104px MiSans";
    c.fillText("NO." + g.no, tx, 358);
    c.font = "bold 58px MiSans";
    this.wrapText(c, g.title, tx, 456, tw, 68, 2);
    c.fillStyle = "#5a584e";
    c.font = "40px MiSans";
    this.wrapText(c, g.artist, tx, 626, tw, 50, 1);
    c.fillStyle = "#878476";
    c.font = "32px MiSans";
    this.wrapText(c, g.album, tx, 692, tw, 42, 2);
    if (this.labelMark.complete && this.labelMark.naturalWidth) {
      c.drawImage(this.labelMark, tx, 850, 200, 94);
    }
    this.coverSample = this.sampleCoverBox(c, box);
    if (this.coverTexture) this.coverTexture.needsUpdate = true;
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
    if (!this.labelTexture) return;
    const c = this.labelCanvas.getContext("2d")!;
    c.fillStyle = "#e6e2d9";
    c.fillRect(0, 0, 1024, 440);
    c.fillStyle = "#171713";
    c.fillRect(12, 12, 1000, 6);
    c.fillRect(12, 419, 1000, 3);
    c.font = "bold 81px MiSans";
    c.fillText("RHINE LAB, LLC.", 22, 116);
    c.font = "32px MiSans";
    c.fillStyle = "#878476";
    c.fillText("INTERNAL DATABASE", 25, 174);
    c.fillStyle = "#171713";
    c.font = "bold 130px MiSans";
    c.fillText("NO." + String(index + 1).padStart(3, "0"), 22, 360);
    c.fillRect(782, 32, 221, 39);
    c.fillStyle = "#eee9de";
    c.font = "24px MiSans";
    c.fillText("R L / I S", 809, 61);
    c.fillStyle = "#171713";
    c.font = "bold 64px MiSans";
    c.fillText("INFO", 830, 143);
    c.drawImage(this.labelMark, 790, 242, 210, 98);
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
