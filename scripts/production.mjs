import { bundle } from '@remotion/bundler'
import { ensureBrowser } from '@remotion/renderer'
import { build } from 'esbuild'
import { cp } from 'node:fs/promises'
import { resolve } from 'node:path'

// The host renders validated scene data with this one trusted composition.
// End users never install a Node toolchain or compile project-specific code.
await ensureBrowser()
await bundle({
  entryPoint: resolve('src/main/render/composition.tsx'),
  outDir: resolve('dist/production/site'),
  gitSource: null,
  askAIEnabled: false,
  interactivityEnabled: false,
  webpackOverride: (config) => ({
    ...config,
    devtool: false,
    output: { ...config.output, clean: true },
  }),
})
await cp(
  'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  'dist/production/site/public/inter.woff2',
)
await build({
  entryPoints: ['src/main/render/worker.ts'],
  outfile: 'dist/production/worker.cjs',
  external: ['@remotion/compositor-*'],
  conditions: [],
  platform: 'node',
  target: 'node22',
  bundle: true,
})
