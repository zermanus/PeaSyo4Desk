import { dialog, shell } from "electron";
import path from "node:path";
import IpcBase from "./base";
import type Application from "../application";
import { Gt7AutopilotService } from "../gt7/autopilotService";
import type { AutopilotConfig, Gt7HeartbeatMode } from "../gt7/types";

export default class IpcGt7 extends IpcBase {
  private service: Gt7AutopilotService | null = null;

  constructor(application: Application) {
    super(application);
  }

  private getService(): Gt7AutopilotService {
    if (!this.service) {
      this.service = Gt7AutopilotService.getInstance(this._application);
    }
    return this.service;
  }

  getStatus() {
    return this.getService().getStatus();
  }

  connectTelemetry(params?: { ps5Host?: string; heartbeatMode?: Gt7HeartbeatMode }) {
    return this.getService().connectTelemetry(params);
  }

  disconnectTelemetry() {
    return this.getService().disconnectTelemetry();
  }

  startDemoRecording(params: {
    name: string;
    ps5Host?: string;
    heartbeatMode?: Gt7HeartbeatMode;
  }) {
    return this.getService().startDemoRecording(params);
  }

  stopDemoRecording(params?: { save?: boolean }) {
    const save = params?.save !== false;
    return this.getService().stopDemoRecording(save);
  }

  startAutoGold(params?: {
    profileId?: string;
    goldTargetSec?: number;
    ps5Host?: string;
  }) {
    return this.getService().startAutoGold(params);
  }

  stopAutoGold() {
    return this.getService().stopAutoGold("ABORTED_USER");
  }

  listProfiles() {
    return this.getService().listProfiles();
  }

  selectProfile(params: { profileId: string }) {
    return this.getService().selectProfile(params.profileId);
  }

  deleteProfile(params: { profileId: string }) {
    return this.getService().deleteProfile(params.profileId);
  }

  updateConfig(params: Partial<AutopilotConfig>) {
    return this.getService().updateConfig(params);
  }

  resetOptimizer(params?: { profileId?: string }) {
    return this.getService().resetOptimizer(params?.profileId);
  }

  async openLogsFolder() {
    const logsDir = this.getService().getLogsDir();
    const err = await shell.openPath(logsDir);
    return { ok: !err, logsDir, error: err || undefined };
  }

  async exportDiagnosticBundle() {
    const service = this.getService();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const defaultPath = path.join(
      service.getLogsDir(),
      `gt7-diagnostic-${stamp}.json`
    );

    const dialogOptions = {
      title: "Export GT7 Autopilot Diagnostic Bundle",
      defaultPath,
      filters: [{ name: "JSON", extensions: ["json"] }],
    };

    const result = this._application._mainWindow
      ? await dialog.showSaveDialog(this._application._mainWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions);

    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }

    const exported = service.exportDiagnosticBundle(result.filePath);
    return {
      canceled: false,
      ok: exported.ok,
      filePath: exported.filePath,
    };
  }
}
