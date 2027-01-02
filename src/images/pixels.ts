/** An RGBA picture. A canvas' ImageData fits as it is. */
export type Pixels = {
  data: Uint8ClampedArray;
  height: number;
  width: number;
};
export type Rgb = readonly [red: number, green: number, blue: number];

export const CHANNELS = 4;
export const OPAQUE = 255;

export const blankPixels = (width: number, height: number): Pixels => ({
  data: new Uint8ClampedArray(width * height * CHANNELS),
  height,
  width,
});

export const assertPixels = ({ data, height, width }: Pixels) => {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    data.length !== width * height * CHANNELS
  )
    throw new RangeError("The picture's size does not match its pixels");
};

export const colorAt = (data: Uint8ClampedArray, pixel: number): Rgb => [
  data[pixel * CHANNELS] ?? 0,
  data[pixel * CHANNELS + 1] ?? 0,
  data[pixel * CHANNELS + 2] ?? 0,
];

export const alphaAt = (data: Uint8ClampedArray, pixel: number) =>
  data[pixel * CHANNELS + 3] ?? 0;

/** How far apart two colors look, 0 to about 765. Green counts the most and
 *  blue the least, as the eye has it. */
export const colorDistance = (left: Rgb, right: Rgb) => {
  const meanRed = (left[0] + right[0]) / 2;
  const red = left[0] - right[0];
  const green = left[1] - right[1];
  const blue = left[2] - right[2];

  return Math.sqrt(
    (2 + meanRed / 256) * red * red +
      4 * green * green +
      (2 + (255 - meanRed) / 256) * blue * blue,
  );
};

const HEX = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu;

export const rgbOfHex = (hex: string): Rgb => {
  const found = HEX.exec(hex.trim());
  if (!found) throw new TypeError(`Not a color: ${hex}`);

  return [
    Number.parseInt(found[1] ?? "", 16),
    Number.parseInt(found[2] ?? "", 16),
    Number.parseInt(found[3] ?? "", 16),
  ];
};

export const hexOfRgb = (color: Rgb) =>
  `#${color
    .map((channel) =>
      Math.min(OPAQUE, Math.max(0, Math.round(channel)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
