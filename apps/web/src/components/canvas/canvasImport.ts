// 职责：读出一个本地图片或视频的尺寸、时长并生成缩略图，不合格的给出可展示的原因。
// 边界：只用浏览器自带解码；不写存储、不弹提示。
// 不变量：返回成功即代表浏览器能解码且尺寸大于零；像素超限的文件在解码前就被拒绝；对象地址在返回前一律撤销。
import type { MediaCanvasAsset } from "@n9tools/contracts";

/** One browser file. Larger ones take minutes to copy and most of a small disk's quota. */
export const MAX_ASSET_BYTES = 500 * 1024 * 1024;
/** Decoding takes four bytes a pixel, whatever the file size: about 256 MB at this limit. */
export const MAX_MEDIA_PIXELS = 64_000_000;
const THUMBNAIL_MAX_EDGE = 480;
const MEDIA_READ_TIMEOUT_MS = 20_000;

export type ImportFailure =
  | "unsupported"
  | "too-large"
  | "too-many-pixels"
  | "unreadable"
  | "no-space"
  | "not-saved";

type MediaDetails = Pick<MediaCanvasAsset, "kind" | "width" | "height" | "durationMs"> & {
  readonly thumbnail: string;
};

const tooManyPixels = (width: number, height: number) => width * height > MAX_MEDIA_PIXELS;

function drawThumbnail(source: CanvasImageSource, width: number, height: number): string {
  const scale = Math.min(1, THUMBNAIL_MAX_EDGE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("Canvas is unavailable.");
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/webp", 0.8);
}

function nextEvent(
  target: HTMLImageElement | HTMLVideoElement,
  name: "load" | "loadedmetadata" | "seeked",
): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => () => {
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(
      () => reject(new Error("The file took too long to open.")),
      MEDIA_READ_TIMEOUT_MS,
    );
    target.addEventListener(name, settle(resolve), { once: true });
    target.addEventListener(
      "error",
      settle(() => reject(new Error("The file could not be decoded."))),
      { once: true },
    );
  });
}

async function readImage(url: string): Promise<MediaDetails | ImportFailure> {
  const image = new Image();
  const loaded = nextEvent(image, "load");
  image.src = url;
  await loaded;
  // Loading reads the size from the header; only `decode` and drawing allocate the pixels.
  const { naturalWidth: width, naturalHeight: height } = image;
  if (width === 0 || height === 0) return "unreadable";
  if (tooManyPixels(width, height)) return "too-many-pixels";
  await image.decode();
  return {
    kind: "image",
    width,
    height,
    durationMs: null,
    thumbnail: drawThumbnail(image, width, height),
  };
}

async function readVideo(url: string): Promise<MediaDetails | ImportFailure> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  // Seeking below loads the one frame the thumbnail needs, once the size is known to be fine.
  video.preload = "metadata";
  try {
    const loaded = nextEvent(video, "loadedmetadata");
    video.src = url;
    await loaded;
    const { videoWidth: width, videoHeight: height, duration } = video;
    if (width === 0 || height === 0) return "unreadable";
    if (tooManyPixels(width, height)) return "too-many-pixels";
    const seconds = Number.isFinite(duration) && duration > 0 ? duration : null;
    // The first frame is often black.
    const seeked = nextEvent(video, "seeked");
    video.currentTime = seconds === null ? 0.1 : Math.min(1, seconds / 2);
    await seeked;
    return {
      kind: "video",
      width,
      height,
      durationMs: seconds === null ? null : Math.max(1, Math.floor(seconds * 1000)),
      thumbnail: drawThumbnail(video, width, height),
    };
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

export async function readMediaFile(file: File): Promise<MediaDetails | ImportFailure> {
  const kind = file.type.split("/", 1)[0];
  if (kind !== "image" && kind !== "video") return "unsupported";
  if (file.size > MAX_ASSET_BYTES) return "too-large";
  const url = URL.createObjectURL(file);
  try {
    return await (kind === "image" ? readImage(url) : readVideo(url));
  } catch {
    return "unreadable";
  } finally {
    URL.revokeObjectURL(url);
  }
}
