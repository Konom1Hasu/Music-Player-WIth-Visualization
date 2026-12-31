import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { SMAAPass } from "three/addons/postprocessing/SMAAPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { renderDimensions, type RenderQuality } from "./render-quality";

export function applyTextureQuality(
  root: THREE.Object3D,
  renderer: THREE.WebGLRenderer,
  quality: RenderQuality,
) {
  const maximum = Math.min(
    quality.anisotropy,
    renderer.capabilities.getMaxAnisotropy(),
  );
  const textures = new Set<THREE.Texture>();
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    for (const material of Array.isArray(object.material)
      ? object.material
      : [object.material]) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture && !value.isRenderTargetTexture)
          textures.add(value);
      }
    }
  });
  for (const texture of textures) {
    if (texture.anisotropy === maximum) continue;
    texture.anisotropy = maximum;
    texture.needsUpdate = true;
  }
}

/* ★ resize 管线去重：拖动窗口时 resize 会高频触发，但 ratio 和逻辑尺寸大多没变。
   只在真正变化时才调 setPixelRatio / setSize，避免每次 resize 都重建后处理 RenderTarget。
   这里直接读对象自身的当前状态（renderer.getPixelRatio/getSize、composer 的 _pixelRatio/_width/_height），
   不用模块级缓存记「上次设了什么」——因为外部代码会绕过本函数直接改尺寸
   （model-viewer.releaseRenderTargets 关闭时把 renderer/composer 缩到 1×1），缓存会过时，
   下次 open 恢复同尺寸 resize 时就会被误判「没变」而不恢复，画布卡在 1×1。
   ratio 变化时 setPixelRatio 内部会按当前逻辑尺寸重排一次缓冲，故只补调变化的那个即可。
   composer 的 _pixelRatio/_width/_height 是 three 未公开字段：若将来改名读成 undefined，
   !== 恒为真 → 每次都调，自动退化成改前行为，不会失配。 */
const composerInternals = (
  composer: EffectComposer,
): { _pixelRatio?: number; _width?: number; _height?: number } =>
  composer as unknown as {
    _pixelRatio?: number;
    _width?: number;
    _height?: number;
  };
const sizeScratch = new THREE.Vector2();

export function resizeQuality(
  renderer: THREE.WebGLRenderer,
  composer: EffectComposer,
  host: HTMLElement,
  quality: RenderQuality,
) {
  const degenerate = host.clientWidth === 0 || host.clientHeight === 0;
  const width = Math.max(1, host.clientWidth),
    height = Math.max(1, host.clientHeight);
  const rawDimensions = renderDimensions(
    quality,
    width,
    height,
    Math.min(innerWidth / 1920, innerHeight / 1080),
    devicePixelRatio,
    renderer.capabilities.maxTextureSize,
  );
  const ratio = Math.max(
    0.01,
    Number.isFinite(rawDimensions.ratio) && rawDimensions.ratio > 0
      ? rawDimensions.ratio
      : 0.01,
  );
  const dimensions =
    ratio === rawDimensions.ratio ? rawDimensions : { ...rawDimensions, ratio };
  if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio);
  const rendererSize = renderer.getSize(sizeScratch);
  if (rendererSize.x !== width || rendererSize.y !== height)
    renderer.setSize(width, height);
  const currentComposer = composerInternals(composer);
  if (currentComposer._pixelRatio !== ratio) composer.setPixelRatio(ratio);
  if (currentComposer._width !== width || currentComposer._height !== height)
    composer.setSize(width, height);
  renderer.transmissionResolutionScale = quality.transmission;
  if (degenerate) host.dataset.degenerate = "true";
  else delete host.dataset.degenerate;
  host.dataset.renderQuality = JSON.stringify({
    ...dimensions,
    antialias: quality.antialias,
    transmission: quality.transmission,
    anisotropy: Math.min(
      quality.anisotropy,
      renderer.capabilities.getMaxAnisotropy(),
    ),
    degenerate,
  });
  return dimensions;
}

export function createViewerPipeline(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) {
  const composer = new EffectComposer(renderer);
  const smaa = new SMAAPass();
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(smaa);
  composer.addPass(new OutputPass());
  return { composer, smaa };
}
