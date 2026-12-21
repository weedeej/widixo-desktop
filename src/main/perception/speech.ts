import type { Media } from '@widixo/core/shared/model'
import { run } from '../process'

// Keep the optional adapter in the application bundle. The script is constant.
// User filenames are passed as argv, never interpolated into executable code.
const whisper = String.raw`
import importlib.util, json, os, pathlib, subprocess, sys
os.environ['HF_HUB_OFFLINE'] = '1'
path, model = sys.argv[1:]
weights = pathlib.Path(model).expanduser()

def samples():
    # Use the same stream and presentation clock as beat analysis, including
    # delayed audio. Both Whisper implementations accept mono PCM at 16 kHz.
    import numpy as np
    pcm = subprocess.check_output([
        'ffmpeg', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file',
        '-i', path, '-map', '0:a:0', '-ac', '1', '-af', 'aresample=16000:first_pts=0',
        '-f', 'f32le', 'pipe:1'
    ], creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    return np.frombuffer(pcm, dtype='<f4')

if not weights.is_file() and importlib.util.find_spec('faster_whisper'):
    from faster_whisper import WhisperModel
    try:
        engine = WhisperModel(model, device='cpu', compute_type='int8', local_files_only=True)
    except (OSError, ValueError):
        sys.exit('No local Faster Whisper model found. Set WHISPER_MODEL to a cached model directory or name.')
    segments, _ = engine.transcribe(samples(), temperature=0.0, vad_filter=True)
    rows = [(s.start, s.end, s.text) for s in segments]
else:
    if not importlib.util.find_spec('whisper'):
        sys.exit('Install faster-whisper and cache a model to enable transcription.')
    if not weights.is_file():
        cache = pathlib.Path(os.environ.get('XDG_CACHE_HOME', pathlib.Path.home() / '.cache'))
        weights = cache / 'whisper' / (model + '.pt')
    if not weights.is_file():
        sys.exit('No local Whisper model found. Set WHISPER_MODEL to a cached checkpoint or install faster-whisper and cache a model.')
    import whisper
    engine = whisper.load_model(str(weights), device='cpu')
    result = engine.transcribe(samples(), fp16=False, temperature=0.0, verbose=None)
    rows = [(s['start'], s['end'], s['text']) for s in result['segments']]
print(json.dumps([dict(start=round(a, 3), end=round(b, 3), text=t.strip())
                  for a, b, t in rows if t.strip() and b > a]))
`

export async function transcribe(
  media: Media,
  signal?: AbortSignal,
): Promise<NonNullable<Media['transcript']>> {
  if (!media.hasAudio) throw new Error(`${media.name} has no audio track.`)
  const python = process.env.WHISPER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const model = process.env.WHISPER_MODEL || 'base'
  const output = await run(python, ['-I', '-c', whisper, media.path, model], {
    signal,
    needsMediaTools: true,
  })
  return JSON.parse(output.toString())
}
