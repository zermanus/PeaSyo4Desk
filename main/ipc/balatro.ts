import { shell } from "electron";
import IpcBase from "./base";
import type Application from "../application";
import { BalatroBotService } from "../balatro/botService";
import type { BotConfig, BotGoalMode, StakeName } from "../balatro/types";

export default class IpcBalatro extends IpcBase {
  private service: BalatroBotService | null = null;

  constructor(application: Application) {
    super(application);
  }

  private getService(): BalatroBotService {
    if (!this.service) {
      this.service = BalatroBotService.getInstance(this._application);
    }
    return this.service;
  }

  getStatus() {
    return this.getService().getStatus();
  }

  getProgress() {
    return this.getService().getProgress();
  }

  updateProgress(params?: {
    kind: "deck" | "challenge" | "joker";
    key: string;
    gold_cleared?: boolean;
    highest_cleared_stake?: StakeName | null;
    cleared?: boolean;
    gold_sticker?: boolean;
  }) {
    if (!params) {
      throw new Error("Missing updateProgress parameters.");
    }
    return this.getService().updateProgress(params);
  }

  updateConfig(params?: Partial<BotConfig>) {
    return this.getService().updateConfig(params || {});
  }

  startBot(params?: { goal_mode?: BotGoalMode }) {
    return this.getService().startBot(params?.goal_mode);
  }

  startProgressScan() {
    return this.getService().startProgressScan();
  }

  stopBot() {
    return this.getService().stop("Stopped by user");
  }

  captureDebugFrame() {
    return this.getService().captureDebugFrame();
  }

  async openDataFolder() {
    const dir = this.getService().getDataDir();
    const err = await shell.openPath(dir);
    return { ok: !err, dir, error: err || undefined };
  }
}
