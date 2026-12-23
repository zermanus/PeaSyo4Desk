import type {
  CrunchButton,
  CrunchQteKind,
  CrunchRoiStats,
  CrunchVisionSnapshot,
  NormalizedRoiBox,
} from "./types";

/**
 * 4 quadrant ROIs calibrated on BV1RJ4m1a74X (all 4 Crunch-Off difficulties).
 * Bottom boundary is clamped to y <= 0.76 to strictly exclude Tifa's yellow
 * rep counter digits around y ≈ 0.80–0.88.
 */
export const CRUNCH_ROIS: NormalizedRoiBox[] = [
  { button: "L2", x0: 0.56, x1: 0.72, y0: 0.22, y1: 0.48 },
  { button: "R2", x0: 0.72, x1: 0.88, y0: 0.22, y1: 0.48 },
  { button: "L1", x0: 0.56, x1: 0.72, y0: 0.48, y1: 0.76 },
  { button: "R1", x0: 0.72, x1: 0.88, y0: 0.48, y1: 0.76 },
];

export const TORSO_ROI = { x0: 0.64, x1: 0.77, y0: 0.44, y1: 0.72 };

const INNER_RADIUS_NORM = 0.017; // ~22px at 1280px width
const REF_PIXELS = 1280 * 720;

const isYellowYuv = (Y: number, U: number, V: number): boolean =>
  Y > 140 && U < 95 && V >= 126 && V <= 172;

const isGreenYuv = (Y: number, U: number, V: number): boolean =>
  Y > 105 && U < 105 && V < 102;

const isCyanYuv = (Y: number, U: number, V: number): boolean =>
  Y > 155 && U > 136 && V < 106;

const emptyRoi = (button: CrunchButton): CrunchRoiStats => ({
  button,
  yellow: 0,
  green: 0,
  cyan: 0,
  yellowCx: null,
  yellowCy: null,
  greenCx: null,
  greenCy: null,
  cyanCx: null,
  cyanCy: null,
  innerCyan: 0,
});

function finalizeSnapshot(
  rois: Record<CrunchButton, CrunchRoiStats>,
  torsoWhiteNorm: number,
  width: number,
  height: number,
  format: string,
  timestampMs: number
): CrunchVisionSnapshot {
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
    const r = rois[box.button];
    totalCyan += r.cyan;
    totalYellow += r.yellow;
    totalGreen += r.green;
    if (r.yellow > bestYellowVal) {
      bestYellowVal = r.yellow;
      bestYellowBtn = box.button;
    }
    if (r.green > bestGreenVal) {
      bestGreenVal = r.green;
      bestGreenBtn = box.button;
    }
    if (r.cyan > bestCyanVal) {
      bestCyanVal = r.cyan;
      activeCyanButton = box.button;
    }
  }

  let detectedQteButton: CrunchButton | null = null;
  let detectedQteKind: CrunchQteKind | null = null;
  if (bestYellowBtn && bestYellowVal >= 25 && bestYellowVal >= bestGreenVal) {
    detectedQteButton = bestYellowBtn;
    detectedQteKind = "yellow";
  } else if (bestGreenBtn && bestGreenVal >= 20) {
    detectedQteButton = bestGreenBtn;
    detectedQteKind = "green";
  }

  if (bestCyanVal < 22) {
    activeCyanButton = null;
  }

  const uiVisible = totalCyan >= 45 || detectedQteButton !== null;

  return {
    timestampMs,
    width,
    height,
    format,
    rois,
    torsoWhiteNorm: Math.round(torsoWhiteNorm),
    totalCyan: Math.round(totalCyan),
    totalYellow: Math.round(totalYellow),
    totalGreen: Math.round(totalGreen),
    detectedQteButton,
    detectedQteKind,
    activeCyanButton,
    uiVisible,
  };
}

/**
 * Ultra-fast zero-allocation analyzer for NV12 and I420 decoded video frames.
 * Samples at UV resolution (2x2 step) and normalizes counts to 720p UV cells.
 */
export function analyzeYuvFrame(
  data: Buffer,
  width: number,
  height: number,
  format: string,
  timestampMs: number
): CrunchVisionSnapshot | null {
  if (!data || width < 320 || height < 180) {
    return null;
  }

  const ySize = width * height;
  const expectedSize = ySize + (ySize >> 1);
  if (data.length < expectedSize) {
    return null;
  }

  const isI420 = format === "I420";
  const uPlaneOffset = ySize;
  const vPlaneOffset = ySize + (ySize >> 2);
  const uvStrideI420 = width >> 1;
  const normScale = REF_PIXELS / (width * height);

  const rois: Record<CrunchButton, CrunchRoiStats> = {
    L2: emptyRoi("L2"),
    R2: emptyRoi("R2"),
    L1: emptyRoi("L1"),
    R1: emptyRoi("R1"),
  };

  for (const box of CRUNCH_ROIS) {
    const x0 = Math.max(0, Math.floor(box.x0 * width) & ~1);
    const x1 = Math.min(width, Math.floor(box.x1 * width) & ~1);
    const y0 = Math.max(0, Math.floor(box.y0 * height) & ~1);
    const y1 = Math.min(height, Math.floor(box.y1 * height) & ~1);

    let yCnt = 0,
      gCnt = 0,
      cCnt = 0;
    let yx = 0,
      yy = 0;
    let gx = 0,
      gy = 0;
    let cx = 0,
      cy = 0;

    for (let y = y0; y < y1; y += 2) {
      const yRow = y * width;
      const uvRowNv12 = ySize + (y >> 1) * width;
      const uvRowI420 = (y >> 1) * uvStrideI420;
      for (let x = x0; x < x1; x += 2) {
        const Y = data[yRow + x];
        let U: number;
        let V: number;
        if (isI420) {
          const idx = uvRowI420 + (x >> 1);
          U = data[uPlaneOffset + idx];
          V = data[vPlaneOffset + idx];
        } else {
          U = data[uvRowNv12 + x];
          V = data[uvRowNv12 + x + 1];
        }

        if (isYellowYuv(Y, U, V)) {
          yCnt += 1;
          yx += x;
          yy += y;
        }
        if (isGreenYuv(Y, U, V)) {
          gCnt += 1;
          gx += x;
          gy += y;
        }
        if (isCyanYuv(Y, U, V)) {
          cCnt += 1;
          cx += x;
          cy += y;
        }
      }
    }

    const r = rois[box.button];
    r.yellow = Math.round(yCnt * normScale);
    r.green = Math.round(gCnt * normScale);
    r.cyan = Math.round(cCnt * normScale);
    if (yCnt > 10) {
      r.yellowCx = yx / yCnt / width;
      r.yellowCy = yy / yCnt / height;
    }
    if (gCnt > 10) {
      r.greenCx = gx / gCnt / width;
      r.greenCy = gy / gCnt / height;
    }
    if (cCnt > 10) {
      r.cyanCx = cx / cCnt / width;
      r.cyanCy = cy / cCnt / height;
    }

    // Measure inner cyan flash inside active green/yellow ring centroid
    const qteCx = r.green >= 20 ? r.greenCx : r.yellow >= 25 ? r.yellowCx : null;
    const qteCy = r.green >= 20 ? r.greenCy : r.yellow >= 25 ? r.yellowCy : null;
    if (qteCx !== null && qteCy !== null) {
      const centerX = qteCx * width;
      const centerY = qteCy * height;
      const rad = INNER_RADIUS_NORM * width;
      const radSq = rad * rad;
      const ix0 = Math.max(x0, Math.floor(centerX - rad) & ~1);
      const ix1 = Math.min(x1, Math.ceil(centerX + rad) & ~1);
      const iy0 = Math.max(y0, Math.floor(centerY - rad) & ~1);
      const iy1 = Math.min(y1, Math.ceil(centerY + rad) & ~1);
      let innerC = 0;

      for (let y = iy0; y < iy1; y += 2) {
        const dy = y - centerY;
        const dySq = dy * dy;
        const yRow = y * width;
        const uvRowNv12 = ySize + (y >> 1) * width;
        const uvRowI420 = (y >> 1) * uvStrideI420;
        for (let x = ix0; x < ix1; x += 2) {
          const dx = x - centerX;
          if (dx * dx + dySq > radSq) continue;
          const Y = data[yRow + x];
          let U: number;
          let V: number;
          if (isI420) {
            const idx = uvRowI420 + (x >> 1);
            U = data[uPlaneOffset + idx];
            V = data[vPlaneOffset + idx];
          } else {
            U = data[uvRowNv12 + x];
            V = data[uvRowNv12 + x + 1];
          }
          if (Y > 155 && U > 128 && V < 118) {
            innerC += 1;
          }
        }
      }
      r.innerCyan = Math.round(innerC * normScale);
    }
  }

  // Torso white tank-top count (secondary rep waveform signal)
  const tx0 = Math.max(0, Math.floor(TORSO_ROI.x0 * width) & ~1);
  const tx1 = Math.min(width, Math.floor(TORSO_ROI.x1 * width) & ~1);
  const ty0 = Math.max(0, Math.floor(TORSO_ROI.y0 * height) & ~1);
  const ty1 = Math.min(height, Math.floor(TORSO_ROI.y1 * height) & ~1);
  let torsoWhite = 0;
  for (let y = ty0; y < ty1; y += 4) {
    const yRow = y * width;
    const uvRowNv12 = ySize + (y >> 1) * width;
    const uvRowI420 = (y >> 1) * uvStrideI420;
    for (let x = tx0; x < tx1; x += 4) {
      const Y = data[yRow + x];
      if (Y <= 160) continue;
      let U: number;
      let V: number;
      if (isI420) {
        const idx = uvRowI420 + (x >> 1);
        U = data[uPlaneOffset + idx];
        V = data[vPlaneOffset + idx];
      } else {
        U = data[uvRowNv12 + x];
        V = data[uvRowNv12 + x + 1];
      }
      if (Math.abs(U - 128) < 18 && Math.abs(V - 128) < 18) {
        torsoWhite += 4; // compensate 4x4 vs 2x2 stride
      }
    }
  }

  return finalizeSnapshot(rois, torsoWhite * normScale, width, height, format, timestampMs);
}
