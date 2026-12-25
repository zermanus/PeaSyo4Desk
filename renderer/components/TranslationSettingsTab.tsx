import { useCallback, useEffect, useState } from "react";
import {
  Button,
  Card,
  CardBody,
  Chip,
  Input,
  Radio,
  RadioGroup,
  Slider,
  Switch,
  addToast,
} from "@heroui/react";
import { useTranslation } from "next-i18next";
import { useSettings } from "../context/userContext";
import { defaultSettings } from "../context/userContext.defaults";
import Ipc from "../lib/ipc";

type TranslationPackInfo = {
  id: string;
  name: string;
  sourceLang: string;
  targetLang: string;
  entryCount: number;
  defaultRoi: { x: number; y: number; width: number; height: number };
  matchThreshold: number;
  version: string;
  dirPath: string;
};

type TranslationStatus = {
  libraryDir: string;
  activePack: TranslationPackInfo | null;
  loadedEntries: number;
  loadTimeMs: number;
  ocrBackend: string;
  ocrModelTier: string;
  ocrReady: boolean;
  ocrInitializing: boolean;
  ocrError: string | null;
};

type LookupResult = {
  matched: boolean;
  zh: string;
  src: string;
  score: number;
  matchType: string;
  section: string;
  latencyMs: number;
};

const getSliderNum = (value: number | number[]) =>
  Array.isArray(value) ? Number(value[0] ?? 0) : Number(value ?? 0);

function TranslationSettingsTab() {
  const { t } = useTranslation("settings");
  const { settings, setSettings } = useSettings();

  const [packs, setPacks] = useState<TranslationPackInfo[]>([]);
  const [resolvedLibDir, setResolvedLibDir] = useState("");
  const [status, setStatus] = useState<TranslationStatus | null>(null);
  const [loadingPacks, setLoadingPacks] = useState(false);
  const [loadingPackId, setLoadingPackId] = useState("");
  const [warmingOcr, setWarmingOcr] = useState(false);
  const [testInput, setTestInput] = useState("War has changed.");
  const [testResult, setTestResult] = useState<LookupResult | null>(null);
  const [testingLookup, setTestingLookup] = useState(false);

  const libDir = String(settings?.translation_lib_dir ?? defaultSettings.translation_lib_dir);
  const packId = String(settings?.translation_pack_id ?? defaultSettings.translation_pack_id);
  const ocrEngine = String(settings?.translation_ocr_engine ?? defaultSettings.translation_ocr_engine);
  const ocrModel = String(settings?.translation_ocr_model ?? defaultSettings.translation_ocr_model);
  const enabled = Boolean(settings?.translation_enabled ?? defaultSettings.translation_enabled);
  const showSource = Boolean(settings?.translation_show_source ?? defaultSettings.translation_show_source);
  const fontSize = Number(settings?.translation_font_size ?? defaultSettings.translation_font_size);
  const bgOpacity = Number(settings?.translation_bg_opacity ?? defaultSettings.translation_bg_opacity);
  const intervalMs = Number(settings?.translation_interval_ms ?? defaultSettings.translation_interval_ms);
  const threshold = Number(settings?.translation_threshold ?? defaultSettings.translation_threshold);

  const refreshPacksAndStatus = useCallback(
    async (dirOverride?: string) => {
      setLoadingPacks(true);
      try {
        const listRes: any = await Ipc.send("translation", "listPacks", {
          libraryDir: dirOverride ?? libDir,
        });
        setResolvedLibDir(String(listRes?.libraryDir || dirOverride || libDir));
        setPacks(Array.isArray(listRes?.packs) ? listRes.packs : []);
        const st: any = await Ipc.send("translation", "getStatus");
        setStatus(st || null);
      } catch (error) {
        addToast({
          title: t("Translation"),
          description: String(error || "Failed to list translation packs"),
          color: "danger",
        });
      } finally {
        setLoadingPacks(false);
      }
    },
    [libDir, t]
  );

  useEffect(() => {
    void refreshPacksAndStatus(libDir);
  }, [libDir, refreshPacksAndStatus]);

  const handleSelectDir = async () => {
    try {
      const res: any = await Ipc.send("translation", "selectLibraryDir");
      if (!res?.canceled && res?.path) {
        setSettings({
          ...settings,
          translation_lib_dir: res.path,
        });
        await refreshPacksAndStatus(res.path);
      }
    } catch (error) {
      addToast({
        title: t("Translation library folder"),
        description: String(error || "Failed to select directory"),
        color: "danger",
      });
    }
  };

  const handleLoadPack = async (targetPackId: string) => {
    setLoadingPackId(targetPackId);
    try {
      setSettings({
        ...settings,
        translation_pack_id: targetPackId,
      });
      const st: any = await Ipc.send("translation", "loadPack", {
        libraryDir: libDir,
        packId: targetPackId,
      });
      setStatus(st || null);
      if (st?.activePack?.entryCount) {
        addToast({
          title: t("Saved"),
          description: t("Loaded entries", {
            count: st.loadedEntries,
            ms: st.loadTimeMs,
          }),
          color: "success",
        });
      }
    } catch (error) {
      addToast({
        title: t("Dictionary pack"),
        description: String(error || "Failed to load pack"),
        color: "danger",
      });
    } finally {
      setLoadingPackId("");
    }
  };

  const handleWarmupOcr = async () => {
    setWarmingOcr(true);
    try {
      const st: any = await Ipc.send("translation", "warmupOcr", {
        engine: ocrEngine,
        modelTier: ocrModel,
      });
      setStatus(st || null);
      if (st?.ocrReady) {
        addToast({
          title: t("OCR engine"),
          description: t("OCR ready", { backend: st.ocrBackend }),
          color: "success",
        });
      } else if (st?.ocrError) {
        addToast({
          title: t("OCR engine"),
          description: st.ocrError,
          color: "warning",
        });
      }
    } catch (error) {
      addToast({
        title: t("OCR engine"),
        description: String(error || "OCR warmup failed"),
        color: "danger",
      });
    } finally {
      setWarmingOcr(false);
    }
  };

  const handleTestLookup = async () => {
    if (!testInput.trim()) return;
    setTestingLookup(true);
    try {
      const res: any = await Ipc.send("translation", "lookupText", {
        text: testInput,
        threshold,
        libraryDir: libDir,
        packId,
      });
      setTestResult(res || null);
      const st: any = await Ipc.send("translation", "getStatus");
      setStatus(st || null);
    } catch (error) {
      addToast({
        title: t("Quick dictionary test"),
        description: String(error || "Lookup failed"),
        color: "danger",
      });
    } finally {
      setTestingLookup(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 pb-6">
      <Card className="setting-item">
        <CardBody className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0 flex-1">
            <div className="setting-title">{t("Translation library folder")}</div>
            <div className="setting-description">{t("Translation library folder desc")}</div>
            <div className="mt-2 break-all text-xs text-default-500">
              {resolvedLibDir || libDir || "-"}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="sm" variant="flat" isLoading={loadingPacks} onPress={() => void refreshPacksAndStatus()}>
              {t("Refresh")}
            </Button>
            <Button size="sm" color="primary" onPress={() => void handleSelectDir()}>
              {t("Choose folder")}
            </Button>
          </div>
        </CardBody>
      </Card>

      <Card className="setting-item">
        <CardBody className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="setting-title">{t("Dictionary pack")}</div>
              <div className="setting-description">{t("Dictionary pack desc")}</div>
            </div>
            {status?.activePack && status.loadedEntries > 0 ? (
              <Chip size="sm" color="success" variant="flat">
                {t("Loaded entries", { count: status.loadedEntries, ms: status.loadTimeMs })}
              </Chip>
            ) : null}
          </div>

          {packs.length === 0 ? (
            <div className="text-sm text-default-500">{t("No translation packs found")}</div>
          ) : (
            <div className="flex flex-col gap-2">
              {packs.map((p) => {
                const isSelected = p.id === packId;
                const isLoaded = status?.activePack?.id === p.id && status.loadedEntries > 0;
                return (
                  <div
                    key={p.id}
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 ${
                      isSelected ? "border-primary bg-primary/5" : "border-default-200"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 font-medium">
                        <span>{p.name}</span>
                        <Chip size="sm" variant="flat">
                          {p.sourceLang} → {p.targetLang}
                        </Chip>
                        {isLoaded ? (
                          <Chip size="sm" color="success" variant="dot">
                            {status?.loadedEntries}
                          </Chip>
                        ) : p.entryCount > 0 ? (
                          <Chip size="sm" variant="bordered">
                            {p.entryCount}
                          </Chip>
                        ) : null}
                      </div>
                      <div className="mt-1 truncate text-xs text-default-400">{p.dirPath}</div>
                    </div>
                    <Button
                      size="sm"
                      color={isSelected ? "primary" : "default"}
                      variant={isSelected ? "solid" : "flat"}
                      isLoading={loadingPackId === p.id}
                      onPress={() => void handleLoadPack(p.id)}
                    >
                      {t("Load pack")}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </CardBody>
      </Card>

      <Card className="setting-item">
        <CardBody className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="setting-title">{t("OCR engine")}</div>
              <div className="setting-description">{t("OCR engine desc")}</div>
            </div>
            <div className="flex items-center gap-2">
              <Chip
                size="sm"
                color={status?.ocrReady ? "success" : status?.ocrError ? "warning" : "default"}
                variant="flat"
              >
                {status?.ocrReady
                  ? t("OCR ready", { backend: status.ocrBackend })
                  : t("OCR not initialized")}
              </Chip>
              <Button size="sm" color="primary" isLoading={warmingOcr} onPress={() => void handleWarmupOcr()}>
                {t("Warmup OCR")}
              </Button>
            </div>
          </div>

          <RadioGroup
            orientation="horizontal"
            value={ocrEngine}
            onValueChange={(value) =>
              setSettings({
                ...settings,
                translation_ocr_engine: value,
              })
            }
          >
            <Radio value="auto">{t("OCR auto")}</Radio>
            <Radio value="paddle">{t("OCR paddle")}</Radio>
            <Radio value="winrt">{t("OCR winrt")}</Radio>
          </RadioGroup>

          {ocrEngine !== "winrt" ? (
            <div>
              <div className="mb-1 text-sm font-medium">{t("OCR model")}</div>
              <div className="mb-2 text-xs text-default-500">{t("OCR model desc")}</div>
              <RadioGroup
                orientation="horizontal"
                value={ocrModel}
                onValueChange={(value) =>
                  setSettings({
                    ...settings,
                    translation_ocr_model: value,
                  })
                }
              >
                <Radio value="v6_tiny">{t("OCR v6_tiny")}</Radio>
                <Radio value="v6_small">{t("OCR v6_small")}</Radio>
                <Radio value="v5_en">{t("OCR v5_en")}</Radio>
                <Radio value="v3_ja">{t("OCR v3_ja")}</Radio>
              </RadioGroup>
            </div>
          ) : null}

          {status?.ocrError ? (
            <div className="rounded-md bg-warning/10 p-2 text-xs text-warning-600 break-all">
              {status.ocrError}
            </div>
          ) : null}
        </CardBody>
      </Card>

      <Card className="setting-item">
        <CardBody className="flex flex-col gap-4">
          <div className="setting-title">{t("Display & performance")}</div>

          <div className="flex flex-wrap gap-6">
            <Switch
              size="sm"
              isSelected={enabled}
              onValueChange={(val) =>
                setSettings({
                  ...settings,
                  translation_enabled: val,
                })
              }
            >
              {t("Enable translation by default")}
            </Switch>
            <Switch
              size="sm"
              isSelected={showSource}
              onValueChange={(val) =>
                setSettings({
                  ...settings,
                  translation_show_source: val,
                })
              }
            >
              {t("Show recognized source text")}
            </Switch>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <div className="mb-1 flex justify-between text-sm">
                <span>{t("Subtitle font size")}</span>
                <span className="text-default-500">{fontSize}px</span>
              </div>
              <Slider
                size="sm"
                minValue={14}
                maxValue={40}
                step={1}
                value={fontSize}
                onChange={(v) =>
                  setSettings({
                    ...settings,
                    translation_font_size: getSliderNum(v),
                  })
                }
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-sm">
                <span>{t("Subtitle bg opacity")}</span>
                <span className="text-default-500">{bgOpacity.toFixed(2)}</span>
              </div>
              <Slider
                size="sm"
                minValue={0}
                maxValue={1}
                step={0.05}
                value={bgOpacity}
                onChange={(v) =>
                  setSettings({
                    ...settings,
                    translation_bg_opacity: Number(getSliderNum(v).toFixed(2)),
                  })
                }
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-sm">
                <span>{t("OCR interval (ms)")}</span>
                <span className="text-default-500">{intervalMs}ms</span>
              </div>
              <Slider
                size="sm"
                minValue={200}
                maxValue={1000}
                step={50}
                value={intervalMs}
                onChange={(v) =>
                  setSettings({
                    ...settings,
                    translation_interval_ms: getSliderNum(v),
                  })
                }
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-sm">
                <span>{t("Match threshold")}</span>
                <span className="text-default-500">{threshold.toFixed(2)}</span>
              </div>
              <Slider
                size="sm"
                minValue={0.65}
                maxValue={0.95}
                step={0.01}
                value={threshold}
                onChange={(v) =>
                  setSettings({
                    ...settings,
                    translation_threshold: Number(getSliderNum(v).toFixed(2)),
                  })
                }
              />
            </div>
          </div>

          <div className="flex justify-end">
            <Button
              size="sm"
              variant="flat"
              onPress={() =>
                setSettings({
                  ...settings,
                  translation_roi: { ...defaultSettings.translation_roi },
                })
              }
            >
              {t("Reset subtitle area")}
            </Button>
          </div>
        </CardBody>
      </Card>

      <Card className="setting-item">
        <CardBody className="flex flex-col gap-3">
          <div>
            <div className="setting-title">{t("Quick dictionary test")}</div>
            <div className="setting-description">{t("Quick dictionary test desc")}</div>
          </div>
          <div className="flex flex-col gap-2 md:flex-row">
            <Input
              size="sm"
              value={testInput}
              placeholder="War has changed."
              onValueChange={setTestInput}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void handleTestLookup();
                }
              }}
            />
            <Button
              size="sm"
              color="primary"
              className="shrink-0"
              isLoading={testingLookup}
              onPress={() => void handleTestLookup()}
            >
              {t("Test lookup")}
            </Button>
          </div>
          {testResult ? (
            <div className="rounded-lg border border-default-200 p-3 text-sm">
              {testResult.matched ? (
                <div className="flex flex-col gap-1">
                  <div className="text-base font-medium text-foreground">{testResult.zh}</div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-default-500">
                    <Chip size="sm" color="success" variant="flat">
                      {testResult.matchType} ({(testResult.score * 100).toFixed(1)}%)
                    </Chip>
                    {testResult.section ? <Chip size="sm" variant="flat">{testResult.section}</Chip> : null}
                    <span>{testResult.latencyMs.toFixed(2)} ms</span>
                  </div>
                </div>
              ) : (
                <div className="text-default-500">{t("Match miss")}</div>
              )}
            </div>
          ) : null}
        </CardBody>
      </Card>
    </div>
  );
}

export default TranslationSettingsTab;
