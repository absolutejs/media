import { type Pixels } from "./pixels";

const DEFAULT_EDGE = 4096;

const canvasOf = (width: number, height: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("This browser cannot edit pictures");

  return { canvas, context };
};

/** Reads a picture's pixels. Another site's picture must allow it (CORS).
 *  Larger pictures are brought down to `maxEdge` pixels first. */
export const loadPixels = async (
  source: string,
  { maxEdge = DEFAULT_EDGE }: { maxEdge?: number } = {},
): Promise<Pixels> => {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = source;
  await image.decode();
  const scale = Math.min(
    1,
    maxEdge / Math.max(image.naturalWidth, image.naturalHeight),
  );
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const { context } = canvasOf(width, height);
  context.drawImage(image, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);

  return { data, height, width };
};

/** A PNG, which keeps see-through pixels. */
export const pngOfPixels = ({ data, height, width }: Pixels) =>
  new Promise<Blob>((resolve, reject) => {
    const { canvas, context } = canvasOf(width, height);
    context.putImageData(
      new ImageData(new Uint8ClampedArray(data), width, height),
      0,
      0,
    );
    canvas.toBlob(
      (blob) =>
        blob ? resolve(blob) : reject(new Error("Could not save the picture")),
      "image/png",
    );
  });
