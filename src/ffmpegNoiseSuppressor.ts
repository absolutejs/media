import { checkAudio } from "./audioRedaction";
import type {
  NoiseSuppressor,
  NoiseSuppressorInput,
  NoiseSuppressorOutput,
} from "./noiseSuppression";
import type { AudioFormat } from "./types";
import { watchMedia } from "./healthLog";

export type FFmpegProcessHandle = {
  kill: () => void;
  exited: Promise<number>;
  stderr: ReadableStream<Uint8Array>;
  stdin: { end: () => void; write: (chunk: Uint8Array) => unknown };
  stdout: ReadableStream<Uint8Array>;
};

export type FFmpegSpawnInput = {
  args: string[];
  bin: string;
};

export type FFmpegSpawnFn = (input: FFmpegSpawnInput) => FFmpegProcessHandle;

const defaultSpawn: FFmpegSpawnFn = ({ args, bin }) => {
  const proc = Bun.spawn([bin, ...args], {
    stderr: "pipe",
    stdin: "pipe",
    stdout: "pipe",
  });
  return {
    kill: () => proc.kill(9),
    exited: proc.exited,
    stderr: proc.stderr as ReadableStream<Uint8Array>,
    stdin: {
      end: () => proc.stdin.end(),
      write: (chunk: Uint8Array) => proc.stdin.write(chunk),
    },
    stdout: proc.stdout as ReadableStream<Uint8Array>,
  };
};

export type FFmpegNoiseSuppressorMode =
  | { kind: "afftdn"; noiseFloorDb?: number }
  | { kind: "anlmdn"; strength?: number }
  | { kind: "arnndn"; modelPath: string };

export type CreateFFmpegNoiseSuppressorOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  binary?: string;
  mode?: FFmpegNoiseSuppressorMode;
  spawn?: FFmpegSpawnFn;
};

const ensureSupportedFormat = (format: AudioFormat) => {
  if (format.container !== "raw" || format.encoding !== "pcm_s16le") {
    throw new Error(
      `createFFmpegNoiseSuppressor requires raw pcm_s16le input (got container=${format.container}, encoding=${format.encoding})`,
    );
  }
};

const buildFilter = (mode: FFmpegNoiseSuppressorMode): string => {
  if (mode.kind === "arnndn") {
    if (
      !/^\/[a-zA-Z0-9_./-]{1,512}$/.test(mode.modelPath) ||
      mode.modelPath.split("/").includes("..")
    )
      throw Error("Invalid model path");

    return `arnndn=m=${mode.modelPath}`;
  }
  if (mode.kind === "anlmdn") {
    const strength = mode.strength ?? 0.0001;
    if (!Number.isFinite(strength) || strength < 0.00001 || strength > 10000)
      throw Error("Invalid strength");
    return `anlmdn=s=${strength}`;
  }
  const nf = mode.noiseFloorDb ?? -25;
  if (mode.kind !== "afftdn" || !Number.isFinite(nf) || nf < -80 || nf > -20)
    throw Error("Invalid filter");
  return `afftdn=nf=${nf}`;
};

const toUint8Array = (input: ArrayBuffer | ArrayBufferView): Uint8Array => {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
};

async function readBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
) {
  const bytes = new Uint8Array(limit);
  let n = 0;
  while (true) {
    const r = await reader.read();
    if (r.done) return bytes.subarray(0, n);
    if (!r.value.length || r.value.length > limit - n) throw Error();
    bytes.set(r.value, n);
    n += r.value.length;
  }
}
export const createFFmpegNoiseSuppressor = (
  options: CreateFFmpegNoiseSuppressorOptions = {},
): NoiseSuppressor => {
  const binary = options.binary ?? "ffmpeg";
  const mode: FFmpegNoiseSuppressorMode = options.mode ?? { kind: "afftdn" };
  const spawn = options.spawn ?? defaultSpawn;
  const max = options.maxBytes ?? 16777216,
    timeout = options.timeoutMs ?? 15000;
  if (
    !Number.isSafeInteger(max) ||
    max < 2 ||
    max > 16777216 ||
    !Number.isSafeInteger(timeout) ||
    timeout <= 0 ||
    timeout > 60000
  )
    throw Error("Invalid FFmpeg bounds");
  const filter = buildFilter(mode);
  const stop = new AbortController();
  let active: Promise<NoiseSuppressorOutput> | undefined;

  return {
    kind: `ffmpeg:${mode.kind}`,
    close: async () => {
      stop.abort();
      await active?.catch(() => {});
    },
    process: async ({
      format,
      pcm,
      signal,
    }): Promise<NoiseSuppressorOutput> => {
      if (
        active ||
        signal?.aborted ||
        stop.signal.aborted ||
        pcm.byteLength > max
      )
        throw Error("FFmpeg unavailable");
      format = { ...format };
      checkAudio(format, pcm.byteLength);

      ensureSupportedFormat(format);
      const args = [
        "-nostdin",
        "-filter_threads",
        "1",
        "-threads",
        "1",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "s16le",
        "-ar",
        String(format.sampleRateHz),
        "-ac",
        String(format.channels),
        "-i",
        "pipe:0",
        "-af",
        filter,
        "-f",
        "s16le",
        "-ar",
        String(format.sampleRateHz),
        "-ac",
        String(format.channels),
        "pipe:1",
      ];
      const cancel = AbortSignal.any([
        stop.signal,
        ...(signal ? [signal] : []),
      ]);
      active = watchMedia("noise-suppression", "ffmpeg:" + mode.kind, () =>
        run(args, format, new Uint8Array(toUint8Array(pcm)), cancel),
      );
      try {
        return await active;
      } finally {
        active = undefined;
      }
    },
  };
  async function run(
    args: string[],
    format: AudioFormat,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) {
    let proc: FFmpegProcessHandle;
    try {
      proc = spawn({ args, bin: binary });
    } catch (error) {
      throw Error(
        (error as { code?: string })?.code === "ENOENT"
          ? "FFmpeg executable not found"
          : "FFmpeg spawn failed",
      );
    }
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    let abort!: () => void;
    const canceled = new Promise<never>((_, reject) => {
      abort = () => reject(Error());
    });
    const timer = setTimeout(abort, timeout);
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) throw Error();
      readers.push(proc.stdout.getReader());
      readers.push(proc.stderr.getReader());
      const write = async () => {
        const n = await proc.stdin.write(bytes);
        if (typeof n === "number" && n !== bytes.length) throw Error();
        await proc.stdin.end();
      };
      const [out] = await Promise.race([
        Promise.all([
          readBounded(readers[0]!, bytes.length),
          readBounded(readers[1]!, 65536),
          proc.exited.then((code) => {
            if (code !== 0) throw Error();
          }),
          write(),
        ]),
        canceled,
      ]);
      if (out.length !== bytes.length || signal.aborted) throw Error();
      return { bytes: out, format };
    } catch {
      try {
        proc.kill();
      } catch {}
      for (const reader of readers) void reader.cancel().catch(() => {});
      let cleanup: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          proc.exited,
          new Promise<never>((_, reject) => {
            cleanup = setTimeout(() => reject(Error()), 1000);
          }),
        ]);
      } catch {
        stop.abort();
        throw Error("FFmpeg cleanup unconfirmed");
      } finally {
        clearTimeout(cleanup);
      }
      throw Error("FFmpeg processing failed");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      for (const r of readers) r.releaseLock();
    }
  }
};
