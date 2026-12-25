// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { prepareImageForUpload } from "../src/lib/attachment-client.ts";

const MB = 1024 * 1024;
const photo = (size: number, type: string) => new Blob([new Uint8Array(size)], { type });
let canDecode = true;
let encodedSizes: number[] = [];
let drawn: { width: number; height: number } | undefined;

describe("prepareImageForUpload", () => {
  beforeEach(() => {
    canDecode = true;
    drawn = undefined;
    encodedSizes = [];
    URL.createObjectURL = () => "blob:x";
    URL.revokeObjectURL = () => {};
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        naturalWidth = 8064;
        naturalHeight = 6048;
        async decode() {
          if (!canDecode) throw new Error("cannot decode");
        }
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      fillRect() {},
      drawImage() {},
    } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
      this: HTMLCanvasElement,
      done,
    ) {
      drawn = { width: this.width, height: this.height };
      done(photo(encodedSizes.shift() ?? MB, "image/jpeg"));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shrinks a large photo and renames it to match its new format", async () => {
    const out = await prepareImageForUpload(photo(18 * MB, "image/png"), "IMG_1.PNG");
    expect(out.blob.type).toBe("image/jpeg");
    expect(out.name).toBe("IMG_1.jpg");
    expect(drawn).toEqual({ width: 2560, height: 1920 });
  });

  it("keeps shrinking a detailed photo until models accept its size", async () => {
    encodedSizes = [5 * MB, 4 * MB, 2 * MB];
    const out = await prepareImageForUpload(photo(18 * MB, "image/png"), "a.png");
    expect(out.blob.size).toBe(2 * MB);
    expect(drawn).toEqual({ width: 1536, height: 1152 });
  });

  it("recognizes HEIC by name when the web view reports no type", async () => {
    const out = await prepareImageForUpload(photo(1000, ""), "IMG_2.HEIC");
    expect(out.blob.type).toBe("image/jpeg");
    expect(out.name).toBe("IMG_2.jpg");
  });

  it("converts HEIC even when it is small", async () => {
    const out = await prepareImageForUpload(photo(1000, "image/heic"), "a.heic");
    expect(out.blob.type).toBe("image/jpeg");
  });

  it("sends small images unchanged", async () => {
    const original = photo(1000, "image/png");
    expect((await prepareImageForUpload(original, "a.png")).blob).toBe(original);
    expect(drawn).toBeUndefined();
  });

  it("rejects an unreadable image that cannot be sent, and keeps one that can", async () => {
    canDecode = false;
    await expect(prepareImageForUpload(photo(12 * MB, "image/tiff"))).rejects.toThrow(/large|大/);
    const sendable = photo(5 * MB, "image/tiff");
    expect((await prepareImageForUpload(sendable)).blob).toBe(sendable);
  });
});
