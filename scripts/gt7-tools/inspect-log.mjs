import fs from "node:fs";
import { findLogPath, loadProfile, parseArgs, parseLogTimestampMs } from "./lib/loader.mjs";

const args = parseArgs();
const logPath = findLogPath(args.log || args._[0] || "latest");
if (!logPath) {
  console.error("No GT7 diagnostic log found.");
  process.exit(1);
}

const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
let profile = null;
if (args.profile) {
  profile = loadProfile(args.profile).profile;
}

console.log(`Log: ${logPath} (${lines.length} lines)`);

const attempts = [];
let curAttempt = null;
for (let i = 0; i < lines.length; i += 1) {
  const l = lines[i];
  if (l.includes("[profile] Selected active TrackProfile") || l.includes("[demo] Saved compiled GT7 TrackProfile")) {
    console.log(`L${i}: ${l}`);
  } else if (l.includes("Attempt timer started at effective start gate")) {
    curAttempt = { startLine: i, meta: l, frames: [], summary: null };
    attempts.push(curAttempt);
  } else if (l.includes("[drive]") && curAttempt) {
    const idx = l.indexOf("{");
    if (idx !== -1) {
      const d = JSON.parse(l.slice(idx));
      d.tMs = parseLogTimestampMs(l);
      curAttempt.frames.push(d);
    }
  } else if (l.includes("[attempt] Attempt #")) {
    if (curAttempt) curAttempt.summary = l;
    console.log(`L${i}: ${l}`);
  } else if (l.includes("GOLD ACHIEVED!")) {
    console.log(`L${i}: ${l}`);
  }
}

console.log(`\nParsed ${attempts.length} timed attempt trace(s).`);

if (args.attempt !== undefined) {
  const attNum = Number(args.attempt);
  const att = attempts[attNum - 1];
  if (!att) {
    console.error(`Attempt #${attNum} not found (1..${attempts.length}).`);
    process.exit(1);
  }
  const sMin = args["s-min"] !== undefined ? Number(args["s-min"]) : -Infinity;
  const sMax = args["s-max"] !== undefined ? Number(args["s-max"]) : Infinity;
  const every = Math.max(1, Number(args.every ?? 1));
  const f = (v, n = 2) => (v == null ? "null" : Number(v).toFixed(n));

  console.log(`\n=== ATTEMPT #${attNum} TRACE (${att.frames.length} frames, s=${sMin}..${sMax}, every=${every}) ===`);
  let shown = 0;
  for (let i = 0; i < att.frames.length; i += 1) {
    const d = att.frames[i];
    if (d.s < sMin || d.s > sMax) continue;
    if (shown % every === 0) {
      let demoStr = "";
      if (profile) {
        const dp =
          profile.points[
            Math.max(
              0,
              Math.min(
                profile.points.length - 1,
                Math.round(d.s / Math.max(0.1, profile.sampleStepM))
              )
            )
          ];
        demoStr = ` demo(st=${f(dp.steerRef)} yaw=${f(dp.yawRateRef)} g=${dp.gearRef})`;
      }
      console.log(
        `s=${f(d.s, 1).padEnd(6)} v=${f(d.v, 0)}/${f(d.vRef, 0)}/${f(d.vTgt, 0)} ` +
          `ey=${f(d.ey).padEnd(6)} ep=${f(d.ep, 1).padEnd(6)} curv=${f(d.curv, 4).padEnd(8)} ` +
          `w=${f(d.wRot)}/${f(d.wTgt)} yaw=${f(d.yaw)} slp=${f(d.slipDeg, 1)}d ` +
          `st=${f(d.st).padEnd(6)} r2=${String(d.r2).padEnd(3)} l2=${String(d.l2).padEnd(3)} ` +
          `tRaw=${String(d.tRaw).padEnd(3)} g=${d.g} rpm=${d.rpm} grd=${d.grd || ""}${demoStr}`
      );
    }
    shown += 1;
  }
  if (att.summary) console.log(`\nSummary: ${att.summary}`);
}
