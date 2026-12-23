import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { BUILTIN_PIANO_SONGS } from "./builtinSongs";
import { scheduleAt, type ScheduledTask } from "./precisionTimer";
import {
  FF7RB_BUTTONS,
  neutralFf7rbControllerOutput,
  type Ff7rbControllerOutput,
  type PianoConfig,
  type PianoHand,
  type PianoNoteEvent,
  type PianoPlayState,
  type PianoSongSummary,
  type PianoStatus,
} from "./types";

const DIAG_FULL = Math.round(32767 / Math.SQRT2); // 23170 for unit-circle stick magnitude

export const PIANO_DIRECTION_MAP: Record<string, [number, number]> = {
  N: [0, -32768],
  NE: [DIAG_FULL, -DIAG_FULL],
  E: [32767, 0],
  SE: [DIAG_FULL, DIAG_FULL],
  S: [0, 32767],
  SW: [-DIAG_FULL, DIAG_FULL],
  W: [-32768, 0],
  NW: [-DIAG_FULL, -DIAG_FULL],
};

export interface ParsedPianoSong {
  id: string;
  title: string;
  isBuiltin: boolean;
  filePath?: string;
  totalNotes: number;
  durationSec: number;
  events: PianoNoteEvent[];
}

export function parsePianoCsv(
  csvText: string,
  id: string,
  title: string,
  isBuiltin: boolean,
  filePath?: string
): ParsedPianoSong {
  const lines = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new Error(`Invalid piano CSV "${title}": fewer than 2 rows.`);
  }

  const events: PianoNoteEvent[] = [];
  let cumTimeMs = 0;
  let declaredNotes = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const parts = lines[i].split(",").map((p) => p.trim());
    if (i === 0 && parts[0].toLowerCase() === "hand") {
      continue;
    }
    if (parts.length < 3) {
      throw new Error(`Invalid row ${i + 1} in "${title}": expected 3 columns.`);
    }

    const handRaw = parts[0].toUpperCase();
    if (handRaw !== "S" && handRaw !== "L" && handRaw !== "R" && handRaw !== "B") {
      throw new Error(`Invalid hand "${parts[0]}" on row ${i + 1} in "${title}".`);
    }
    const hand = handRaw as PianoHand;
    const note = parts[1].toUpperCase();
    const postDelaySec = Number(parts[2]);

    if (!Number.isFinite(postDelaySec) || postDelaySec < 0) {
      throw new Error(`Invalid delay "${parts[2]}" on row ${i + 1} in "${title}".`);
    }

    if (hand === "S") {
      declaredNotes = Math.max(0, Math.round(Number(note) || 0));
      events.push({ hand, note, postDelaySec, cumTimeMs });
      cumTimeMs += postDelaySec * 1000;
      continue;
    }

    if (hand === "B") {
      const pair = note.split("-");
      if (pair.length !== 2 || !PIANO_DIRECTION_MAP[pair[0]] || !PIANO_DIRECTION_MAP[pair[1]]) {
        throw new Error(`Invalid dual note "${note}" on row ${i + 1} in "${title}".`);
      }
    } else if (!PIANO_DIRECTION_MAP[note]) {
      throw new Error(`Invalid note direction "${note}" on row ${i + 1} in "${title}".`);
    }

    events.push({ hand, note, postDelaySec, cumTimeMs });
    cumTimeMs += postDelaySec * 1000;
  }

  let actualNotes = 0;
  for (const ev of events) {
    if (ev.hand === "L" || ev.hand === "R") actualNotes += 1;
    else if (ev.hand === "B") actualNotes += 2;
  }

  if (actualNotes === 0) {
    throw new Error(`Piano CSV "${title}" contains no playable notes.`);
  }

  return {
    id,
    title,
    isBuiltin,
    filePath,
    totalNotes: declaredNotes > 0 ? declaredNotes : actualNotes,
    durationSec: Number((cumTimeMs / 1000).toFixed(2)),
    events,
  };
}

export function computePianoHoldMs(defaultHoldMs: number, nextDelayMs: number): number {
  const clampedDefault = Math.max(35, Math.min(200, Math.round(defaultHoldMs)));
  if (!Number.isFinite(nextDelayMs) || nextDelayMs <= 0) {
    return clampedDefault;
  }
  return Math.min(clampedDefault, Math.max(35, Math.floor(nextDelayMs - 35)));
}

export function buildNoteControllerOutput(event: PianoNoteEvent): Ff7rbControllerOutput {
  const out = neutralFf7rbControllerOutput();
  if (event.hand === "L") {
    const vec = PIANO_DIRECTION_MAP[event.note];
    if (vec) {
      out.leftX = vec[0];
      out.leftY = vec[1];
    }
  } else if (event.hand === "R") {
    const vec = PIANO_DIRECTION_MAP[event.note];
    if (vec) {
      out.rightX = vec[0];
      out.rightY = vec[1];
    }
  } else if (event.hand === "B") {
    const [leftKey, rightKey] = event.note.split("-");
    const lv = PIANO_DIRECTION_MAP[leftKey];
    const rv = PIANO_DIRECTION_MAP[rightKey];
    if (lv) {
      out.leftX = lv[0];
      out.leftY = lv[1];
    }
    if (rv) {
      out.rightX = rv[0];
      out.rightY = rv[1];
    }
  }
  return out;
}

export interface PianoServiceCallbacks {
  sendController: (output: Ff7rbControllerOutput | null) => void;
  onStatusChange: () => void;
  onLog: (msg: string) => void;
  onConfigSave: () => void;
}

export const DEFAULT_PIANO_CONFIG: PianoConfig = {
  selectedSongId: "on_our_way",
  leadOffsetMs: 80,
  noteHoldMs: 90,
  autoPressCross: true,
  songStartOffsetsMs: {},
};

export class PianoService {
  private readonly songsDir: string;
  private readonly callbacks: PianoServiceCallbacks;
  private readonly songs = new Map<string, ParsedPianoSong>();
  private config: PianoConfig;

  private state: PianoPlayState = "idle";
  private activeSong: ParsedPianoSong | null = null;
  private noteIndex = 0;
  private eventCursor = 0;
  private anchorMs = 0;
  private liveAdjustMs = 0;
  private lastError: string | null = null;
  private scheduledTasks = new Set<ScheduledTask>();
  private runToken = 0;

  constructor(songsDir: string, initialConfig: Partial<PianoConfig>, callbacks: PianoServiceCallbacks) {
    this.songsDir = songsDir;
    this.callbacks = callbacks;
    this.config = {
      ...DEFAULT_PIANO_CONFIG,
      ...initialConfig,
      songStartOffsetsMs: { ...(initialConfig.songStartOffsetsMs || {}) },
    };
    this.loadSongs();
  }

  private loadSongs() {
    this.songs.clear();
    for (const item of BUILTIN_PIANO_SONGS) {
      try {
        const parsed = parsePianoCsv(item.csv, item.id, item.title, true);
        this.songs.set(parsed.id, parsed);
      } catch (err: any) {
        this.callbacks.onLog(`[piano] Failed to parse builtin ${item.id}: ${err?.message || err}`);
      }
    }

    if (fs.existsSync(this.songsDir)) {
      const files = fs.readdirSync(this.songsDir).filter((f) => f.toLowerCase().endsWith(".csv"));
      for (const file of files) {
        const fullPath = path.join(this.songsDir, file);
        try {
          const text = fs.readFileSync(fullPath, "utf8");
          const base = path.basename(file, path.extname(file));
          const id = `custom_${base.replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase()}`;
          const title = base.replace(/[_]+/g, " ").trim() || base;
          const parsed = parsePianoCsv(text, id, title, false, fullPath);
          this.songs.set(parsed.id, parsed);
        } catch (err: any) {
          this.callbacks.onLog(`[piano] Failed to parse custom ${file}: ${err?.message || err}`);
        }
      }
    }

    if (!this.songs.has(this.config.selectedSongId)) {
      const first = this.songs.keys().next().value;
      if (first) {
        this.config.selectedSongId = first;
      }
    }
  }

  isActive(): boolean {
    return this.state === "starting" || this.state === "playing";
  }

  getConfig(): PianoConfig {
    return {
      ...this.config,
      songStartOffsetsMs: { ...this.config.songStartOffsetsMs },
    };
  }

  listSongs(): PianoSongSummary[] {
    return Array.from(this.songs.values()).map((s) => ({
      id: s.id,
      title: s.title,
      isBuiltin: s.isBuiltin,
      totalNotes: s.totalNotes,
      durationSec: s.durationSec,
      startOffsetMs: this.config.songStartOffsetsMs[s.id] || 0,
    }));
  }

  importCustomCsv(sourceFilePath: string): PianoSongSummary {
    const raw = fs.readFileSync(sourceFilePath, "utf8");
    const base = path.basename(sourceFilePath, path.extname(sourceFilePath));
    const safeName = base.replace(/[^a-zA-Z0-9_.-]/g, "_");
    const id = `custom_${base.replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase()}`;
    const title = base.replace(/[_]+/g, " ").trim() || base;
    const parsed = parsePianoCsv(raw, id, title, false);

    fs.mkdirSync(this.songsDir, { recursive: true });
    const dest = path.join(this.songsDir, `${safeName}.csv`);
    fs.writeFileSync(dest, raw, "utf8");
    parsed.filePath = dest;
    this.songs.set(parsed.id, parsed);
    this.config.selectedSongId = parsed.id;
    this.callbacks.onConfigSave();
    this.callbacks.onLog(`[piano] Imported custom song: ${title} (${parsed.totalNotes} notes)`);
    this.callbacks.onStatusChange();

    return {
      id: parsed.id,
      title: parsed.title,
      isBuiltin: false,
      totalNotes: parsed.totalNotes,
      durationSec: parsed.durationSec,
      startOffsetMs: this.config.songStartOffsetsMs[parsed.id] || 0,
    };
  }

  deleteCustomSong(songId: string): boolean {
    const song = this.songs.get(songId);
    if (!song || song.isBuiltin) {
      return false;
    }
    if (this.isActive() && this.activeSong?.id === songId) {
      this.stop("aborted");
    }
    if (song.filePath && fs.existsSync(song.filePath)) {
      fs.unlinkSync(song.filePath);
    }
    this.songs.delete(songId);
    delete this.config.songStartOffsetsMs[songId];
    if (this.config.selectedSongId === songId) {
      this.config.selectedSongId = this.songs.keys().next().value || "on_our_way";
    }
    this.callbacks.onConfigSave();
    this.callbacks.onStatusChange();
    return true;
  }

  updateConfig(patch: Partial<PianoConfig>) {
    if (typeof patch.selectedSongId === "string" && this.songs.has(patch.selectedSongId)) {
      this.config.selectedSongId = patch.selectedSongId;
    }
    if (Number.isFinite(Number(patch.leadOffsetMs))) {
      this.config.leadOffsetMs = Math.max(-300, Math.min(400, Math.round(Number(patch.leadOffsetMs))));
    }
    if (Number.isFinite(Number(patch.noteHoldMs))) {
      this.config.noteHoldMs = Math.max(35, Math.min(200, Math.round(Number(patch.noteHoldMs))));
    }
    if (typeof patch.autoPressCross === "boolean") {
      this.config.autoPressCross = patch.autoPressCross;
    }
    if (patch.songStartOffsetsMs && typeof patch.songStartOffsetsMs === "object") {
      for (const [k, v] of Object.entries(patch.songStartOffsetsMs)) {
        if (Number.isFinite(Number(v))) {
          this.config.songStartOffsetsMs[k] = Math.max(-2000, Math.min(2000, Math.round(Number(v))));
        }
      }
    }
    this.callbacks.onConfigSave();
    this.callbacks.onStatusChange();
  }

  adjustLiveOffset(deltaMs: number) {
    const delta = Math.round(Number(deltaMs) || 0);
    this.liveAdjustMs = Math.max(-1500, Math.min(1500, this.liveAdjustMs + delta));
    this.callbacks.onLog(`[piano] Live offset adjusted by ${delta >= 0 ? "+" : ""}${delta}ms -> ${this.liveAdjustMs}ms`);
    this.callbacks.onStatusChange();
  }

  saveSongOffset(songId?: string) {
    const targetId = songId || this.activeSong?.id || this.config.selectedSongId;
    if (!targetId) return;
    const base = this.config.songStartOffsetsMs[targetId] || 0;
    this.config.songStartOffsetsMs[targetId] = Math.max(-2000, Math.min(2000, base + this.liveAdjustMs));
    this.liveAdjustMs = 0;
    this.callbacks.onConfigSave();
    this.callbacks.onLog(
      `[piano] Saved offset for ${targetId}: ${this.config.songStartOffsetsMs[targetId]}ms`
    );
    this.callbacks.onStatusChange();
  }

  private clearTasks() {
    for (const task of this.scheduledTasks) {
      task.cancel();
    }
    this.scheduledTasks.clear();
  }

  private trackTask(task: ScheduledTask) {
    this.scheduledTasks.add(task);
    return task;
  }

  start(songId?: string) {
    const targetId = songId || this.config.selectedSongId;
    const song = this.songs.get(targetId);
    if (!song) {
      this.lastError = `Song not found: ${targetId}`;
      this.callbacks.onStatusChange();
      throw new Error(this.lastError);
    }

    this.clearTasks();
    this.runToken += 1;
    const token = this.runToken;

    this.config.selectedSongId = song.id;
    this.activeSong = song;
    this.noteIndex = 0;
    this.eventCursor = 0;
    this.liveAdjustMs = 0;
    this.lastError = null;
    this.state = "starting";
    this.callbacks.onLog(`[piano] Starting "${song.title}" (${song.totalNotes} notes, ${song.durationSec}s)`);
    this.callbacks.onStatusChange();

    const beginTimeline = () => {
      if (this.runToken !== token) return;
      this.anchorMs = performance.now();
      this.state = "playing";
      this.callbacks.onStatusChange();
      this.scheduleNextEvent(token);
    };

    if (this.config.autoPressCross) {
      const down = neutralFf7rbControllerOutput();
      down.buttons = FF7RB_BUTTONS.CROSS;
      this.callbacks.sendController(down);
      const releaseTask = this.trackTask(
        scheduleAt(performance.now() + 85, () => {
          this.scheduledTasks.delete(releaseTask);
          if (this.runToken !== token) return;
          this.callbacks.sendController(neutralFf7rbControllerOutput());
          beginTimeline();
        })
      );
    } else {
      beginTimeline();
    }
  }

  private scheduleNextEvent(token: number) {
    if (this.runToken !== token || !this.activeSong) return;

    while (
      this.eventCursor < this.activeSong.events.length &&
      this.activeSong.events[this.eventCursor].hand === "S"
    ) {
      this.eventCursor += 1;
    }

    if (this.eventCursor >= this.activeSong.events.length) {
      this.callbacks.sendController(null);
      this.state = "finished";
      this.callbacks.onLog(`[piano] Finished "${this.activeSong.title}"`);
      this.callbacks.onStatusChange();
      return;
    }

    const ev = this.activeSong.events[this.eventCursor];
    const songOffset = this.config.songStartOffsetsMs[this.activeSong.id] || 0;
    const targetMs =
      this.anchorMs +
      ev.cumTimeMs -
      this.config.leadOffsetMs +
      songOffset +
      this.liveAdjustMs;

    const pressTask = this.trackTask(
      scheduleAt(targetMs, () => {
        this.scheduledTasks.delete(pressTask);
        if (this.runToken !== token || !this.activeSong) return;

        const out = buildNoteControllerOutput(ev);
        this.callbacks.sendController(out);
        this.noteIndex += ev.hand === "B" ? 2 : 1;

        const holdMs = computePianoHoldMs(this.config.noteHoldMs, ev.postDelaySec * 1000);
        const releaseTask = this.trackTask(
          scheduleAt(performance.now() + holdMs, () => {
            this.scheduledTasks.delete(releaseTask);
            if (this.runToken !== token) return;
            this.callbacks.sendController(neutralFf7rbControllerOutput());
          })
        );

        this.eventCursor += 1;
        this.scheduleNextEvent(token);
      })
    );
  }

  stop(reason: "idle" | "aborted" = "idle") {
    const wasActive = this.isActive();
    this.runToken += 1;
    this.clearTasks();
    if (wasActive) {
      this.callbacks.sendController(null);
      this.state = reason;
      this.callbacks.onLog(`[piano] Stopped (${reason})`);
      this.callbacks.onStatusChange();
    } else if (this.state !== reason && reason === "idle") {
      this.state = "idle";
      this.callbacks.onStatusChange();
    }
  }

  getStatus(): PianoStatus {
    const song = this.activeSong || this.songs.get(this.config.selectedSongId) || null;
    const elapsedSec =
      this.isActive() && this.anchorMs > 0
        ? Math.max(0, Number(((performance.now() - this.anchorMs) / 1000).toFixed(1)))
        : 0;
    return {
      state: this.state,
      songId: song?.id || "",
      songTitle: song?.title || "",
      noteIndex: this.noteIndex,
      totalNotes: song?.totalNotes || 0,
      elapsedSec,
      durationSec: song?.durationSec || 0,
      leadOffsetMs: this.config.leadOffsetMs,
      songStartOffsetMs: song ? this.config.songStartOffsetsMs[song.id] || 0 : 0,
      liveAdjustMs: this.liveAdjustMs,
      lastError: this.lastError,
      config: this.getConfig(),
      songs: this.listSongs(),
    };
  }
}
