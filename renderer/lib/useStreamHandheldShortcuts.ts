import { useCallback, useEffect, useRef } from "react";
import { KEYBOARD_INPUT_TAGS } from "../common/streamEnums";

const COMBO_DEBOUNCE_MS = 400;

export interface HandheldShortcutsOptions {
  enabled: boolean;
  onStartGbfrAuto: () => void;
  onStopGbfrAuto: () => void;
  onToggleGbfrAuto: () => void;
  onToggleQuickMenu: () => void;
}

const isEditableTarget = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return KEYBOARD_INPUT_TAGS.has(target.tagName) || target.isContentEditable;
};

const isPressed = (gamepad: Gamepad, index: number) => {
  const btn = gamepad.buttons[index];
  return Boolean(btn && (btn.pressed || btn.value > 0.5));
};

/**
 * Handheld shortcuts for ROG Ally / desktop:
 *  - Keyboard: F1 = start GBFR Auto, F2 = stop GBFR Auto
 *  - Gamepad combo (evaluated inside the existing controller poll tick, 0 extra timers):
 *      LB + RB + View (4+5+8) = toggle Quick Menu drawer
 *      LB + RB + Menu (4+5+9) = toggle GBFR Auto
 */
export function useStreamHandheldShortcuts(options: HandheldShortcutsOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const menuComboLatchedRef = useRef(false);
  const autoComboLatchedRef = useRef(false);
  const lastTriggerAtRef = useRef(0);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!optionsRef.current.enabled) return;
      if (isEditableTarget(event.target)) return;

      if (event.key === "F1") {
        event.preventDefault();
        event.stopPropagation();
        optionsRef.current.onStartGbfrAuto();
      } else if (event.key === "F2") {
        event.preventDefault();
        event.stopPropagation();
        optionsRef.current.onStopGbfrAuto();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, []);

  /**
   * Call once per controller poll tick with the active connected gamepads.
   * Returns `true` if a shortcut combo is currently held (so caller suppresses forwarding to PS5).
   */
  const evaluateGamepadCombos = useCallback((gamepads: Gamepad[]): boolean => {
    if (!optionsRef.current.enabled || gamepads.length === 0) {
      menuComboLatchedRef.current = false;
      autoComboLatchedRef.current = false;
      return false;
    }

    let menuComboNow = false;
    let autoComboNow = false;

    for (const gp of gamepads) {
      const lb = isPressed(gp, 4);
      const rb = isPressed(gp, 5);
      if (lb && rb) {
        if (isPressed(gp, 8)) menuComboNow = true;
        if (isPressed(gp, 9)) autoComboNow = true;
      }
    }

    const now = performance.now();
    const canFire = now - lastTriggerAtRef.current >= COMBO_DEBOUNCE_MS;

    if (menuComboNow && !menuComboLatchedRef.current && canFire) {
      menuComboLatchedRef.current = true;
      lastTriggerAtRef.current = now;
      optionsRef.current.onToggleQuickMenu();
    } else if (!menuComboNow) {
      menuComboLatchedRef.current = false;
    }

    if (autoComboNow && !autoComboLatchedRef.current && canFire) {
      autoComboLatchedRef.current = true;
      lastTriggerAtRef.current = now;
      optionsRef.current.onToggleGbfrAuto();
    } else if (!autoComboNow) {
      autoComboLatchedRef.current = false;
    }

    return menuComboNow || autoComboNow;
  }, []);

  return { evaluateGamepadCombos };
}
