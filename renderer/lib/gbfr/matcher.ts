import {
  type GbfrFrameLuma,
  type GbfrMatchResult,
  type GbfrMatchScore,
  type GbfrPageState,
  type GbfrTemplateKey,
} from "./types";

export interface GbfrGrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}

interface PreparedScaledTemplate {
  scaleFactor: number; // relative to reference 1920px width
  width: number;
  height: number;
  zeroMean: Float32Array;
  invNorm: number;
}

export class GbfrPreparedTemplate {
  readonly key: GbfrTemplateKey;
  readonly raw: GbfrGrayImage;
  private readonly scaledCache = new Map<string, PreparedScaledTemplate | null>();
  private preferredRelativeScale: number | null = null;

  constructor(key: GbfrTemplateKey, raw: GbfrGrayImage) {
    this.key = key;
    this.raw = raw;
  }

  getPreferredScale(): number | null {
    return this.preferredRelativeScale;
  }

  setPreferredScale(scale: number | null) {
    this.preferredRelativeScale = scale;
  }

  getScaled(workWidth: number, workHeight: number, relativeScale: number): PreparedScaledTemplate | null {
    const targetScale = (workWidth / 1920) * relativeScale;
    const dstW = Math.round(this.raw.width * targetScale);
    const dstH = Math.round(this.raw.height * targetScale);
    if (dstW < 12 || dstH < 8 || dstW > workWidth || dstH > workHeight) {
      return null;
    }

    const cacheKey = `${dstW}x${dstH}`;
    if (this.scaledCache.has(cacheKey)) {
      return this.scaledCache.get(cacheKey) || null;
    }

    const resized = resizeGrayBilinear(this.raw, dstW, dstH);
    const count = dstW * dstH;
    let sum = 0;
    for (let i = 0; i < count; i += 1) {
      sum += resized[i];
    }
    const mean = sum / count;
    const zeroMean = new Float32Array(count);
    let normSq = 0;
    for (let i = 0; i < count; i += 1) {
      const diff = resized[i] - mean;
      zeroMean[i] = diff;
      normSq += diff * diff;
    }

    const prepared: PreparedScaledTemplate | null =
      normSq < 1e-3
        ? null
        : {
            scaleFactor: relativeScale,
            width: dstW,
            height: dstH,
            zeroMean,
            invNorm: 1 / Math.sqrt(normSq),
          };
    this.scaledCache.set(cacheKey, prepared);
    return prepared;
  }
}

export const resizeGrayBilinear = (
  src: GbfrGrayImage,
  dstW: number,
  dstH: number
): Uint8Array => {
  const out = new Uint8Array(dstW * dstH);
  const srcW = src.width;
  const srcH = src.height;
  const srcData = src.data;

  if (srcW === dstW && srcH === dstH) {
    out.set(srcData);
    return out;
  }

  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, (y + 0.5) * yRatio - 0.5);
    const sy0 = Math.max(0, Math.floor(sy));
    const sy1 = Math.min(srcH - 1, sy0 + 1);
    const wy = sy - sy0;
    const row0 = sy0 * srcW;
    const row1 = sy1 * srcW;
    const outRow = y * dstW;

    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, (x + 0.5) * xRatio - 0.5);
      const sx0 = Math.max(0, Math.floor(sx));
      const sx1 = Math.min(srcW - 1, sx0 + 1);
      const wx = sx - sx0;

      const top = srcData[row0 + sx0] * (1 - wx) + srcData[row0 + sx1] * wx;
      const bot = srcData[row1 + sx0] * (1 - wx) + srcData[row1 + sx1] * wx;
      out[outRow + x] = Math.round(top * (1 - wy) + bot * wy);
    }
  }

  return out;
};

export const imageDataToLuma = (
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  targetWidth = 640
): GbfrFrameLuma => {
  const totalGray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < totalGray.length; i += 1, p += 4) {
    totalGray[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
  }

  if (targetWidth <= 0 || width <= targetWidth) {
    return { width, height, data: totalGray };
  }

  const dstW = targetWidth;
  const dstH = Math.max(1, Math.round((height * targetWidth) / width));
  return {
    width: dstW,
    height: dstH,
    data: resizeGrayBilinear({ width, height, data: totalGray }, dstW, dstH),
  };
};

export const downsampleYPlaneToLuma = (
  yPlane: Uint8Array,
  srcW: number,
  srcH: number,
  targetW = 640
): GbfrFrameLuma => {
  if (targetW <= 0 || srcW <= targetW) {
    const copy = new Uint8Array(srcW * srcH);
    copy.set(yPlane.subarray(0, srcW * srcH));
    return { width: srcW, height: srcH, data: copy };
  }

  const dstW = targetW;
  const dstH = Math.max(1, Math.round((srcH * targetW) / srcW));
  const out = new Uint8Array(dstW * dstH);
  const blockX = srcW / dstW;
  const blockY = srcH / dstH;

  for (let y = 0; y < dstH; y += 1) {
    const syStart = Math.floor(y * blockY);
    const syEnd = Math.min(srcH, Math.max(syStart + 1, Math.floor((y + 1) * blockY)));
    const rowOut = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const sxStart = Math.floor(x * blockX);
      const sxEnd = Math.min(srcW, Math.max(sxStart + 1, Math.floor((x + 1) * blockX)));
      let sum = 0;
      let count = 0;
      for (let sy = syStart; sy < syEnd; sy += 1) {
        const rowOff = sy * srcW;
        for (let sx = sxStart; sx < sxEnd; sx += 1) {
          sum += yPlane[rowOff + sx];
          count += 1;
        }
      }
      out[rowOut + x] = count > 0 ? Math.round(sum / count) : 0;
    }
  }

  return { width: dstW, height: dstH, data: out };
};

export const downsample10BitYPlaneToLuma = (
  frameBytes: Uint8Array,
  srcW: number,
  srcH: number,
  isP010: boolean,
  targetW = 640
): GbfrFrameLuma => {
  const dstW = targetW > 0 && srcW > targetW ? targetW : srcW;
  const dstH = dstW === srcW ? srcH : Math.max(1, Math.round((srcH * dstW) / srcW));
  const out = new Uint8Array(dstW * dstH);
  const view = new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
  const maxByteOffset = frameBytes.byteLength - 2;
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;

  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * yRatio));
    const rowSrc = sy * srcW;
    const rowOut = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * xRatio));
      const offset = (rowSrc + sx) * 2;
      if (offset > maxByteOffset) {
        out[rowOut + x] = 0;
        continue;
      }
      const raw = view.getUint16(offset, true);
      // P010 stores 10-bit sample in top 10 bits; I010 stores in bottom 10 bits.
      const sample8 = isP010 ? raw >> 8 : (raw >> 2) & 0xff;
      out[rowOut + x] = sample8;
    }
  }

  return { width: dstW, height: dstH, data: out };
};

export const loadTemplateImageToGray = async (srcUrl: string): Promise<GbfrGrayImage> => {
  return new Promise<GbfrGrayImage>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          reject(new Error("2D canvas context unavailable for template decoding."));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const imageData = ctx.getImageData(0, 0, w, h);
        const gray = new Uint8Array(w * h);
        const rgba = imageData.data;
        for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
          gray[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
        }
        resolve({ width: w, height: h, data: gray });
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error(`Failed to load template image: ${srcUrl}`));
    img.src = srcUrl;
  });
};

const computeZnccAt = (
  img: Uint8Array,
  imgW: number,
  tpl: Float32Array,
  tplW: number,
  tplH: number,
  tplInvNorm: number,
  ox: number,
  oy: number,
  pStep: number
): number => {
  let sumI = 0;
  let sumII = 0;
  let sumIT = 0;
  let count = 0;

  for (let ty = 0; ty < tplH; ty += pStep) {
    const iRow = (oy + ty) * imgW + ox;
    const tRow = ty * tplW;
    for (let tx = 0; tx < tplW; tx += pStep) {
      const iv = img[iRow + tx];
      const tv = tpl[tRow + tx];
      sumI += iv;
      sumII += iv * iv;
      sumIT += iv * tv;
      count += 1;
    }
  }

  if (count === 0) {
    return -1;
  }

  const varI = sumII - (sumI * sumI) / count;
  if (varI <= 1e-2) {
    return 0;
  }

  if (pStep === 1) {
    return (sumIT * tplInvNorm) / Math.sqrt(varI);
  }

  // Recompute exact template norm on the subsampled grid to keep scores in [-1, 1]
  let sumTT = 0;
  let sumT = 0;
  for (let ty = 0; ty < tplH; ty += pStep) {
    const tRow = ty * tplW;
    for (let tx = 0; tx < tplW; tx += pStep) {
      const tv = tpl[tRow + tx];
      sumT += tv;
      sumTT += tv * tv;
    }
  }
  const varT = sumTT - (sumT * sumT) / count;
  if (varT <= 1e-3) {
    return 0;
  }
  const meanI = sumI / count;
  const meanT = sumT / count;
  let cov = 0;
  for (let ty = 0; ty < tplH; ty += pStep) {
    const iRow = (oy + ty) * imgW + ox;
    const tRow = ty * tplW;
    for (let tx = 0; tx < tplW; tx += pStep) {
      cov += (img[iRow + tx] - meanI) * (tpl[tRow + tx] - meanT);
    }
  }
  return cov / Math.sqrt(varI * varT);
};

const matchSingleScale = (
  frame: GbfrFrameLuma,
  tpl: PreparedScaledTemplate
): GbfrMatchResult => {
  const maxX = frame.width - tpl.width;
  const maxY = frame.height - tpl.height;
  if (maxX < 0 || maxY < 0) {
    return { score: 0, x: 0, y: 0, w: tpl.width, h: tpl.height, scale: tpl.scaleFactor };
  }

  const strideX = Math.max(3, Math.floor(tpl.width / 12));
  const strideY = Math.max(2, Math.floor(tpl.height / 6));
  const coarsePixelStep = tpl.width * tpl.height > 400 ? 2 : 1;

  // Keep top 3 coarse peaks for refinement
  const top: Array<{ score: number; x: number; y: number }> = [];
  const pushPeak = (score: number, x: number, y: number) => {
    if (top.length < 3) {
      top.push({ score, x, y });
      top.sort((a, b) => b.score - a.score);
      return;
    }
    if (score > top[2].score) {
      top[2] = { score, x, y };
      top.sort((a, b) => b.score - a.score);
    }
  };

  for (let oy = 0; oy <= maxY; oy += strideY) {
    for (let ox = 0; ox <= maxX; ox += strideX) {
      const s = computeZnccAt(
        frame.data,
        frame.width,
        tpl.zeroMean,
        tpl.width,
        tpl.height,
        tpl.invNorm,
        ox,
        oy,
        coarsePixelStep
      );
      pushPeak(s, ox, oy);
    }
  }

  let bestScore = -1;
  let bestX = 0;
  let bestY = 0;

  for (const peak of top) {
    const startX = Math.max(0, peak.x - strideX);
    const endX = Math.min(maxX, peak.x + strideX);
    const startY = Math.max(0, peak.y - strideY);
    const endY = Math.min(maxY, peak.y + strideY);
    for (let oy = startY; oy <= endY; oy += 1) {
      for (let ox = startX; ox <= endX; ox += 1) {
        const s = computeZnccAt(
          frame.data,
          frame.width,
          tpl.zeroMean,
          tpl.width,
          tpl.height,
          tpl.invNorm,
          ox,
          oy,
          1
        );
        if (s > bestScore) {
          bestScore = s;
          bestX = ox;
          bestY = oy;
        }
      }
    }
  }

  return {
    score: Math.max(0, Math.min(1, bestScore)),
    x: bestX,
    y: bestY,
    w: tpl.width,
    h: tpl.height,
    scale: tpl.scaleFactor,
  };
};

const CANDIDATE_RELATIVE_SCALES = [1.0, 0.75, 1.333, 0.5];

export const matchTemplateZncc = (
  frame: GbfrFrameLuma,
  prepared: GbfrPreparedTemplate,
  threshold: number
): GbfrMatchScore => {
  const preferred = prepared.getPreferredScale();
  const scaleOrder =
    preferred !== null
      ? [preferred, ...CANDIDATE_RELATIVE_SCALES.filter((s) => Math.abs(s - preferred) > 0.02)]
      : CANDIDATE_RELATIVE_SCALES;

  let best: GbfrMatchResult = {
    score: 0,
    x: 0,
    y: 0,
    w: prepared.raw.width,
    h: prepared.raw.height,
    scale: 1,
  };

  for (const relScale of scaleOrder) {
    const scaled = prepared.getScaled(frame.width, frame.height, relScale);
    if (!scaled) {
      continue;
    }
    const result = matchSingleScale(frame, scaled);
    if (result.score > best.score) {
      best = result;
    }
    if (result.score >= threshold) {
      prepared.setPreferredScale(relScale);
      return {
        key: prepared.key,
        ...result,
        matched: true,
      };
    }
  }

  return {
    key: prepared.key,
    ...best,
    matched: best.score >= threshold,
  };
};

export interface GbfrClassification {
  page: GbfrPageState;
  scores: Partial<Record<GbfrTemplateKey, GbfrMatchScore>>;
}

export const classifyGbfrPage = (
  frame: GbfrFrameLuma,
  templates: Partial<Record<GbfrTemplateKey, GbfrPreparedTemplate>>,
  threshold: number
): GbfrClassification => {
  const scores: Partial<Record<GbfrTemplateKey, GbfrMatchScore>> = {};

  const check = (key: GbfrTemplateKey): GbfrMatchScore | null => {
    const tpl = templates[key];
    if (!tpl) return null;
    const res = matchTemplateZncc(frame, tpl, threshold);
    scores[key] = res;
    return res;
  };

  // 1. Battle HUD check
  const battle = check("flag_battle");
  if (battle?.matched) {
    return { page: "battle", scores };
  }

  // 2. Battle result banner check -> discriminate reward_again vs reward_exit
  const result = check("flag_battleresult");
  if (result?.matched) {
    const again = check("flag_again");
    const exit = check("flag_exit");
    const againHit = !!again?.matched;
    const exitHit = !!exit?.matched;
    if (againHit && exitHit) {
      return {
        page: (again!.score >= exit!.score ? "reward_again" : "reward_exit"),
        scores,
      };
    }
    if (againHit) return { page: "reward_again", scores };
    if (exitHit) return { page: "reward_exit", scores };
    return { page: "score", scores };
  }

  // 3. Direct fallback for reward screen during banner fade-in/out
  const againFallback = check("flag_again");
  const exitFallback = check("flag_exit");
  const strictThreshold = Math.min(0.95, threshold + 0.04);
  const againStrong = !!againFallback && againFallback.score >= strictThreshold;
  const exitStrong = !!exitFallback && exitFallback.score >= strictThreshold;
  if (againStrong || exitStrong) {
    if (againStrong && exitStrong) {
      return {
        page: againFallback!.score >= exitFallback!.score ? "reward_again" : "reward_exit",
        scores,
      };
    }
    return {
      page: againStrong ? "reward_again" : "reward_exit",
      scores,
    };
  }

  // 4. Pause / continue screen
  const pause = check("flag_continue");
  if (pause?.matched) {
    return { page: "pause", scores };
  }

  return { page: "unknown", scores };
};

export const evaluateAllTemplates = (
  frame: GbfrFrameLuma,
  templates: Partial<Record<GbfrTemplateKey, GbfrPreparedTemplate>>,
  threshold: number
): Record<GbfrTemplateKey, GbfrMatchScore | null> => {
  const result: Record<GbfrTemplateKey, GbfrMatchScore | null> = {
    flag_battle: null,
    flag_battleresult: null,
    flag_again: null,
    flag_exit: null,
    flag_continue: null,
  };
  (Object.keys(result) as GbfrTemplateKey[]).forEach((key) => {
    const tpl = templates[key];
    if (tpl) {
      result[key] = matchTemplateZncc(frame, tpl, threshold);
    }
  });
  return result;
};
