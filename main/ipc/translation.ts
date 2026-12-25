import { dialog } from "electron";
import IpcBase from "./base";
import { translationService } from "../translation/translationService";
import type { OcrEngineMode, OcrModelTier, TranslateFrameRequest } from "../translation/types";

export default class IpcTranslation extends IpcBase {
  async selectLibraryDir() {
    const result = await dialog.showOpenDialog(this._application._mainWindow, {
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { canceled: true, path: "" };
    }
    return { canceled: false, path: result.filePaths[0] };
  }

  listPacks(args?: { libraryDir?: string }) {
    return translationService.listPacks(args?.libraryDir);
  }

  loadPack(args?: { libraryDir?: string; packId?: string }) {
    return translationService.loadPack(args?.libraryDir, args?.packId);
  }

  getStatus() {
    return translationService.getStatus();
  }

  warmupOcr(args?: { engine?: OcrEngineMode; modelTier?: OcrModelTier }) {
    return translationService.warmupOcr(args?.engine || "auto", args?.modelTier || "v6_tiny");
  }

  translateImage(args: TranslateFrameRequest) {
    return translationService.translateFrame(args);
  }

  lookupText(args: {
    text: string;
    threshold?: number;
    libraryDir?: string;
    packId?: string;
  }) {
    return translationService.lookupText(args?.text || "", {
      threshold: args?.threshold,
      libraryDir: args?.libraryDir,
      packId: args?.packId,
      updateContext: false,
    });
  }
}
