import { resolve } from 'node:path'
import type { Media } from '@widixo/core/shared/model'
import { z } from 'zod'
import { covered } from './coverage'
import { run } from '../process'

interface Box {
  x: number
  y: number
  width: number
  height: number
}

interface Track {
  track: (Box & { time: number; confidence: number })[]
  /** Mean match over the requested range. Untracked samples count as zero. */
  confidence: number
  lostAt?: number
}

const unit = z.number().min(0).max(1)
const box = { x: unit, y: unit, width: unit.positive(), height: unit.positive() }
const requestSchema = z.strictObject({
  mediaId: z.string().min(1),
  time: z.number().nonnegative(),
  duration: z.number().positive().max(30),
  ...box,
})
const positions = z.strictObject({
  track: z
    .array(z.strictObject({ ...box, time: z.number().nonnegative(), confidence: unit }))
    .nonempty(),
  lostAt: z.number().nonnegative().optional(),
})
export const trackingTool = {
  description:
    'Track a distinctive patch for up to 30s. Use normalized 0–1 coordinates from top left. Returns source timestamps, confidence and lostAt on disappearance. For add_layer on an untransformed matching canvas at normal speed use center (x + width/2, y + height/2), start = sample time - clip sourceIn. Adjust for framing and playback changes.',
  schema: requestSchema,
}
export const codexTrackingTool = {
  ...trackingTool,
  schema: requestSchema.extend(positions.partial().shape),
}
type Request = Box & { time: number; duration: number }
export type ReadTrack = (
  media: Media,
  request: Request,
) => Promise<
  | {
      observation: unknown
      delivered: (times: number[]) => boolean | Promise<boolean>
    }
  | undefined
>

async function modelTrack(media: Media, request: Request, read: ReadTrack): Promise<Track | undefined> {
  const result = await read(media, request)
  if (!result) return
  const parsed = positions.safeParse(result.observation)
  if (!parsed.success) return
  const { track, lostAt } = parsed.data
  const { time, duration, x, y, width, height } = request
  const first = track[0]
  if (
    first.time !== time ||
    first.x !== x ||
    first.y !== y ||
    first.width !== width ||
    first.height !== height
  )
    return
  if (track.some((p) => p.x + p.width > 1 || p.y + p.height > 1 || !p.confidence)) return
  const times = track.map((p) => p.time)
  if (lostAt !== undefined) times.push(lostAt)
  const end = time + duration
  if (times.length < 2 || times.some((t, i) => t >= end || (i > 0 && t <= times[i - 1]))) return
  if (
    (lostAt === undefined && !covered(media, time, end, times).length) ||
    !(await result.delivered(times))
  )
    return
  const confidence = track.reduce((sum, p) => sum + p.confidence, 0) / track.length
  return {
    track,
    confidence: lostAt === undefined ? confidence : confidence * ((lostAt - time) / duration),
    ...(lostAt !== undefined && { lostAt }),
  }
}

// OpenCV only sees pixels. Use FFmpeg for local-only input, rotation and VFR
// timestamps, and stream one frame at a time, even for a 30-second request.
const tracker = String.raw`
import json, subprocess, sys
try:
    import cv2 as cv
    import numpy as np
except ImportError:
    sys.exit('Install opencv-python in the CUTLINE_PYTHON environment to track objects.')

path, request = sys.argv[1:]
p = json.loads(request)
W, H, fps, count = (p[k] for k in ('W', 'H', 'fps', 'count'))
bw, bh = round(p['width'] * W), round(p['height'] * H)
x0, y0 = round(p['x'] * W), round(p['y'] * H)
x0, y0 = min(x0, W-bw), min(y0, H-bh)
# A narrow border supplies edges when a box tightly encloses a solid object.
pad = max(3, round(min(bw, bh) * 0.12))
rx = round(max(12, min(W * 0.3, max(bw, W * 0.13))))
ry = round(max(12, min(H * 0.3, max(bh, H * 0.13))))

def locate(frame, template, px, py):
    left, top = max(0, px-rx), max(0, py-ry)
    right, bottom = min(W-bw, px+rx), min(H-bh, py+ry)
    region = frame[top:bottom+bh+2*pad, left:right+bw+2*pad]
    scores = cv.matchTemplate(region, template, cv.TM_CCOEFF_NORMED)
    # Prefer the predicted position when identical details repeat in a shot.
    yy, xx = np.ogrid[top:bottom+1, left:right+1]
    distance = ((xx-px)/rx)**2 + ((yy-py)/ry)**2
    j, i = np.unravel_index(np.argmax(scores - 0.06 * distance), scores.shape)
    x, y = int(left+i), int(top+j)
    patch = frame[y:y+bh+2*pad, x:x+bw+2*pad]
    error = cv.absdiff(patch, template).mean()/255
    return x, y, max(0, min(1, float(scores[j,i] - 0.25 * error)))

cmd = ['ffmpeg', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file',
       '-noaccurate_seek', '-ss', format(p['time'], '.6f'), '-i', path, '-map', '0:V:0',
       '-vf', f'fps={fps}:start_time=0:round=up:eof_action=pass,scale={W}:{H}:flags=area,format=bgr24',
       '-frames:v', str(count), '-f', 'rawvideo', 'pipe:1']
track = []
x, y, dx, dy = x0, y0, 0, 0
with subprocess.Popen(cmd, stdout=subprocess.PIPE,
                      creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)) as process:
    try:
        for index in range(count):
            data = process.stdout.read(W*H*3)
            if len(data) < W*H*3:
                if process.wait():
                    sys.exit('Could not decode the tracking range.')
                break
            pixels = np.frombuffer(data, np.uint8).reshape(H,W,3)
            frame = cv.copyMakeBorder(pixels, pad, pad, pad, pad, cv.BORDER_REPLICATE)
            if not index:
                # Keep the initial template fixed so drift cannot reinforce itself.
                template = frame[y:y+bh+2*pad, x:x+bw+2*pad].copy()
                if template.std(axis=(0,1)).max() < 3:
                    sys.exit('Select a more distinctive box containing visible edges or texture.')
                confidence = 1
            else:
                px = min(W-bw, max(0, x+dx))
                py = min(H-bh, max(0, y+dy))
                nx, ny, confidence = locate(frame, template, px, py)
                if confidence < 0.5:
                    break
                dx, dy = nx-x, ny-y
                x, y = nx, ny
            track.append(dict(time=round(p['time'] + index/fps, 6),
                              x=min(1-p['width'], max(0, round(p['x'] + (x-x0)/W, 6))),
                              y=min(1-p['height'], max(0, round(p['y'] + (y-y0)/H, 6))),
                              width=p['width'], height=p['height'], confidence=round(confidence, 4)))
    finally:
        if len(track) < count and process.poll() is None:
            process.terminate()
if not track:
    sys.exit('No decodable image at the requested tracking time.')
result = dict(track=track, confidence=round(sum(row['confidence'] for row in track) / count, 4))
if len(track) < count:
    result['lostAt'] = round(p['time'] + len(track)/fps, 6)
print(json.dumps(result))
`

export async function trackObject(
  media: Media,
  options: Request,
  signal?: AbortSignal,
  read?: ReadTrack,
  processing?: () => void,
): Promise<Track> {
  signal?.throwIfAborted()
  if (media.kind !== 'video') throw new Error(`${media.name} has no moving image.`)
  const { time, duration, x, y, width, height } = options
  if (!(time >= 0 && duration > 0 && duration <= 30 && time + duration <= media.duration + 1e-6)) {
    throw new Error('Select a tracking range within the source lasting up to 30 seconds.')
  }
  if (!(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1)) {
    throw new Error('Select a box inside the source frame using normalized coordinates.')
  }
  if (read) {
    const result = await modelTrack(media, options, read)
    signal?.throwIfAborted()
    if (result) return result
    processing?.()
  }
  const scale = Math.min(1, 640 / Math.max(media.width, media.height))
  const W = Math.round(media.width * scale)
  const H = Math.round(media.height * scale)
  if (width * W < 4 || height * H < 4) throw new Error('Choose a larger tracking box.')
  const fps = 8
  const count = Math.ceil(duration * fps)
  const request = JSON.stringify({ time, x, y, width, height, W, H, fps, count })
  const python = process.env.CUTLINE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const output = await run(python, ['-I', '-c', tracker, resolve(media.path), request], {
    signal,
    needsMediaTools: true,
  })
  return JSON.parse(output.toString())
}
