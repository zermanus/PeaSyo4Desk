import { StreamSessionManager } from "../stream/serviceManager";
import type { ControllerAction } from "./types";

const BUTTON_MASKS: Record<string, number> = {
  CROSS: 1 << 0,
  CIRCLE: 1 << 1,
  MOON: 1 << 1,
  SQUARE: 1 << 2,
  BOX: 1 << 2,
  TRIANGLE: 1 << 3,
  PYRAMID: 1 << 3,
  LEFT: 1 << 4,
  DPAD_LEFT: 1 << 4,
  RIGHT: 1 << 5,
  DPAD_RIGHT: 1 << 5,
  UP: 1 << 6,
  DPAD_UP: 1 << 6,
  DOWN: 1 << 7,
  DPAD_DOWN: 1 << 7,
  L1: 1 << 8,
  R1: 1 << 9,
  L3: 1 << 10,
  R3: 1 << 11,
  OPTIONS: 1 << 12,
  SHARE: 1 << 13,
  TOUCHPAD: 1 << 14,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const NEUTRAL_STATE = {
  buttons: 0,
  l2State: 0,
  r2State: 0,
  leftX: 0,
  leftY: 0,
  rightX: 0,
  rightY: 0,
};

export async function tapButton(
  button: string,
  holdMs = 75,
  gapMs = 180,
  isCancelled?: () => boolean
): Promise<void> {
  if (isCancelled?.()) return;
  const mask = BUTTON_MASKS[button.toUpperCase()] ?? 0;
  if (!mask) return;

  StreamSessionManager.setAutopilotControllerState({
    ...NEUTRAL_STATE,
    buttons: mask,
  });
  await sleep(Math.max(30, holdMs));
  if (isCancelled?.()) {
    StreamSessionManager.setAutopilotControllerState(null);
    return;
  }
  StreamSessionManager.setAutopilotControllerState(NEUTRAL_STATE);
  await sleep(Math.max(40, gapMs));
}

export async function releaseController(): Promise<void> {
  StreamSessionManager.setAutopilotControllerState(null);
}

export async function executeControllerActions(
  actions: ControllerAction[],
  isCancelled: () => boolean
): Promise<void> {
  for (const action of actions) {
    if (isCancelled()) return;
    switch (action.kind) {
      case "wait_settle":
        await sleep(Math.max(50, Math.min(2000, action.ms)));
        break;
      case "tap":
        await tapButton(action.button, action.hold_ms, action.gap_ms, isCancelled);
        break;
      case "move_cursor_verify":
        for (let i = 0; i < action.steps; i += 1) {
          if (isCancelled()) return;
          await tapButton(action.direction, 65, 220, isCancelled);
        }
        break;
      case "restart_run":
        // PS5 Balatro quick restart: hold R1/OPTIONS -> Restart Run flow
        await tapButton("OPTIONS", 80, 320, isCancelled);
        await tapButton("UP", 70, 160, isCancelled);
        await tapButton("CROSS", 80, 300, isCancelled);
        await tapButton("CROSS", 80, 600, isCancelled);
        break;
      default:
        break;
    }
  }
}
