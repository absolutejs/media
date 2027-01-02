import { describe, expect, test } from "bun:test";
import {
  artworkBox,
  createCutOut,
  createUpscaler,
  imageColors,
  isFlatArt,
  isSeeThrough,
  removeBackground,
  replaceColor,
  trimImage,
  upscaleImage,
  type OnnxRuntime,
  type Pixels,
  type Rgb,
} from "../src/images";

const WHITE: Rgb = [255, 255, 255];
const RED: Rgb = [200, 20, 40];
const BLACK: Rgb = [10, 10, 10];

/** A picture drawn from a function, four samples to a pixel: soft edges. */
const draw = (
  width: number,
  height: number,
  color: (x: number, y: number) => Rgb,
): Pixels => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const samples = [0.125, 0.375, 0.625, 0.875].flatMap((down) =>
        [0.125, 0.375, 0.625, 0.875].map((over) => color(x + over, y + down)),
      );
      for (const channel of [0, 1, 2] as const)
        data[(y * width + x) * 4 + channel] =
          samples.reduce((sum, sample) => sum + sample[channel], 0) / 16;
      data[(y * width + x) * 4 + 3] = 255;
    }

  return { data, height, width };
};
const pixel = ({ data, width }: Pixels, x: number, y: number) => [
  ...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4),
];
/** A red ring with a black bar beside it, on white. */
const logo = (size = 100) =>
  draw(size, size, (x, y) => {
    const scale = size / 100;
    const away = Math.hypot(x - 40 * scale, y - 50 * scale);
    if (away < 25 * scale && away > 12 * scale) return RED;
    if (x > 75 * scale && x < 85 * scale && y > 30 * scale && y < 70 * scale)
      return BLACK;

    return WHITE;
  });

describe("removeBackground", () => {
  test("clears around a logo and keeps what it encloses", () => {
    const { pixels, result } = removeBackground(logo());
    expect(result).toBe("removed");
    expect(pixel(pixels, 2, 2)[3]).toBe(0);
    expect(pixel(pixels, 40, 50)).toEqual([255, 255, 255, 255]);
    expect(pixel(pixels, 22, 50)).toEqual([200, 20, 40, 255]);
    expect(pixel(pixels, 80, 50)).toEqual([10, 10, 10, 255]);
  });

  test("clears inside letters when asked", () => {
    const { pixels } = removeBackground(logo(), { enclosed: true });
    expect(pixel(pixels, 40, 50)[3]).toBe(0);
  });

  test("leaves no pale outline on a dark shirt", () => {
    const { pixels } = removeBackground(logo());
    for (let index = 0; index < pixels.data.length; index += 4) {
      const alpha = pixels.data[index + 3] ?? 0;
      const x = (index / 4) % 100;
      const y = Math.floor(index / 400);
      // The inside of the ring was kept on purpose.
      if (alpha === 0 || Math.hypot(x - 40, y - 50) < 15) continue;
      // Green is low in red and in black: a high value is leftover white.
      expect(pixels.data[index + 1] ?? 0).toBeLessThan(70);
    }
  });

  test("does not touch a photo or a picture that is clear already", () => {
    const photo = draw(60, 60, (x, y) => [x * 4, y * 4, (x * y) % 255]);
    expect(removeBackground(photo)).toEqual({ pixels: photo, result: "busy" });
    const { pixels } = removeBackground(logo());
    expect(removeBackground(pixels).result).toBe("none");
  });

  test("removes JPEG noise around the artwork", () => {
    const noisy = logo();
    for (let index = 0; index < noisy.data.length; index += 4)
      for (const channel of [0, 1, 2])
        noisy.data[index + channel] =
          (noisy.data[index + channel] ?? 0) - ((index * 7 + channel) % 9);
    const { pixels, result } = removeBackground(noisy);
    expect(result).toBe("removed");
    expect(pixel(pixels, 60, 10)[3]).toBe(0);
  });
});

describe("trimImage", () => {
  test("finds the artwork on white and on nothing", () => {
    expect(artworkBox(logo())).toEqual({ height: 50, width: 70, x: 15, y: 25 });
    const { pixels } = removeBackground(logo());
    const trimmed = trimImage(pixels, { padding: 2 });
    expect([trimmed.width, trimmed.height]).toEqual([74, 54]);
  });

  test("an empty picture stays as it is", () => {
    const empty = draw(10, 10, () => WHITE);
    expect(trimImage(empty)).toBe(empty);
  });
});

describe("colors", () => {
  test("lists the logo's colors, not its soft edges", () => {
    const hexes = imageColors(logo()).map(({ hex }) => hex);
    expect(hexes).toEqual(["#ffffff", "#c81428", "#0a0a0a"]);
  });

  test("changes one color, its soft edge with it, and nothing else", () => {
    const blue: Rgb = [20, 60, 220];
    const changed = replaceColor(logo(), "#c81428", "#143cdc");
    const wanted = draw(100, 100, (x, y) => {
      const away = Math.hypot(x - 40, y - 50);
      if (away < 25 && away > 12) return blue;
      if (x > 75 && x < 85 && y > 30 && y < 70) return BLACK;

      return WHITE;
    });
    let worst = 0;
    for (let index = 0; index < wanted.data.length; index += 1)
      worst = Math.max(
        worst,
        Math.abs((wanted.data[index] ?? 0) - (changed.data[index] ?? 0)),
      );
    expect(worst).toBeLessThan(6);
  });
});

describe("upscaleImage", () => {
  const offBy = (left: Pixels, right: Pixels) =>
    left.data.reduce(
      (sum, value, index) => sum + Math.abs(value - (right.data[index] ?? 0)),
      0,
    ) / left.data.length;

  test("an enlarged logo is close to one drawn at that size", () => {
    const wanted = logo(400);
    const sharp = upscaleImage(logo(), 4);
    expect([sharp.width, sharp.height]).toEqual([400, 400]);
    expect(offBy(wanted, sharp)).toBeLessThan(
      offBy(wanted, upscaleImage(logo(), 4, { kind: "photo" })) * 0.7,
    );
  });

  test("a see-through logo gets no outline", () => {
    const { pixels } = removeBackground(logo(), { enclosed: true });
    const large = upscaleImage(pixels, 3);
    expect(isSeeThrough(large)).toBe(true);
    for (let index = 0; index < large.data.length; index += 4)
      if ((large.data[index + 3] ?? 0) > 20)
        expect(large.data[index + 1] ?? 0).toBeLessThan(70);
  });

  test("tells a logo from a photo", () => {
    expect(isFlatArt(logo())).toBe(true);
    expect(
      isFlatArt(draw(80, 80, (x, y) => [x * 3, y * 3, (x * y) % 255])),
    ).toBe(false);
  });

  test("refuses to shrink", () => {
    expect(() => upscaleImage(logo(), 1)).toThrow(RangeError);
  });
});

/** A runtime whose model is a plain function of the picture it is given. */
const runtime = (
  answer: (values: Float32Array, dims: number[]) => Float32Array,
): OnnxRuntime => ({
  InferenceSession: {
    create: async () => ({
      inputNames: ["in"],
      outputNames: ["out"],
      run: async (feeds) => {
        const { dims, values } = feeds.in as {
          dims: number[];
          values: Float32Array;
        };

        return { out: { data: answer(values, dims), dims } };
      },
    }),
  },
  Tensor: class {
    constructor(
      readonly type: string,
      readonly values: Float32Array,
      readonly dims: number[],
    ) {}
  },
});

describe("models", () => {
  test("a cut-out follows the model's outline", async () => {
    const photo = draw(200, 120, (x) => (x < 100 ? RED : WHITE));
    const cutOut = createCutOut({
      model: "u2netp.onnx",
      ort: runtime((_values, [, , height = 0, width = 0]) =>
        Float32Array.from({ length: width * height }, (_, index) =>
          index % width < width / 2 ? 0.9 : 0.02,
        ),
      ),
    });
    const cut = await cutOut(photo);
    expect(pixel(cut, 40, 60)).toEqual([200, 20, 40, 255]);
    expect(pixel(cut, 160, 60)[3]).toBe(0);
  });

  test("tiles of an enlarged photo meet without a seam", async () => {
    const photo = draw(300, 150, (x, y) => [x / 2, y, 100]);
    const upscale = createUpscaler({
      model: "x4.onnx",
      ort: runtime((values, [, , height = 0, width = 0]) => {
        const large = new Float32Array(values.length * 16);
        for (let index = 0; index < large.length; index += 1) {
          const area = width * height * 16;
          const at = index % area;
          const row = Math.floor(at / (width * 4) / 4);
          const column = Math.floor((at % (width * 4)) / 4);
          large[index] =
            values[
              Math.floor(index / area) * width * height + row * width + column
            ] ?? 0;
        }

        return large;
      }),
    });
    const seen: number[] = [];
    const large = await upscale(photo, (done) => seen.push(done));
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
    for (const [x, y] of [
      [0, 0],
      [511, 300],
      [512, 300],
      [1199, 599],
      [700, 512],
    ] as const)
      expect(pixel(large, x, y)).toEqual(pixel(photo, x >> 2, y >> 2));
  });

  test("a failed model download is tried again", async () => {
    let tries = 0;
    const working = runtime((_values, [, , height = 0, width = 0]) =>
      new Float32Array(width * height).fill(1),
    );
    const cutOut = createCutOut({
      model: "u2netp.onnx",
      ort: {
        ...working,
        InferenceSession: {
          create: async (model) => {
            tries += 1;
            if (tries === 1) throw new Error("offline");

            return working.InferenceSession.create(model);
          },
        },
      },
    });
    await expect(cutOut(logo())).rejects.toThrow("offline");
    await cutOut(logo());
    expect(tries).toBe(2);
  });
});
