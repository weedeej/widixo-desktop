// Execute in a separate Node process. The launch directory is the host app,
// so Remotion reuses its own pinned browser from the installed renderer.
const { createRequire } = require('node:module')
const { readFile, writeFile } = require('node:fs/promises')
const { join, sep } = require('node:path')
const licenseKey = process.env.REMOTION_LICENSE_KEY || null
delete process.env.REMOTION_LICENSE_KEY

// Change the lookup directory for an enabled bare import in project code.
// Webpack still resolves package exports, subpaths and conditional browser
// entry points. Neither a package's dependencies nor the renderer itself
// can be replaced by an unrelated extension with the same name.
function projectLibraries(folder, libraries, used) {
  const roots = new Map(libraries.map(({ name, root }) => [name, root]))
  const packageName = (request) => request.match(/^(?:@[^/]+\/)?[^/?#]+/)?.[0]
  const plugin = 'WidixoLibraries'
  return {
    apply(compiler) {
      compiler.hooks.normalModuleFactory.tap(plugin, (factory) => {
        factory.hooks.beforeResolve.tap(plugin, (data) => {
          if (data.context !== folder && !data.context.startsWith(folder + sep)) return
          if (data.context.slice(folder.length).split(sep).includes('node_modules')) return
          const name = packageName(data.request)
          const root = roots.get(name)
          if (root === null) throw new Error('Reinstall ' + name + ' in UI Libraries.')
          if (root) data.context = root
        })
        factory.hooks.afterResolve.tap(plugin, ({ context, request, createData }) => {
          const name = packageName(request)
          if (roots.get(name) === context && createData.resource?.startsWith(context + sep))
            used.add(name)
        })
      })
    },
  }
}

async function render({ runtime, folder, entry, composition, output, preview, home, test }) {
  const local = createRequire(join(runtime, 'package.json'))
  const { bundle } = local('@remotion/bundler')
  const { selectComposition, renderMedia } = local('@remotion/renderer')
  const libraries = JSON.parse(await readFile(join(home, 'imports.json'), 'utf8'))
  const used = new Set()
  const serveUrl = await bundle({
    entryPoint: join(folder, entry),
    publicDir: join(folder, 'public'),
    outDir: join(home, 'bundle'),
    rootDir: folder,
    enableCaching: false,
    webpackOverride(config) {
      if (libraries.length) {
        // Remotion already aliases React, its JSX runtimes and react-dom/client.
        config.resolve.alias['react-dom$'] = local.resolve('react-dom')
        config.plugins.push(projectLibraries(folder, libraries, used))
      }
      return config
    },
  })
  const options = { serveUrl, logLevel: 'error' }
  const selected = await selectComposition({ ...options, id: composition })
  await renderMedia({
    ...options,
    composition: selected,
    outputLocation: join(folder, output),
    codec: 'h264',
    concurrency: 1,
    crf: preview ? 23 : 16,
    scale: preview ? 0.5 : 1,
    isProduction: !preview && !test,
    licenseKey,
  })
  await writeFile(join(home, 'used.json'), JSON.stringify([...used]))
}
render(JSON.parse(process.argv[2])).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
