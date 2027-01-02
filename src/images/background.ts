import {
  alphaAt,
  assertPixels,
  CHANNELS,
  colorAt,
  colorDistance,
  OPAQUE,
  type Pixels,
  type Rgb,
} from "./pixels";

/** Edge pixels this close to the plain color belong to the background. */
const TOLERANCE = 48;
/** So much of the picture's rim must be one color to call it plain. */
const PLAIN_SHARE = 0.8;
/** How far into the artwork its soft edge can reach, in pixels. */
const SOFT_EDGE = 3;
const SOLID = 250;

export type RemoveBackgroundOptions = {
  /** Also clear the same color where the artwork encloses it, such as inside
   *  an "O". Off by default: white inside a logo is often part of it. */
  enclosed?: boolean;
  /** How far from the background's color still counts as background. */
  tolerance?: number;
};

export type RemovedBackground = {
  pixels: Pixels;
  /** `none`: it was clear already. `busy`: there is no plain background to
   *  remove, so the picture is as it was; a photo needs `cutOut`. */
  result: "busy" | "none" | "removed";
};

const rim = ({ height, width }: Pixels) => {
  const pixels: number[] = [];
  for (let column = 0; column < width; column += 1)
    pixels.push(column, (height - 1) * width + column);
  for (let row = 1; row < height - 1; row += 1)
    pixels.push(row * width, row * width + width - 1);

  return pixels;
};

/** The one color around the edge of a picture, or null when it has none. */
export const plainBackground = (
  picture: Pixels,
  tolerance = TOLERANCE,
): Rgb | null => {
  const edge = rim(picture).filter(
    (pixel) => alphaAt(picture.data, pixel) >= SOLID,
  );
  if (edge.length === 0) return null;
  const counts = new Map<number, { color: Rgb; count: number }>();
  for (const pixel of edge) {
    const color = colorAt(picture.data, pixel);
    const key =
      ((color[0] >> 4) << 8) | ((color[1] >> 4) << 4) | (color[2] >> 4);
    const found = counts.get(key);
    if (found) found.count += 1;
    else counts.set(key, { color, count: 1 });
  }
  const [most] = [...counts.values()].sort(
    (left, right) => right.count - left.count,
  );
  if (!most) return null;
  const near = edge
    .map((pixel) => colorAt(picture.data, pixel))
    .filter((color) => colorDistance(color, most.color) <= tolerance);
  if (near.length / rim(picture).length < PLAIN_SHARE) return null;
  const mean = (channel: 0 | 1 | 2) =>
    near.reduce((sum, color) => sum + color[channel], 0) / near.length;

  return [mean(0), mean(1), mean(2)];
};

const isClearAlready = (picture: Pixels) => {
  const edge = rim(picture);
  const clear = edge.filter((pixel) => alphaAt(picture.data, pixel) < SOLID);

  return clear.length / edge.length > 0.5;
};

const neighbours = (pixel: number, width: number, total: number) => {
  const column = pixel % width;

  return [
    column > 0 ? pixel - 1 : -1,
    column < width - 1 ? pixel + 1 : -1,
    pixel >= width ? pixel - width : -1,
    pixel < total - width ? pixel + width : -1,
  ].filter((next) => next >= 0);
};

/** Everything of the background's color that is reachable from the edge, or
 *  all of it when `enclosed`. 1 marks background. */
const backgroundMask = (
  picture: Pixels,
  background: Rgb,
  tolerance: number,
  enclosed: boolean,
) => {
  const { data, height, width } = picture;
  const total = width * height;
  const isBackground = (pixel: number) =>
    alphaAt(data, pixel) < SOLID ||
    colorDistance(colorAt(data, pixel), background) <= tolerance;
  const mask = new Uint8Array(total);
  if (enclosed) {
    for (let pixel = 0; pixel < total; pixel += 1)
      mask[pixel] = isBackground(pixel) ? 1 : 0;

    return mask;
  }
  const waiting = new Int32Array(total);
  let end = 0;
  const visit = (pixel: number) => {
    if (mask[pixel] === 1 || !isBackground(pixel)) return;
    mask[pixel] = 1;
    waiting[end] = pixel;
    end += 1;
  };
  rim(picture).forEach(visit);
  for (let next = 0; next < end; next += 1)
    neighbours(waiting[next] ?? 0, width, total).forEach(visit);

  return mask;
};

/** Distance of each artwork pixel from the background, up to SOFT_EDGE. */
const edgeDepth = (mask: Uint8Array, width: number) => {
  const depth = new Uint8Array(mask.length);
  let front: number[] = [];
  for (let pixel = 0; pixel < mask.length; pixel += 1)
    if (
      mask[pixel] === 0 &&
      neighbours(pixel, width, mask.length).some((next) => mask[next] === 1)
    ) {
      depth[pixel] = 1;
      front.push(pixel);
    }
  for (let step = 2; step <= SOFT_EDGE + 1; step += 1) {
    const following: number[] = [];
    for (const pixel of front)
      for (const next of neighbours(pixel, width, mask.length))
        if (mask[next] === 0 && depth[next] === 0) {
          depth[next] = step;
          following.push(next);
        }
    front = following;
  }

  return depth;
};

/** The artwork's own color beside a soft pixel: the one furthest from the
 *  background among those a little deeper in. */
const inkBeside = (
  { data, height, width }: Pixels,
  mask: Uint8Array,
  background: Rgb,
  pixel: number,
) => {
  const column = pixel % width;
  const row = Math.floor(pixel / width);
  let ink = colorAt(data, pixel);
  let furthest = colorDistance(ink, background);
  for (
    let down = Math.max(0, row - SOFT_EDGE);
    down <= Math.min(height - 1, row + SOFT_EDGE);
    down += 1
  )
    for (
      let over = Math.max(0, column - SOFT_EDGE);
      over <= Math.min(width - 1, column + SOFT_EDGE);
      over += 1
    ) {
      const beside = down * width + over;
      if (mask[beside] === 1) continue;
      const color = colorAt(data, beside);
      const distance = colorDistance(color, background);
      if (distance <= furthest) continue;
      ink = color;
      furthest = distance;
    }

  return ink;
};

/** How much of `color` is ink, when it is ink over the background. */
const inkShare = (color: Rgb, ink: Rgb, background: Rgb) => {
  const span = ink.map((channel, index) => channel - (background[index] ?? 0));
  const length = span.reduce((sum, channel) => sum + channel * channel, 0);
  if (length === 0) return 1;
  const along = span.reduce(
    (sum, channel, index) =>
      sum + channel * ((color[index] ?? 0) - (background[index] ?? 0)),
    0,
  );

  return Math.min(1, Math.max(0, along / length));
};

/** How far a color is from being a mix of ink and background. */
const mixError = (color: Rgb, ink: Rgb, background: Rgb, share: number) =>
  Math.hypot(
    ...color.map(
      (channel, index) =>
        channel -
        (share * (ink[index] ?? 0) + (1 - share) * (background[index] ?? 0)),
    ),
  );
const MIX_ERROR = 40;

/**
 * Removes a plain background: a logo on white, art on one flat color. The
 * soft pixels around the artwork become see-through instead of keeping a
 * pale outline. It reads the picture and leaves it unchanged.
 */
export const removeBackground = (
  picture: Pixels,
  { enclosed = false, tolerance = TOLERANCE }: RemoveBackgroundOptions = {},
): RemovedBackground => {
  assertPixels(picture);
  if (isClearAlready(picture)) return { pixels: picture, result: "none" };
  const background = plainBackground(picture, tolerance);
  if (!background) return { pixels: picture, result: "busy" };
  const { height, width } = picture;
  const mask = backgroundMask(picture, background, tolerance, enclosed);
  const depth = edgeDepth(mask, width);
  const data = new Uint8ClampedArray(picture.data);
  for (let pixel = 0; pixel < mask.length; pixel += 1) {
    if (mask[pixel] === 1) {
      data.fill(0, pixel * CHANNELS, (pixel + 1) * CHANNELS);
      continue;
    }
    if (depth[pixel] === 0 || (depth[pixel] ?? 0) > SOFT_EDGE) continue;
    const color = colorAt(picture.data, pixel);
    const ink = inkBeside(picture, mask, background, pixel);
    const share = inkShare(color, ink, background);
    // A second color of the artwork is not a soft edge: leave it solid.
    if (share >= 0.98 || mixError(color, ink, background, share) > MIX_ERROR)
      continue;
    data[pixel * CHANNELS] = ink[0];
    data[pixel * CHANNELS + 1] = ink[1];
    data[pixel * CHANNELS + 2] = ink[2];
    data[pixel * CHANNELS + 3] = Math.round(
      share * alphaAt(picture.data, pixel),
    );
  }

  return { pixels: { data, height, width }, result: "removed" };
};

/** Puts a see-through mask (0 to 1 for each pixel) on a picture. */
export const applyMask = (picture: Pixels, mask: ArrayLike<number>): Pixels => {
  assertPixels(picture);
  const { height, width } = picture;
  if (mask.length !== width * height)
    throw new RangeError("The mask's size does not match the picture");
  const data = new Uint8ClampedArray(picture.data);
  for (let pixel = 0; pixel < mask.length; pixel += 1)
    data[pixel * CHANNELS + 3] = Math.round(
      Math.min(1, Math.max(0, mask[pixel] ?? 0)) *
        (alphaAt(picture.data, pixel) || 0),
    );

  return { data, height, width };
};

export const isSeeThrough = ({ data }: Pixels) => {
  for (let index = 3; index < data.length; index += CHANNELS)
    if ((data[index] ?? OPAQUE) < SOLID) return true;

  return false;
};
