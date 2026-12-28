const { execSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// Normalize Windows drive-letter casing so Next.js does not load duplicate React modules.
const root = fs.realpathSync.native(path.resolve(__dirname, ".."));

function detectBranch() {
  try {
    const raw = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!raw || raw === "HEAD" || raw === "main" || raw === "master") {
      return "";
    }
    return raw.replace(/[^a-zA-Z0-9._-]/g, "-");
  } catch {
    return "";
  }
}

function ensureNativeAddon() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    return;
  }
  const addonPath = path.join(
    root,
    "native-player",
    "bin",
    "peasyo-native-player.win32-x64-msvc.node"
  );
  if (fs.existsSync(addonPath)) {
    return;
  }
  console.log("[build-branch] Native addon missing, building native-player...");
  const buildScript = path.join(root, "native-player", "build.ps1");
  const res = spawnSync(
    "powershell",
    ["-ExecutionPolicy", "Bypass", "-File", buildScript],
    {
      cwd: root,
      stdio: "inherit",
    }
  );
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

function runBin(binName, args) {
  const isWin = process.platform === "win32";
  const binPath = path.join(
    root,
    "node_modules",
    ".bin",
    isWin ? `${binName}.cmd` : binName
  );
  const binDir = path.join(root, "node_modules", ".bin");
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
  const currentPath = process.env[pathKey] || "";
  const res = spawnSync(binPath, args, {
    cwd: root,
    stdio: "inherit",
    shell: isWin,
    env: {
      ...process.env,
      [pathKey]: `${binDir}${path.delimiter}${currentPath}`,
      ELECTRON_BUILDER_ALLOW_UNRESOLVED_DEPENDENCIES: "true",
    },
  });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

const branch = detectBranch();
const extraArgs = process.argv.slice(2);

console.log(
  branch
    ? `[build-branch] Building for branch suffix: -${branch}`
    : `[build-branch] Building with default artifact names`
);

ensureNativeAddon();
runBin("nextron", ["build", "--no-pack"]);

const builderArgs = [...extraArgs];
if (branch) {
  // Pass literal ${...} tokens so electron-builder expands them itself.
  builderArgs.push(
    `-c.win.artifactName=\${productName}-\${version}-\${os}-${branch}.\${ext}`,
    `-c.nsis.artifactName=\${productName}-Setup-\${version}-${branch}.\${ext}`
  );
}

runBin("electron-builder", builderArgs);
