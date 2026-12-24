/**
 * 客户端半边打包（2026-12-23 起用 ECharts，必须打包而不是 tsc 直出）。
 *
 * 为什么需要打包：ECharts 是按需引入的 npm 包，客户端产物的加载形状是
 * 「CJS factory + 宿主只给 react / react-dom」——不能把 `require('echarts')` 留在产物里。
 * 所以这里把 `client/src/index.ts` 连同 echarts 的用到的模块打进一个 `client/out/index.js`，
 * 再由 `scripts/build-client.mjs` 套上 `window.__ModuleLoader__.load(...)` 信封。
 *
 * react / react-dom 仍由宿主提供（保持 external）；其他依赖全部内联。
 */
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['client/src/index.ts'],
  outDir: 'client/out',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2020',
  dts: false,
  clean: true,
  sourcemap: false,
  minify: true,
  // CJS 输出默认按 Node 目标解析；客户端只在浏览器里跑，显式指回 browser。
  inputOptions: { platform: 'browser' },
  deps: {
    neverBundle: ['react', 'react-dom'],
    onlyBundle: false,
  },
  outputOptions: {
    entryFileNames: 'index.js',
  },
})
