import type { AudioFormat } from "./types";

export type AudioRedactionRange = {
  endMs: number;
  label?: string;
  startMs: number;
};

export type AudioRedactionFill =
  | { kind: "silence" }
  | { amplitudeDb?: number; frequencyHz?: number; kind: "tone" };

export type AudioRedactionOptions = {
  fill?: AudioRedactionFill;
};

const DEFAULT_TONE_FREQ_HZ = 1_000;
const DEFAULT_TONE_AMPLITUDE_DB = -12;
const TAU = Math.PI * 2;
const INT16_MAX = 0x7fff;

const dbToLinear = (db: number) => Math.pow(10, db / 20);

const toInt16Array = (
  pcm: ArrayBuffer | ArrayBufferView,
  channels: number,
): Int16Array => {
  if (pcm instanceof Int16Array) {
    return pcm.slice();
  }
  if (pcm instanceof ArrayBuffer) {
    return new Int16Array(pcm.slice(0));
  }
  const view = pcm;
  const buffer = view.buffer.slice(
    view.byteOffset,
    view.byteOffset + view.byteLength,
  );
  return new Int16Array(buffer);
};

export function checkAudio(format: AudioFormat, size: number) {
  if (
    format.container !== "raw" ||
    format.encoding !== "pcm_s16le" ||
    ![1, 2].includes(format.channels) ||
    !Number.isSafeInteger(format.sampleRateHz) ||
    format.sampleRateHz < 1 ||
    format.sampleRateHz > 384000 ||
    size <= 0 ||
    size % (2 * format.channels)
  )
    throw Error("Invalid PCM frames");
}
function validate(range: AudioRedactionRange) {
  if (
    !Number.isFinite(range.startMs) ||
    !Number.isFinite(range.endMs) ||
    range.startMs < 0 ||
    range.endMs > Number.MAX_SAFE_INTEGER ||
    range.startMs >= range.endMs
  )
    throw Error("Invalid redaction interval");
}
const fillSilence = (
  samples: Int16Array,
  startFrame: number,
  endFrame: number,
  channels: number,
) => {
  const startSample = startFrame * channels;
  const endSample = Math.min(samples.length, endFrame * channels);
  for (let index = startSample; index < endSample; index += 1) {
    samples[index] = 0;
  }
};

const fillTone = (
  samples: Int16Array,
  startFrame: number,
  endFrame: number,
  format: AudioFormat,
  fill: AudioRedactionFill & { kind: "tone" },
) => {
  const channels = format.channels;
  const amplitude =
    INT16_MAX * dbToLinear(fill.amplitudeDb ?? DEFAULT_TONE_AMPLITUDE_DB);
  const frequencyHz = fill.frequencyHz ?? DEFAULT_TONE_FREQ_HZ;
  const phaseStep = (TAU * frequencyHz) / format.sampleRateHz;
  const startSample = startFrame * channels;
  const endSample = Math.min(samples.length, endFrame * channels);
  let phase = (startFrame * phaseStep) % TAU;
  for (let frame = startFrame; frame * channels < endSample; frame += 1) {
    const value = Math.round(Math.sin(phase) * amplitude);
    const clamped = Math.max(-INT16_MAX - 1, Math.min(INT16_MAX, value));
    for (let channel = 0; channel < channels; channel += 1) {
      const sampleIndex = frame * channels + channel;
      if (sampleIndex >= endSample || sampleIndex >= samples.length) break;
      samples[sampleIndex] = clamped;
    }
    phase += phaseStep;
    if (phase >= TAU) {
      phase -= TAU;
    }
  }
};

export const applyAudioRedaction = (
  pcm: ArrayBuffer | ArrayBufferView,
  format: AudioFormat,
  ranges: ReadonlyArray<AudioRedactionRange>,
  options: AudioRedactionOptions = {},
): Uint8Array => {
  if (format.container !== "raw" || format.encoding !== "pcm_s16le") {
    throw new Error(
      `applyAudioRedaction requires raw pcm_s16le input (got container=${format.container}, encoding=${format.encoding})`,
    );
  }
  checkAudio(format, pcm.byteLength);
  const samples = toInt16Array(pcm, format.channels);
  const fill: AudioRedactionFill = options.fill ?? { kind: "silence" };
  if (fill.kind === "tone") {
    const db = fill.amplitudeDb ?? DEFAULT_TONE_AMPLITUDE_DB,
      hz = fill.frequencyHz ?? DEFAULT_TONE_FREQ_HZ;
    if (
      !Number.isFinite(db) ||
      db > 0 ||
      db < -120 ||
      !Number.isFinite(hz) ||
      hz <= 0 ||
      hz >= format.sampleRateHz / 2
    )
      throw Error("Invalid tone");
  } else if (fill.kind !== "silence") throw Error("Invalid redaction fill");
  for (const range of mergeAudioRedactionRanges(ranges)) {
    const startFrame = Math.floor((range.startMs * format.sampleRateHz) / 1000);
    const endFrame = Math.ceil((range.endMs * format.sampleRateHz) / 1000);
    if (
      startFrame * format.channels >= samples.length ||
      endFrame * format.channels > samples.length
    )
      throw Error("Redaction outside recording");
    if (fill.kind === "tone") {
      fillTone(samples, startFrame, endFrame, format, fill);
    } else {
      fillSilence(samples, startFrame, endFrame, format.channels);
    }
  }
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
};

export const mergeAudioRedactionRanges = (
  ranges: ReadonlyArray<AudioRedactionRange>,
): AudioRedactionRange[] => {
  if (!Array.isArray(ranges) || ranges.length > 100000)
    throw Error("Invalid ranges");
  for (const range of ranges) validate(range);
  const sorted = [...ranges].sort(
    (left, right) => left.startMs - right.startMs,
  );
  const merged: AudioRedactionRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, range.endMs);
      if (range.label && !last.label) {
        last.label = range.label;
      }
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
};
