import { availableParallelism } from 'node:os'
import type { RenderJob } from './picture'
// Bundle the CJS renderer entry, whose native binary locator resolves next
// to the app package in both Electron and plain Node.
const {
  makeCancelSignal,
  openBrowser,
  renderMedia,
  renderStill,
  selectComposition,
}: typeof import('@remotion/renderer') = require('@remotion/renderer')

// A separate Node process keeps Chromium, memory, cancellation and the
// per-render local server outside the desktop application's UI process.
const { cancel, cancelSignal } = makeCancelSignal()
process.once('disconnect', cancel)
async function render({ input, site, output, kind }: RenderJob) {
  const logLevel = 'error' as const
  const browser = await openBrowser('chrome', { logLevel })
  try {
    const shared = {
      serveUrl: site,
      inputProps: input,
      logLevel,
      cancelSignal,
      puppeteerInstance: browser,
    }
    const composition = await selectComposition({ ...shared, id: 'Widixo' })
    if (kind === 'frame') {
      await renderStill({ ...shared, composition, output, imageFormat: 'jpeg', jpegQuality: 96 })
    } else {
      await renderMedia({
        ...shared,
        composition,
        codec: 'h264',
        muted: true,
        outputLocation: output,
        concurrency: Math.min(4, availableParallelism()),
        crf: kind === 'preview' ? 22 : 17,
        x264Preset: kind === 'preview' ? 'ultrafast' : 'medium',
        jpegQuality: kind === 'preview' ? 90 : 96,
        pixelFormat: 'yuv420p',
        licenseKey: process.env.REMOTION_LICENSE_KEY || null,
        isProduction: kind === 'final' && process.env.NODE_ENV !== 'test',
        onProgress: ({ progress }) => {
          if (process.connected) process.send?.(progress)
        },
      })
    }
  } finally {
    await browser.close({ silent: true })
  }
}
process.once('message', async (job: RenderJob) => {
  process.on('message', (message) => {
    if (message === 'cancel') cancel()
  })
  try {
    await render(job)
    if (process.connected) process.send?.('done')
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    if (process.connected) process.disconnect()
  }
})
