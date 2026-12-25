export interface RoiRect {
  /** Normalized 0..1 coordinates relative to the active video frame */
  x: number;
  y: number;
  width: number;
  height: number;
}

export type OcrEngineMode = "auto" | "paddle" | "winrt";
export type OcrModelTier = "v6_tiny" | "v6_small" | "v5_en" | "v3_ja";
export type TranslationMode = "subtitle" | "fullscreen";

export interface TranslationPackManifest {
  id?: string;
  name?: string;
  sourceLang?: string;
  targetLang?: string;
  files?: string[];
  entryCount?: number;
  defaultRoi?: RoiRect;
  matchThreshold?: number;
  version?: string;
}

export interface TranslationPackInfo {
  id: string;
  name: string;
  sourceLang: string;
  targetLang: string;
  files: string[];
  entryCount: number;
  defaultRoi: RoiRect;
  matchThreshold: number;
  version: string;
  dirPath: string;
}

export interface DictionaryEntry {
  id: string;
  section: string;
  group: string;
  record: number;
  src: string;
  zh: string;
  norm: string;
  loose: string;
  bigrams: Set<string>;
}

export type MatchType = "exact" | "exact_loose" | "fuzzy" | "none";

export interface TranslationMatch {
  matched: boolean;
  zh: string;
  src: string;
  entryId: string;
  section: string;
  group: string;
  record: number;
  score: number;
  matchType: MatchType;
  latencyMs: number;
}

export interface OcrBox {
  /** Normalized 0..1 coordinates relative to the cropped image */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrLine {
  text: string;
  confidence: number;
  box: OcrBox;
}

export interface OcrResult {
  lines: OcrLine[];
  backend: "paddle" | "winrt" | "none";
  ocrMs: number;
  error?: string;
}

export interface TranslatedBlock {
  src: string;
  zh: string;
  box: OcrBox;
  score: number;
  matchType: MatchType;
  section: string;
}

export interface TranslateFrameRequest {
  imageBase64: string;
  mode: TranslationMode;
  threshold?: number;
  sourceLang?: string;
  libraryDir?: string;
  packId?: string;
  ocrEngine?: OcrEngineMode;
  ocrModel?: OcrModelTier;
}

export interface TranslateFrameResponse {
  blocks: TranslatedBlock[];
  rawText: string;
  ocrLinesCount: number;
  backend: "paddle" | "winrt" | "none";
  ocrMs: number;
  matchMs: number;
  latencyMs: number;
  activePackId: string;
  error?: string;
}

export interface TranslationStatus {
  libraryDir: string;
  activePack: TranslationPackInfo | null;
  loadedEntries: number;
  loadTimeMs: number;
  ocrBackend: "paddle" | "winrt" | "none";
  ocrModelTier: OcrModelTier;
  ocrReady: boolean;
  ocrInitializing: boolean;
  ocrError: string | null;
}

export const DEFAULT_SUBTITLE_ROI: RoiRect = {
  x: 0.06,
  y: 0.74,
  width: 0.88,
  height: 0.22,
};

export function clampRoiRect(input: any, fallback: RoiRect = DEFAULT_SUBTITLE_ROI): RoiRect {
  const rawX = Number(input?.x);
  const rawY = Number(input?.y);
  const rawW = Number(input?.width);
  const rawH = Number(input?.height);
  if (
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY) ||
    !Number.isFinite(rawW) ||
    !Number.isFinite(rawH)
  ) {
    return { ...fallback };
  }
  const width = Math.max(0.08, Math.min(1, rawW));
  const height = Math.max(0.05, Math.min(1, rawH));
  const x = Math.max(0, Math.min(1 - width, rawX));
  const y = Math.max(0, Math.min(1 - height, rawY));
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}
