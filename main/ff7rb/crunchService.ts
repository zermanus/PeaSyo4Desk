import { performance } from "node:perf_hooks";
import { scheduleAfter, type ScheduledTask } from "./precisionTimer";
import {
  FF7RB_BUTTONS,
  neutralFf7rbControllerOutput,
  type CrunchButton,
  type CrunchConfig,
  type CrunchMode,
  type CrunchPathPreset,
  type CrunchPhase,
  type CrunchQteKind,
  type CrunchStatus,
  type CrunchVisionSnapshot,
  type Ff7rbControllerOutput,
} from "./types";

export const CRUNCH_PRESET_SEQUENCES: Record<
  Exclude<CrunchPathPreset, "auto">,
  CrunchButton[]
> = {
  hourglass_r1_l1_r2_l2: ["R1", "L1", "R2", "L2"],
  hourglass_l1_r1_l2_r2: ["L1", "R1", "L2", "R2"],
  ccw_square: ["L2", "L1", "R1", "R2"],
  cw_square: ["L2", "R2", "R1", "L1"],
};

export const CRUNCH_PRESET_ORDER: Array<Exclude<CrunchPathPreset, "auto">> = [
  "hourglass_r1_l1_r2_l2",
  "hourglass_l1_r1_l2_r2",
  "ccw_square",
  "cw_square",
];

export const DEFAULT_CRUNCH_CONFIG: CrunchConfig = {
  mode: "auto_vision",
  pathPreset: "auto",
  greenHalfValue: 128,
  greenHalfSetDigitalBit: false,
  greenFullThreshold: 260,
  minBeatMs: 290,
  initialBeatMs: 620,
  safetyMarginMs: 15,
  mashHz: 22,
  beatPulseMs: 65,
  showDebugOverlay: false,
  enableGamepadToggleCombo: true,
};

function applyCrunchButton(
  out: Ff7rbControllerOutput,
  button: CrunchButton,
  analogValue: number,
  setDigitalForPartialTrigger: boolean
) {
  if (button === "L1") {
    if (analogValue > 0) out.buttons |= FF7RB_BUTTONS.L1;
    return;
  }
  if (button === "R1") {
    if (analogValue > 0) out.buttons |= FF7RB_BUTTONS.R1;
    return;
  }
  if (button === "L2") {
    out.l2State = analogValue;
    if (analogValue > 0 && (analogValue >= 240 || setDigitalForPartialTrigger)) {
      out.buttons |= FF7RB_BUTTONS.ANALOG_L2;
    } else if (analogValue > 0) {
      out.preserveTriggerButtons = true;
    }
    return;
  }
  if (button === "R2") {
    out.r2State = analogValue;
    if (analogValue > 0 && (analogValue >= 240 || setDigitalForPartialTrigger)) {
      out.buttons |= FF7RB_BUTTONS.ANALOG_R2;
    } else if (analogValue > 0) {
      out.preserveTriggerButtons = true;
    }
  }
}

export interface CrunchServiceCallbacks {
  sendController: (output: Ff7rbControllerOutput | null) => void;
  getVideoInfo: () => {
    mode: string;
    width: number;
    height: number;
    format: string;
    isHdr: boolean;
  };
  onStatusChange: () => void;
  onLog: (msg: string) => void;
  onConfigSave: () => void;
}

export class CrunchService {
  private readonly callbacks: CrunchServiceCallbacks;
  private config: CrunchConfig;

  private active = false;
  private phase: CrunchPhase = "IDLE";
  private sequence: CrunchButton[] = ["R1", "L1", "R2", "L2"];
  private learnedList: CrunchButton[] = [];
  private sequenceLearned = false;
  private currentIndex = 0;

  private pendingQteButton: CrunchButton | null = null;
  private pendingQteKind: CrunchQteKind | null = null;

  private estBeatMs = 620;
  private beatCount = 0;
  private yellowCount = 0;
  private greenCount = 0;
  private lastPressedButton: CrunchButton | null = null;
  private lastPressedAtMs = 0;
  private lastUiVisibleAtMs = 0;
  private blindEnteredAtMs = 0;

  // Learning debounce state
  private learningCandidate: CrunchButton | null = null;
  private learningCandidateFrames = 0;

  // Post-QTE & stumble debounce state
  private qteCooldownUntilMs = 0;
  private stumbleCheckDueMs = 0;

  // Yellow mash state
  private yellowStartedAtMs = 0;
  private yellowLowFrames = 0;
  private yellowNextToggleAtMs = 0;
  private yellowDown = false;
  private yellowTarget: CrunchButton | null = null;

  // Green half-press state
  private greenStartedAtMs = 0;
  private greenPeakNorm = 0;
  private greenFullFrames = 0;
  private greenPlateauFrames = 0;
  private greenTarget: CrunchButton | null = null;
  private greenPushStartedAtMs = 0;

  // Semi-auto gamepad edge tracking
  private semiPrevButtons = 0;
  private semiPresetIdx = 0;

  private lastVision: CrunchVisionSnapshot | null = null;
  private lastTriggerEffect: CrunchStatus["lastTriggerEffect"] = null;
  private lastError: string | null = null;

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private pulseTask: ScheduledTask | null = null;
  private mashTask: ScheduledTask | null = null;

  constructor(initialConfig: Partial<CrunchConfig>, callbacks: CrunchServiceCallbacks) {
    this.callbacks = callbacks;
    this.config = { ...DEFAULT_CRUNCH_CONFIG, ...initialConfig };
    this.estBeatMs = this.config.initialBeatMs;
  }

  isActive(): boolean {
    return this.active;
  }

  getConfig(): CrunchConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<CrunchConfig>) {
    if (patch.mode === "auto_vision" || patch.mode === "gamepad_semi") {
      this.config.mode = patch.mode;
    }
    if (
      patch.pathPreset === "auto" ||
      patch.pathPreset === "hourglass_r1_l1_r2_l2" ||
      patch.pathPreset === "hourglass_l1_r1_l2_r2" ||
      patch.pathPreset === "ccw_square" ||
      patch.pathPreset === "cw_square"
    ) {
      this.config.pathPreset = patch.pathPreset;
      if (patch.pathPreset !== "auto") {
        this.sequence = [...CRUNCH_PRESET_SEQUENCES[patch.pathPreset]];
        this.sequenceLearned = true;
        this.currentIndex = 0;
      }
    }
    if (Number.isFinite(Number(patch.greenHalfValue))) {
      this.config.greenHalfValue = Math.max(60, Math.min(200, Math.round(Number(patch.greenHalfValue))));
    }
    if (typeof patch.greenHalfSetDigitalBit === "boolean") {
      this.config.greenHalfSetDigitalBit = patch.greenHalfSetDigitalBit;
    }
    if (Number.isFinite(Number(patch.greenFullThreshold))) {
      this.config.greenFullThreshold = Math.max(160, Math.min(400, Math.round(Number(patch.greenFullThreshold))));
    }
    if (Number.isFinite(Number(patch.minBeatMs))) {
      this.config.minBeatMs = Math.max(200, Math.min(450, Math.round(Number(patch.minBeatMs))));
    }
    if (Number.isFinite(Number(patch.initialBeatMs))) {
      this.config.initialBeatMs = Math.max(350, Math.min(900, Math.round(Number(patch.initialBeatMs))));
    }
    if (Number.isFinite(Number(patch.safetyMarginMs))) {
      this.config.safetyMarginMs = Math.max(-30, Math.min(80, Math.round(Number(patch.safetyMarginMs))));
    }
    if (Number.isFinite(Number(patch.mashHz))) {
      this.config.mashHz = Math.max(10, Math.min(35, Math.round(Number(patch.mashHz))));
    }
    if (Number.isFinite(Number(patch.beatPulseMs))) {
      this.config.beatPulseMs = Math.max(35, Math.min(120, Math.round(Number(patch.beatPulseMs))));
    }
    if (typeof patch.showDebugOverlay === "boolean") {
      this.config.showDebugOverlay = patch.showDebugOverlay;
    }
    if (typeof patch.enableGamepadToggleCombo === "boolean") {
      this.config.enableGamepadToggleCombo = patch.enableGamepadToggleCombo;
    }
    this.callbacks.onConfigSave();
    this.callbacks.onStatusChange();
  }

  private clearTimers() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.pulseTask) {
      this.pulseTask.cancel();
      this.pulseTask = null;
    }
    if (this.mashTask) {
      this.mashTask.cancel();
      this.mashTask = null;
    }
  }

  start(modeOverride?: CrunchMode) {
    if (modeOverride) {
      this.config.mode = modeOverride;
    }
    this.clearTimers();
    this.active = true;
    this.lastError = null;
    this.currentIndex = 0;
    this.beatCount = 0;
    this.yellowCount = 0;
    this.greenCount = 0;
    this.pendingQteButton = null;
    this.pendingQteKind = null;
    this.lastPressedButton = null;
    this.lastPressedAtMs = 0;
    this.lastUiVisibleAtMs = performance.now();
    this.blindEnteredAtMs = 0;
    this.learningCandidate = null;
    this.learningCandidateFrames = 0;
    this.qteCooldownUntilMs = 0;
    this.stumbleCheckDueMs = 0;
    this.learnedList = [];
    this.estBeatMs = this.config.initialBeatMs;
    this.semiPrevButtons = 0;

    if (this.config.pathPreset !== "auto") {
      this.sequence = [...CRUNCH_PRESET_SEQUENCES[this.config.pathPreset]];
      this.sequenceLearned = true;
    } else {
      this.sequence = ["R1", "L1", "R2", "L2"];
      this.sequenceLearned = false;
    }

    if (this.config.mode === "gamepad_semi") {
      this.phase = "SEMI_READY";
      this.callbacks.sendController(neutralFf7rbControllerOutput());
      this.callbacks.onLog("[crunch] Started gamepad semi-auto mode (A=step, X=mash, B=half-press, D-Pad=preset)");
    } else {
      this.phase = this.sequenceLearned ? "VISIBLE_SYNC" : "LEARNING";
      this.callbacks.sendController(neutralFf7rbControllerOutput());
      this.callbacks.onLog(
        `[crunch] Started auto-vision mode (preset=${this.config.pathPreset}, half=${this.config.greenHalfValue}, digitalBit=${this.config.greenHalfSetDigitalBit})`
      );
      this.tickTimer = setInterval(() => this.onAutoTick(), 10);
    }

    this.callbacks.onStatusChange();
  }

  stop() {
    if (!this.active && this.phase === "IDLE") {
      return;
    }
    this.clearTimers();
    this.active = false;
    this.phase = "IDLE";
    this.pendingQteButton = null;
    this.pendingQteKind = null;
    this.greenTarget = null;
    this.yellowTarget = null;
    this.callbacks.sendController(null);
    this.callbacks.onLog("[crunch] Stopped");
    this.callbacks.onStatusChange();
  }

  onTriggerEffects(event: any) {
    this.lastTriggerEffect = {
      typeLeft: event?.typeLeft,
      typeRight: event?.typeRight,
      left: event?.left,
      right: event?.right,
      atMs: performance.now(),
    };
  }

  private getCurrentTarget(): CrunchButton {
    return this.sequence[this.currentIndex % this.sequence.length];
  }

  private fireBeatPulse(button: CrunchButton, nowMs: number, advanceIndex = true) {
    if (this.pulseTask) {
      this.pulseTask.cancel();
      this.pulseTask = null;
    }

    const down = neutralFf7rbControllerOutput();
    applyCrunchButton(down, button, 255, true);
    this.callbacks.sendController(down);

    this.lastPressedButton = button;
    this.lastPressedAtMs = nowMs;
    this.beatCount += 1;

    if (advanceIndex) {
      this.currentIndex = (this.currentIndex + 1) % this.sequence.length;
    }

    this.pulseTask = scheduleAfter(this.config.beatPulseMs, () => {
      this.pulseTask = null;
      if (!this.active) return;
      if (
        this.phase === "QTE_YELLOW" ||
        this.phase === "QTE_GREEN_HOLD" ||
        this.phase === "QTE_GREEN_PUSH"
      ) {
        return;
      }
      this.callbacks.sendController(neutralFf7rbControllerOutput());
    });
  }

  private updateBeatEstimate(measuredMs: number) {
    if (measuredMs < 210 || measuredMs > 1100) return;
    const clamped = Math.max(this.config.minBeatMs, measuredMs);
    this.estBeatMs = Math.round(this.estBeatMs * 0.65 + clamped * 0.35);
  }

  private stepDownTempoForBlind() {
    // Gentle monotonic acceleration matching Crunch-Off tempo ramp
    const floor = this.config.minBeatMs + this.config.safetyMarginMs;
    if (this.estBeatMs > floor) {
      this.estBeatMs = Math.max(floor, this.estBeatMs - 6);
    }
  }

  private enterYellowQte(button: CrunchButton, nowMs: number) {
    if (this.pulseTask) {
      this.pulseTask.cancel();
      this.pulseTask = null;
    }
    this.phase = "QTE_YELLOW";
    this.yellowTarget = button;
    this.yellowStartedAtMs = nowMs;
    this.yellowLowFrames = 0;
    this.yellowNextToggleAtMs = nowMs;
    this.yellowDown = false;
    this.yellowCount += 1;
    this.pendingQteButton = null;
    this.pendingQteKind = null;
    this.callbacks.onLog(`[crunch] YELLOW QTE start on ${button}`);
    this.callbacks.onStatusChange();
  }

  private exitYellowQte(nowMs: number) {
    const btn = this.yellowTarget;
    this.yellowTarget = null;
    this.yellowDown = false;
    this.callbacks.sendController(neutralFf7rbControllerOutput());
    if (btn) {
      const idx = this.sequence.indexOf(btn);
      if (idx >= 0) {
        this.currentIndex = (idx + 1) % this.sequence.length;
      } else {
        this.currentIndex = (this.currentIndex + 1) % this.sequence.length;
      }
      this.lastPressedButton = btn;
    }
    this.lastPressedAtMs = nowMs;
    this.qteCooldownUntilMs = nowMs + 650;
    this.stumbleCheckDueMs = 0;
    this.phase = "VISIBLE_SYNC";
    this.callbacks.onLog(`[crunch] YELLOW QTE complete -> next=${this.getCurrentTarget()}`);
    this.callbacks.onStatusChange();
  }

  private enterGreenQte(button: CrunchButton, nowMs: number) {
    if (this.pulseTask) {
      this.pulseTask.cancel();
      this.pulseTask = null;
    }
    this.phase = "QTE_GREEN_HOLD";
    this.greenTarget = button;
    this.greenStartedAtMs = nowMs;
    this.greenPeakNorm = 0;
    this.greenFullFrames = 0;
    this.greenPlateauFrames = 0;
    this.greenCount += 1;
    this.pendingQteButton = null;
    this.pendingQteKind = null;

    const half = neutralFf7rbControllerOutput();
    applyCrunchButton(half, button, this.config.greenHalfValue, this.config.greenHalfSetDigitalBit);
    this.callbacks.sendController(half);
    this.callbacks.onLog(`[crunch] GREEN QTE hold half (${this.config.greenHalfValue}) on ${button}`);
    this.callbacks.onStatusChange();
  }

  private pushGreenFull(nowMs: number) {
    const btn = this.greenTarget;
    if (!btn) return;
    this.phase = "QTE_GREEN_PUSH";
    this.greenPushStartedAtMs = nowMs;

    const full = neutralFf7rbControllerOutput();
    applyCrunchButton(full, btn, 255, true);
    this.callbacks.sendController(full);
    this.callbacks.onLog(`[crunch] GREEN QTE full press (255) on ${btn}`);
    this.callbacks.onStatusChange();
  }

  private exitGreenQte(nowMs: number) {
    const btn = this.greenTarget;
    this.greenTarget = null;
    this.callbacks.sendController(neutralFf7rbControllerOutput());
    if (btn) {
      const idx = this.sequence.indexOf(btn);
      if (idx >= 0) {
        this.currentIndex = (idx + 1) % this.sequence.length;
      } else {
        this.currentIndex = (this.currentIndex + 1) % this.sequence.length;
      }
      this.lastPressedButton = btn;
    }
    this.lastPressedAtMs = nowMs;
    this.qteCooldownUntilMs = nowMs + 650;
    this.stumbleCheckDueMs = 0;
    this.phase = "VISIBLE_SYNC";
    this.callbacks.onLog(`[crunch] GREEN QTE complete -> next=${this.getCurrentTarget()}`);
    this.callbacks.onStatusChange();
  }

  onVisionSnapshot(snapshot: CrunchVisionSnapshot) {
    this.lastVision = snapshot;
    if (!this.active || this.config.mode !== "auto_vision") {
      return;
    }

    const now = snapshot.timestampMs;

    // Continuously latch upcoming Yellow / Green QTE telegraph (1.5s ahead),
    // ignoring the brief fading tail right after finishing a QTE.
    if (
      now >= this.qteCooldownUntilMs &&
      snapshot.detectedQteButton &&
      snapshot.detectedQteKind &&
      this.phase !== "QTE_YELLOW" &&
      this.phase !== "QTE_GREEN_HOLD" &&
      this.phase !== "QTE_GREEN_PUSH"
    ) {
      this.stumbleCheckDueMs = 0;
      if (
        this.pendingQteButton !== snapshot.detectedQteButton ||
        this.pendingQteKind !== snapshot.detectedQteKind
      ) {
        this.pendingQteButton = snapshot.detectedQteButton;
        this.pendingQteKind = snapshot.detectedQteKind;
        this.callbacks.onLog(
          `[crunch] QTE telegraph: ${snapshot.detectedQteKind.toUpperCase()} on ${snapshot.detectedQteButton}`
        );
      }
    }

    if (snapshot.uiVisible) {
      if (
        this.phase === "BLIND_PACE" &&
        this.blindEnteredAtMs > 0 &&
        now - this.blindEnteredAtMs > 2000 &&
        !snapshot.detectedQteButton &&
        now >= this.qteCooldownUntilMs
      ) {
        // Delay stumble reset by 500ms because normal UI fades in slightly before QTE ring color
        this.stumbleCheckDueMs = now + 500;
      }
      this.lastUiVisibleAtMs = now;
      if (this.phase === "BLIND_PACE") {
        this.phase = "VISIBLE_SYNC";
        this.blindEnteredAtMs = 0;
      }
      if (this.stumbleCheckDueMs > 0 && now >= this.stumbleCheckDueMs) {
        if (!snapshot.detectedQteButton && !this.pendingQteButton) {
          this.estBeatMs = Math.max(this.estBeatMs, Math.min(this.config.initialBeatMs, 560));
          this.callbacks.onLog(`[crunch] UI reappeared without QTE -> tempo reset to ${this.estBeatMs}ms`);
        }
        this.stumbleCheckDueMs = 0;
      }
    } else if (this.phase === "VISIBLE_SYNC" && now - this.lastUiVisibleAtMs > 380) {
      this.phase = "BLIND_PACE";
      this.blindEnteredAtMs = now;
      this.stumbleCheckDueMs = 0;
    }

    // Active QTE vision handlers
    if (this.phase === "QTE_YELLOW" && this.yellowTarget) {
      const roi = snapshot.rois[this.yellowTarget];
      if (roi.innerCyan >= 180) {
        this.exitYellowQte(now);
        return;
      }
      if (roi.yellow < 12) {
        this.yellowLowFrames += 1;
        if (this.yellowLowFrames >= 3 && now - this.yellowStartedAtMs >= 260) {
          this.exitYellowQte(now);
          return;
        }
      } else {
        this.yellowLowFrames = 0;
      }
      return;
    }

    if (this.phase === "QTE_GREEN_HOLD" && this.greenTarget) {
      const roi = snapshot.rois[this.greenTarget];
      const g = roi.green;
      if (g > this.greenPeakNorm) {
        this.greenPeakNorm = g;
        this.greenPlateauFrames = 0;
      } else if (g >= 220 && Math.abs(g - this.greenPeakNorm) <= 18) {
        this.greenPlateauFrames += 1;
      }

      if (g >= this.config.greenFullThreshold) {
        this.greenFullFrames += 1;
      } else {
        this.greenFullFrames = 0;
      }

      const holdMs = now - this.greenStartedAtMs;
      if (
        (this.greenFullFrames >= 2 && holdMs >= 220) ||
        (this.greenPlateauFrames >= 3 && holdMs >= 350) ||
        roi.innerCyan >= 240
      ) {
        this.pushGreenFull(now);
      }
      return;
    }

    if (this.phase === "QTE_GREEN_PUSH" && this.greenTarget) {
      const roi = snapshot.rois[this.greenTarget];
      const pushedMs = now - this.greenPushStartedAtMs;
      if (roi.innerCyan >= 180 || pushedMs >= 80) {
        this.exitGreenQte(now);
      }
      return;
    }

    // Sequence learning phase: every Crunch-Off sequence is a permutation of the 4 distinct buttons.
    // Find the strongest unlearned quadrant to avoid fading beam tails from already-pressed buttons.
    if (this.phase === "LEARNING") {
      const allButtons: CrunchButton[] = ["L2", "R2", "L1", "R1"];
      let bestCand: CrunchButton | null = null;
      let bestCyan = 0;
      for (const b of allButtons) {
        if (this.learnedList.includes(b)) continue;
        const c = snapshot.rois[b].cyan;
        if (c > bestCyan) {
          bestCyan = c;
          bestCand = b;
        }
      }
      if (bestCand && bestCyan >= 90) {
        if (this.learningCandidate === bestCand) {
          this.learningCandidateFrames += 1;
        } else {
          this.learningCandidate = bestCand;
          this.learningCandidateFrames = 1;
        }

        if (this.learningCandidateFrames >= 2) {
          const minGap = this.lastPressedAtMs === 0 ? 0 : 320;
          if (this.lastPressedAtMs === 0 || now - this.lastPressedAtMs >= minGap) {
            if (this.lastPressedAtMs > 0) {
              this.updateBeatEstimate(now - this.lastPressedAtMs);
            }
            this.fireBeatPulse(bestCand, now, false);
            this.learnedList.push(bestCand);
            this.callbacks.onLog(
              `[crunch] Learned button #${this.learnedList.length}: ${bestCand} (cyan=${bestCyan})`
            );
            if (this.learnedList.length === 4) {
              this.sequence = [...this.learnedList];
              this.sequenceLearned = true;
              this.currentIndex = 0;
              this.phase = "VISIBLE_SYNC";
              this.callbacks.onLog(`[crunch] Learned full sequence: ${this.sequence.join(" -> ")}`);
              this.callbacks.onStatusChange();
            }
            this.learningCandidateFrames = 0;
          }
        }
      } else {
        this.learningCandidate = null;
        this.learningCandidateFrames = 0;
      }
      return;
    }

    // Phase-locked advance during VISIBLE_SYNC
    if (this.phase === "VISIBLE_SYNC") {
      const target = this.getCurrentTarget();
      const targetRoi = snapshot.rois[target];
      const elapsed = now - this.lastPressedAtMs;
      const minGuard = Math.max(180, this.estBeatMs * 0.58);

      if (this.pendingQteButton === target && elapsed >= minGuard) {
        if (this.pendingQteKind === "yellow") {
          this.enterYellowQte(target, now);
          return;
        }
        if (this.pendingQteKind === "green") {
          this.enterGreenQte(target, now);
          return;
        }
      }

      // Direct arrival detection via cyan flash on the expected target quadrant
      if (
        this.lastPressedAtMs > 0 &&
        elapsed >= minGuard &&
        targetRoi.cyan >= 50 &&
        snapshot.activeCyanButton === target
      ) {
        this.updateBeatEstimate(elapsed);
        this.fireBeatPulse(target, now, true);
      }
    }
  }

  private onAutoTick() {
    if (!this.active || this.config.mode !== "auto_vision") {
      return;
    }
    const now = performance.now();

    if (this.phase === "QTE_YELLOW" && this.yellowTarget) {
      if (now - this.yellowStartedAtMs > 4000) {
        this.callbacks.onLog("[crunch] YELLOW QTE safety timeout");
        this.exitYellowQte(now);
        return;
      }
      if (now >= this.yellowNextToggleAtMs) {
        const halfPeriod = Math.max(14, Math.round(500 / this.config.mashHz));
        this.yellowDown = !this.yellowDown;
        const out = neutralFf7rbControllerOutput();
        if (this.yellowDown) {
          applyCrunchButton(out, this.yellowTarget, 255, true);
        }
        this.callbacks.sendController(out);
        this.yellowNextToggleAtMs = now + halfPeriod;
      }
      return;
    }

    if (this.phase === "QTE_GREEN_HOLD" && this.greenTarget) {
      if (now - this.greenStartedAtMs >= 900) {
        this.callbacks.onLog("[crunch] GREEN QTE max hold fallback -> pushing full");
        this.pushGreenFull(now);
      }
      return;
    }

    if (this.phase === "QTE_GREEN_PUSH" && this.greenTarget) {
      if (now - this.greenPushStartedAtMs >= 80) {
        this.exitGreenQte(now);
      }
      return;
    }

    if (this.phase === "VISIBLE_SYNC" || this.phase === "BLIND_PACE") {
      if (this.lastPressedAtMs === 0) return;
      const elapsed = now - this.lastPressedAtMs;
      const targetInterval = this.estBeatMs + this.config.safetyMarginMs;

      if (elapsed >= targetInterval) {
        const target = this.getCurrentTarget();
        if (this.pendingQteButton === target) {
          if (this.pendingQteKind === "yellow") {
            this.enterYellowQte(target, now);
            return;
          }
          if (this.pendingQteKind === "green") {
            this.enterGreenQte(target, now);
            return;
          }
        }

        if (this.phase === "BLIND_PACE") {
          this.stepDownTempoForBlind();
        }
        this.fireBeatPulse(target, now, true);
      }
    }
  }

  // ==================== Gamepad Semi-Auto Mode ====================

  handleSemiAutoGamepadInput(buttons: number) {
    if (!this.active || this.config.mode !== "gamepad_semi") {
      return;
    }
    const pressed = buttons & ~this.semiPrevButtons;
    const released = this.semiPrevButtons & ~buttons;
    this.semiPrevButtons = buttons;

    // D-Pad Left/Right cycles path preset
    if (pressed & FF7RB_BUTTONS.DPAD_LEFT) {
      this.semiPresetIdx =
        (this.semiPresetIdx - 1 + CRUNCH_PRESET_ORDER.length) % CRUNCH_PRESET_ORDER.length;
      const key = CRUNCH_PRESET_ORDER[this.semiPresetIdx];
      this.sequence = [...CRUNCH_PRESET_SEQUENCES[key]];
      this.sequenceLearned = true;
      this.currentIndex = 0;
      this.callbacks.onLog(`[crunch-semi] Preset -> ${this.sequence.join("->")}`);
      this.callbacks.onStatusChange();
    } else if (pressed & FF7RB_BUTTONS.DPAD_RIGHT) {
      this.semiPresetIdx = (this.semiPresetIdx + 1) % CRUNCH_PRESET_ORDER.length;
      const key = CRUNCH_PRESET_ORDER[this.semiPresetIdx];
      this.sequence = [...CRUNCH_PRESET_SEQUENCES[key]];
      this.sequenceLearned = true;
      this.currentIndex = 0;
      this.callbacks.onLog(`[crunch-semi] Preset -> ${this.sequence.join("->")}`);
      this.callbacks.onStatusChange();
    }

    // Y (Pyramid): skip cursor without sending input
    if (pressed & FF7RB_BUTTONS.PYRAMID) {
      this.currentIndex = (this.currentIndex + 1) % this.sequence.length;
      this.callbacks.onStatusChange();
    }

    // A (Cross): single-button step beat
    if (pressed & FF7RB_BUTTONS.CROSS) {
      this.fireBeatPulse(this.getCurrentTarget(), performance.now(), true);
      this.callbacks.onStatusChange();
    }

    // Hold X (Box): rapid mash yellow QTE
    if (pressed & FF7RB_BUTTONS.BOX) {
      this.startSemiMash(this.getCurrentTarget());
    } else if (released & FF7RB_BUTTONS.BOX) {
      this.stopSemiMash(true);
    }

    // Hold B (Moon): exact trigger half-press; release B -> full press 255 -> release
    if (pressed & FF7RB_BUTTONS.MOON) {
      const target = this.getCurrentTarget();
      this.greenTarget = target;
      this.phase = "QTE_GREEN_HOLD";
      const half = neutralFf7rbControllerOutput();
      applyCrunchButton(half, target, this.config.greenHalfValue, this.config.greenHalfSetDigitalBit);
      this.callbacks.sendController(half);
      this.callbacks.onStatusChange();
    } else if (released & FF7RB_BUTTONS.MOON) {
      const target = this.greenTarget || this.getCurrentTarget();
      this.greenTarget = null;
      this.phase = "SEMI_READY";
      const full = neutralFf7rbControllerOutput();
      applyCrunchButton(full, target, 255, true);
      this.callbacks.sendController(full);
      this.lastPressedButton = target;
      this.lastPressedAtMs = performance.now();
      this.currentIndex = (this.currentIndex + 1) % this.sequence.length;
      this.greenCount += 1;
      if (this.pulseTask) this.pulseTask.cancel();
      this.pulseTask = scheduleAfter(75, () => {
        this.pulseTask = null;
        if (!this.active) return;
        this.callbacks.sendController(neutralFf7rbControllerOutput());
      });
      this.callbacks.onStatusChange();
    }
  }

  private startSemiMash(button: CrunchButton) {
    this.stopSemiMash(false);
    this.phase = "QTE_YELLOW";
    this.yellowTarget = button;
    this.yellowCount += 1;
    let down = false;
    const halfPeriod = Math.max(14, Math.round(500 / this.config.mashHz));

    const loop = () => {
      if (!this.active || this.phase !== "QTE_YELLOW") return;
      down = !down;
      const out = neutralFf7rbControllerOutput();
      if (down) {
        applyCrunchButton(out, button, 255, true);
      }
      this.callbacks.sendController(out);
      this.mashTask = scheduleAfter(halfPeriod, loop);
    };
    loop();
    this.callbacks.onStatusChange();
  }

  private stopSemiMash(advance: boolean) {
    if (this.mashTask) {
      this.mashTask.cancel();
      this.mashTask = null;
    }
    if (this.phase === "QTE_YELLOW") {
      this.callbacks.sendController(neutralFf7rbControllerOutput());
      this.phase = "SEMI_READY";
      if (advance) {
        this.lastPressedButton = this.yellowTarget;
        this.lastPressedAtMs = performance.now();
        this.currentIndex = (this.currentIndex + 1) % this.sequence.length;
      }
      this.yellowTarget = null;
      this.callbacks.onStatusChange();
    }
  }

  triggerManualAction(action: "step" | "skip" | "preset_next") {
    if (action === "step") {
      if (!this.active) {
        this.start("gamepad_semi");
      }
      this.fireBeatPulse(this.getCurrentTarget(), performance.now(), true);
      this.callbacks.onStatusChange();
      return;
    }
    if (action === "skip") {
      this.currentIndex = (this.currentIndex + 1) % this.sequence.length;
      this.callbacks.onStatusChange();
      return;
    }
    if (action === "preset_next") {
      this.semiPresetIdx = (this.semiPresetIdx + 1) % CRUNCH_PRESET_ORDER.length;
      const key = CRUNCH_PRESET_ORDER[this.semiPresetIdx];
      this.config.pathPreset = key;
      this.sequence = [...CRUNCH_PRESET_SEQUENCES[key]];
      this.sequenceLearned = true;
      this.currentIndex = 0;
      this.callbacks.onConfigSave();
      this.callbacks.onStatusChange();
    }
  }

  getStatus(): CrunchStatus {
    const videoInfo = this.callbacks.getVideoInfo();
    return {
      active: this.active,
      mode: this.config.mode,
      phase: this.phase,
      sequence: [...this.sequence],
      sequenceLearned: this.sequenceLearned,
      currentIndex: this.currentIndex,
      currentTarget: this.getCurrentTarget(),
      pendingQteButton: this.pendingQteButton,
      pendingQteKind: this.pendingQteKind,
      estBeatMs: this.estBeatMs,
      beatCount: this.beatCount,
      repCount: Math.floor(this.beatCount / 4),
      yellowCount: this.yellowCount,
      greenCount: this.greenCount,
      lastPressedButton: this.lastPressedButton,
      lastPressedAtMs: this.lastPressedAtMs,
      visionActive: this.active && this.config.mode === "auto_vision",
      videoInfo,
      lastTriggerEffect: this.lastTriggerEffect,
      lastVision: this.lastVision,
      lastError: this.lastError,
      config: this.getConfig(),
    };
  }
}
