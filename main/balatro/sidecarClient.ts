import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timer: NodeJS.Timeout;
}

const REQUEST_TIMEOUT_MS = 10000;

export function resolveBalatroSidecarPath(): string | null {
  const isWindows = process.platform === "win32";
  const binName = isWindows ? "balatro-daemon.exe" : "balatro-daemon";
  const targetKey = `${process.platform}-${process.arch}`;

  const candidates = [
    String(process.env.PEASYO_BALATRO_SIDECAR_PATH || "").trim(),
    path.resolve(String(process.resourcesPath || ""), "balatro-sidecar", targetKey, binName),
    path.resolve(process.cwd(), "resources", "balatro-sidecar", targetKey, binName),
    path.resolve(process.cwd(), "balatro-sidecar", "target", "release", binName),
    path.resolve(process.cwd(), "balatro-sidecar", "target", "debug", binName),
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) {
      return p;
    }
  }
  return null;
}

export class BalatroSidecarClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private resolvedPath: string | null = null;
  private onUnexpectedExit?: (code: number | null) => void;

  constructor(onUnexpectedExit?: (code: number | null) => void) {
    this.onUnexpectedExit = onUnexpectedExit;
  }

  getBinaryPath(): string | null {
    return this.resolvedPath;
  }

  isRunning(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  async start(): Promise<void> {
    if (this.isRunning()) {
      return;
    }

    const binPath = resolveBalatroSidecarPath();
    if (!binPath) {
      throw new Error(
        "balatro-daemon binary not found. Run `yarn build:sidecar` or check packaged resources/balatro-sidecar."
      );
    }

    this.resolvedPath = binPath;
    const proc = spawn(binPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;

    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        const id = Number(msg.id);
        const req = this.pending.get(id);
        if (!req) return;
        this.pending.delete(id);
        clearTimeout(req.timer);
        if (msg.error) {
          req.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          req.resolve(msg.result);
        }
      } catch {
        // Ignore malformed stdout line
      }
    });

    proc.on("exit", (code) => {
      this.cleanupPending(new Error(`balatro-daemon exited (code=${code})`));
      this.proc = null;
      this.rl?.close();
      this.rl = null;
      this.onUnexpectedExit?.(code);
    });

    proc.on("error", (err) => {
      this.cleanupPending(err);
    });

    await this.call("ping", {});
  }

  async call(method: string, params: Record<string, any> = {}): Promise<any> {
    if (!this.proc || this.proc.killed) {
      throw new Error("balatro-daemon is not running.");
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Sidecar RPC timeout: ${method}`));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(payload, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  stop(): void {
    const proc = this.proc;
    this.proc = null;
    this.rl?.close();
    this.rl = null;
    this.cleanupPending(new Error("balatro-daemon stopped"));
    if (proc && !proc.killed) {
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
  }

  private cleanupPending(err: Error) {
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }
}
