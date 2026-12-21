// 职责：在“截图像素”与“窗口点”之间换算，并判断一张截图是否仍能用来定位某个窗口。
// 边界：纯函数；截图记录来自 windowRecords.ts，窗口当前尺寸由 handlers.ts 现查。
// 不变量：没有截图、窗口尺寸变过、或坐标落在截图外时一律拒绝，绝不猜一个点击位置。

export interface ScreenshotFrame {
  /** Pixels of the image the model was sent. */
  readonly width: number;
  readonly height: number;
  /** Image pixels per window point, as the provider measured it. */
  readonly scale: number;
  /** The window's size in points when the image was taken. */
  readonly windowWidth: number;
  readonly windowHeight: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

const usableScale = (scale: number) => Number.isFinite(scale) && scale > 0;

const axisScales = (frame: ScreenshotFrame): Point =>
  usableScale(frame.scale)
    ? { x: frame.scale, y: frame.scale }
    : { x: frame.width / frame.windowWidth, y: frame.height / frame.windowHeight };

export const screenshotPointToWindow = (frame: ScreenshotFrame, point: Point): Point => {
  const scales = axisScales(frame);
  return { x: point.x / scales.x, y: point.y / scales.y };
};

export const windowPointToScreenshot = (frame: ScreenshotFrame, point: Point): Point => {
  const scales = axisScales(frame);
  return { x: point.x * scales.x, y: point.y * scales.y };
};

export const insideScreenshot = (frame: ScreenshotFrame, { x, y }: Point) =>
  x >= 0 && y >= 0 && x < frame.width && y < frame.height;

/** Providers report whole or fractional points, so less than one point apart is the same size. */
export const windowSizeUnchanged = (
  frame: ScreenshotFrame,
  window: { readonly width: number; readonly height: number },
) =>
  Math.abs(frame.windowWidth - window.width) < 1 &&
  Math.abs(frame.windowHeight - window.height) < 1;
