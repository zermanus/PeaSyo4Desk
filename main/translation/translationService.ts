import fs from "node:fs";
import path from "node:path";
import { DictionaryEngine } from "./dictionaryEngine";
import { ocrEngine } from "./ocrEngine";
import {
  clampRoiRect,
  DEFAULT_SUBTITLE_ROI,
  type OcrEngineMode,
  type OcrLine,
  type OcrModelTier,
  type TranslateFrameRequest,
  type TranslateFrameResponse,
  type TranslatedBlock,
  type TranslationMatch,
  type TranslationPackInfo,
  type TranslationPackManifest,
  type TranslationStatus,
} from "./types";

const DEFAULT_FALLBACK_LIB_DIR = "D:\\Github\\TranslationLib";
const MIN_OCR_CONFIDENCE = 0.45;

function isCsvFile(name: string): boolean {
  return name.toLowerCase().endsWith(".csv");
}

function readJsonSafe(filePath: string): TranslationPackManifest | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function buildPackFromDirectory(dirPath: string, fallbackId: string): TranslationPackInfo | null {
  const manifestPath = path.join(dirPath, "manifest.json");
  const manifest = fs.existsSync(manifestPath) ? readJsonSafe(manifestPath) : null;

  let files: string[] = [];
  if (Array.isArray(manifest?.files) && manifest.files.length > 0) {
    files = manifest.files
      .map((f) => path.resolve(dirPath, String(f)))
      .filter((p) => fs.existsSync(p) && isCsvFile(p));
  }
  if (files.length === 0) {
    try {
      files = fs
        .readdirSync(dirPath)
        .filter((f) => isCsvFile(f))
        .sort()
        .map((f) => path.join(dirPath, f));
    } catch {
      return null;
    }
  }
  if (files.length === 0) return null;

  return {
    id: String(manifest?.id || fallbackId),
    name: String(manifest?.name || manifest?.id || fallbackId),
    sourceLang: String(manifest?.sourceLang || "en"),
    targetLang: String(manifest?.targetLang || "zh-CN"),
    files,
    entryCount: Number(manifest?.entryCount || 0),
    defaultRoi: clampRoiRect(manifest?.defaultRoi, DEFAULT_SUBTITLE_ROI),
    matchThreshold:
      Number.isFinite(Number(manifest?.matchThreshold))
        ? Math.max(0.5, Math.min(0.99, Number(manifest?.matchThreshold)))
        : 0.78,
    version: String(manifest?.version || "1.0.0"),
    dirPath,
  };
}

function mergeOcrLines(lines: OcrLine[]): OcrLine[] {
  if (lines.length <= 1) return lines;
  const sorted = [...lines].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const groups: OcrLine[] = [];

  for (const line of sorted) {
    let merged = false;
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      const gBottom = g.box.y + g.box.height;
      const vGap = line.box.y - gBottom;
      const refHeight = Math.max(g.box.height, line.box.height, 0.015);
      const horizOverlap =
        Math.min(g.box.x + g.box.width, line.box.x + line.box.width) -
        Math.max(g.box.x, line.box.x);
      const minWidth = Math.max(Math.min(g.box.width, line.box.width), 0.01);

      if (vGap >= -refHeight * 0.6 && vGap <= refHeight * 0.85 && horizOverlap / minWidth >= 0.3) {
        const minX = Math.min(g.box.x, line.box.x);
        const minY = Math.min(g.box.y, line.box.y);
        const maxX = Math.max(g.box.x + g.box.width, line.box.x + line.box.width);
        const maxY = Math.max(gBottom, line.box.y + line.box.height);
        g.text = `${g.text} ${line.text}`.trim();
        g.confidence = Math.min(g.confidence, line.confidence);
        g.box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        merged = true;
        break;
      }
    }
    if (!merged) {
      groups.push({
        text: line.text,
        confidence: line.confidence,
        box: { ...line.box },
      });
    }
  }
  return groups;
}

class TranslationService {
  private dictionary = new DictionaryEngine();
  private activeLibraryDir = "";
  private activePack: TranslationPackInfo | null = null;

  public resolveLibraryDir(configuredDir?: string): string {
    const trimmed = String(configuredDir || "").trim();
    if (trimmed && fs.existsSync(trimmed)) {
      return trimmed;
    }
    if (fs.existsSync(DEFAULT_FALLBACK_LIB_DIR)) {
      return DEFAULT_FALLBACK_LIB_DIR;
    }
    return trimmed;
  }

  public listPacks(configuredDir?: string): { libraryDir: string; packs: TranslationPackInfo[] } {
    const libraryDir = this.resolveLibraryDir(configuredDir);
    if (!libraryDir || !fs.existsSync(libraryDir)) {
      return { libraryDir, packs: [] };
    }

    const packs: TranslationPackInfo[] = [];
    const seenIds = new Set<string>();

    const addPack = (pack: TranslationPackInfo | null) => {
      if (!pack || seenIds.has(pack.id)) return;
      seenIds.add(pack.id);
      packs.push(pack);
    };

    // 1. Scan <libraryDir>/packs/*
    const packsSubdir = path.join(libraryDir, "packs");
    if (fs.existsSync(packsSubdir) && fs.statSync(packsSubdir).isDirectory()) {
      for (const entry of fs.readdirSync(packsSubdir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          addPack(buildPackFromDirectory(path.join(packsSubdir, entry.name), entry.name));
        } else if (entry.isFile() && isCsvFile(entry.name)) {
          const id = path.basename(entry.name, path.extname(entry.name));
          addPack({
            id,
            name: id,
            sourceLang: "en",
            targetLang: "zh-CN",
            files: [path.join(packsSubdir, entry.name)],
            entryCount: 0,
            defaultRoi: { ...DEFAULT_SUBTITLE_ROI },
            matchThreshold: 0.78,
            version: "1.0.0",
            dirPath: packsSubdir,
          });
        }
      }
    }

    // 2. Scan <libraryDir>/* directly (skip tools/docs folders unless they have csv/manifest)
    for (const entry of fs.readdirSync(libraryDir, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === "packs" || entry.name.toLowerCase() === "tools") continue;
      const fullPath = path.join(libraryDir, entry.name);
      if (entry.isDirectory()) {
        addPack(buildPackFromDirectory(fullPath, entry.name));
      } else if (entry.isFile() && isCsvFile(entry.name)) {
        const id = path.basename(entry.name, path.extname(entry.name));
        addPack({
          id,
          name: id,
          sourceLang: "en",
          targetLang: "zh-CN",
          files: [fullPath],
          entryCount: 0,
          defaultRoi: { ...DEFAULT_SUBTITLE_ROI },
          matchThreshold: 0.78,
          version: "1.0.0",
          dirPath: libraryDir,
        });
      }
    }

    return { libraryDir, packs };
  }

  public loadPack(configuredDir?: string, packId?: string): TranslationStatus {
    const { libraryDir, packs } = this.listPacks(configuredDir);
    this.activeLibraryDir = libraryDir;

    if (packs.length === 0) {
      this.dictionary.clear();
      this.activePack = null;
      return this.getStatus();
    }

    const chosen =
      (packId ? packs.find((p) => p.id === packId) : undefined) || packs[0];

    const result = this.dictionary.loadCsvFiles(chosen.files);
    this.activePack = {
      ...chosen,
      entryCount: result.entryCount,
    };

    return this.getStatus();
  }

  private ensurePackLoaded(configuredDir?: string, packId?: string): void {
    const resolvedDir = this.resolveLibraryDir(configuredDir);
    const needsReload =
      !this.activePack ||
      this.dictionary.size === 0 ||
      (resolvedDir && resolvedDir !== this.activeLibraryDir) ||
      (packId && this.activePack.id !== packId);

    if (needsReload) {
      this.loadPack(resolvedDir, packId);
    }
  }

  public getStatus(): TranslationStatus {
    const ocrState = ocrEngine.getState();
    return {
      libraryDir: this.activeLibraryDir || this.resolveLibraryDir(),
      activePack: this.activePack,
      loadedEntries: this.dictionary.size,
      loadTimeMs: this.dictionary.lastLoadTimeMs,
      ocrBackend: ocrState.backend,
      ocrModelTier: ocrState.modelTier,
      ocrReady: ocrState.ready,
      ocrInitializing: ocrState.initializing,
      ocrError: ocrState.error,
    };
  }

  public async warmupOcr(
    engine: OcrEngineMode = "auto",
    modelTier: OcrModelTier = "v6_tiny"
  ): Promise<TranslationStatus> {
    await ocrEngine.warmup(engine, modelTier);
    return this.getStatus();
  }

  public lookupText(
    text: string,
    options?: {
      threshold?: number;
      libraryDir?: string;
      packId?: string;
      updateContext?: boolean;
    }
  ): TranslationMatch & { activePackId: string } {
    this.ensurePackLoaded(options?.libraryDir, options?.packId);
    const threshold = options?.threshold ?? this.activePack?.matchThreshold ?? 0.78;
    const match = this.dictionary.lookup(text, {
      threshold,
      updateContext: options?.updateContext ?? false,
    });
    return {
      ...match,
      activePackId: this.activePack?.id || "",
    };
  }

  public async translateFrame(request: TranslateFrameRequest): Promise<TranslateFrameResponse> {
    const totalStart = performance.now();
    this.ensurePackLoaded(request.libraryDir, request.packId);

    const threshold = request.threshold ?? this.activePack?.matchThreshold ?? 0.78;
    const sourceLang = request.sourceLang || this.activePack?.sourceLang || "en";
    const engineMode = request.ocrEngine || "auto";
    const modelTier = request.ocrModel || "v6_tiny";

    const rawBase64 = request.imageBase64.replace(/^data:image\/\w+;base64,/, "");
    const pngBuffer = Buffer.from(rawBase64, "base64");

    const ocrResult = await ocrEngine.recognizePng(pngBuffer, sourceLang, engineMode, modelTier);
    const validLines = ocrResult.lines
      .map((l) => ({ ...l, text: l.text.trim() }))
      .filter((l) => l.text.length > 0 && (l.confidence === 0 || l.confidence >= MIN_OCR_CONFIDENCE))
      .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);

    const matchStart = performance.now();
    const blocks: TranslatedBlock[] = [];
    const rawText = validLines.map((l) => l.text).join("\n");

    if (validLines.length > 0 && this.dictionary.size > 0) {
      if (request.mode === "subtitle") {
        const joined = validLines.map((l) => l.text).join(" ");
        const joinedHit = this.dictionary.lookup(joined, { threshold, updateContext: true });

        if (joinedHit.matched) {
          const minX = Math.min(...validLines.map((l) => l.box.x));
          const minY = Math.min(...validLines.map((l) => l.box.y));
          const maxX = Math.max(...validLines.map((l) => l.box.x + l.box.width));
          const maxY = Math.max(...validLines.map((l) => l.box.y + l.box.height));
          blocks.push({
            src: joined,
            zh: joinedHit.zh,
            box: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
            score: joinedHit.score,
            matchType: joinedHit.matchType,
            section: joinedHit.section,
          });
        } else if (validLines.length > 1) {
          for (const line of validLines) {
            const hit = this.dictionary.lookup(line.text, { threshold, updateContext: true });
            if (hit.matched) {
              blocks.push({
                src: line.text,
                zh: hit.zh,
                box: line.box,
                score: hit.score,
                matchType: hit.matchType,
                section: hit.section,
              });
            }
          }
        }
      } else {
        // Fullscreen mode: try individual lines AND merged multi-line UI blocks
        const usedIndices = new Set<number>();
        const mergedLines = mergeOcrLines(validLines);

        for (let i = 0; i < validLines.length; i++) {
          const line = validLines[i];
          const hit = this.dictionary.lookup(line.text, { threshold, updateContext: false });
          if (hit.matched) {
            usedIndices.add(i);
            blocks.push({
              src: line.text,
              zh: hit.zh,
              box: line.box,
              score: hit.score,
              matchType: hit.matchType,
              section: hit.section,
            });
          }
        }

        if (blocks.length < mergedLines.length) {
          for (const ml of mergedLines) {
            const overlapsMatched = blocks.some((b) => {
              const ox = Math.min(b.box.x + b.box.width, ml.box.x + ml.box.width) - Math.max(b.box.x, ml.box.x);
              const oy = Math.min(b.box.y + b.box.height, ml.box.y + ml.box.height) - Math.max(b.box.y, ml.box.y);
              return ox > 0 && oy > 0;
            });
            if (overlapsMatched) continue;
            const hit = this.dictionary.lookup(ml.text, { threshold, updateContext: false });
            if (hit.matched) {
              blocks.push({
                src: ml.text,
                zh: hit.zh,
                box: ml.box,
                score: hit.score,
                matchType: hit.matchType,
                section: hit.section,
              });
            }
          }
        }
      }
    }

    const matchMs = Math.round(performance.now() - matchStart);
    const latencyMs = Math.round(performance.now() - totalStart);

    return {
      blocks,
      rawText,
      ocrLinesCount: validLines.length,
      backend: ocrResult.backend,
      ocrMs: ocrResult.ocrMs,
      matchMs,
      latencyMs,
      activePackId: this.activePack?.id || "",
      error: ocrResult.error,
    };
  }

  public async destroy(): Promise<void> {
    await ocrEngine.destroy();
    this.dictionary.clear();
  }
}

export const translationService = new TranslationService();
