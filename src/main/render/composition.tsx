import {
  AbsoluteFill,
  Composition,
  Img,
  OffthreadVideo,
  Sequence,
  registerRoot,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
  delayRender,
  continueRender,
  cancelRender,
} from 'remotion'
import type { CSSProperties } from 'react'
import { Overlay, panelBox, Photo, Title } from '@widixo/core/shared/visuals'
import type { PictureProps, Shot } from './picture'

const waiting = delayRender('Loading Widixo typography')
const inter = new FontFace('Widixo', 'url("' + staticFile('inter.woff2') + '")', { weight: '100 900' })
inter
  .load()
  .then((font) => {
    document.fonts.add(font)
    continueRender(waiting)
  })
  .catch(cancelRender)

function drawFile(file: string, style: CSSProperties) {
  const src = staticFile(file)
  return /\.(jpg|png)$/.test(file) ? (
    <Img src={src} style={style} />
  ) : (
    <OffthreadVideo src={src} style={style} muted />
  )
}

function Film({ base, shots, titles, scale, canvas }: PictureProps) {
  const frame = useCurrentFrame()
  const { width, height, fps } = useVideoConfig()
  const shot = shots.find((s) => s.from <= frame && s.end > frame)
  const auto = shot && shot.layout !== 'canvas' && shot.layout !== 'full'
  const prints = shot?.layout === 'prints'
  const box = auto ? panelBox(shot, 0, width, height) : { width, height, x: width / 2, y: height / 2 }
  const fade = (clip: Pick<Shot, 'transition' | 'elapsed'>) =>
    clip.transition
      ? Math.max(0, Math.min(1, (clip.elapsed + frame / fps) / clip.transition.duration))
      : 1
  return (
    <AbsoluteFill
      style={{
        fontFamily: 'Widixo, sans-serif',
        fontWeight: 740,
        lineHeight: 1.12,
        background: shot?.background ?? (prints ? '#eadfce' : '#08090b'),
      }}
    >
      <Photo
        draw={(style) => drawFile(base, style)}
        box={box}
        aspect={auto ? shot.aspect : width / height}
        fit="contain"
        frame={prints ? 'instant' : 'none'}
        rotation={prints ? -4 : 0}
      />
      {shot?.layers.map((item) => (
        <Sequence key={item.id} from={item.from} durationInFrames={item.frames} layout="none">
          <Overlay draw={(style) => drawFile(item.file!, style)} item={item} shot={shot} scale={scale} />
        </Sequence>
      ))}
      {shot?.transition && (
        <AbsoluteFill
          style={{
            background: shot.transition.type === 'white' ? 'white' : 'black',
            opacity: 1 - fade(shot),
          }}
        />
      )}
      {titles.map((title) =>
        title.from <= frame && title.end > frame ? (
          <Title key={title.id} title={title} canvas={canvas} scale={scale} opacity={fade(title)} />
        ) : null,
      )}
    </AbsoluteFill>
  )
}

function Root() {
  return (
    <Composition
      id="Widixo"
      component={Film}
      defaultProps={{
        width: 1920,
        height: 1080,
        canvas: { width: 1920, height: 1080 },
        fps: 30,
        scale: 1,
        base: '',
        frames: 1,
        shots: [],
        titles: [],
      }}
      calculateMetadata={({ props }) => ({
        width: props.width,
        height: props.height,
        fps: props.fps,
        durationInFrames: props.frames,
      })}
    />
  )
}
registerRoot(Root)
