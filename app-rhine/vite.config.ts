import { defineConfig } from "vite";
import { resolve } from "path";

/* 两个页面入口：
   · index.html —— 主界面（RhineLabUI 三维终端），入口名保持 index → 产物仍是 assets/index-*.js / index-*.css
     （scripts/build-portable.ps1 按 index-*.js / index-*.css 恰好一个来核对，别改名）；
   · mini.html  —— 桌面迷你小窗（歌词 / 频谱悬浮窗），独立入口 mini.ts，不 import 主界面模块，
     产物是 assets/mini-*.js / mini-*.css，不会和主 bundle 混在一起。 */
export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, "index.html"),
        mini: resolve(__dirname, "mini.html"),
      },
    },
  },
});
