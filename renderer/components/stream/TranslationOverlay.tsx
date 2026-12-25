import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button } from "@heroui/react";
import { useTranslation } from "next-i18next";
import { defaultSettings } from "../../context/userContext.defaults";
import Ipc from "../../lib/ipc";

export type TranslationRoi = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type TranslatedBlock = {
  src: string;
  zh: string;
  box: { x: number; y: number; width: number; height: number };
  score: number;
  matchType: string;
  section: string;
};

type CapturedFrame = {
  base64: string;
  fingerprint: Uint8Array;
};

type TranslationOverlayProps = {
  enabled: boolean;
  connectState: string;
  settings: any;
  captureFrame: (roi: TranslationRoi, maxWidth: number) => Promise<CapturedFrame | null>;
  fullscreenScanTrigger: number;
  editingRoi: boolean;
  onFinishEditRoi: () => void;
  onSaveRoi: (roi: TranslationRoi) => void;
};

const FULL_ROI: TranslationRoi = { x: 0, y: 0, width: 1, height: 1 };
const DEFAULT_ROI: TranslationRoi = { ...defaultSettings.translation_roi };
const DIFF_THRESHOLD = 3.5;
const STABLE_DIFF_THRESHOLD = 2.0;

function computeMad(a: Uint8Array | null, b: Uint8Array | null): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / a.length;
}

function clampRoi(roi: TranslationRoi): TranslationRoi {
  const width = Math.max(0.12, Math.min(1, roi.width));
  const height = Math.max(0.06, Math.min(0.6, roi.height));
  const x = Math.max(0, Math.min(1 - width, roi.x));
  const y = Math.max(0, Math.min(1 - height, roi.y));
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

export function createCanvasFrameCapturer(
  getActiveCanvas: () => HTMLCanvasElement | null,
  roi: TranslationRoi,
  maxWidth: number
): CapturedFrame | null {
  const canvas = getActiveCanvas();
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    return null;
  }

  const sx = Math.max(0, Math.floor(roi.x * canvas.width));
  const sy = Math.max(0, Math.floor(roi.y * canvas.height));
  const sw = Math.max(1, Math.min(canvas.width - sx, Math.floor(roi.width * canvas.width)));
  const sh = Math.max(1, Math.min(canvas.height - sy, Math.floor(roi.height * canvas.height)));

  const scale = sw > maxWidth ? maxWidth / sw : 1;
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  const cropCanvas = document.createElement("canvas");
  cropCanvas.width = dw;
  cropCanvas.height = dh;
  const ctx = cropCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, dw, dh);

  // Downsample to 64x16 grayscale fingerprint for cheap diff gating
  const fpCanvas = document.createElement("canvas");
  fpCanvas.width = 64;
  fpCanvas.height = 16;
  const fpCtx = fpCanvas.getContext("2d", { willReadFrequently: true });
  if (!fpCtx) return null;
  fpCtx.drawImage(cropCanvas, 0, 0, 64, 16);
  const imgData = fpCtx.getImageData(0, 0, 64, 16).data;
  const fingerprint = new Uint8Array(64 * 16);
  for (let i = 0; i < fingerprint.length; i++) {
    const o = i * 4;
    fingerprint[i] = (imgData[o] * 77 + imgData[o + 1] * 150 + imgData[o + 2] * 29) >> 8;
  }

  const base64 = cropCanvas.toDataURL("image/png");
  return { base64, fingerprint };
}

function TranslationOverlay({
  enabled,
  connectState,
  settings,
  captureFrame,
  fullscreenScanTrigger,
  editingRoi,
  onFinishEditRoi,
  onSaveRoi,
}: TranslationOverlayProps) {
  const { t } = useTranslation("stream");
  const [subtitleText, setSubtitleText] = useState("");
  const [subtitleSource, setSubtitleSource] = useState("");
  const [scanBlocks, setScanBlocks] = useState<TranslatedBlock[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanMessage, setScanMessage] = useState("");

  const savedRoi: TranslationRoi = settings?.translation_roi || DEFAULT_ROI;
  const [draftRoi, setDraftRoi] = useState<TranslationRoi>(savedRoi);

  const inFlightRef = useRef(false);
  const prevFpRef = useRef<Uint8Array | null>(null);
  const lastOcrFpRef = useRef<Uint8Array | null>(null);
  const missStreakRef = useRef(0);
  const lastTriggerRef = useRef(fullscreenScanTrigger);
  const dragRef = useRef<{
    mode: "move" | "resize";
    startX: number;
    startY: number;
    origin: TranslationRoi;
  } | null>(null);

  const fontSize = Number(settings?.translation_font_size ?? defaultSettings.translation_font_size);
  const bgOpacity = Number(settings?.translation_bg_opacity ?? defaultSettings.translation_bg_opacity);
  const intervalMs = Math.max(
    200,
    Number(settings?.translation_interval_ms ?? defaultSettings.translation_interval_ms)
  );
  const threshold = Number(settings?.translation_threshold ?? defaultSettings.translation_threshold);
  const showSource = Boolean(settings?.translation_show_source ?? defaultSettings.translation_show_source);
  const libraryDir = String(settings?.translation_lib_dir ?? defaultSettings.translation_lib_dir);
  const packId = String(settings?.translation_pack_id ?? defaultSettings.translation_pack_id);
  const ocrEngine = String(settings?.translation_ocr_engine ?? defaultSettings.translation_ocr_engine);
  const ocrModel = String(settings?.translation_ocr_model ?? defaultSettings.translation_ocr_model);

  useEffect(() => {
    setDraftRoi(settings?.translation_roi || DEFAULT_ROI);
  }, [settings?.translation_roi]);

  // Clear subtitle when disabled or disconnected
  useEffect(() => {
    if (!enabled || connectState !== "connected") {
      setSubtitleText("");
      setSubtitleSource("");
      prevFpRef.current = null;
      lastOcrFpRef.current = null;
      missStreakRef.current = 0;
    }
  }, [enabled, connectState]);

  // Real-time subtitle polling loop with pixel-diff gating
  useEffect(() => {
    if (!enabled || connectState !== "connected" || editingRoi) {
      return undefined;
    }

    let alive = true;
    const timer = window.setInterval(async () => {
      if (!alive || inFlightRef.current) return;

      const captured = await captureFrame(savedRoi, 1280);
      if (!alive || !captured) return;

      const prevFp = prevFpRef.current;
      prevFpRef.current = captured.fingerprint;

      // Require stability across two consecutive ticks so fade-in transitions don't trigger bad OCR
      if (prevFp && computeMad(prevFp, captured.fingerprint) > STABLE_DIFF_THRESHOLD) {
        return;
      }

      if (lastOcrFpRef.current && computeMad(lastOcrFpRef.current, captured.fingerprint) < DIFF_THRESHOLD) {
        return;
      }

      inFlightRef.current = true;
      lastOcrFpRef.current = captured.fingerprint;

      try {
        const res: any = await Ipc.send("translation", "translateImage", {
          imageBase64: captured.base64,
          mode: "subtitle",
          threshold,
          libraryDir,
          packId,
          ocrEngine,
          ocrModel,
        });
        if (!alive) return;

        const blocks: TranslatedBlock[] = Array.isArray(res?.blocks) ? res.blocks : [];
        if (blocks.length > 0) {
          missStreakRef.current = 0;
          setSubtitleText(blocks.map((b) => b.zh).join("\n"));
          setSubtitleSource(String(res?.rawText || blocks.map((b) => b.src).join(" ")));
        } else {
          missStreakRef.current += 1;
          if (missStreakRef.current >= 2) {
            setSubtitleText("");
            setSubtitleSource("");
          }
        }
      } catch {
        // Silent failure in subtitle loop to avoid spamming UI
      } finally {
        inFlightRef.current = false;
      }
    }, intervalMs);

    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [
    enabled,
    connectState,
    editingRoi,
    savedRoi,
    intervalMs,
    threshold,
    libraryDir,
    packId,
    ocrEngine,
    ocrModel,
    captureFrame,
  ]);

  // One-shot fullscreen scan trigger (F10 or ActionBar button)
  const runFullscreenScan = useCallback(async () => {
    if (scanBlocks !== null) {
      setScanBlocks(null);
      setScanMessage("");
      return;
    }
    if (connectState !== "connected" || scanning) return;

    setScanning(true);
    setScanMessage(t("Scanning screen..."));
    try {
      const captured = await captureFrame(FULL_ROI, 1440);
      if (!captured) {
        setScanBlocks([]);
        setScanMessage(t("No matched text found"));
        return;
      }
      const res: any = await Ipc.send("translation", "translateImage", {
        imageBase64: captured.base64,
        mode: "fullscreen",
        threshold,
        libraryDir,
        packId,
        ocrEngine,
        ocrModel,
      });
      const blocks: TranslatedBlock[] = Array.isArray(res?.blocks) ? res.blocks : [];
      setScanBlocks(blocks);
      setScanMessage(blocks.length === 0 ? t("No matched text found") : "");
    } catch {
      setScanBlocks([]);
      setScanMessage(t("No matched text found"));
    } finally {
      setScanning(false);
    }
  }, [scanBlocks, connectState, scanning, captureFrame, threshold, libraryDir, packId, ocrEngine, ocrModel, t]);

  useEffect(() => {
    if (fullscreenScanTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = fullscreenScanTrigger;
      void runFullscreenScan();
    }
  }, [fullscreenScanTrigger, runFullscreenScan]);

  // ROI drag/resize handlers (touch + mouse friendly for ROG Ally)
  const startDrag = (mode: "move" | "resize", e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origin: { ...draftRoi },
    };
  };

  const handleDragMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    e.stopPropagation();
    const dx = (e.clientX - drag.startX) / Math.max(window.innerWidth, 1);
    const dy = (e.clientY - drag.startY) / Math.max(window.innerHeight, 1);
    if (drag.mode === "move") {
      setDraftRoi(
        clampRoi({
          ...drag.origin,
          x: drag.origin.x + dx,
          y: drag.origin.y + dy,
        })
      );
    } else {
      setDraftRoi(
        clampRoi({
          ...drag.origin,
          width: drag.origin.width + dx,
          height: drag.origin.height + dy,
        })
      );
    }
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    e.stopPropagation();
    dragRef.current = null;
  };

  const handleSaveRoi = () => {
    onSaveRoi(draftRoi);
    lastOcrFpRef.current = null;
    prevFpRef.current = null;
    onFinishEditRoi();
  };

  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
      {/* Live auto subtitle overlay */}
      {enabled && subtitleText && !editingRoi && scanBlocks === null ? (
        <div
          className="absolute flex flex-col items-center justify-end text-center"
          style={{
            left: `${savedRoi.x * 100}%`,
            top: `${savedRoi.y * 100}%`,
            width: `${savedRoi.width * 100}%`,
            height: `${savedRoi.height * 100}%`,
            paddingBottom: "0.25rem",
          }}
        >
          <div
            className="max-w-full rounded-lg px-4 py-1.5 text-white shadow-lg"
            style={{
              backgroundColor: `rgba(0, 0, 0, ${bgOpacity})`,
              textShadow: "0 1px 3px rgba(0,0,0,0.9)",
            }}
          >
            <div
              className="whitespace-pre-line font-semibold leading-snug"
              style={{ fontSize: `${fontSize}px` }}
            >
              {subtitleText}
            </div>
            {showSource && subtitleSource ? (
              <div className="mt-0.5 text-xs text-white/75 leading-tight">{subtitleSource}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* One-shot fullscreen menu scan overlay */}
      {scanBlocks !== null || scanning ? (
        <div className="pointer-events-auto absolute inset-0">
          {scanBlocks?.map((block, idx) => (
            <div
              key={`${idx}-${block.box.x}-${block.box.y}`}
              className="absolute flex items-center justify-center rounded px-2 py-0.5 text-center text-white shadow"
              style={{
                left: `${block.box.x * 100}%`,
                top: `${block.box.y * 100}%`,
                minWidth: `${Math.max(block.box.width * 100, 4)}%`,
                maxWidth: "45%",
                backgroundColor: `rgba(0, 0, 0, ${Math.max(0.75, bgOpacity)})`,
                fontSize: `${Math.max(13, Math.round(fontSize * 0.72))}px`,
              }}
            >
              {block.zh}
            </div>
          ))}

          <div className="absolute right-4 top-14 flex items-center gap-2 rounded-full bg-black/80 px-3 py-1.5 text-xs text-white shadow-lg">
            {scanMessage ? <span>{scanMessage}</span> : null}
            <Button
              size="sm"
              color="primary"
              variant="flat"
              className="h-6 min-w-0 px-2 text-xs"
              onPress={() => {
                setScanBlocks(null);
                setScanMessage("");
              }}
            >
              {t("Close scan overlay")}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Interactive ROI editor (touch & mouse friendly) */}
      {editingRoi ? (
        <div className="pointer-events-auto absolute inset-0 bg-black/25">
          <div
            className="absolute cursor-move rounded-md border-2 border-primary bg-primary/15"
            style={{
              left: `${draftRoi.x * 100}%`,
              top: `${draftRoi.y * 100}%`,
              width: `${draftRoi.width * 100}%`,
              height: `${draftRoi.height * 100}%`,
              touchAction: "none",
            }}
            onPointerDown={(e) => startDrag("move", e)}
            onPointerMove={handleDragMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <div className="absolute left-2 top-1 text-xs font-medium text-white drop-shadow">
              {t("Subtitle translation")}
            </div>
            <div
              className="absolute bottom-0 right-0 h-6 w-6 cursor-nwse-resize rounded-tl bg-primary"
              style={{ touchAction: "none" }}
              onPointerDown={(e) => startDrag("resize", e)}
              onPointerMove={handleDragMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            />
          </div>
          <div className="absolute bottom-4 right-4 flex items-center gap-2">
            <Button
              size="sm"
              variant="flat"
              onPress={() => setDraftRoi({ ...DEFAULT_ROI })}
            >
              {t("Reset subtitle area")}
            </Button>
            <Button size="sm" color="primary" onPress={handleSaveRoi}>
              {t("Done editing area")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default TranslationOverlay;
