import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Clip } from '@widixo/core/shared/model'

// Keep seconds as decimals. FFmpeg's duration parser doesn't accept exponents.
export function decimal(number: number): string {
  if (!Number.isFinite(number)) throw new Error('Expected a finite value in the timeline.')
  return String(Number(number.toFixed(6)))
}

export function tempo(speed: number): string[] {
  // atempo above 2 skips samples. Chain smaller factors to preserve pitch.
  const filters = []
  if (!Number.isFinite(speed) || speed <= 0) throw new Error('Invalid playback speed.')
  while (speed > 2) {
    filters.push('atempo=2')
    speed /= 2
  }
  while (speed < 0.5) {
    filters.push('atempo=0.5')
    speed *= 2
  }
  if (speed !== 1) filters.push('atempo=' + decimal(speed))
  return filters
}

// Sum clamped linear changes. Each keyframe holds its value until the next ramp.
function zoom(clip: Clip, offset: number, fps: number): string {
  const time = `(${decimal(offset)}+on/${decimal(fps)})`
  const changes: string[] = []
  let last = { time: 0, zoom: 1 }
  for (const point of clip.keyframes ?? []) {
    const delta = decimal(point.zoom - last.zoom)
    const duration = decimal(point.time - last.time)
    const start = decimal(last.time)
    if (duration === '0') changes.push(delta)
    else changes.push(`${delta}*clip((${time}-${start})/${duration},0,1)`)
    last = point
  }
  return ['1', ...changes].join('+')
}

export interface Canvas {
  width: number
  height: number
  fps: number
  scale: number
}

const effects = {
  mono: 'hue=s=0',
  blur: 'gblur=sigma=6',
  sharpen: 'unsharp=5:5:1',
  vignette: 'vignette',
}

export function visualFilters(
  clip: Clip,
  canvas: Canvas,
  offset: number,
  holdFrames?: number,
  production = false,
): string[] {
  const { width, height, fps } = canvas
  const { grade, effect } = clip
  const transition = production ? undefined : clip.transition
  // In a multi-picture layout the composition restores the primary source's
  // display aspect ratio inside its panel. Don't bake in black bars here.
  const panel = production && clip.scene && !['full', 'canvas'].includes(clip.scene.layout)
  const filters = [
    // Fit the display aspect ratio, including anamorphic source media.
    panel
      ? `scale=${width}:${height}`
      : `scale=w='max(2,trunc(min(${width},${height}*dar)/2)*2)':h='max(2,trunc(min(${height},${width}/dar)/2)*2)'`,
    'setsar=1',
    'format=yuv420p',
  ]
  if (grade) {
    const { brightness, contrast, saturation } = grade
    filters.push(
      `eq=brightness=${decimal(brightness)}:contrast=${decimal(contrast)}:saturation=${decimal(saturation)}`,
    )
  }
  if (effect) filters.push(effects[effect])
  const background = production ? (clip.scene?.background ?? 'black') : 'black'
  filters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:${background}`)
  // Resize and grade a still once. Only time-varying effects follow the loop.
  if (holdFrames) {
    filters.push(`loop=loop=${holdFrames - 1}:size=1`, `settb=1/${fps}`, 'setpts=N')
  }
  if (clip.keyframes?.length) {
    const expression = zoom(clip, offset, fps)
    filters.push(
      `zoompan=z='${expression}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=1:s=${width}x${height}:fps=${fps}`,
    )
  }
  if (transition && offset < transition.duration) {
    const color = transition.type === 'white' ? 'white' : 'black'
    // Fade operates on clip-local time, including when seeking into a transition.
    filters.push(
      'settb=AVTB',
      `setpts=PTS+${decimal(offset)}/TB`,
      `fade=t=in:d=${decimal(transition.duration)}:color=${color}`,
      'setpts=PTS-STARTPTS',
    )
  }
  return filters
}

function titleFont(text: string): string {
  if (process.platform !== 'win32') return 'font=Sans Bold'
  // Windows FFmpeg builds may have no fontconfig database.
  const folder = join(process.env.SystemRoot ?? 'C:/Windows', 'Fonts')
  const choices = ['segoeuib.ttf', 'arialbd.ttf']
  if (/[\p{Script=Han}\p{Script=Kana}\p{Script=Hiragana}]/u.test(text)) {
    choices.unshift('msjhbd.ttc', 'msyhbd.ttc', 'YuGothB.ttc')
  }
  if (/\p{Script=Hangul}/u.test(text)) choices.unshift('malgunbd.ttf')
  const file = choices.map((name) => join(folder, name)).find((path) => existsSync(path))
  if (!file) return 'font=Sans Bold'
  return `fontfile='${file.replaceAll('\\', '/').replace(':', '\\:')}'`
}

export function titleFilter(
  clip: Clip,
  file: string,
  canvas: Canvas,
  start: number,
  first: number,
  end: number,
): string {
  const size = Math.max(1, Math.round((clip.fontSize ?? 64) * canvas.scale))
  const margin = Math.round(canvas.height * 0.1)
  const y =
    clip.position === 'top' ? margin : clip.position === 'bottom' ? `h-text_h-${margin}` : '(h-text_h)/2'
  const color = clip.color ?? '#ffffff'
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('Title color must be #RRGGBB.')
  const alpha = clip.transition
    ? `clip((t-(${decimal(start)}))/${decimal(clip.transition.duration)},0,1)`
    : 1
  const shadow = Math.max(1, Math.round(size / 24))
  return [
    'drawtext=' + titleFont(clip.text ?? ''),
    'textfile=' + file,
    'expansion=none',
    'fontsize=' + size,
    'fontcolor=' + color,
    'shadowcolor=black@0.65',
    'shadowy=' + shadow,
    'x=(w-text_w)/2',
    'y=' + y,
    `alpha='${alpha}'`,
    `enable='gte(n,${first})*lt(n,${end})'`,
  ].join(':')
}
