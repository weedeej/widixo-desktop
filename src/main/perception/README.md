# Local media analysis

FFprobe reads stream information and FFmpeg decodes source material. Times use seconds from the beginning of the imported source. Frames and posters are generated JPEGs. The inspection sheet shows up to six requested timestamps. The default samples cover the duration of the source.

- Scene detection measures changes in both position and color distribution at 12 samples per second. The result lists cuts, excluding the start and end. Motion scores measure inter-frame change from 0 to 1, excluding detected cuts.
- Music analysis estimates tempo between 60 and 200 BPM from local attacks. A tempo of 0 means there was too little periodic evidence. Confidence measures how well the grid explains detected attacks. Downbeats assume a four-beat meter and can be ambiguous on tracks with weak accents.
- Energy and band levels are relative to the source peak. There are up to 1,024 equal-width bins spanning the file. The detector uses an 8 kHz mono mix and 10 ms attack windows. The upper band covers the upper end of that mix, up to 4 kHz.

## Finding moments

Use **Discover moments** in the media library. Select a group of sources and leave search empty to see highlights. Combine words like `portrait warm`, `steady`, `speech`, or `annotated` with a filename, story note, moment note, or previously transcribed dialogue. The search matches all words. Choose a result to jump to its source time, add a note or append the range to the timeline. A video’s **Frames** button gives a closer look when direct playback is unavailable.

The assistant can use `discover_moments` on a selected pool. Results cover scenes in spans of up to eight seconds and interleave sources. A contact sheet can show six candidates at a time, numbered in reading order in the tool response. Motion, color, brightness and framing tags come from sampled pixels. The agent should check the actual frames before describing subjects or actions. Video indexing samples 12 frames per second for recordings up to 90 seconds and four per second for longer recordings. Fast events may fall between samples.

The host caches measurements by source path, size, modification time and analysis settings. Project-specific notes stored by `annotate_moment` remain separate from this cache and from creative templates. A replacement source gets its own notes. Search results can include notes and transcript excerpts when requested by the assistant.

## Context for assistant edits

Before a new production storyboard, `survey_sources` covers up to 30 remaining visual assets per call. Only successfully supplied source frames and valid, recalled observations count. Unavailable items are reported separately. Initial storyboards, `inspect_frames` and displayed discovery tiles count toward the same survey. A survey is an overview. Use `inspect_ranges` to inspect specific video actions and neighboring frames, in original source seconds.

`record_context` binds each description to an actual sample, an event label and optional uncertainty. `recall_context` searches those descriptions in the current pool. Observations are stored in `context-<project ID>.json`, keyed by source identity, file path, size, modification time and media notes. Recalled sample times cannot establish new observations. These files stay separate from creative templates and the image cache.

The host checks visual source intervals, including independently timed layers and rate changes. A photo needs a sample at zero. For a video longer than two source frames, samples must cover both ends within the smaller of 35% of its length and three seconds, with no internal gap over four seconds. Coverage accounts for the final decodable frame. An observation must fall in the selected interval. Review and apply recheck saved evidence against the current files. These checks establish sampling and traceability. The editor still judges meaning, narrative continuity and emotional significance.

## Musical sections

On recordings of at least 24 seconds with a clear beat, the analyzer compares four-bar passages up to three minutes apart. It measures the strength of the twelve pitch classes across three octaves, then compares their order beat by beat. A repeat needs a musically different passage in between and a clear energy contrast. Stronger repeats get the label `chorus candidate`, quieter ones `verse candidate`.

These labels are editing cues. The analyzer does not read lyrics. Instrumental hooks can resemble choruses, and it can miss key changes, quiet choruses or irregular meters. Short recordings, drones, unchanged loops and passages without enough evidence retain the energy labels `quiet`, `low`, `steady` or `high`.

**Music map** in a discovery result or the assistant's `music_map` tool checks successive eight-second passages for tempo changes. The map shows confidence, sections and prominent attacks in source seconds. Free timing marks areas without a reliable local pulse. The map keeps the original global grid when it fits and uses a local grid when a tempo change has sufficient support. Music created in Widixo retains its exact composer clock. Section boundaries and changes of tempo are estimates. Use a closer time window to inspect more accents.

Widixo uses the built-in streaming detector on every machine. For recordings up to ten minutes, it can supplement this with a Librosa spectral onset analysis. Set `LIBROSA_PYTHON` to a local interpreter with Librosa installed. It otherwise tries `CUTLINE_PYTHON`, then the system Python. The optional pass uses a temporary mono decode at 24 kHz and removes it afterward. Missing Python packages fall back to built-in analysis automatically.

## Optional object tracking

The agent can call `track_object` with a normalized bounding box, start time, and duration of up to 30 seconds. Desktop account providers can return timed boxes from permitted video reads or silent video samples. Codex can submit positions after native range review and inspection of timestamped frames. Each position and optional loss time must match a delivered sample of the same source. A description alone cannot establish a track. These estimates do not count as shot review.

If native tracking is unavailable or the observations are unusable, Desktop falls back to OpenCV. Install `opencv-python` in the local Python environment and set `CUTLINE_PYTHON` to the interpreter path if needed. The local tracker matches a fixed-size patch eight times a second. It returns positions, a similarity and coverage score, and a loss time when it loses the subject. Distinctive textures work best. Repeated patterns, rotation, scale changes and occlusion can confuse it.

## Optional local transcription

Transcription needs Python and model weights. To set up Faster Whisper on Windows, run these commands in PowerShell from the project root. The second command installs dependencies and the third downloads the multilingual `base` model once.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install faster-whisper
.\.venv\Scripts\python.exe -c "from faster_whisper import WhisperModel; WhisperModel('base', device='cpu', compute_type='int8')"
$env:WHISPER_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
npm start
```

On macOS and Linux, use `python3` and `.venv/bin/python`, then `export WHISPER_PYTHON="$PWD/.venv/bin/python"` before launching. For a packaged app, launch it with these environment variables in scope.

- `WHISPER_PYTHON` selects the Python executable. It defaults to `python` on Windows and `python3` elsewhere.
- `WHISPER_MODEL` can select a different cached Faster Whisper model name or local model directory. With the `openai-whisper` package, set it to the absolute path of a trusted local `.pt` checkpoint. If Faster Whisper is absent, the adapter also checks the OpenAI Whisper model cache for the selected name.

Alternatively, with `openai-whisper` installed in the default Python environment, the build can bundle the multilingual Tiny checkpoint. To populate the ignored local model directory, run `python -I -c "import whisper; whisper._download(whisper._MODELS['tiny'], '.models', False)"` from the repo. The build checks the SHA-256 digest before copying the weights. It uses that checkpoint when neither Whisper environment variable is set. The [model license](../../../assets/whisper-license.txt) ships alongside it.

The adapter runs on the CPU in offline mode. It returns text segments with start and end times. Transcription never downloads model weights. The editing agent may receive the transcript as context.
