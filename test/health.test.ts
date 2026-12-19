import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearMediaHealthLog,
  createMediaHealthChecks,
  recordMediaReport,
  type MediaHealthCheckName,
  type MediaHealthOptions,
} from "../src/health";
import {
  mediaFailureKind,
  recordMediaFailure,
  recordMediaFrame,
  recordMediaSuccess,
} from "../src/healthLog";
import {
  createFFmpegNoiseSuppressor,
  createKrispNoiseSuppressor,
  createMediaProcessorGraph,
  createMediaTransport,
  writeMediaArtifact,
  type MediaFrame,
} from "../src";

const MINUTE = 60_000;
const format = {
  channels: 1,
  container: "raw",
  encoding: "pcm_s16le",
  sampleRateHz: 16_000,
} as const;
const frame: MediaFrame = { id: "f", kind: "input-audio", source: "browser" };
const run = async (
  name: MediaHealthCheckName,
  options: MediaHealthOptions = {},
) => {
  const check = createMediaHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const quietly = async (count: number, work: () => unknown) => {
  for (let index = 0; index < count; index += 1)
    await Promise.resolve()
      .then(work)
      .catch(() => undefined);
};
const broken = () => {
  throw new Error("carrier said no to +15551234567");
};
const call = (options: object = {}) =>
  createMediaTransport({ name: "Ana's call", ...options });

beforeEach(clearMediaHealthLog);
afterEach(clearMediaHealthLog);

describe("media health checks", () => {
  test("pass when nothing has run", async () => {
    for (const check of createMediaHealthChecks({ graceMs: 0 }))
      expect((await check.check()).status).toBe("pass");
  });

  test("describe themselves, with a group on public ones only", () => {
    const checks = createMediaHealthChecks({
      describe: { media_transport: { title: "Calls" } },
      exclude: ["media_reports"],
      group: "Voice",
    });
    const described = new Map(checks.map((c) => [c.name, c.describe]));

    expect(described.has("media_reports")).toBe(false);
    expect(described.get("media_transport")).toMatchObject({
      group: "Voice",
      source: "@absolutejs/media",
      title: "Calls",
    });
    expect(described.get("media_dropped_audio")?.group).toBeUndefined();
  });

  test("a failing check passes during the grace period and says so", async () => {
    await quietly(3, () => call({ onConnect: broken }).connect());
    let now = Date.now();
    const check = createMediaHealthChecks({ now: () => now }).find(
      (candidate) => candidate.name === "media_transport",
    );
    expect(await check?.check()).toMatchObject({
      observed: { wouldBe: "fail" },
      status: "pass",
    });
    now += 3 * MINUTE;
    expect((await check?.check())?.status).toBe("fail");
    now += 5 * MINUTE;
    expect((await check?.check())?.status).toBe("pass");
  });
});

describe("transports", () => {
  test("calls that can't connect warn, then fail, without naming anyone", async () => {
    await quietly(1, () => call({ onConnect: broken }).connect());
    expect((await run("media_transport")).status).toBe("warn");
    await quietly(2, () => call({ onConnect: broken }).connect());
    const result = await run("media_transport");
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result)).not.toMatch(/Ana|1555/u);
  });

  test("one broken call counts once, and a working one breaks the row", async () => {
    const one = call({ onSend: broken });
    await quietly(5, () => one.send(frame));
    expect((await run("media_transport")).observed).toMatchObject({
      failures: 1,
    });
    await call().send(frame);
    await quietly(1, () => call({ onSend: broken }).send(frame));
    expect((await run("media_transport")).status).toBe("warn");
  });

  test("half of many calls failing fails", async () => {
    for (let index = 0; index < 4; index += 1) {
      await call().send(frame);
      await quietly(1, () => call({ onSend: broken }).send(frame));
    }
    expect((await run("media_transport")).status).toBe("fail");
  });

  test("a caller hanging up isn't a failure", async () => {
    const gone = () => {
      throw new Error("WebSocket connection is already closed");
    };
    await quietly(4, () => call({ onSend: gone }).send(frame));
    expect((await run("media_transport")).status).toBe("pass");
  });

  test("a handler that breaks on received audio, and a close that fails, count", async () => {
    const receiving = call();
    receiving.onFrame(broken);
    await quietly(1, () => receiving.receive(frame));
    const closing = call({ onClose: broken });
    await quietly(1, () => closing.close());
    expect(closing.state()).toBe("failed");
    expect((await run("media_transport")).observed).toMatchObject({
      failures: 2,
    });
  });

  test("a long call that keeps up has no backlog", async () => {
    const transport = call({ maxBufferedFrames: 2 });
    for (let index = 0; index < 50; index += 1) await transport.receive(frame);
    expect(transport.report().backpressureEvents).toBe(0);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    transport.onFrame(() => held);
    const pending = [1, 2, 3].map(() => transport.receive(frame));
    expect(transport.report().backpressureEvents).toBe(1);
    release();
    await Promise.all(pending);
  });
});

describe("processing", () => {
  const graph = (process: () => never | MediaFrame) =>
    createMediaProcessorGraph({
      nodes: [{ kind: "processor", name: "Ana's filter", process }],
    });

  test("a step that breaks every call fails", async () => {
    for (let index = 0; index < 3; index += 1) {
      const one = graph(broken);
      await quietly(10, () => one.process(frame));
    }
    const result = await run("media_processing");
    expect(result.status).toBe("fail");
    expect(result.observed).toMatchObject({ failures: 3 });
    expect(JSON.stringify(result)).not.toContain("Ana");
  });

  test("calls that start well and then break fail too", async () => {
    for (let index = 0; index < 3; index += 1) {
      let works = true;
      const one = graph(() => (works ? frame : broken()));
      await one.process(frame);
      works = false;
      await quietly(1, () => one.process(frame));
    }
    expect((await run("media_processing")).status).toBe("fail");
  });

  test("a full queue counts as dropped audio", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const one = createMediaProcessorGraph({
      backpressureStrategy: "drop",
      maxInFlightFrames: 1,
      nodes: [
        {
          kind: "processor",
          name: "slow",
          process: async (current) => {
            await held;

            return current;
          },
        },
      ],
    });
    const first = one.process(frame);
    for (let index = 0; index < 600; index += 1) await one.process(frame);
    release();
    await first;
    const result = await run("media_dropped_audio");
    expect(result.status).toBe("fail");
    expect(result.observed).toMatchObject({ dropped: 600, frames: 601 });
  });

  test("a few dropped frames, or too few to judge, pass", async () => {
    for (let index = 0; index < 20; index += 1) recordMediaFrame(true);
    expect((await run("media_dropped_audio")).status).toBe("pass");
    for (let index = 0; index < 980; index += 1) recordMediaFrame(false);
    expect((await run("media_dropped_audio")).status).toBe("warn");
    for (let index = 0; index < 4_000; index += 1) recordMediaFrame(false);
    expect((await run("media_dropped_audio")).status).toBe("pass");
  });
});

describe("noise suppression", () => {
  const pcm = new Uint8Array(new Int16Array(160).buffer);

  test("a missing ffmpeg fails at once", async () => {
    const suppressor = createFFmpegNoiseSuppressor({
      binary: "no-such-ffmpeg-here",
    });
    await quietly(1, () => suppressor.process({ format, pcm }));
    const result = await run("media_noise_suppression");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("isn't installed");
  });

  test("a program that quits early says why instead of a broken pipe", async () => {
    const directory = await mkdtemp(join(tmpdir(), "media-health-"));
    try {
      const binary = join(directory, "ffmpeg");
      await writeFile(
        binary,
        "#!/bin/sh\necho 'no such filter' >&2\nexit 3\n",
        {
          mode: 0o755,
        },
      );
      const suppressor = createFFmpegNoiseSuppressor({ binary });
      await expect(
        Promise.resolve(
          suppressor.process({ format, pcm: new Uint8Array(4_000_000) }),
        ),
      ).rejects.toThrow("exit 3): no such filter");
      expect((await run("media_noise_suppression")).status).toBe("warn");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("a licensed processor that breaks counts; the wrong format doesn't", async () => {
    const suppressor = createKrispNoiseSuppressor({
      processor: { frameSize: 160, processFrame: broken },
    });
    await quietly(3, () =>
      suppressor.process({ format: { ...format, channels: 2 }, pcm }),
    );
    expect((await run("media_noise_suppression")).status).toBe("pass");
    await quietly(3, () => suppressor.process({ format, pcm }));
    expect((await run("media_noise_suppression")).status).toBe("fail");
  });

  test("one that never answers warns", async () => {
    let release: (value: Int16Array) => void = () => undefined;
    const suppressor = createKrispNoiseSuppressor({
      processor: {
        frameSize: 160,
        processFrame: () =>
          new Promise<Int16Array>((resolve) => {
            release = resolve;
          }),
      },
    });
    const pending = suppressor.process({ format, pcm });
    await Bun.sleep(1);
    const later = { now: () => Date.now() + 31_000 };
    expect((await run("media_noise_suppression", later)).status).toBe("warn");
    release(new Int16Array(160));
    await pending;
    expect((await run("media_noise_suppression", later)).status).toBe("pass");
  });
});

describe("quality and saved reports", () => {
  test("one bad call is the caller's; many are the app's", async () => {
    const report = (status: "fail" | "pass", count: number) => {
      for (let index = 0; index < count; index += 1)
        recordMediaReport({ status });
    };
    report("pass", 7);
    report("fail", 2);
    expect((await run("media_quality")).status).toBe("pass");
    report("fail", 1);
    expect((await run("media_quality")).status).toBe("warn");
    report("fail", 5);
    expect((await run("media_quality")).status).toBe("fail");
  });

  test("reports that can't be written warn, and work again", async () => {
    const directory = await mkdtemp(join(tmpdir(), "media-health-"));
    const write = (dir: string) =>
      writeMediaArtifact({
        dir,
        json: "{}",
        markdown: "",
        slug: "s",
        summary: {},
      } as Parameters<typeof writeMediaArtifact>[0]);
    try {
      const file = join(directory, "file");
      await writeFile(file, "");
      await quietly(1, () => write(join(file, "below")));
      expect((await run("media_reports")).status).toBe("warn");
      await write(directory);
      await quietly(1, () => write(join(file, "below")));
      expect((await run("media_reports")).observed).toMatchObject({
        failuresInRow: 1,
      });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("failure kinds", () => {
    const named = (code: string) => Object.assign(new Error("x"), { code });
    expect(mediaFailureKind(named("ENOENT"))).toBe("missing-tool");
    expect(mediaFailureKind(named("ENOSPC"))).toBe("full");
    expect(mediaFailureKind(named("EACCES"))).toBe("denied");
    expect(mediaFailureKind(named("EPIPE"))).toBeNull();
    expect(mediaFailureKind(new DOMException("x", "TimeoutError"))).toBe(
      "timeout",
    );
  });
});

test("a busy app is judged by its share of failures, not by a few", async () => {
  const work = (ok: boolean) =>
    ok
      ? recordMediaSuccess("artifacts", "write")
      : recordMediaFailure("artifacts", "write", new Error("x"));
  const status = async () => (await run("media_reports")).status;
  for (let index = 0; index < 4_000; index += 1) work(index % 400 !== 0);
  expect(await status()).toBe("pass");
  for (let index = 0; index < 1_000; index += 1) work(index % 5 !== 0);
  expect(await status()).toBe("warn");
  for (let index = 0; index < 20_000; index += 1) work(index % 3 === 0);
  expect(await status()).toBe("fail");
});
