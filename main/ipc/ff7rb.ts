import { dialog, shell } from "electron";
import path from "node:path";
import IpcBase from "./base";
import type Application from "../application";
import { Ff7rbAssistService } from "../ff7rb/assistService";
import type { CrunchConfig, CrunchMode, Ff7rbActiveTab, PianoConfig } from "../ff7rb/types";

export default class IpcFf7rb extends IpcBase {
  private service: Ff7rbAssistService | null = null;

  constructor(application: Application) {
    super(application);
  }

  private getService(): Ff7rbAssistService {
    if (!this.service) {
      this.service = Ff7rbAssistService.getInstance(this._application);
    }
    return this.service;
  }

  getStatus() {
    return this.getService().getStatus();
  }

  setActiveTab(params: { tab: Ff7rbActiveTab }) {
    this.getService().setActiveTab(params.tab);
    return this.getService().getStatus();
  }

  listSongs() {
    return this.getService().listPianoSongs();
  }

  updatePianoConfig(params: Partial<PianoConfig>) {
    return this.getService().updatePianoConfig(params);
  }

  startPiano(params?: { songId?: string }) {
    return this.getService().startPiano(params?.songId);
  }

  stopPiano() {
    return this.getService().stopPiano();
  }

  adjustPianoOffset(params: { deltaMs: number }) {
    return this.getService().adjustPianoOffset(params.deltaMs);
  }

  savePianoSongOffset(params?: { songId?: string }) {
    return this.getService().savePianoSongOffset(params?.songId);
  }

  async importSongCsv() {
    const dialogOptions = {
      title: "Import FF7 Rebirth Piano CSV",
      filters: [{ name: "CSV", extensions: ["csv"] }],
      properties: ["openFile"] as Array<"openFile">,
    };

    const result = this._application._mainWindow
      ? await dialog.showOpenDialog(this._application._mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);

    if (result.canceled || !result.filePaths?.[0]) {
      return { canceled: true };
    }

    return this.getService().importPianoCsv(result.filePaths[0]);
  }

  deleteCustomSong(params: { songId: string }) {
    return this.getService().deleteCustomPianoSong(params.songId);
  }

  updateCrunchConfig(params: Partial<CrunchConfig>) {
    return this.getService().updateCrunchConfig(params);
  }

  startCrunch(params?: { mode?: CrunchMode }) {
    return this.getService().startCrunch(params?.mode);
  }

  stopCrunch() {
    return this.getService().stopCrunch();
  }

  triggerCrunchManualAction(params: { action: "step" | "skip" | "preset_next" }) {
    return this.getService().triggerCrunchManualAction(params.action);
  }

  async openDataFolder() {
    const dir = this.getService().getDataDir();
    const err = await shell.openPath(dir);
    return { ok: !err, dir, error: err || undefined };
  }

  async exportDiagnosticLog() {
    const service = this.getService();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const defaultPath = path.join(service.getLogsDir(), `ff7rb-diagnostic-${stamp}.json`);
    const dialogOptions = {
      title: "Export FF7R Assist Diagnostic Log",
      defaultPath,
      filters: [{ name: "JSON", extensions: ["json"] }],
    };

    const result = this._application._mainWindow
      ? await dialog.showSaveDialog(this._application._mainWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions);

    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }

    return service.exportDiagnosticBundle(result.filePath);
  }
}
