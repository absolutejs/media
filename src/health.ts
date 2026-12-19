/**
 * `@absolutejs/media/health` — live audio's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createMediaHealthChecks() });
 *
 * Nothing to wire but `media_quality`, which judges the reports you hand to
 * `recordMediaReport`. Quiet is never broken, and a caller hanging up never
 * counts against the app.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  mediaCounts,
  mediaFrames,
  mediaHealthEvents,
  mediaWaitingSince,
  type MediaFailureKind,
  type MediaHealthEvent,
  type MediaHealthSeries,
} from "./healthLog";

export {
  clearMediaHealthLog,
  recordMediaReport,
  type MediaHealthEvent,
} from "./healthLog";

export type MediaHealthCheckName =
  | "media_transport"
  | "media_processing"
  | "media_dropped_audio"
  | "media_noise_suppression"
  | "media_quality"
  | "media_reports";

export type MediaHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A missing tool fails at once. */
  failAfter?: number;
  /** Noise suppression unanswered for this long warns. Default 30 s. */
  stuckAfterMs?: number;
  /** Share of audio dropped that warns and fails, once 500 frames were seen.
   *  Default 0.01 and 0.1. */
  droppedShare?: { fail: number; warn: number };
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly MediaHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<MediaHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/media";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = 30_000;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_DROPPED = { fail: 0.1, warn: 0.01 };
/* About ten seconds of audio: fewer frames say little about a share. */
const FRAMES_TO_JUDGE = 500;
/* Half of the calls failing is the app, even when others get through. */
const BROKEN_SHARE = 0.5;
/* Below this, a busy app is having ordinary failures. */
const WARN_SHARE = 0.01;
const CALLS_TO_JUDGE = 5;
const PERCENT = 100;

const REASONS: Partial<Record<MediaFailureKind, string>> = {
  denied: ": the app may not write there",
  full: ": the disk is full",
  "missing-tool": ": a program it needs, such as ffmpeg, isn't installed",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly MediaHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const reason = (events: readonly MediaHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createMediaHealthChecks = (options: MediaHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const droppedShare = options.droppedShare ?? DEFAULT_DROPPED;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const minutes = `${windowMs / MINUTE} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: MediaHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each step is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: MediaHealthSeries,
    words: { failed: string; working: string },
  ) => {
    const events = mediaHealthEvents(series).filter(
      (event) => event.at >= now() - windowMs,
    );
    const failures = events.filter((event) => !event.ok);
    const steps = [...new Set(events.map((event) => event.key))].map((key) =>
      events.filter((event) => event.key === key),
    );
    const rows = steps
      .map(failuresInRow)
      .sort((left, right) => right.length - left.length);
    // Shares and totals come from every outcome, not the spaced-out events.
    const totals = [...new Set(events.map((event) => event.key))].map((key) =>
      mediaCounts(series, key, now() - windowMs),
    );
    const failed = totals.reduce((sum, counts) => sum + counts.failed, 0);
    const share = Math.max(
      0,
      ...totals
        .filter((counts) => counts.failed + counts.ok >= CALLS_TO_JUDGE)
        .map((counts) => counts.failed / (counts.failed + counts.ok)),
    );
    const few = totals.some(
      (counts) =>
        counts.failed > 0 && counts.failed + counts.ok < CALLS_TO_JUDGE,
    );
    const observed = {
      failures: failed,
      failuresInRow: rows[0]?.length ?? 0,
      successes: totals.reduce((sum, counts) => sum + counts.ok, 0),
      windowMs,
    };
    if (failures.length === 0) return verdict("pass", words.working, observed);
    const missing = rows.find((row) => row.at(-1)?.kind === "missing-tool");
    if (missing)
      return verdict(
        "fail",
        `${words.failed}${reason(missing.slice(-1))}`,
        observed,
      );
    const down = rows.find((row) => row.length >= failAfter);
    if (down)
      return verdict(
        "fail",
        `${words.failed} ${plural(down.length, "time")} in a row${reason(down)}`,
        observed,
      );

    if (!few && share < WARN_SHARE)
      return verdict("pass", words.working, observed);

    return verdict(
      share >= BROKEN_SHARE ? "fail" : "warn",
      `${words.failed} ${plural(failed, "time")} in the last ${minutes}${reason(failures)}`,
      observed,
    );
  };

  add(
    "media_transport",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "Live audio can't connect, or stops being sent or received.",
      title: "Live audio connections",
    },
    () =>
      judge("transport", {
        failed: "Live audio connections failed",
        working: "Live audio is connecting",
      }),
  );

  add(
    "media_processing",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "Audio processing stops partway through calls, and the call goes quiet from there.",
      title: "Audio processing",
    },
    () =>
      judge("processing", {
        failed: "Audio processing stopped a call",
        working: "Audio is being processed",
      }),
  );

  add(
    "media_dropped_audio",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Audio arrives faster than the app processes it, so pieces are dropped and calls sound broken up.",
      title: "Dropped audio",
    },
    () => {
      const { dropped, taken } = mediaFrames(now() - windowMs);
      const total = dropped + taken;
      const share = total === 0 ? 0 : dropped / total;
      const droppedPercent = Math.round(share * PERCENT * 10) / 10;
      const observed = { dropped, droppedPercent, frames: total, windowMs };
      if (total < FRAMES_TO_JUDGE || share < droppedShare.warn)
        return verdict("pass", "Audio is keeping up", observed);

      return verdict(
        share >= droppedShare.fail ? "fail" : "warn",
        `${droppedPercent}% of audio was dropped in the last ${minutes}: processing can't keep up`,
        observed,
      );
    },
  );

  add(
    "media_noise_suppression",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Background noise isn't removed, and audio that passes through it may be lost.",
      title: "Noise suppression",
    },
    () => {
      const result = judge("noise-suppression", {
        failed: "Noise suppression failed",
        working: "Noise suppression is working",
      });
      const stuck = mediaWaitingSince("noise-suppression").filter(
        (startedAt) => now() - startedAt >= stuckAfterMs,
      ).length;
      const observed = { ...result.observed, stuck };
      if (result.status !== "pass" || stuck === 0)
        return verdict(result.status, result.message ?? "", observed);

      return verdict(
        "warn",
        `Noise suppression hasn't answered ${plural(stuck, "time")} for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );
    },
  );

  add(
    "media_quality",
    {
      audience: "public",
      impact: "degraded",
      summary: "Calls sound bad: audio is late, has gaps or goes missing.",
      title: "Call quality",
    },
    () => {
      const events = mediaHealthEvents("quality").filter(
        (event) => event.at >= now() - windowMs,
      );
      const bad = events.filter((event) => !event.ok).length;
      const observed = { bad, reports: events.length, windowMs };
      // One bad line is that caller's. Several calls have to say it.
      if (bad < failAfter || events.length < CALLS_TO_JUDGE)
        return verdict("pass", "Calls sound fine", observed);

      return verdict(
        bad / events.length >= BROKEN_SHARE ? "fail" : "warn",
        `${bad} of ${events.length} calls had bad audio in the last ${minutes}`,
        observed,
      );
    },
  );

  add(
    "media_reports",
    {
      audience: "team",
      impact: "degraded",
      summary: "Audio quality reports can't be saved, so there is no record.",
      title: "Saved audio reports",
    },
    () =>
      judge("artifacts", {
        failed: "Saving audio reports failed",
        working: "Audio reports are being saved",
      }),
  );

  return checks;
};
