import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    host: true,
    port: 8956,
  },
  build: {
    target: 'es2020',
    outDir: 'dist',
    // 单入口离线游戏：main.ts 启动即要 Game/GodAI/回放全链路，拆 chunk 只把启动
    // 变慢、不省字节。实测 ~640 kB min / ~160 kB gzip，Vite 的 500 kB 默认值对
    // 这个体量属于误报，按实测上限抬一档（超了仍会响）。
    chunkSizeWarningLimit: 700,
  },
})
