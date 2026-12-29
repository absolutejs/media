const from = "@absolutejs/media";
const noise = [
  "createFFmpegNoiseSuppressor",
  "createKrispNoiseSuppressor",
  "createFrameProcessorNoiseSuppressor",
  "createPassThroughNoiseSuppressor",
  "createEnergyGateNoiseSuppressor",
  "composeNoiseSuppressors",
];
const targets = [
  ...noise.map((name) => ({ from, name, methods: ["process"] })),
  {
    from,
    name: "createMediaTransport",
    methods: ["onFrame", "send", "receive"],
  },
  {
    from,
    name: "createMediaFrameTransformPipeline",
    methods: ["push", "pushMany"],
  },
  {
    from,
    name: "createMediaProcessorGraph",
    methods: ["process", "processMany"],
  },
  {
    from,
    name: "createTelephonyMediaSerializer",
    methods: ["parse", "serialize"],
  },
  ...[
    "applyAudioRedaction",
    "mergeAudioRedactionRanges",
    "createMediaFrame",
    "buildMediaQualityReport",
    "redactMediaReport",
    "buildMediaResamplingPlan",
    "parseTelephonyMediaFrame",
    "serializeTelephonyMediaFrame",
  ].map((name) => ({ from, name })),
  { from: from + "/health", name: "createMediaHealthChecks" },
];
function inspectMedia(r, { absent, unknown }) {
  const { get, call: c, errors, pending, warnings, prod } = r;
  const { name, method } = c;
  const text = (v) => typeof v === "string" && !!v.trim();
  const positive = (v) => Number.isSafeInteger(v) && v > 0;
  const range =
    (min, max = Number.MAX_SAFE_INTEGER) =>
    (v) =>
      Number.isFinite(v) && v >= min && v <= max;
  function check(k, v, valid, optional = false) {
    if (v === unknown) pending.add(k);
    else if (!(optional && v === absent) && !valid(v)) errors.add("Check " + k);
  }
  function choice(k, values, optional = true) {
    check(k, get(k), (v) => values.includes(v), optional);
  }
  function format(key, pcm = false, mono = false, index = 0) {
    const read = (k) => c.argumentLiteral(index, key ? key + "." + k : k);
    check("container", read("container"), (v) => v === "raw");
    check("encoding", read("encoding"), (v) =>
      pcm ? v === "pcm_s16le" : ["pcm_s16le", "mulaw", "alaw"].includes(v),
    );
    check("channels", read("channels"), (v) => v === 1 || (!mono && v === 2));
    check(
      "sampleRateHz",
      read("sampleRateHz"),
      (v) => positive(v) && (!pcm || v <= 384000),
    );
  }
  function list(key, visit, index = 0) {
    const items = c.argumentMembers(index, key, "list");
    if (!items) {
      check(
        key,
        c.argumentLiteral(index, key === "$self" ? undefined : key),
        () => false,
      );
      return;
    }
    items.forEach(visit);
  }
  function stages(k, fn) {
    if (get(k) === absent && k !== "suppressors") return;
    const seen = new Set();
    list(k, (item) => {
      if (k !== "suppressors") {
        const id = item.literal("name");
        check("stage name", id, text);
        if (text(id) && seen.has(id))
          warnings.add("Use distinct stage names for reports");
        seen.add(id);
      }
      check(fn, item.callback(fn), (v) => v === true);
    });
  }
  const kinds = [
    "input-audio",
    "assistant-audio",
    "metadata",
    "interruption",
    "turn-commit",
    "transcript",
  ];
  function frame() {
    r.text("id");
    r.text("source");
    choice("kind", kinds, false);
    for (const k of ["durationMs", "latencyMs"])
      check(k, get(k), range(0), true);
    if (get("format") !== absent) format("format");
  }
  if (method === "onFrame") {
    check("frame handler", c.argumentCallback(0), (x) => x === true);
    return;
  }
  if (method === "parse" || name === "parseTelephonyMediaFrame") {
    r.object(method ? "$self" : "envelope");
    if (!method && get("format") !== absent) format("format");
    return;
  }
  if (
    method === "pushMany" ||
    method === "processMany" ||
    name === "buildMediaQualityReport"
  ) {
    const key = method ? "$self" : "frames";
    if (method || get(key) !== absent)
      list(key, (item) => {
        check("frame id", item.literal("id"), text);
        check("source", item.literal("source"), text);
        check("kind", item.literal("kind"), (x) => kinds.includes(x));
      });
    if (!method) {
      for (const k of ["maxGapMs", "maxJitterMs", "maxTimestampDriftMs"])
        check(k, get(k), range(0), true);
      r.limit("maxBackpressureEvents", 0);
      check("minSpeechRatio", get("minSpeechRatio"), range(0, 1), true);
    }
    return;
  }
  if (noise.includes(name) && method) {
    r.required("pcm");
    format(
      "format",
      true,
      [
        "createFrameProcessorNoiseSuppressor",
        "createKrispNoiseSuppressor",
      ].includes(name),
    );
    return;
  }
  if (method || name === "createMediaFrame") {
    frame();
    return;
  }
  if (
    c.invalidOptions &&
    ![
      "applyAudioRedaction",
      "mergeAudioRedactionRanges",
      "redactMediaReport",
    ].includes(name)
  )
    errors.add("Use an options object");
  switch (name) {
    case "createFFmpegNoiseSuppressor": {
      r.limit("timeoutMs");
      r.range("timeoutMs", 60000);
      r.limit("maxBytes", 2);
      r.range("maxBytes", 16777216, 2);
      r.optionalText("binary");
      r.callback("spawn", true);
      if (get("mode") !== absent && r.object("mode")) {
        choice("mode.kind", ["afftdn", "arnndn", "anlmdn"], false);
        const kind = get("mode.kind");
        if (kind === "arnndn")
          check(
            "mode.modelPath",
            get("mode.modelPath"),
            (v) =>
              text(v) &&
              /^\/[a-zA-Z0-9_./-]{1,512}$/.test(v) &&
              !v.split("/").includes(".."),
          );
        if (kind === "afftdn")
          check(
            "mode.noiseFloorDb",
            get("mode.noiseFloorDb"),
            range(-80, -20),
            true,
          );
        if (kind === "anlmdn")
          check(
            "mode.strength",
            get("mode.strength"),
            range(0.00001, 10000),
            true,
          );
      }
      break;
    }
    case "createFrameProcessorNoiseSuppressor":
    case "createKrispNoiseSuppressor":
      r.methods("processor", "processFrame");
      r.callback("processor.close", true);
      if (name === "createKrispNoiseSuppressor") {
        r.limit("frameSize");
        if (get("frameSize") === absent) r.limit("processor.frameSize");
      } else {
        r.required("processor.frameSize");
        r.limit("processor.frameSize");
        choice("bufferPartialFrames", [true, false]);
        r.optionalText("kind");
      }
      break;
    case "createEnergyGateNoiseSuppressor":
      for (const k of ["attackMs", "holdMs"]) check(k, get(k), range(0), true);
      for (const k of ["thresholdRms", "floorAmplitudeRatio"])
        check(k, get(k), range(0, 1), true);
      break;
    case "composeNoiseSuppressors":
      stages("suppressors", "process");
      break;
    case "createMediaFrameTransformPipeline":
      stages("transforms", "transform");
      break;
    case "createMediaProcessorGraph":
      stages("nodes", "process");
      r.optionalText("name");
      r.limit("maxInFlightFrames");
      r.limit("maxQueuedFrames", 0);
      check("maxNodeProcessingMs", get("maxNodeProcessingMs"), range(0), true);
      choice("backpressureStrategy", ["drop", "reject", "queue"]);
      choice("queueOverflowStrategy", ["drop", "reject"]);
      if (
        prod &&
        get("backpressureStrategy") === "queue" &&
        get("maxQueuedFrames") === absent
      )
        warnings.add("Set an explicit queue budget");
      break;
    case "createMediaTransport":
      r.text("name");
      r.limit("maxBufferedFrames", 0);
      for (const k of ["onConnect", "onClose", "onSend"]) r.callback(k, true);
      for (const k of ["inputFormat", "outputFormat"])
        if (get(k) !== absent) format(k);
      break;
    case "buildMediaResamplingPlan":
      format("inputFormat");
      format("outputFormat");
      break;
    case "createTelephonyMediaSerializer":
      r.text("carrier");
      r.optionalText("streamId");
      r.optionalText("sessionId");
      if (get("format") !== absent) format("format");
      break;
    case "serializeTelephonyMediaFrame":
      r.optionalText("carrier");
      r.object("frame");
      break;
    case "mergeAudioRedactionRanges":
    case "applyAudioRedaction": {
      const apply = name === "applyAudioRedaction";
      if (apply) {
        r.required("$self");
        format("", true, false, 1);
        const fill = c.argumentLiteral(3, "fill.kind");
        if (c.argumentLiteral(3, "fill") !== absent)
          check("fill.kind", fill, (x) => ["tone", "silence"].includes(x));
        if (fill === "tone") {
          const rate = c.argumentLiteral(1, "sampleRateHz"),
            hz = c.argumentLiteral(3, "fill.frequencyHz");
          check(
            "frequencyHz",
            hz === absent ? 1000 : hz,
            (x) =>
              Number.isFinite(x) && x > 0 && (!positive(rate) || x < rate / 2),
          );
          check(
            "amplitudeDb",
            c.argumentLiteral(3, "fill.amplitudeDb"),
            range(-120, 0),
            true,
          );
        }
      }
      list(
        "$self",
        (item) => {
          const a = item.literal("startMs"),
            b = item.literal("endMs");
          check("startMs", a, range(0));
          check("endMs", b, range(0));
          if (typeof a === "number" && typeof b === "number" && b <= a)
            errors.add("End each interval after its start");
        },
        apply ? 2 : 0,
      );
      break;
    }
    case "redactMediaReport":
      r.required("$self");
      r.secondary("truncateArraysAt", 0);
      check(
        "mode",
        c.argumentLiteral(1, "mode"),
        (x) => ["mask", "omit"].includes(x),
        true,
      );
      if (prod && c.argumentMembers(1, "metadataDeny", "list"))
        warnings.add("Custom deny lists replace the defaults");
      break;
    case "createMediaHealthChecks": {
      r.limit("windowMs");
      r.limit("failAfter");
      r.limit("stuckAfterMs");
      r.limit("graceMs", 0);
      r.callback("now", true);
      if (get("droppedShare") !== absent) {
        const warn = get("droppedShare.warn"),
          fail = get("droppedShare.fail");
        check("droppedShare.warn", warn, range(0, 1));
        check("droppedShare.fail", fail, range(0, 1));
        if (typeof warn === "number" && typeof fail === "number" && warn > fail)
          errors.add("Warn before failing");
      }
      break;
    }
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "media diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectMedia);
  },
};
