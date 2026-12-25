#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");
const sidecarDir = path.join(repoRoot, "balatro-sidecar");
const manifestPath = path.join(sidecarDir, "Cargo.toml");
const assetsSrcDir = path.join(sidecarDir, "assets");
const resourcesSidecarRoot = path.join(repoRoot, "resources", "balatro-sidecar");

const isWindows = process.platform === "win32";
const binaryName = isWindows ? "balatro-daemon.exe" : "balatro-daemon";
const targetKey = `${process.platform}-${process.arch}`;
const destBinDir = path.join(resourcesSidecarRoot, targetKey);
const destAssetsDir = path.join(resourcesSidecarRoot, "assets");

const args = process.argv.slice(2);
const skipIfMissingCargo =
  args.includes("--skip-if-missing-cargo") &&
  String(process.env.PEASYO_SKIP_SIDECAR_BUILD || "").trim() === "1";

function findCargo() {
  const candidates = [];
  if (process.env.CARGO) {
    candidates.push(process.env.CARGO);
  }
  candidates.push(isWindows ? "cargo.exe" : "cargo");
  candidates.push(path.join(os.homedir(), ".cargo", "bin", isWindows ? "cargo.exe" : "cargo"));

  for (const candidate of candidates) {
    const res = spawnSync(candidate, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (res.status === 0 && !res.error) {
      return candidate;
    }
  }
  return null;
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) {
    return;
  }
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function main() {
  if (!fs.existsSync(manifestPath)) {
    console.error(`[build-balatro-sidecar] Missing manifest: ${manifestPath}`);
    process.exit(1);
  }

  const cargo = findCargo();
  if (!cargo) {
    if (skipIfMissingCargo) {
      console.warn(
        "[build-balatro-sidecar] cargo not found, skipping because PEASYO_SKIP_SIDECAR_BUILD=1."
      );
      return;
    }
    console.error(
      "[build-balatro-sidecar] cargo not found on PATH or ~/.cargo/bin. Install Rust (rustup) first."
    );
    process.exit(1);
  }

  const cargoBinDir = path.join(os.homedir(), ".cargo", "bin");
  const env = { ...process.env };
  if (fs.existsSync(cargoBinDir)) {
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
    env[pathKey] = `${cargoBinDir}${path.delimiter}${env[pathKey] || ""}`;
  }

  console.log(`[build-balatro-sidecar] Building balatro-daemon (release) using ${cargo}...`);
  const build = spawnSync(
    cargo,
    ["build", "--release", "--manifest-path", manifestPath, "--bin", "balatro-daemon"],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env,
      windowsHide: true,
    }
  );

  if (build.error) {
    console.error(`[build-balatro-sidecar] Failed to execute cargo: ${build.error.message}`);
    process.exit(1);
  }
  if (build.status !== 0) {
    process.exit(build.status || 1);
  }

  const builtBin = path.join(sidecarDir, "target", "release", binaryName);
  if (!fs.existsSync(builtBin)) {
    console.error(`[build-balatro-sidecar] Expected binary not found: ${builtBin}`);
    process.exit(1);
  }

  fs.mkdirSync(destBinDir, { recursive: true });
  const destBin = path.join(destBinDir, binaryName);
  fs.copyFileSync(builtBin, destBin);
  if (!isWindows) {
    fs.chmodSync(destBin, 0o755);
  }
  console.log(`[build-balatro-sidecar] Copied binary -> ${destBin}`);

  if (fs.existsSync(assetsSrcDir)) {
    copyDirRecursive(assetsSrcDir, destAssetsDir);
    console.log(`[build-balatro-sidecar] Copied assets -> ${destAssetsDir}`);
  }
}

main();
