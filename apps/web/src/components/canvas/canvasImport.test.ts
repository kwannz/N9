// 职责：守护导入的两条安全线：像素超限在解码前拒绝，单条坏记录不拖垮整块画板。
// 边界：用假的图片与视频元素代替浏览器解码；真实解码由应用内实测覆盖。
// 不变量：限内的文件确实走到了解码，断言不会因为全部被拒而空过。
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vite-plus/test";

import { MAX_MEDIA_PIXELS, readMediaFile } from "./canvasImport";
import { readAssetRecord } from "./canvasStorage";

/** An element that knows its size as soon as its header loads, and counts the frames it decodes. */
function stubMedia(width: number, height: number) {
  const decoded = vi.fn();
  class Media extends EventTarget {
    naturalWidth = width;
    naturalHeight = height;
    videoWidth = width;
    videoHeight = height;
    duration = 2;
    set src(_url: string) {
      queueMicrotask(() => {
        for (const name of ["load", "loadedmetadata", "loadeddata"]) {
          this.dispatchEvent(new Event(name));
        }
      });
    }
    set currentTime(_seconds: number) {
      decoded();
      queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
    }
    decode() {
      decoded();
      return Promise.resolve();
    }
    removeAttribute() {}
    load() {}
  }
  vi.stubGlobal("Image", Media);
  vi.stubGlobal("document", {
    createElement: (name: string) =>
      name === "video"
        ? new Media()
        : { getContext: () => ({ drawImage: () => {} }), toDataURL: () => "data:," },
  });
  return decoded;
}

describe("canvas import", () => {
  it("refuses media over the pixel limit before decoding it, and decodes the rest", async () => {
    const edge = fc.integer({ min: 1, max: 40_000 });
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("image/png", "video/mp4"),
        edge,
        edge,
        async (type, w, h) => {
          const decoded = stubMedia(w, h);
          const result = await readMediaFile(new File(["x"], "small-file", { type }));
          vi.unstubAllGlobals();
          if (w * h > MAX_MEDIA_PIXELS) {
            expect(result).toBe("too-many-pixels");
            expect(decoded).not.toHaveBeenCalled();
          } else {
            expect(result).toMatchObject({ width: w, height: h });
            expect(decoded).toHaveBeenCalledOnce();
          }
        },
      ),
      {
        examples: [
          ["image/png", 40_000, 40_000],
          ["video/mp4", 40_000, 40_000],
          ["image/png", 8_000, 8_000],
        ],
      },
    );
  });

  it("lists a damaged record as missing, whatever is in it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.boolean(), async (record, unreadable) => {
        const asset = await readAssetRecord("asset-1", () =>
          unreadable ? Promise.reject(new Error("lost")) : Promise.resolve(record),
        );
        expect(asset).toMatchObject({ id: "asset-1", fileMissing: true });
      }),
    );
    const file = new Blob(["12345"]);
    const asset = {
      id: "asset-1",
      kind: "image",
      name: "a.png",
      mimeType: "image/png",
      byteSize: 5,
      width: 2,
      height: 2,
      durationMs: null,
      thumbnail: "",
      addedAt: 1,
    };
    const read = (record: unknown) => readAssetRecord("asset-1", () => Promise.resolve(record));
    expect(await read({ asset, file })).toEqual({ ...asset, fileMissing: false });
    // Its real size is known, so deleting it says how much it frees.
    expect(await read({ asset: { ...asset, width: "wide" }, file })).toMatchObject({ byteSize: 5 });
  });
});
