import type { Clip, Scene, SceneLayer } from '@widixo/core/shared/model'
import type { Canvas } from './filters'

type Timing = Pick<Clip, 'transition'> & { from: number; end: number; elapsed: number }

export type Layer = SceneLayer & {
  from: number
  frames: number
  elapsed: number
  panel: number
  file?: string
  aspect?: number
}
export type Shot = Timing &
  Pick<Scene, 'layout' | 'background'> & {
    panels: number
    aspect: number
    layers: Layer[]
  }
export type PictureProps = Pick<Canvas, keyof Canvas> & {
  canvas: Pick<Canvas, 'width' | 'height'>
  base: string
  frames: number
  shots: Shot[]
  titles: (Timing & Pick<Clip, 'id' | 'text' | 'color' | 'fontSize' | 'position' | 'autoTitle'>)[]
}
export interface RenderJob {
  kind: 'frame' | 'preview' | 'final'
  site: string
  output: string
  input: PictureProps
}
