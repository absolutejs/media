import { applyMask } from "./background";
import {
  alphaAt,
  assertPixels,
  blankPixels,
  CHANNELS,
  OPAQUE,
  type Pixels,
} from "./pixels";
import { upscaleImage } from "./upscale";

/** The part of ONNX Runtime used here. Pass `onnxruntime-web` in a browser or
 *  `onnxruntime-node` on a server: `{ ort: await import("onnxruntime-web") }`. */
export type OnnxTensor = {
  data: unknown;
  dims: readonly number[];
};
export type OnnxSession = {
  inputNames: readonly string[];
  outputNames: readonly string[];
  // Methods, so each runtime's own narrower tensor type fits.
  run(feeds: Record<string, unknown>): Promise<Record<string, OnnxTensor>>;
};
export type OnnxRuntime = {
  InferenceSession: {
    create(model: string | Uint8Array, options?: object): Promise<OnnxSession>;
  };
  Tensor: new (type: "float32", data: Float32Array, dims: number[]) => unknown;
};
export type ImageModelOptions = {
  /** The model file: an address, or its bytes. */
  model: string | Uint8Array;
  ort: OnnxRuntime;
  /** Passed to ONNX Runtime, such as `{ executionProviders: ["webgpu"] }`. */
  session?: object;
};

const loadOnce = ({ model, ort, session }: ImageModelOptions) => {
  let loading: Promise<OnnxSession> | null = null;

  return () => {
    loading ??= ort.InferenceSession.create(model, session).catch((error) => {
      // A failed download may work the next time.
      loading = null;
      throw error;
    });

    return loading;
  };
};

const runModel = async (
  session: OnnxSession,
  ort: OnnxRuntime,
  values: Float32Array,
  [width, height]: [number, number],
) => {
  const [input] = session.inputNames;
  const [output] = session.outputNames;
  if (!input || !output) throw new Error("The model has no input or output");
  const results = await session.run({
    [input]: new ort.Tensor("float32", values, [1, 3, height, width]),
  });
  const data = results[output]?.data;
  if (!(data instanceof Float32Array))
    throw new Error("The model did not answer with numbers");

  return data;
};

const CUT_EDGE = 320;
const MEAN = [0.485, 0.456, 0.406] as const;
const SPREAD = [0.229, 0.224, 0.225] as const;

/** Averages the picture down to the model's square. */
const squareOf = ({ data, height, width }: Pixels, edge: number) => {
  const square = new Float32Array(edge * edge * 3);
  for (let row = 0; row < edge; row += 1)
    for (let column = 0; column < edge; column += 1) {
      const left = Math.floor((column * width) / edge);
      const top = Math.floor((row * height) / edge);
      const right = Math.max(
        left + 1,
        Math.floor(((column + 1) * width) / edge),
      );
      const bottom = Math.max(top + 1, Math.floor(((row + 1) * height) / edge));
      const sums = [0, 0, 0];
      for (let down = top; down < bottom; down += 1)
        for (let over = left; over < right; over += 1)
          for (let channel = 0; channel < 3; channel += 1)
            sums[channel]! += data[(down * width + over) * CHANNELS + channel]!;
      const count = (right - left) * (bottom - top) * OPAQUE;
      for (let channel = 0; channel < 3; channel += 1)
        square[channel * edge * edge + row * edge + column] =
          (sums[channel] ?? 0) / count;
    }

  return square;
};

const stretchMask = (
  mask: Float32Array,
  edge: number,
  width: number,
  height: number,
) => {
  const stretched = new Float32Array(width * height);
  const at = (row: number, column: number) => mask[row * edge + column] ?? 0;
  for (let row = 0; row < height; row += 1) {
    const down = Math.min(
      edge - 1,
      Math.max(0, ((row + 0.5) * edge) / height - 0.5),
    );
    const top = Math.floor(down);
    const bottom = Math.min(edge - 1, top + 1);
    for (let column = 0; column < width; column += 1) {
      const over = Math.min(
        edge - 1,
        Math.max(0, ((column + 0.5) * edge) / width - 0.5),
      );
      const left = Math.floor(over);
      const right = Math.min(edge - 1, left + 1);
      const upper =
        at(top, left) * (1 - over + left) + at(top, right) * (over - left);
      const lower =
        at(bottom, left) * (1 - over + left) +
        at(bottom, right) * (over - left);
      stretched[row * width + column] =
        upper * (1 - down + top) + lower * (down - top);
    }
  }

  return stretched;
};

/** The average around every pixel, in one pass however wide the window. */
const boxMean = (
  values: Float32Array,
  width: number,
  height: number,
  radius: number,
) => {
  const sums = new Float64Array((width + 1) * (height + 1));
  for (let row = 0; row < height; row += 1) {
    let line = 0;
    for (let column = 0; column < width; column += 1) {
      line += values[row * width + column] ?? 0;
      sums[(row + 1) * (width + 1) + column + 1] =
        (sums[row * (width + 1) + column + 1] ?? 0) + line;
    }
  }
  const means = new Float32Array(values.length);
  for (let row = 0; row < height; row += 1) {
    const top = Math.max(0, row - radius) * (width + 1);
    const low = Math.min(height, row + radius + 1);
    const bottom = low * (width + 1);
    for (let column = 0; column < width; column += 1) {
      const left = Math.max(0, column - radius);
      const right = Math.min(width, column + radius + 1);
      means[row * width + column] =
        ((sums[bottom + right] ?? 0) -
          (sums[bottom + left] ?? 0) -
          (sums[top + right] ?? 0) +
          (sums[top + left] ?? 0)) /
        ((low - Math.max(0, row - radius)) * (right - left));
    }
  }

  return means;
};

const each = (
  length: number,
  value: (index: number) => number,
): Float32Array => {
  const values = new Float32Array(length);
  for (let index = 0; index < length; index += 1) values[index] = value(index);

  return values;
};
const SMOOTH = 0.0004;

/** Moves the model's coarse outline onto the picture's real edges (a guided
 *  filter: He, Sun and Tang, 2010). */
const followEdges = (picture: Pixels, mask: Float32Array) => {
  const { data, height, width } = picture;
  const radius = Math.max(
    2,
    Math.round(Math.max(width, height) / CUT_EDGE) * 2,
  );
  const gray = each(
    mask.length,
    (pixel) =>
      (0.299 * (data[pixel * CHANNELS] ?? 0) +
        0.587 * (data[pixel * CHANNELS + 1] ?? 0) +
        0.114 * (data[pixel * CHANNELS + 2] ?? 0)) /
      OPAQUE,
  );
  const mean = (values: Float32Array) => boxMean(values, width, height, radius);
  const grayMean = mean(gray);
  const maskMean = mean(mask);
  const both = mean(each(mask.length, (at) => gray[at]! * mask[at]!));
  const square = mean(each(mask.length, (at) => gray[at]! * gray[at]!));
  const slope = each(
    mask.length,
    (at) =>
      (both[at]! - grayMean[at]! * maskMean[at]!) /
      (square[at]! - grayMean[at]! * grayMean[at]! + SMOOTH),
  );
  const rest = each(
    mask.length,
    (at) => maskMean[at]! - slope[at]! * grayMean[at]!,
  );
  const slopes = mean(slope);
  const rests = mean(rest);

  return each(mask.length, (at) => slopes[at]! * gray[at]! + rests[at]!);
};

/** Nearly solid becomes solid, and nearly clear becomes clear. */
const firm = (share: number) => (share - 0.15) / 0.7;

/**
 * Cuts the subject out of a photo with a U²-Net model, on the device that
 * runs it: nothing is sent anywhere and nothing is paid per picture.
 */
export const createCutOut = (options: ImageModelOptions) => {
  const load = loadOnce(options);

  return async (picture: Pixels): Promise<Pixels> => {
    assertPixels(picture);
    const session = await load();
    const square = squareOf(picture, CUT_EDGE);
    const brightest = Math.max(
      1e-6,
      square.reduce((most, value) => Math.max(most, value), 0),
    );
    const area = CUT_EDGE * CUT_EDGE;
    const values = each(square.length, (index) => {
      const channel = Math.floor(index / area) as 0 | 1 | 2;

      return (
        ((square[index] ?? 0) / brightest - MEAN[channel]) / SPREAD[channel]
      );
    });
    const answer = await runModel(session, options.ort, values, [
      CUT_EDGE,
      CUT_EDGE,
    ]);
    let [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const value of answer) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    const mask = each(
      area,
      (at) => ((answer[at] ?? 0) - low) / Math.max(1e-6, high - low),
    );
    const stretched = stretchMask(
      mask,
      CUT_EDGE,
      picture.width,
      picture.height,
    );

    return applyMask(picture, followEdges(picture, stretched).map(firm));
  };
};

const TILE = 128;
const OVERLAP = 12;
const ENLARGED = 4;

type Progress = (done: number, total: number) => void;

/** Lets a browser draw and answer clicks between tiles. */
const breathe = () => new Promise<void>((resolve) => setTimeout(resolve));

/**
 * Enlarges a photo four times with a Real-ESRGAN model, which redraws the
 * detail a small photo lost. It works in tiles and reports how far it is.
 */
export const createUpscaler = (options: ImageModelOptions) => {
  const load = loadOnce(options);
  const enlargeTile = async (
    picture: Pixels,
    enlarged: Pixels,
    [left, top]: [number, number],
  ) => {
    const session = await load();
    const startX = Math.max(0, left - OVERLAP);
    const startY = Math.max(0, top - OVERLAP);
    const width = Math.min(picture.width, left + TILE + OVERLAP) - startX;
    const height = Math.min(picture.height, top + TILE + OVERLAP) - startY;
    const values = new Float32Array(width * height * 3);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const from =
        (startY + Math.floor(pixel / width)) * picture.width +
        startX +
        (pixel % width);
      for (let channel = 0; channel < 3; channel += 1)
        values[channel * width * height + pixel] =
          (picture.data[from * CHANNELS + channel] ?? 0) / OPAQUE;
    }
    const answer = await runModel(session, options.ort, values, [
      width,
      height,
    ]);
    const wide = width * ENLARGED;
    const area = wide * height * ENLARGED;
    const right = Math.min(picture.width, left + TILE) * ENLARGED;
    const bottom = Math.min(picture.height, top + TILE) * ENLARGED;
    for (let row = top * ENLARGED; row < bottom; row += 1)
      for (let column = left * ENLARGED; column < right; column += 1) {
        const from =
          (row - startY * ENLARGED) * wide + column - startX * ENLARGED;
        const into = (row * enlarged.width + column) * CHANNELS;
        for (let channel = 0; channel < 3; channel += 1)
          enlarged.data[into + channel] =
            (answer[channel * area + from] ?? 0) * OPAQUE;
      }
  };

  return async (picture: Pixels, onProgress?: Progress): Promise<Pixels> => {
    assertPixels(picture);
    const enlarged = blankPixels(
      picture.width * ENLARGED,
      picture.height * ENLARGED,
    );
    const tiles: Array<[number, number]> = [];
    for (let top = 0; top < picture.height; top += TILE)
      for (let left = 0; left < picture.width; left += TILE)
        tiles.push([left, top]);
    for (const [index, tile] of tiles.entries()) {
      await enlargeTile(picture, enlarged, tile);
      onProgress?.(index + 1, tiles.length);
      await breathe();
    }
    // The model knows nothing of see-through pixels: those are enlarged apart.
    const { data } = upscaleImage(picture, ENLARGED, { kind: "photo" });
    for (let pixel = 0; pixel < data.length / CHANNELS; pixel += 1)
      enlarged.data[pixel * CHANNELS + 3] = alphaAt(data, pixel);

    return enlarged;
  };
};
