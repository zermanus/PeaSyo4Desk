import { useEffect, useRef, useState } from "react";
import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from "@heroui/react";
import { useTranslation } from "next-i18next";
import {
  GBFR_TEMPLATE_META,
  type GbfrColorSnapshot,
  type GbfrTemplateKey,
} from "../../lib/gbfr/types";

type CropRect = { x: number; y: number; w: number; h: number };

type GbfrTemplateCaptureModalProps = {
  isOpen: boolean;
  templateKey: GbfrTemplateKey | null;
  snapshot: GbfrColorSnapshot | null;
  onClose: () => void;
  onSave: (key: GbfrTemplateKey, dataUrl: string) => Promise<void>;
};

export default function GbfrTemplateCaptureModal({
  isOpen,
  templateKey,
  snapshot,
  onClose,
  onSave,
}: GbfrTemplateCaptureModalProps) {
  const { t } = useTranslation("stream");
  const imgRef = useRef<HTMLImageElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);

  const [cropRect, setCropRect] = useState<CropRect | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setCropRect(null);
      dragStartRef.current = null;
      setSaving(false);
    }
  }, [isOpen]);

  const toNormalizedPoint = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const pt = toNormalizedPoint(event.clientX, event.clientY);
    if (!pt) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = pt;
    setCropRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    const pt = toNormalizedPoint(event.clientX, event.clientY);
    if (!pt) return;
    setCropRect({
      x: Math.min(start.x, pt.x),
      y: Math.min(start.y, pt.y),
      w: Math.abs(pt.x - start.x),
      h: Math.abs(pt.y - start.y),
    });
  };

  const handlePointerUp = () => {
    dragStartRef.current = null;
  };

  useEffect(() => {
    const canvas = previewCanvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !snapshot || !cropRect || cropRect.w < 0.005 || cropRect.h < 0.005) {
      return;
    }
    const sx = Math.round(cropRect.x * snapshot.width);
    const sy = Math.round(cropRect.y * snapshot.height);
    const sw = Math.max(8, Math.round(cropRect.w * snapshot.width));
    const sh = Math.max(8, Math.round(cropRect.h * snapshot.height));
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  }, [cropRect, snapshot]);

  const pixelW = snapshot && cropRect ? Math.round(cropRect.w * snapshot.width) : 0;
  const pixelH = snapshot && cropRect ? Math.round(cropRect.h * snapshot.height) : 0;
  const canSave = Boolean(templateKey && snapshot && pixelW >= 12 && pixelH >= 8);

  const handleSave = async () => {
    if (!canSave || !templateKey || !snapshot || !cropRect || !imgRef.current) return;
    setSaving(true);
    try {
      const sx = Math.round(cropRect.x * snapshot.width);
      const sy = Math.round(cropRect.y * snapshot.height);
      const sw = Math.max(12, Math.round(cropRect.w * snapshot.width));
      const sh = Math.max(8, Math.round(cropRect.h * snapshot.height));
      const out = document.createElement("canvas");
      out.width = sw;
      out.height = sh;
      const ctx = out.getContext("2d");
      if (!ctx) throw new Error("Canvas context unavailable");
      ctx.drawImage(imgRef.current, sx, sy, sw, sh, 0, 0, sw, sh);
      const dataUrl = out.toDataURL("image/png");
      await onSave(templateKey, dataUrl);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const meta = templateKey ? GBFR_TEMPLATE_META[templateKey] : null;

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="4xl"
      placement="center"
      classNames={{ base: "max-h-[92vh]" }}
    >
      <ModalContent>
        <>
          <ModalHeader className="flex flex-col gap-0.5 pb-2">
            <span>
              {t("gbfrCaptureTitle", { defaultValue: "从串流画面截取模板" })}
              {meta ? ` · ${t(meta.labelKey, { defaultValue: meta.defaultLabel })}` : ""}
            </span>
            <span className="text-xs font-normal text-default-400">
              {t("gbfrCaptureHint", {
                defaultValue: "在画面上拖动框选纯文字/图标区域（避开可能变化的按键提示）",
              })}
            </span>
          </ModalHeader>
          <ModalBody className="gap-3">
            {snapshot ? (
              <div className="flex flex-col items-center gap-3">
                <div
                  className="relative inline-block max-h-[55vh] select-none overflow-hidden rounded-lg border border-default-300 bg-black"
                  style={{ touchAction: "none" }}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                >
                  <img
                    ref={imgRef}
                    src={snapshot.dataUrl}
                    alt="PS5 stream snapshot"
                    draggable={false}
                    className="block max-h-[55vh] w-auto max-w-full object-contain"
                  />
                  {cropRect && cropRect.w > 0 && cropRect.h > 0 && (
                    <div
                      className="pointer-events-none absolute border-2 border-emerald-400 bg-emerald-400/15 shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]"
                      style={{
                        left: `${cropRect.x * 100}%`,
                        top: `${cropRect.y * 100}%`,
                        width: `${cropRect.w * 100}%`,
                        height: `${cropRect.h * 100}%`,
                      }}
                    />
                  )}
                </div>

                <div className="flex w-full items-center justify-between gap-3 rounded-lg border border-default-200 px-3 py-2 text-xs">
                  <div className="flex items-center gap-3">
                    <canvas
                      ref={previewCanvasRef}
                      className="max-h-12 max-w-[180px] rounded border border-default-300 bg-black object-contain"
                    />
                    <span className="text-default-500">
                      {canSave
                        ? `${pixelW} × ${pixelH} px`
                        : t("gbfrCaptureDragTip", { defaultValue: "请拖动框选区域 (至少 12×8 px)" })}
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="py-10 text-center text-sm text-default-400">
                {t("gbfrCaptureEmpty", { defaultValue: "无法获取当前串流画面，请稍后重试。" })}
              </div>
            )}
          </ModalBody>
          <ModalFooter>
            <Button variant="flat" onPress={onClose}>
              {t("Cancel", { defaultValue: "取消" })}
            </Button>
            <Button
              color="primary"
              isDisabled={!canSave}
              isLoading={saving}
              onPress={handleSave}
            >
              {t("gbfrSaveTemplate", { defaultValue: "保存模板" })}
            </Button>
          </ModalFooter>
        </>
      </ModalContent>
    </Modal>
  );
}
