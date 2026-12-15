// Execute in a separate Node process. The launch directory is the host app,
// so Remotion reuses its own pinned browser from the installed renderer.
const { createRequire } = require('node:module')
const { join } = require('node:path')
const licenseKey = process.env.REMOTION_LICENSE_KEY || null
delete process.env.REMOTION_LICENSE_KEY

async function render({ runtime, folder, entry, composition, output, preview, home, test }) {
  const local = createRequire(join(runtime, 'package.json'))
  const { bundle } = local('@remotion/bundler')
  const { selectComposition, renderMedia } = local('@remotion/renderer')
  const serveUrl = await bundle({
    entryPoint: join(folder, entry),
    publicDir: join(folder, 'public'),
    outDir: join(home, 'bundle'),
    rootDir: folder,
    enableCaching: false,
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
}
render(JSON.parse(process.argv[2])).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
