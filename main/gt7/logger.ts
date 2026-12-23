import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  type WriteStream,
} from "node:fs";
import path from "node:path";

const MAX_LOG_FILES = 10;
const MAX_RECENT_LINES = 150;
const LOG_PREFIX = "gt7-";
const LOG_SUFFIX = ".log";

const pad = (value: number, len = 2) => String(value).padStart(len, "0");

const formatFileStamp = (date: Date) => {
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
};

const formatLineStamp = (date: Date) => {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
    date.getSeconds()
  )}.${pad(date.getMilliseconds(), 3)}`;
};

const rotateOldLogs = (logsDir: string) => {
  try {
    const files = readdirSync(logsDir)
      .filter((name) => name.startsWith(LOG_PREFIX) && name.endsWith(LOG_SUFFIX))
      .map((name) => {
        const fullPath = path.join(logsDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          // ignore
        }
        return { fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of files.slice(MAX_LOG_FILES - 1)) {
      try {
        unlinkSync(stale.fullPath);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
};

export class Gt7DiagnosticLogger {
  private readonly logsDir: string;
  private readonly filePath: string;
  private stream: WriteStream | null = null;
  private readonly recentLines: string[] = [];

  constructor(baseDir: string) {
    this.logsDir = path.join(baseDir, "logs");
    if (!existsSync(this.logsDir)) {
      mkdirSync(this.logsDir, { recursive: true });
    }
    rotateOldLogs(this.logsDir);
    this.filePath = path.join(
      this.logsDir,
      `${LOG_PREFIX}${formatFileStamp(new Date())}${LOG_SUFFIX}`
    );
    this.stream = createWriteStream(this.filePath, {
      flags: "a",
      encoding: "utf8",
    });
    this.stream.on("error", () => {
      // avoid unhandled stream errors crashing Electron main
    });
    this.info("logger", `Diagnostic log initialized: ${this.filePath}`);
  }

  private write(
    level: "INFO" | "WARN" | "ERROR" | "TRACE",
    tag: string,
    message: string,
    data?: unknown
  ) {
    const stamp = formatLineStamp(new Date());
    let serializedData = "";
    if (data !== undefined) {
      try {
        serializedData = ` ${JSON.stringify(data)}`;
      } catch {
        serializedData = ` [UnserializableData]`;
      }
    }
    const line = `[${stamp}] [${level}] [${tag}] ${message}${serializedData}`;
    if (this.stream && !this.stream.destroyed) {
      this.stream.write(`${line}\n`);
    }

    if (level !== "TRACE") {
      this.recentLines.push(line);
      if (this.recentLines.length > MAX_RECENT_LINES) {
        this.recentLines.splice(0, this.recentLines.length - MAX_RECENT_LINES);
      }
    }
  }

  info(tag: string, message: string, data?: unknown) {
    this.write("INFO", tag, message, data);
  }

  warn(tag: string, message: string, data?: unknown) {
    this.write("WARN", tag, message, data);
  }

  error(tag: string, message: string, data?: unknown) {
    this.write("ERROR", tag, message, data);
  }

  trace(tag: string, data: Record<string, unknown>) {
    this.write("TRACE", tag, "", data);
  }

  getRecentLines(): string[] {
    return [...this.recentLines];
  }

  getLogFilePath(): string {
    return this.filePath;
  }

  getLogsDir(): string {
    return this.logsDir;
  }

  close() {
    if (this.stream) {
      try {
        this.stream.end();
      } catch {
        // ignore
      }
      this.stream = null;
    }
  }
}
