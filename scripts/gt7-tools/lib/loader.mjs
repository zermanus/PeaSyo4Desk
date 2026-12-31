import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, "../../..");
export const GT7_SRC_DIR = path.join(REPO_ROOT, "main", "gt7");

/**
 * Resolves the peasyo4desk gt7-autopilot data directory.
 * Override via GT7_AUTOPILOT_DIR env var if stored elsewhere.
 */
export function getAutopilotDir() {
  if (process.env.GT7_AUTOPILOT_DIR) {
    return path.resolve(process.env.GT7_AUTOPILOT_DIR);
  }
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "peasyo4desk", "gt7-autopilot");
  }
  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "peasyo4desk",
      "gt7-autopilot"
    );
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "peasyo4desk", "gt7-autopilot");
}

export function getProfilesDir() {
  return path.join(getAutopilotDir(), "profiles");
}

export function getLogsDir() {
  return path.join(getAutopilotDir(), "logs");
}

export function getModelsDir() {
  return path.join(getAutopilotDir(), "models");
}

/**
 * Transpiles and loads main/gt7/*.ts modules in-memory using the repo's
 * existing TypeScript devDependency (zero disk artifacts).
 */
export function loadGt7Modules() {
  const cache = new Map();

  function load(relName) {
    const clean = relName.endsWith(".ts") ? relName : `${relName}.ts`;
    const file = path.join(GT7_SRC_DIR, clean);
    if (cache.has(file)) {
      return cache.get(file).exports;
    }
    const src = fs.readFileSync(file, "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
      fileName: file,
    });
    const mod = { exports: {} };
    cache.set(file, mod);
    const localRequire = (req) => {
      if (req.startsWith("./")) {
        return load(req.slice(2));
      }
      return require(req);
    };
    const fn = new Function(
      "require",
      "module",
      "exports",
      "__filename",
      "__dirname",
      out.outputText
    );
    fn(localRequire, mod, mod.exports, file, path.dirname(file));
    return mod.exports;
  }

  return {
    controller: load("controller"),
    trajectory: load("trajectory"),
    residualMlp: load("residualMlp"),
    types: load("types"),
  };
}

/**
 * Lists all saved TrackProfile JSON files sorted newest first.
 */
export function listProfileFiles(dir = getProfilesDir()) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const fullPath = path.join(dir, f);
      const stat = fs.statSync(fullPath);
      return { name: f, path: fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Finds a profile file by full path, exact filename, or case-insensitive substring (e.g. "s5", "ia10").
 */
export function findProfilePath(query, dir = getProfilesDir()) {
  if (!query) {
    const files = listProfileFiles(dir);
    return files.length > 0 ? files[0].path : null;
  }
  if (fs.existsSync(query) && fs.statSync(query).isFile()) {
    return path.resolve(query);
  }
  const files = listProfileFiles(dir);
  const q = query.toLowerCase().replace(/\.json$/i, "");
  const exact = files.find(
    (f) => f.name.toLowerCase().replace(/\.json$/i, "") === q
  );
  if (exact) return exact.path;
  // Prefer license-<query>-* match so "s1" does not accidentally hit "s10"
  const token = files.find((f) => {
    const stem = f.name.toLowerCase();
    return (
      stem.includes(`-${q}-`) ||
      stem.startsWith(`${q}-`) ||
      stem.includes(`license-${q}-`) ||
      stem.endsWith(`-${q}.json`)
    );
  });
  if (token) return token.path;
  const partial = files.find((f) => f.name.toLowerCase().includes(q));
  return partial ? partial.path : null;
}

export function loadProfile(query, dir = getProfilesDir()) {
  const filePath = findProfilePath(query, dir);
  if (!filePath) {
    throw new Error(`TrackProfile not found for query "${query}" in ${dir}`);
  }
  return {
    path: filePath,
    profile: JSON.parse(fs.readFileSync(filePath, "utf8")),
  };
}

/**
 * Lists GT7 diagnostic log files sorted newest first.
 */
export function listLogFiles(dir = getLogsDir()) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".log"))
    .map((f) => {
      const fullPath = path.join(dir, f);
      const stat = fs.statSync(fullPath);
      return { name: f, path: fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function findLogPath(query, dir = getLogsDir()) {
  if (!query || query === "latest") {
    const files = listLogFiles(dir);
    return files.length > 0 ? files[0].path : null;
  }
  if (fs.existsSync(query) && fs.statSync(query).isFile()) {
    return path.resolve(query);
  }
  const files = listLogFiles(dir);
  const q = query.toLowerCase();
  const match = files.find((f) => f.name.toLowerCase().includes(q));
  return match ? match.path : null;
}

/**
 * Parses CLI flags: --key value, --key=value, --flag (boolean true).
 */
export function parseArgs(argv = process.argv.slice(2)) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx !== -1) {
        const k = tok.slice(2, eqIdx);
        args[k] = tok.slice(eqIdx + 1);
      } else {
        const k = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          args[k] = next;
          i += 1;
        } else {
          args[k] = true;
        }
      }
    } else {
      args._.push(tok);
    }
  }
  return args;
}

/**
 * Parses GT7 diagnostic log timestamp [HH:MM:SS.mmm] into milliseconds of day.
 */
export function parseLogTimestampMs(line) {
  const m = line.match(/^\[(\d+):(\d+):(\d+)\.(\d+)\]/);
  if (!m) return 0;
  return ((+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000) + +m[4];
}

/**
 * Ordinary least squares solver via Gaussian elimination with partial pivoting.
 */
export function solveOls(rows, featFn, yFn) {
  if (!rows || rows.length === 0) {
    return { coef: [], r2: 0, rmse: 0 };
  }
  const k = featFn(rows[0]).length;
  const A = Array.from({ length: k }, () => new Array(k).fill(0));
  const B = new Array(k).fill(0);
  let my = 0;
  for (const r of rows) {
    const x = featFn(r);
    const y = yFn(r);
    my += y;
    for (let i = 0; i < k; i += 1) {
      B[i] += x[i] * y;
      for (let j = 0; j < k; j += 1) {
        A[i][j] += x[i] * x[j];
      }
    }
  }
  my /= rows.length;
  // Ridge regularization tiny epsilon for numerical safety
  for (let i = 0; i < k; i += 1) A[i][i] += 1e-9;
  for (let i = 0; i < k; i += 1) {
    let maxRow = i;
    for (let m = i + 1; m < k; m += 1) {
      if (Math.abs(A[m][i]) > Math.abs(A[maxRow][i])) maxRow = m;
    }
    [A[i], A[maxRow]] = [A[maxRow], A[i]];
    [B[i], B[maxRow]] = [B[maxRow], B[i]];
    const piv = A[i][i];
    if (Math.abs(piv) < 1e-12) continue;
    for (let j = i; j < k; j += 1) A[i][j] /= piv;
    B[i] /= piv;
    for (let m = 0; m < k; m += 1) {
      if (m === i) continue;
      const f = A[m][i];
      for (let j = i; j < k; j += 1) A[m][j] -= f * A[i][j];
      B[m] -= f * B[i];
    }
  }
  let sse = 0;
  let sst = 0;
  for (const r of rows) {
    const x = featFn(r);
    const y = yFn(r);
    let yh = 0;
    for (let i = 0; i < k; i += 1) yh += B[i] * x[i];
    sse += (y - yh) ** 2;
    sst += (y - my) ** 2;
  }
  return {
    coef: B,
    r2: sst > 1e-12 ? 1 - sse / sst : 0,
    rmse: Math.sqrt(sse / rows.length),
  };
}
