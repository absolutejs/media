// What the package saw while it ran, for the checks in
// `@absolutejs/media/health`: transports, processor graphs, noise
// suppression, dropped audio and saved reports.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. It also runs in browsers, where
// nothing reads it. No names, audio or error text are kept.

export type MediaHealthSeries =
  "artifacts" | "noise-suppression" | "processing" | "quality" | "transport";

/** A failure's meaning. The first lasts until someone acts. */
export type MediaFailureKind =
  "missing-tool" | "full" | "denied" | "timeout" | "error";

export type MediaHealthEvent = {
  at: number;
  /** The step or tool, so each is judged by itself. */
  key: string;
  kind: MediaFailureKind | "success";
  ok: boolean;
};

type FrameCounts = { dropped: number; taken: number };

type Outcomes = { failed: number; ok: number };

type MediaHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, Outcomes>>;
  /** Frames graphs were given and dropped, by minute. */
  frames: Map<number, FrameCounts>;
  lastSuccess: Map<string, number>;
  series: Map<MediaHealthSeries, MediaHealthEvent[]>;
  waiting: Map<symbol, { series: MediaHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/media/health-log");

const isLog = (value: unknown): value is MediaHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "counts") instanceof Map &&
  Reflect.get(value, "frames") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: MediaHealthLog = {
    counts: new Map(),
    frames: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (name: string, ok: boolean, when: number) => {
  const minutes = log.counts.get(name) ?? new Map<number, Outcomes>();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts[ok ? "ok" : "failed"] += 1;
};

const append = (series: MediaHealthSeries, event: MediaHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Successes are spaced a second apart, but the first one after a failure is
 *  always kept: "in a row" must mean nothing worked in between. */
export const recordMediaSuccess = (
  series: MediaHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, true, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

/* The other side leaving, or audio in a format the caller may not send. */
const CALLER =
  /requires (?:raw pcm_s16le|mono)|AbortError|ECONNRESET|EPIPE|(?:socket|stream|connection|channel|call|peer)\b[^.]{0,40}\b(?:closed|ended|not open|hung up)|readyState|InvalidStateError/iu;

/** What a failure means, or null when the caller brought it about. */
export const mediaFailureKind = (error: unknown): MediaFailureKind | null => {
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  if (CALLER.test(text)) return null;
  if (/ENOENT|executable not found|command not found/iu.test(text))
    return "missing-tool";
  if (/ENOSPC|EDQUOT/u.test(text)) return "full";
  if (/EACCES|EPERM|EROFS/u.test(text)) return "denied";
  if (/TimeoutError|ETIMEDOUT|timed out/iu.test(text)) return "timeout";

  return "error";
};

export const recordMediaFailure = (
  series: MediaHealthSeries,
  key: string,
  error: unknown,
  when = Date.now(),
) => {
  const kind = mediaFailureKind(error);
  if (kind === null) return;
  count(`${series}:${key}`, false, when);
  log.lastSuccess.delete(`${series}:${key}`);
  append(series, { at: when, key, kind, ok: false });
};

/** Run something and record whether it worked. */
export const watchMedia = async <Value>(
  series: MediaHealthSeries,
  key: string,
  run: () => Promise<Value> | Value,
) => {
  const call = Symbol(key);
  log.waiting.set(call, { series, startedAt: Date.now() });
  try {
    const value = await run();
    recordMediaSuccess(series, key);

    return value;
  } catch (error) {
    recordMediaFailure(series, key, error);
    throw error;
  } finally {
    log.waiting.delete(call);
  }
};

/** Records one call's part in a step once each way, so a long call doesn't
 *  outweigh the others and a broken one isn't counted for every frame. */
export const mediaCallRecorder = (series: MediaHealthSeries) => {
  const failed = new Set<string>();
  const worked = new Set<string>();

  return {
    failed: (key: string, error: unknown) => {
      if (failed.has(key)) return;
      failed.add(key);
      recordMediaFailure(series, key, error);
    },
    worked: (key: string) => {
      if (worked.has(key)) return;
      worked.add(key);
      const at = Date.now();
      count(`${series}:${key}`, true, at);
      append(series, { at, key, kind: "success", ok: true });
    },
  };
};

export const recordMediaFrame = (dropped: boolean, when = Date.now()) => {
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = log.frames.get(minute);
  if (!counts) {
    counts = { dropped: 0, taken: 0 };
    log.frames.set(minute, counts);
    for (const at of log.frames.keys())
      if (at < when - RETENTION_MS) log.frames.delete(at);
  }
  if (dropped) counts.dropped += 1;
  else counts.taken += 1;
};

/** Hand a quality, transport, telephony or WebRTC report of a real call to the
 *  health checks. Nothing in it is kept but its status. */
export const recordMediaReport = (report: {
  status: "fail" | "pass" | "warn";
}) => {
  const failed = report.status === "fail";
  append("quality", {
    at: Date.now(),
    key: "calls",
    kind: failed ? "error" : "success",
    ok: !failed,
  });
};

export const mediaFrames = (since: number) => {
  const total: FrameCounts = { dropped: 0, taken: 0 };
  for (const [minute, counts] of log.frames) {
    if (minute + MINUTE <= since) continue;
    total.dropped += counts.dropped;
    total.taken += counts.taken;
  }

  return total;
};

export const mediaWaitingSince = (series: MediaHealthSeries) =>
  [...log.waiting.values()]
    .filter((call) => call.series === series)
    .map((call) => call.startedAt);

export const mediaCounts = (
  series: MediaHealthSeries,
  key: string,
  since: number,
) => {
  const total: Outcomes = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};

export const mediaHealthEvents = (series: MediaHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearMediaHealthLog = () => {
  log.counts.clear();
  log.frames.clear();
  log.lastSuccess.clear();
  log.series.clear();
  log.waiting.clear();
};
