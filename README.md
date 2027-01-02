# AbsoluteJS Media

`@absolutejs/media` provides low-level realtime media primitives for AbsoluteJS packages.

It owns generic media frame, transport, processor graph, calibration, resampling, speech activity, and interruption reports. Product-specific voice routes, readiness gates, provider orchestration, operations records, and proof-pack integrations stay in `@absolutejs/voice`.

## Installation

```sh
bun add @absolutejs/media
```

## Media frames

```ts
import { createMediaFrame } from "@absolutejs/media";

const pcmBytes = new Uint8Array(320);
const frame = createMediaFrame({
  at: Date.now(),
  audio: pcmBytes,
  durationMs: 20,
  id: "frame-1",
  kind: "input-audio",
  source: "browser",
});
```

Use transports and processor graphs to move and transform frames, then build calibration, VAD, interruption, quality, WebRTC, and continuity reports at the boundaries your application operates.

See `MEDIA_PLAN.md` for the media runtime roadmap. Voice-specific product needs live in `../voice/VOICE_PLAN.md`.

## Health checks

`@absolutejs/media/health` gives a status page its checks, for [`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createMediaHealthChecks } from "@absolutejs/media/health";

const checker = createHealthChecker({
  checks: createMediaHealthChecks({ group: "Calls" }),
});
```

| Check                     | Audience | Warns                                                 | Fails                                              |
| ------------------------- | -------- | ----------------------------------------------------- | -------------------------------------------------- |
| `media_transport`         | public   | a call couldn't connect, send, receive or close       | 3 calls in a row, or half of them                  |
| `media_processing`        | public   | a processing step broke and silenced a call           | 3 calls in a row, or half of them                  |
| `media_dropped_audio`     | team     | 1% of audio dropped, because processing can't keep up | 10%                                                |
| `media_noise_suppression` | team     | it failed, or hasn't answered for 30 seconds          | 3 in a row, or at once when ffmpeg isn't installed |
| `media_quality`           | public   | at least 3 of 5 or more calls reported bad audio      | half of them did                                   |
| `media_reports`           | team     | a quality report couldn't be saved                    | 3 in a row                                         |

Transports, processor graphs, the noise suppressors and `writeMediaArtifact` record as they run, once per call. `media_quality` needs one line, where you build a quality, transport, telephony or WebRTC report of a real call:

```ts
import { recordMediaReport } from "@absolutejs/media/health";

recordMediaReport(buildMediaQualityReport({ frames }));
```

Single failures warn only while they are at least 1% of what ran. Quiet is never broken. A caller hanging up and audio in an unsupported format never count. Messages never hold call names, audio or error text.

Options: `windowMs` (5 min), `failAfter` (3), `stuckAfterMs` (30 s), `droppedShare` (`{ warn: 0.01, fail: 0.1 }`), `graceMs` (2 min after start, while a failing check passes with `observed.wouldBe`), `exclude` and `describe`. The log is per process: each instance reports what it saw itself.

## What's new

### 0.0.1-beta.16

- `writeMediaArtifact` lazy-imports `node:fs/promises`/`node:path` so the function can ship in browser bundles without breaking parse. Server callers see no behavioral change.

### 0.0.1-beta.15

Compact artifact helpers for product packages that want to inspect media health without a hosted dashboard.

- Compact summary types and helpers: `summarizeMediaQualityReport(...)`, `summarizeMediaTransportReport(...)`, `summarizeMediaProcessorGraphReport(...)` produce array-free, stable-shape summaries with `issueCodes` you can gate on.
- Markdown renderers: `renderMediaQualityMarkdown(...)`, `renderMediaTransportMarkdown(...)`, `renderMediaProcessorGraphMarkdown(...)` emit compact human-readable artifacts.
- Artifact bundles: `buildMediaQualityArtifact(...)`, `buildMediaTransportArtifact(...)`, `buildMediaProcessorGraphArtifact(...)` return `{ json, jsonValue, markdown, summary }` for a single call.
- Writer: `writeMediaArtifact({ dir, slug, json, markdown, summary })` persists `<slug>.json` + `<slug>.md` side by side.
- Redaction: `redactMediaReport(report, { mode, metadataAllow, metadataDeny, truncateArraysAt })` strips or masks noisy metadata before persisting.

Consumed by `@absolutejs/voice@0.0.22-beta.464+` to shrink the voice proof-pack `mediaPipelineCalibrationAssertion` summary from ~35 KB to ~1.7 KB and to link readable per-report artifacts (`media-quality.{json,md}`, `media-transport.{json,md}`, `media-processor-graph.{json,md}`) instead of inlining raw realtime-channel internals.

## Migrating to 0.0.1-beta.30

Use complete little-endian signed 16-bit PCM frames with one or two channels. Supply finite positive-width intervals inside the recording. The end is exclusive and rounds up to cover partial frames. Validate transcript completeness independently before exporting audio.

Each FFmpeg suppressor runs one job at a time. Use trusted binaries and model paths. Inputs are capped at 16 MiB, output must match the input length, and diagnostics are limited to 64 KiB and withheld from errors. Set maxBytes to lower the limit and timeoutMs to change the 15 second deadline up to 60 seconds. Pass signal to process for cancellation or close the instance to stop it permanently. A custom spawn must return a kill method and confirm exit through exited. Supervise the host process and enforce OS resource limits separately.

## Edit pictures

`@absolutejs/media/images` removes backgrounds, trims, recolors and enlarges pictures. It works on plain pixels, so it runs in a browser, a worker or on a server, and sends nothing anywhere.

```ts
import {
  loadPixels,
  pngOfPixels,
  removeBackground,
  replaceColor,
  trimImage,
  upscaleImage,
} from "@absolutejs/media/images";

const picture = await loadPixels(url);
const { pixels, result } = removeBackground(picture);
const logo = trimImage(pixels, { padding: 8 });
const red = replaceColor(logo, "#1d4ed8", "#c8102e");
const large = upscaleImage(red, 4);
const png = await pngOfPixels(large);
```

`removeBackground` handles a logo or art on one plain color, without AI. Its `result` is `busy` when there is no plain background, as in a photo. For photos, two small models run on the same device through [ONNX Runtime](https://onnxruntime.ai):

```ts
import { createCutOut, createUpscaler } from "@absolutejs/media/images";
import * as ort from "onnxruntime-web/wasm";

const cutOut = createCutOut({ model: "/models/u2netp.onnx", ort });
const upscale = createUpscaler({
  model: "/models/realesr-general-x4v3.onnx",
  ort,
});
```

Host the model files yourself. These have been tried:

| Model                                                          | Use              | Size   | License      |
| -------------------------------------------------------------- | ---------------- | ------ | ------------ |
| [U²-Net small](https://github.com/xuebinqin/U-2-Net)           | `createCutOut`   | 4.6 MB | Apache 2.0   |
| [realesr-general-x4v3](https://github.com/xinntao/Real-ESRGAN) | `createUpscaler` | 4.9 MB | BSD 3-Clause |
