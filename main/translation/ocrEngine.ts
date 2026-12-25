import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OcrEngineMode, OcrLine, OcrModelTier, OcrResult } from "./types";

function getPngDimensions(pngBuffer: Buffer): { width: number; height: number } {
  // PNG signature (8) + length (4) + "IHDR" (4) + width (4 BE) + height (4 BE)
  if (pngBuffer.length >= 24 && pngBuffer[0] === 0x89 && pngBuffer[1] === 0x50) {
    const width = pngBuffer.readUInt32BE(16);
    const height = pngBuffer.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }
  return { width: 1, height: 1 };
}

function bufferToArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

const WINRT_HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function AwaitOp($winRtTask, $resultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($resultType)
  $netTask = $asTask.Invoke($null, @($winRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
$engines = @{}
function GetEngine($langHint) {
  $tag = if ($langHint -match '^ja') { 'ja' } elseif ($langHint -match '^zh') { 'zh-Hans-CN' } else { 'en-US' }
  if ($engines.ContainsKey($tag)) { return $engines[$tag] }
  $lang = New-Object Windows.Globalization.Language($tag)
  $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  if (-not $eng) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $eng) { throw "No WinRT OCR engine available for $tag" }
  $engines[$tag] = $eng
  return $eng
}
[Console]::Out.WriteLine('READY')
while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $bytes = [System.IO.File]::ReadAllBytes($req.path)
    $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $writer = New-Object Windows.Storage.Streams.DataWriter($stream)
    $writer.WriteBytes($bytes)
    $null = AwaitOp ($writer.StoreAsync()) ([uint32])
    $null = AwaitOp ($writer.FlushAsync()) ([bool])
    $writer.DetachStream() | Out-Null
    $stream.Seek(0)
    $decoder = AwaitOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = AwaitOp ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $w = [double]$bitmap.PixelWidth
    $h = [double]$bitmap.PixelHeight
    $eng = GetEngine $req.lang
    $res = AwaitOp ($eng.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $outLines = @()
    foreach ($ol in $res.Lines) {
      $minX = 1e9; $minY = 1e9; $maxX = 0.0; $maxY = 0.0
      foreach ($wd in $ol.Words) {
        $r = $wd.BoundingRect
        if ($r.X -lt $minX) { $minX = $r.X }
        if ($r.Y -lt $minY) { $minY = $r.Y }
        if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
        if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
      }
      if ($maxX -gt $minX -and $maxY -gt $minY -and $w -gt 0 -and $h -gt 0) {
        $outLines += @{
          text = $ol.Text
          confidence = 0.9
          box = @{
            x = [math]::Round($minX / $w, 4)
            y = [math]::Round($minY / $h, 4)
            width = [math]::Round(($maxX - $minX) / $w, 4)
            height = [math]::Round(($maxY - $minY) / $h, 4)
          }
        }
      }
    }
    $stream.Dispose()
    $json = @{ ok = $true; lines = $outLines } | ConvertTo-Json -Compress -Depth 6
    [Console]::Out.WriteLine($json)
  } catch {
    $errJson = @{ ok = $false; error = $_.Exception.Message; lines = @() } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($errJson)
  }
}
`;

export interface OcrEngineState {
  backend: "paddle" | "winrt" | "none";
  modelTier: OcrModelTier;
  ready: boolean;
  initializing: boolean;
  error: string | null;
}

class OcrEngine {
  private paddleService: any = null;
  private paddleModelTier: OcrModelTier = "v6_tiny";
  private activeBackend: "paddle" | "winrt" | "none" = "none";
  private ready = false;
  private initializing = false;
  private lastError: string | null = null;
  private queue: Promise<void> = Promise.resolve();

  // WinRT fallback worker
  private winrtProc: ChildProcessWithoutNullStreams | null = null;
  private winrtReadyPromise: Promise<void> | null = null;
  private winrtStdoutBuf = "";
  private winrtPendingResolve: ((val: string) => void) | null = null;
  private winrtPendingReject: ((err: Error) => void) | null = null;
  private tmpPngPath = path.join(os.tmpdir(), `peasyo_ocr_${process.pid}.png`);

  public getState(): OcrEngineState {
    return {
      backend: this.activeBackend,
      modelTier: this.paddleModelTier,
      ready: this.ready,
      initializing: this.initializing,
      error: this.lastError,
    };
  }

  private async enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private resolvePaddlePreset(mod: any, tier: OcrModelTier): any {
    switch (tier) {
      case "v6_small":
        return mod.V6_SMALL_MODEL || mod.V6_TINY_MODEL;
      case "v5_en":
        return mod.V5_EN_MOBILE_MODEL || mod.V6_TINY_MODEL;
      case "v3_ja":
        return mod.V3_JAPANESE_MOBILE_MODEL || mod.V6_TINY_MODEL;
      case "v6_tiny":
      default:
        return mod.V6_TINY_MODEL;
    }
  }

  private async initPaddle(modelTier: OcrModelTier): Promise<void> {
    if (this.paddleService && this.paddleModelTier === modelTier && this.activeBackend === "paddle" && this.ready) {
      return;
    }

    if (this.paddleService) {
      try {
        await this.paddleService.destroy();
      } catch {
        // ignore destroy errors
      }
      this.paddleService = null;
    }

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const paddleMod = require("ppu-paddle-ocr");
    const preset = this.resolvePaddlePreset(paddleMod, modelTier);
    const service = new paddleMod.PaddleOcrService({
      model: preset,
      debugging: {
        debug: false,
        verbose: false,
      },
    });
    await service.initialize();
    this.paddleService = service;
    this.paddleModelTier = modelTier;
    this.activeBackend = "paddle";
    this.ready = true;
    this.lastError = null;
  }

  private async ensureWinrtHelper(): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("Windows OCR is only supported on Windows.");
    }
    if (this.winrtProc && this.winrtReadyPromise) {
      await this.winrtReadyPromise;
      return;
    }

    const encoded = Buffer.from(WINRT_HELPER_SCRIPT, "utf16le").toString("base64");
    const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.winrtProc = proc;
    this.winrtStdoutBuf = "";

    this.winrtReadyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Timed out starting Windows OCR helper."));
        }
      }, 15_000);

      proc.stdout.on("data", (chunk: Buffer) => {
        this.winrtStdoutBuf += chunk.toString("utf8");
        let nlIdx = this.winrtStdoutBuf.indexOf("\n");
        while (nlIdx >= 0) {
          const line = this.winrtStdoutBuf.slice(0, nlIdx).trim();
          this.winrtStdoutBuf = this.winrtStdoutBuf.slice(nlIdx + 1);
          nlIdx = this.winrtStdoutBuf.indexOf("\n");
          if (!line) continue;

          if (!settled && line === "READY") {
            settled = true;
            clearTimeout(timeout);
            resolve();
            continue;
          }

          if (this.winrtPendingResolve) {
            const cb = this.winrtPendingResolve;
            this.winrtPendingResolve = null;
            this.winrtPendingReject = null;
            cb(line);
          }
        }
      });

      proc.on("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`Windows OCR helper exited with code ${code}`));
        }
        if (this.winrtPendingReject) {
          const cb = this.winrtPendingReject;
          this.winrtPendingResolve = null;
          this.winrtPendingReject = null;
          cb(new Error(`Windows OCR helper exited with code ${code}`));
        }
        this.winrtProc = null;
        this.winrtReadyPromise = null;
      });

      proc.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(err);
        }
      });
    });

    await this.winrtReadyPromise;
    this.activeBackend = "winrt";
    this.ready = true;
    this.lastError = null;
  }

  private async runPaddle(pngBuffer: Buffer): Promise<OcrLine[]> {
    const { width, height } = getPngDimensions(pngBuffer);
    const result = await this.paddleService.recognize(bufferToArrayBuffer(pngBuffer));
    const lines: OcrLine[] = [];

    if (Array.isArray(result?.lines)) {
      for (const wordGroup of result.lines) {
        if (!Array.isArray(wordGroup) || wordGroup.length === 0) continue;
        const text = wordGroup
          .map((w: any) => String(w?.text || "").trim())
          .filter(Boolean)
          .join(" ");
        if (!text) continue;

        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = 0;
        let maxY = 0;
        let confSum = 0;
        let confCount = 0;

        for (const w of wordGroup) {
          const b = w?.box;
          if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
            if (b.x < minX) minX = b.x;
            if (b.y < minY) minY = b.y;
            if (b.x + (b.width || 0) > maxX) maxX = b.x + (b.width || 0);
            if (b.y + (b.height || 0) > maxY) maxY = b.y + (b.height || 0);
          }
          if (Number.isFinite(w?.confidence)) {
            confSum += Number(w.confidence);
            confCount += 1;
          }
        }

        const nx = Number.isFinite(minX) ? Math.max(0, minX / width) : 0;
        const ny = Number.isFinite(minY) ? Math.max(0, minY / height) : 0;
        const nw = maxX > minX ? Math.min(1 - nx, (maxX - minX) / width) : 1;
        const nh = maxY > minY ? Math.min(1 - ny, (maxY - minY) / height) : 1;

        lines.push({
          text,
          confidence: confCount > 0 ? confSum / confCount : 0.9,
          box: { x: nx, y: ny, width: nw, height: nh },
        });
      }
    }

    return lines;
  }

  private async runWinrt(pngBuffer: Buffer, sourceLang: string): Promise<OcrLine[]> {
    await this.ensureWinrtHelper();
    fs.writeFileSync(this.tmpPngPath, pngBuffer);
    const proc = this.winrtProc;
    if (!proc) {
      throw new Error("Windows OCR helper is unavailable.");
    }

    const rawLine = await new Promise<string>((resolve, reject) => {
      this.winrtPendingResolve = resolve;
      this.winrtPendingReject = reject;
      const payload = JSON.stringify({ path: this.tmpPngPath, lang: sourceLang || "en" });
      proc.stdin.write(`${payload}\n`, "utf8");
    });

    const parsed = JSON.parse(rawLine);
    if (!parsed?.ok) {
      throw new Error(parsed?.error || "Windows OCR recognition failed.");
    }
    return Array.isArray(parsed.lines) ? parsed.lines : [];
  }

  private async ensureBackend(engineMode: OcrEngineMode, modelTier: OcrModelTier): Promise<"paddle" | "winrt"> {
    if (engineMode === "winrt") {
      await this.ensureWinrtHelper();
      return "winrt";
    }

    if (engineMode === "paddle") {
      await this.initPaddle(modelTier);
      return "paddle";
    }

    // Auto mode: prefer PP-OCR, fall back to WinRT on Windows
    try {
      await this.initPaddle(modelTier);
      return "paddle";
    } catch (paddleErr: any) {
      const paddleMsg = paddleErr?.message || String(paddleErr);
      if (process.platform === "win32") {
        try {
          await this.ensureWinrtHelper();
          this.lastError = `PP-OCR fallback to Windows OCR: ${paddleMsg}`;
          return "winrt";
        } catch (winrtErr: any) {
          throw new Error(`PP-OCR failed (${paddleMsg}); Windows OCR failed (${winrtErr?.message || winrtErr})`);
        }
      }
      throw paddleErr;
    }
  }

  public async warmup(engineMode: OcrEngineMode = "auto", modelTier: OcrModelTier = "v6_tiny"): Promise<OcrEngineState> {
    return this.enqueue(async () => {
      this.initializing = true;
      this.lastError = null;
      try {
        await this.ensureBackend(engineMode, modelTier);
      } catch (err: any) {
        this.ready = false;
        this.activeBackend = "none";
        this.lastError = err?.message || String(err);
      } finally {
        this.initializing = false;
      }
      return this.getState();
    });
  }

  public async recognizePng(
    pngBuffer: Buffer,
    sourceLang: string,
    engineMode: OcrEngineMode = "auto",
    modelTier: OcrModelTier = "v6_tiny"
  ): Promise<OcrResult> {
    return this.enqueue(async () => {
      const started = performance.now();
      try {
        const backend = await this.ensureBackend(engineMode, modelTier);
        const lines =
          backend === "paddle"
            ? await this.runPaddle(pngBuffer)
            : await this.runWinrt(pngBuffer, sourceLang);
        return {
          lines,
          backend,
          ocrMs: Math.round(performance.now() - started),
        };
      } catch (err: any) {
        const msg = err?.message || String(err);
        this.lastError = msg;
        return {
          lines: [],
          backend: this.activeBackend,
          ocrMs: Math.round(performance.now() - started),
          error: msg,
        };
      }
    });
  }

  public async destroy(): Promise<void> {
    if (this.paddleService) {
      try {
        await this.paddleService.destroy();
      } catch {
        // ignore
      }
      this.paddleService = null;
    }
    if (this.winrtProc) {
      try {
        this.winrtProc.stdin.end();
        this.winrtProc.kill();
      } catch {
        // ignore
      }
      this.winrtProc = null;
      this.winrtReadyPromise = null;
    }
    try {
      if (fs.existsSync(this.tmpPngPath)) {
        fs.unlinkSync(this.tmpPngPath);
      }
    } catch {
      // ignore
    }
    this.ready = false;
    this.activeBackend = "none";
  }
}

export const ocrEngine = new OcrEngine();
