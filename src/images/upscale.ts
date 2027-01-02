import { imageColors } from "./colors";
import {
  alphaAt,
  assertPixels,
  blankPixels,
  CHANNELS,
  OPAQUE,
  rgbOfHex,
  type Pixels,
  type Rgb,
} from "./pixels";

const LOBES = 3;
const MAX_EDGE = 6000;

const lanczos = (distance: number) => {
  if (distance === 0) return 1;
  if (Math.abs(distance) >= LOBES) return 0;
  const angle = Math.PI * distance;

  return (LOBES * Math.sin(angle) * Math.sin(angle / LOBES)) / (angle * angle);
};

/** For each new pixel, the old ones it is made from and their weights. */
const weightsFor = (from: number, into: number) =>
  Array.from({ length: into }, (_, index) => {
    const center = ((index + 0.5) * from) / into - 0.5;
    const start = Math.floor(center) - LOBES + 1;
    const weights = Array.from({ length: LOBES * 2 }, (_weight, offset) =>
      lanczos(center - (start + offset)),
    );
    const total = weights.reduce((sum, weight) => sum + weight, 0);

    return weights.map((weight, offset) => ({
      at: Math.min(from - 1, Math.max(0, start + offset)),
      weight: weight / total,
    }));
  });

/** Enlarges with smooth, unblocked edges. Color under see-through pixels is
 *  not mixed in, so no dark or white line appears around the artwork. */
const enlarge = (picture: Pixels, width: number, height: number): Pixels => {
  const source = new Float32Array(picture.data.length);
  for (let pixel = 0; pixel < picture.data.length / CHANNELS; pixel += 1) {
    const alpha = alphaAt(picture.data, pixel) / OPAQUE;
    for (let channel = 0; channel < 3; channel += 1)
      source[pixel * CHANNELS + channel] =
        (picture.data[pixel * CHANNELS + channel] ?? 0) * alpha;
    source[pixel * CHANNELS + 3] = alpha;
  }
  const columns = weightsFor(picture.width, width);
  const wide = new Float32Array(width * picture.height * CHANNELS);
  for (let row = 0; row < picture.height; row += 1)
    for (let column = 0; column < width; column += 1)
      for (const { at, weight } of columns[column] ?? [])
        for (let channel = 0; channel < CHANNELS; channel += 1)
          wide[(row * width + column) * CHANNELS + channel]! +=
            weight *
            (source[(row * picture.width + at) * CHANNELS + channel] ?? 0);
  const enlarged = blankPixels(width, height);
  const rows = weightsFor(picture.height, height);
  const mixed = new Float32Array(CHANNELS);
  for (let row = 0; row < height; row += 1)
    for (let column = 0; column < width; column += 1) {
      mixed.fill(0);
      for (const { at, weight } of rows[row] ?? [])
        for (let channel = 0; channel < CHANNELS; channel += 1)
          mixed[channel]! +=
            weight * (wide[(at * width + column) * CHANNELS + channel] ?? 0);
      const alpha = Math.min(1, Math.max(0, mixed[3] ?? 0));
      const offset = (row * width + column) * CHANNELS;
      for (let channel = 0; channel < 3; channel += 1)
        enlarged.data[offset + channel] =
          alpha === 0 ? 0 : (mixed[channel] ?? 0) / alpha;
      enlarged.data[offset + 3] = alpha * OPAQUE;
    }

  return enlarged;
};

const FLAT_COLORS = 6;
const FLAT_SHARE = 0.9;

/** Flat art is a few solid colors with soft edges, unlike a photo. */
const flatColors = (picture: Pixels): Rgb[] | null => {
  const colors = imageColors(picture, FLAT_COLORS + 1);
  const covered = colors.reduce((sum, { share }) => sum + share, 0);

  return colors.length > 0 &&
    colors.length <= FLAT_COLORS &&
    covered >= FLAT_SHARE
    ? colors.map(({ hex }) => rgbOfHex(hex))
    : null;
};

/** Whether a picture is a logo or lettering in a few solid colors, which
 *  `upscaleImage` keeps crisp. Photos look better through `createUpscaler`. */
export const isFlatArt = (picture: Pixels) => {
  assertPixels(picture);

  return flatColors(picture) !== null;
};

const steeper = (share: number, factor: number) =>
  Math.min(1, Math.max(0, (share - 0.5) * factor + 0.5));

const squared = (left: Rgb, right: Rgb) =>
  (left[0] - right[0]) ** 2 +
  (left[1] - right[1]) ** 2 +
  (left[2] - right[2]) ** 2;

/** Makes the enlarged edges of flat art as sharp as they were. */
const sharpen = (picture: Pixels, colors: Rgb[], factor: number) => {
  const { data } = picture;
  for (let pixel = 0; pixel < data.length / CHANNELS; pixel += 1) {
    const offset = pixel * CHANNELS;
    const alpha = data[offset + 3] ?? 0;
    if (alpha === 0) continue;
    data[offset + 3] = steeper(alpha / OPAQUE, factor) * OPAQUE;
    const color: Rgb = [
      data[offset] ?? 0,
      data[offset + 1] ?? 0,
      data[offset + 2] ?? 0,
    ];
    const [first, second] = [...colors].sort(
      (left, right) => squared(color, left) - squared(color, right),
    );
    if (!first) continue;
    let share = 1;
    if (second) {
      const near = Math.sqrt(squared(color, first));
      const far = Math.sqrt(squared(color, second));
      share = near + far === 0 ? 1 : far / (near + far);
    }
    share = steeper(share, factor);
    for (const channel of [0, 1, 2] as const)
      data[offset + channel] =
        first[channel] * share + (second ?? first)[channel] * (1 - share);
  }

  return picture;
};

export type UpscaleOptions = {
  /** `flat` for logos and lettering, `photo` for photographs. Decided from
   *  the picture when left out. */
  kind?: "flat" | "photo";
};

/** Makes a picture larger. Logos and lettering keep crisp edges; photos are
 *  enlarged smoothly, without inventing detail. */
export const upscaleImage = (
  picture: Pixels,
  factor: number,
  { kind }: UpscaleOptions = {},
): Pixels => {
  assertPixels(picture);
  if (!Number.isFinite(factor) || factor <= 1)
    throw new RangeError("Enlarge by more than 1");
  const scale = Math.min(
    factor,
    MAX_EDGE / Math.max(picture.width, picture.height),
  );
  if (scale <= 1) return picture;
  const width = Math.round(picture.width * scale);
  const height = Math.round(picture.height * scale);
  const enlarged = enlarge(picture, width, height);
  const colors = kind === "photo" ? null : flatColors(picture);

  return colors ? sharpen(enlarged, colors, scale) : enlarged;
};
