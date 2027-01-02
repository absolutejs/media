import {
  alphaAt,
  assertPixels,
  CHANNELS,
  colorAt,
  colorDistance,
  hexOfRgb,
  rgbOfHex,
  type Pixels,
  type Rgb,
} from "./pixels";

export type ImageColor = {
  hex: string;
  /** Part of the visible picture in this color, 0 to 1. */
  share: number;
};

const SAMPLES = 60_000;
const VISIBLE = 128;
const SAME_COLOR = 60;
const MIN_SHARE = 0.01;

type Cluster = { count: number; sum: [number, number, number] };
const meanOf = ({ count, sum }: Cluster): Rgb => [
  sum[0] / count,
  sum[1] / count,
  sum[2] / count,
];

/** The colors a picture is made of, the largest first. Blended edge pixels
 *  are not colors of their own. */
export const imageColors = (picture: Pixels, most = 8): ImageColor[] => {
  assertPixels(picture);
  const { data, width } = picture;
  const total = data.length / CHANNELS;
  const step = Math.max(1, Math.floor(total / SAMPLES));
  const buckets = new Map<number, Cluster>();
  let visible = 0;
  for (let pixel = 0; pixel < total; pixel += step) {
    if (alphaAt(data, pixel) < VISIBLE) continue;
    visible += 1;
    const color = colorAt(data, pixel);
    // Only flat spots vote: a pixel like the one beside it.
    const beside = pixel % width === 0 ? pixel + 1 : pixel - 1;
    if (colorDistance(color, colorAt(data, beside)) > 24) continue;
    const key =
      ((color[0] >> 3) << 10) | ((color[1] >> 3) << 5) | (color[2] >> 3);
    const bucket = buckets.get(key) ?? { count: 0, sum: [0, 0, 0] };
    bucket.count += 1;
    bucket.sum[0] += color[0];
    bucket.sum[1] += color[1];
    bucket.sum[2] += color[2];
    buckets.set(key, bucket);
  }
  const clusters: Cluster[] = [];
  for (const bucket of [...buckets.values()].sort(
    (left, right) => right.count - left.count,
  )) {
    const color = meanOf(bucket);
    const home = clusters.find(
      (cluster) => colorDistance(meanOf(cluster), color) < SAME_COLOR,
    );
    if (!home) {
      clusters.push({ count: bucket.count, sum: [...bucket.sum] });
      continue;
    }
    home.count += bucket.count;
    home.sum[0] += bucket.sum[0];
    home.sum[1] += bucket.sum[1];
    home.sum[2] += bucket.sum[2];
  }

  return clusters
    .sort((left, right) => right.count - left.count)
    .filter(({ count }) => count / Math.max(1, visible) >= MIN_SHARE)
    .slice(0, most)
    .map((cluster) => ({
      hex: hexOfRgb(meanOf(cluster)),
      share: cluster.count / visible,
    }));
};

/** How much of `first` is in a color mixed from the two, and how well that
 *  explains it. */
const mixOf = (color: Rgb, first: Rgb, second: Rgb) => {
  const span = first.map((channel, index) => channel - (second[index] ?? 0));
  const length = span.reduce((sum, channel) => sum + channel * channel, 0);
  const along = span.reduce(
    (sum, channel, index) =>
      sum + channel * ((color[index] ?? 0) - (second[index] ?? 0)),
    0,
  );
  const share = length === 0 ? 1 : Math.min(1, Math.max(0, along / length));
  const error = Math.hypot(
    ...color.map(
      (channel, index) =>
        channel -
        (share * (first[index] ?? 0) + (1 - share) * (second[index] ?? 0)),
    ),
  );

  return { error, share };
};

/** The share of `from` in a color, given the other colors of the artwork. */
const shareOf = (color: Rgb, from: Rgb, others: Rgb[]) => {
  const near = Math.hypot(...color.map((value, at) => value - (from[at] ?? 0)));
  let best = { error: near, share: near < SAME_COLOR ? 1 : 0 };
  for (const other of others) {
    const mix = mixOf(color, from, other);
    if (mix.error < best.error - 1) best = mix;
  }
  // Two other colors may explain it better: an edge between black and white
  // is gray, and has nothing to do with the red being changed.
  for (let left = 0; left < others.length; left += 1)
    for (let right = left; right < others.length; right += 1) {
      const { error } = mixOf(
        color,
        others[left] ?? color,
        others[right] ?? color,
      );
      if (error < best.error - 1) best = { error, share: 0 };
    }

  return best.share;
};

/** Changes one color of a logo to another. Soft edges are mixed again from
 *  the new color, so no outline of the old one stays. */
export const replaceColor = (
  picture: Pixels,
  fromHex: string,
  toHex: string,
): Pixels => {
  assertPixels(picture);
  const from = rgbOfHex(fromHex);
  const into = rgbOfHex(toHex);
  const others = imageColors(picture)
    .map(({ hex }) => rgbOfHex(hex))
    .filter((color) => colorDistance(color, from) >= SAME_COLOR);
  const data = new Uint8ClampedArray(picture.data);
  const known = new Map<number, number>();
  for (let pixel = 0; pixel < data.length / CHANNELS; pixel += 1) {
    if (alphaAt(data, pixel) === 0) continue;
    const color = colorAt(picture.data, pixel);
    const key = (color[0] << 16) | (color[1] << 8) | color[2];
    const share = known.get(key) ?? shareOf(color, from, others);
    known.set(key, share);
    if (share === 0) continue;
    for (const channel of [0, 1, 2] as const)
      data[pixel * CHANNELS + channel] =
        color[channel] + share * (into[channel] - from[channel]);
  }

  return { data, height: picture.height, width: picture.width };
};
