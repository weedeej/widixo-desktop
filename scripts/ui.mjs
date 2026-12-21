import { build } from 'vite'
import pkg from '../package.json' with { type: 'json' }

export async function buildUI(outDir, { cloud = false, local = false } = {}) {
  await build({
    root: 'src/ui',
    esbuild: { jsx: 'automatic' },
    define: {
      __WIDIXO_CLOUD__: JSON.stringify(cloud),
      __WIDIXO_LOCAL__: JSON.stringify(local),
      __WIDIXO_VERSION__: JSON.stringify(pkg.version),
    },
    base: './',
    resolve: { dedupe: ['react', 'react-dom', 'remotion', 'zod'] },
    build: {
      outDir,
      emptyOutDir: true,
      target: 'es2022',
      rollupOptions: {
        onwarn(warning, warn) {
          if (
            warning.id?.includes('node_modules') &&
            ['MODULE_LEVEL_DIRECTIVE', 'INVALID_ANNOTATION'].includes(warning.code)
          )
            return
          warn(warning)
        },
      },
    },
  })
}
