import fs from "node:fs";
import { findLogPath, loadProfile, parseArgs, parseLogTimestampMs, solveOls } from "./lib/loader.mjs";

const args = parseArgs();
const logPath = findLogPath(args.log || "latest");
if (!logPath) {
  console.error("No GT7 diagnostic log found.");
  process.exit(1);
}
const profileQuery = args.profile || null;
const maxS = args["max-s"] !== undefined ? Number(args["max-s"]) : 1e9;
const targetAttempt = args.attempt !== undefined ? Number(args.attempt) : null;

const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
let startIdx = 0;
if (profileQuery) {
  const { profile } = loadProfile(profileQuery);
  const found = lines.findIndex((l) => l.includes(profile.id));
  if (found !== -1) startIdx = found;
}

const attempts = [];
let cur = [];
for (let i = startIdx; i < lines.length; i += 1) {
  const l = lines[i];
  if (l.includes("Attempt timer started")) {
    if (cur.length > 0) attempts.push(cur);
    cur = [];
  } else if (l.includes("[drive]")) {
    const idx = l.indexOf("{");
    if (idx !== -1) {
      const d = JSON.parse(l.slice(idx));
      d.tMs = parseLogTimestampMs(l);
      cur.push(d);
    }
  }
}
if (cur.length > 0) attempts.push(cur);

const selected =
  targetAttempt !== null
    ? attempts[targetAttempt - 1]
      ? [attempts[targetAttempt - 1]]
      : []
    : attempts.filter((a) => a.length >= 20);

if (selected.length === 0) {
  console.error("No matching attempt traces found in log.");
  process.exit(1);
}

const pairs = [];
for (const att of selected) {
  for (let i = 1; i < att.length; i += 1) {
    const p = att[i - 1];
    const c = att[i];
    if (c.s > maxS) continue;
    const dt = (c.tMs - p.tMs) / 1000;
    if (dt < 0.05 || dt > 0.25) continue;
    if (c.wRot == null || p.wRot == null || c.slipDeg == null || p.slipDeg == null) continue;
    let dep = ((c.ep - p.ep) * Math.PI) / 180;
    while (dep > Math.PI) dep -= 2 * Math.PI;
    while (dep < -Math.PI) dep += 2 * Math.PI;
    const v = 0.5 * (c.v + p.v) / 3.6;
    const psiVDot = dep / dt + v * 0.5 * (c.curv + p.curv);
    pairs.push({
      dt,
      v,
      u: -p.st,
      wPrev: p.wRot,
      wNext: c.wRot,
      wAvg: 0.5 * (c.wRot + p.wRot),
      yawPrev: p.yaw,
      yawNext: c.yaw,
      yawAvg: 0.5 * (c.yaw + p.yaw),
      slipRad: (0.5 * (c.slipDeg + p.slipDeg) * Math.PI) / 180,
      r2Avg: (0.5 * (c.r2 + p.r2)) / 255,
      psiVDot,
      aLat: v * psiVDot,
    });
  }
}

console.log(`=== GT7 SYSTEM IDENTIFICATION ===`);
console.log(`Log: ${logPath}`);
console.log(`Attempts used: ${selected.length} | Transition pairs: ${pairs.length}`);

if (pairs.length < 30) {
  console.error("Too few telemetry pairs with wheelRotation + bodySlipDeg.");
  process.exit(1);
}

const fitALatLin = solveOls(pairs, (p) => [p.slipRad, p.wAvg], (p) => p.aLat);
console.log(
  `aLat = a*slipRad + b*w:           coef=[${fitALatLin.coef.map((x) => x.toFixed(2)).join(", ")}]  R2=${fitALatLin.r2.toFixed(3)} RMSE=${fitALatLin.rmse.toFixed(2)} m/s^2`
);

const fitALatNL = solveOls(
  pairs,
  (p) => [Math.tanh(p.slipRad / 0.25), p.wAvg, p.wAvg * p.r2Avg],
  (p) => p.aLat
);
console.log(
  `aLat = a*tanh(b/0.25)+b*w+c*w*r2: coef=[${fitALatNL.coef.map((x) => x.toFixed(2)).join(", ")}]  R2=${fitALatNL.r2.toFixed(3)} RMSE=${fitALatNL.rmse.toFixed(2)} m/s^2`
);

// Grid-search steering actuator: w_des = wScale * (1 / (0.4 + 0.6*v/vRef)) * u + kSlip*beta
let bestAct = { rmse: Infinity };
for (const wScale of [0.8, 1.0, 1.2, 1.5, 1.8, 2.1, 2.4]) {
  for (const vRef of [30, 50, 80]) {
    for (const tau of [0.15, 0.25, 0.35, 0.45]) {
      for (const kSlip of [-0.6, -0.3, 0.0, 0.3]) {
        let se = 0;
        let n = 0;
        for (const att of selected) {
          let w = att[0].wRot ?? 0;
          for (let i = 1; i < att.length && att[i].s <= maxS; i += 1) {
            const dt = (att[i].tMs - att[i - 1].tMs) / 1000;
            if (dt <= 0 || dt > 0.25) {
              w = att[i].wRot ?? w;
              continue;
            }
            const u = -att[i - 1].st;
            const v = att[i - 1].v / 3.6;
            const b = ((att[i - 1].slipDeg ?? 0) * Math.PI) / 180;
            const wMax = wScale / (0.4 + (0.6 * v) / vRef);
            const wDes = wMax * u + kSlip * b;
            w += (wDes - w) * (1 - Math.exp(-dt / tau));
            if (att[i].wRot != null) {
              se += (w - att[i].wRot) ** 2;
              n += 1;
            }
          }
        }
        const rmse = Math.sqrt(se / Math.max(1, n));
        if (rmse < bestAct.rmse) {
          bestAct = { wScale, vRef, tau, kSlip, rmse };
        }
      }
    }
  }
}
console.log(
  `Steering actuator open-loop fit:  wScale=${bestAct.wScale} vRef=${bestAct.vRef} tau=${bestAct.tau} kSlip=${bestAct.kSlip} RMSE=${bestAct.rmse.toFixed(3)} rad`
);

// Grid-search yaw ODE: dr/dt = cw*tanh(w/1.3) + cb*tanh(b/0.35) + cr*r
let bestYaw = { rmse: Infinity };
for (const cw of [2.0, 3.0, 4.0, 5.0]) {
  for (const cb of [-1.5, -0.6, 0.0, 0.6]) {
    for (const cr of [-6.0, -4.5, -3.0]) {
      let se = 0;
      let n = 0;
      for (const att of selected) {
        let r = att[0].yaw;
        for (let i = 1; i < att.length && att[i].s <= maxS; i += 1) {
          const dt = (att[i].tMs - att[i - 1].tMs) / 1000;
          if (dt <= 0 || dt > 0.25) continue;
          const w = att[i - 1].wRot ?? 0;
          const b = ((att[i - 1].slipDeg ?? 0) * Math.PI) / 180;
          r += (cw * Math.tanh(w / 1.3) + cb * Math.tanh(b / 0.35) + cr * r) * dt;
          se += (r - att[i].yaw) ** 2;
          n += 1;
        }
      }
      const rmse = Math.sqrt(se / Math.max(1, n));
      if (rmse < bestYaw.rmse) bestYaw = { cw, cb, cr, rmse };
    }
  }
}
console.log(
  `Yaw ODE open-loop fit:            cw=${bestYaw.cw} cb=${bestYaw.cb} cr=${bestYaw.cr} RMSE=${bestYaw.rmse.toFixed(3)} rad/s`
);
