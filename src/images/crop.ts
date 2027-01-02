import { plainBackground } from "./background";
import {
  alphaAt,
  assertPixels,
  blankPixels,
  CHANNELS,
  colorAt,
  colorDistance,
  type Pixels,
} from "./pixels";

export type Box = { height: number; width: number; x: number; y: number };

const FAINT = 12;
const SAME = 32;

/** The smallest box that holds the artwork; null when the picture is empty. */
export const artworkBox = (picture: Pixels): Box | null => {
  assertPixels(picture);
  const { data, height, width } = picture;
  const background = plainBackground(picture);
  const isArt = (pixel: number) =>
    alphaAt(data, pixel) > FAINT &&
    (background === null ||
      colorDistance(colorAt(data, pixel), background) > SAME);
  let [left, top, right, bottom] = [width, height, -1, -1];
  for (let row = 0; row < height; row += 1)
    for (let column = 0; column < width; column += 1) {
      if (!isArt(row * width + column)) continue;
      left = Math.min(left, column);
      right = Math.max(right, column);
      top = Math.min(top, row);
      bottom = row;
    }

  return right < 0
    ? null
    : { height: bottom - top + 1, width: right - left + 1, x: left, y: top };
};

export const cropImage = (picture: Pixels, box: Box): Pixels => {
  assertPixels(picture);
  const left = Math.max(0, Math.floor(box.x));
  const top = Math.max(0, Math.floor(box.y));
  const width = Math.min(picture.width - left, Math.ceil(box.width));
  const height = Math.min(picture.height - top, Math.ceil(box.height));
  if (width < 1 || height < 1)
    throw new RangeError("The crop is outside the picture");
  const cropped = blankPixels(width, height);
  for (let row = 0; row < height; row += 1) {
    const from = ((top + row) * picture.width + left) * CHANNELS;
    cropped.data.set(
      picture.data.subarray(from, from + width * CHANNELS),
      row * width * CHANNELS,
    );
  }

  return cropped;
};

/** Cuts away the empty space around the artwork. */
export const trimImage = (
  picture: Pixels,
  { padding = 0 }: { /** Pixels of space to keep. */ padding?: number } = {},
): Pixels => {
  const box = artworkBox(picture);
  if (!box) return picture;
  const left = Math.max(0, box.x - padding);
  const top = Math.max(0, box.y - padding);

  return cropImage(picture, {
    height: Math.min(picture.height, box.y + box.height + padding) - top,
    width: Math.min(picture.width, box.x + box.width + padding) - left,
    x: left,
    y: top,
  });
};
