// Lightweight RGBA VideoFrame crop sampler for WebCodecs compressed mode.
// Uses the exact same normalized ROI boxes and BT.601 YUV thresholds as main/ff7rb/crunchVision.ts.

export type CrunchButton = "L2" | "R2" | "L1" | "R1";

export const CRUNCH_ROIS: Array<{
  button: CrunchButton;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}> = [
  { button: "L2", x0: 0.56, x1: 0.72, y0: 0.22, y1: 0.48 },
  { button: "R2", x0: 0.72, x1: 0.88, y0: 0.22, y1: 0.48 },
  { button: "L1", x0: 0.56, x1: 0.72, y0: 0.48, y1: 0.76 },
  { button: "R1", x0: 0.72, x1: 0.88, y0: 0.48, y1: 0.76 },
];

const CROP_X0 = 0.55;
const CROP_X1 = 0.90;
const CROP_Y0 = 0.20;
const CROP_Y1 = 0.78;
const SAMPLE_W = 180;
const SAMPLE_H = 180;

let sampleCanvas: HTMLCanvasElement | null = null;
let sampleCtx: CanvasRenderingContext2D | null = null;

function ensureSampler() {
  if (typeof document === "undefined") return null;
  if (!sampleCanvas) {
    sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = SAMPLE_W;
    sampleCanvas.height = SAMPLE_H;
    sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
  }
  return sampleCtx;
}

export function sampleVideoFrameForCrunch(frame: VideoFrame, timestampMs: number) {
  const ctx = ensureSampler();
  if (!ctx) return null;

  const fw = frame.displayWidth || frame.codedWidth || 1280;
  const fh = frame.displayHeight || frame.codedHeight || 720;
  const sx = Math.floor(CROP_X0 * fw);
  const sy = Math.floor(CROP_Y0 * fh);
  const sw = Math.max(16, Math.floor((CROP_X1 - CROP_X0) * fw));
  const sh = Math.max(16, Math.floor((CROP_Y1 - CROP_Y0) * fh));

  try {
    ctx.drawImage(frame as any, sx, sy, sw, sh, 0, 0, SAMPLE_W, SAMPLE_H);
  } catch {
    return null;
  }

  const pixels = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
  // Normalize sampled pixel count to 720p UV-cell equivalent
  // Full 720p UV grid covers (0.16*1280)*(0.26*720)/4 ≈ 9584 cells; our crop box per ROI ≈ (0.16/0.35)*180 * (0.26/0.58)*180 ≈ 6640 px
  const normScale = ((1280 * 720) / 4) * ((CROP_X1 - CROP_X0) * (CROP_Y1 - CROP_Y0)) / (SAMPLE_W * SAMPLE_H);

  const rois: Record<CrunchButton, any> = {
    L2: { button: "L2", yellow: 0, green: 0, cyan: 0, yellowCx: null, yellowCy: null, greenCx: null, greenCy: null, cyanCx: null, cyanCy: null, innerCyan: 0 },
    R2: { button: "R2", yellow: 0, green: 0, cyan: 0, yellowCx: null, yellowCy: null, greenCx: null, greenCy: null, cyanCx: null, cyanCy: null, innerCyan: 0 },
    L1: { button: "L1", yellow: 0, green: 0, cyan: 0, yellowCx: null, yellowCy: null, greenCx: null, greenCy: null, cyanCx: null, cyanCy: null, innerCyan: 0 },
    R1: { button: "R1", yellow: 0, green: 0, cyan: 0, yellowCx: null, yellowCy: null, greenCx: null, greenCy: null, cyanCx: null, cyanCy: null, innerCyan: 0 },
  };

  let totalCyan = 0;
  let totalYellow = 0;
  let totalGreen = 0;
  let bestYellowBtn: CrunchButton | null = null;
  let bestYellowVal = 0;
  let bestGreenBtn: CrunchButton | null = null;
  let bestGreenVal = 0;
  let activeCyanButton: CrunchButton | null = null;
  let bestCyanVal = 0;

  for (const box of CRUNCH_ROIS) {
    const lx0 = Math.max(0, Math.floor(((box.x0 - CROP_X0) / (CROP_X1 - CROP_X0)) * SAMPLE_W));
    const lx1 = Math.min(SAMPLE_W, Math.floor(((box.x1 - CROP_X0) / (CROP_X1 - CROP_X0)) * SAMPLE_W));
    const ly0 = Math.max(0, Math.floor(((box.y0 - CROP_Y0) / (CROP_Y1 - CROP_Y0)) * SAMPLE_H));
    const ly1 = Math.min(SAMPLE_H, Math.floor(((box.y1 - CROP_Y0) / (CROP_Y1 - CROP_Y0)) * SAMPLE_H));

    let yCnt = 0, gCnt = 0, cCnt = 0;
    let yx = 0, yy = 0, gx = 0, gy = 0, cx = 0, cy = 0;

    for (let y = ly0; y < ly1; y++) {
      for (let x = lx0; x < lx1; x++) {
        const i = (y * SAMPLE_W + x) * 4;
        const R = pixels[i];
        const G = pixels[i + 1];
        const B = pixels[i + 2];
        // BT.601 studio-range YUV matching ffmpeg NV12 output
        const Y = 16 + 0.257 * R + 0.504 * G + 0.098 * B;
        const U = 128 - 0.148 * R - 0.291 * G + 0.439 * B;
        const V = 128 + 0.439 * R - 0.368 * G - 0.071 * B;

        if (Y > 140 && U < 95 && V >= 126 && V <= 172) {
          yCnt += 1; yx += x; yy += y;
        }
        if (Y > 105 && U < 105 && V < 102) {
          gCnt += 1; gx += x; gy += y;
        }
        if (Y > 155 && U > 136 && V < 106) {
          cCnt += 1; cx += x; cy += y;
        }
      }
    }

    const r = rois[box.button];
    r.yellow = Math.round(yCnt * normScale);
    r.green = Math.round(gCnt * normScale);
    r.cyan = Math.round(cCnt * normScale);
    if (yCnt > 6) {
      r.yellowCx = CROP_X0 + (yx / yCnt / SAMPLE_W) * (CROP_X1 - CROP_X0);
      r.yellowCy = CROP_Y0 + (yy / yCnt / SAMPLE_H) * (CROP_Y1 - CROP_Y0);
    }
    if (gCnt > 6) {
      r.greenCx = CROP_X0 + (gx / gCnt / SAMPLE_W) * (CROP_X1 - CROP_X0);
      r.greenCy = CROP_Y0 + (gy / gCnt / SAMPLE_H) * (CROP_Y1 - CROP_Y0);
    }
    if (cCnt > 6) {
      r.cyanCx = CROP_X0 + (cx / cCnt / SAMPLE_W) * (CROP_X1 - CROP_X0);
      r.cyanCy = CROP_Y0 + (cy / cCnt / SAMPLE_H) * (CROP_Y1 - CROP_Y0);
    }

    const qCx = r.green >= 20 ? r.greenCx : r.yellow >= 25 ? r.yellowCx : null;
    const qCy = r.green >= 20 ? r.greenCy : r.yellow >= 25 ? r.yellowCy : null;
    if (qCx !== null && qCy !== null) {
      const centerX = ((qCx - CROP_X0) / (CROP_X1 - CROP_X0)) * SAMPLE_W;
      const centerY = ((qCy - CROP_Y0) / (CROP_Y1 - CROP_Y0)) * SAMPLE_H;
      const rad = (0.017 / (CROP_X1 - CROP_X0)) * SAMPLE_W;
      const radSq = rad * rad;
      let innerC = 0;
      for (let y = Math.max(ly0, Math.floor(centerY - rad)); y < Math.min(ly1, Math.ceil(centerY + rad)); y++) {
        const dy = y - centerY;
        for (let x = Math.max(lx0, Math.floor(centerX - rad)); x < Math.min(lx1, Math.ceil(centerX + rad)); x++) {
          const dx = x - centerX;
          if (dx * dx + dy * dy > radSq) continue;
          const i = (y * SAMPLE_W + x) * 4;
          const R = pixels[i];
          const G = pixels[i + 1];
          const B = pixels[i + 2];
          const Y = 16 + 0.257 * R + 0.504 * G + 0.098 * B;
          const U = 128 - 0.148 * R - 0.291 * G + 0.439 * B;
          const V = 128 + 0.439 * R - 0.368 * G - 0.071 * B;
          if (Y > 155 && U > 128 && V < 118) {
            innerC += 1;
          }
        }
      }
      r.innerCyan = Math.round(innerC * normScale);
    }

    totalCyan += r.cyan;
    totalYellow += r.yellow;
    totalGreen += r.green;
    if (r.yellow > bestYellowVal) { bestYellowVal = r.yellow; bestYellowBtn = box.button; }
    if (r.green > bestGreenVal) { bestGreenVal = r.green; bestGreenBtn = box.button; }
    if (r.cyan > bestCyanVal) { bestCyanVal = r.cyan; activeCyanButton = box.button; }
  }

  let detectedQteButton: CrunchButton | null = null;
  let detectedQteKind: "yellow" | "green" | null = null;
  if (bestYellowBtn && bestYellowVal >= 25 && bestYellowVal >= bestGreenVal) {
    detectedQteButton = bestYellowBtn;
    detectedQteKind = "yellow";
  } else if (bestGreenBtn && bestGreenVal >= 20) {
    detectedQteButton = bestGreenBtn;
    detectedQteKind = "green";
  }
  if (bestCyanVal < 22) activeCyanButton = null;

  return {
    timestampMs,
    width: fw,
    height: fh,
    format: "WEBCODEC_RGBA",
    rois,
    torsoWhiteNorm: 0,
    totalCyan: Math.round(totalCyan),
    totalYellow: Math.round(totalYellow),
    totalGreen: Math.round(totalGreen),
    detectedQteButton,
    detectedQteKind,
    activeCyanButton,
    uiVisible: totalCyan >= 45 || detectedQteButton !== null,
  };
}
