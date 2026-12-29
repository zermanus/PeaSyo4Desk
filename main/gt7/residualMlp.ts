import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  AttemptSummary,
  OptimizerCheckpoint,
  ResidualMlpWeights,
  SegmentTrim,
} from "./types";

export const MLP_INPUT_SIZE = 20;
export const MLP_HIDDEN_1 = 32;
export const MLP_HIDDEN_2 = 16;
export const MLP_OUTPUT_SIZE = 2;
export const SEGMENT_LENGTH_M = 45;

const clamp = (value: number, min: number, max: number): number => {
  return value < min ? min : value > max ? max : value;
};

/** Deterministic seeded PRNG (mulberry32). */
const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const gaussian = (rand: () => number): number => {
  const u1 = Math.max(1e-7, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
};

export const createDefaultSegmentTrim = (): SegmentTrim => ({
  speedScaleDelta: 0,
  brakeAdvanceM: 0,
  lateralOffsetM: 0,
});

export const cloneSegmentTrims = (segments: SegmentTrim[]): SegmentTrim[] => {
  return segments.map((seg) => ({
    speedScaleDelta: seg.speedScaleDelta,
    brakeAdvanceM: seg.brakeAdvanceM,
    lateralOffsetM: seg.lateralOffsetM,
  }));
};

const clampSegmentTrim = (seg: SegmentTrim): SegmentTrim => ({
  speedScaleDelta: clamp(seg.speedScaleDelta, -0.2, 0.12),
  brakeAdvanceM: clamp(seg.brakeAdvanceM, -8, 25),
  lateralOffsetM: clamp(seg.lateralOffsetM, -2.0, 2.0),
});

export class ResidualMlp {
  public readonly weights: ResidualMlpWeights;
  private readonly h1: Float64Array;
  private readonly h2: Float64Array;

  constructor(weights: ResidualMlpWeights) {
    this.weights = weights;
    this.h1 = new Float64Array(weights.hidden1);
    this.h2 = new Float64Array(weights.hidden2);
  }

  /**
   * Creates a small Residual MLP with Xavier-initialized hidden layers and
   * STRICTLY ZERO output weights/biases so Lap 1 produces exact [0, 0].
   */
  static createZero(seed = 20260707): ResidualMlp {
    const rand = mulberry32(seed);
    const scale1 = Math.sqrt(1 / MLP_INPUT_SIZE);
    const scale2 = Math.sqrt(1 / MLP_HIDDEN_1);

    const w1 = new Array<number>(MLP_INPUT_SIZE * MLP_HIDDEN_1);
    for (let i = 0; i < w1.length; i += 1) {
      w1[i] = gaussian(rand) * scale1;
    }
    const b1 = new Array<number>(MLP_HIDDEN_1).fill(0);

    const w2 = new Array<number>(MLP_HIDDEN_1 * MLP_HIDDEN_2);
    for (let i = 0; i < w2.length; i += 1) {
      w2[i] = gaussian(rand) * scale2;
    }
    const b2 = new Array<number>(MLP_HIDDEN_2).fill(0);

    const w3 = new Array<number>(MLP_HIDDEN_2 * MLP_OUTPUT_SIZE).fill(0);
    const b3 = new Array<number>(MLP_OUTPUT_SIZE).fill(0);

    return new ResidualMlp({
      inputSize: MLP_INPUT_SIZE,
      hidden1: MLP_HIDDEN_1,
      hidden2: MLP_HIDDEN_2,
      outputSize: MLP_OUTPUT_SIZE,
      w1,
      b1,
      w2,
      b2,
      w3,
      b3,
    });
  }

  /**
   * Forward pass returning [deltaSteer, deltaPedal] bounded in [-1, 1].
   */
  forward(features: Float64Array | number[]): [number, number] {
    const { inputSize, hidden1, hidden2, w1, b1, w2, b2, w3, b3 } = this.weights;

    for (let j = 0; j < hidden1; j += 1) {
      let sum = b1[j];
      const base = j * inputSize;
      for (let i = 0; i < inputSize; i += 1) {
        sum += w1[base + i] * features[i];
      }
      this.h1[j] = Math.tanh(sum);
    }

    for (let j = 0; j < hidden2; j += 1) {
      let sum = b2[j];
      const base = j * hidden1;
      for (let i = 0; i < hidden1; i += 1) {
        sum += w2[base + i] * this.h1[i];
      }
      this.h2[j] = Math.tanh(sum);
    }

    let out0 = b3[0];
    let out1 = b3[1];
    const base0 = 0;
    const base1 = hidden2;
    for (let i = 0; i < hidden2; i += 1) {
      out0 += w3[base0 + i] * this.h2[i];
      out1 += w3[base1 + i] * this.h2[i];
    }

    return [Math.tanh(out0), Math.tanh(out1)];
  }

  clone(): ResidualMlp {
    return new ResidualMlp({
      inputSize: this.weights.inputSize,
      hidden1: this.weights.hidden1,
      hidden2: this.weights.hidden2,
      outputSize: this.weights.outputSize,
      w1: [...this.weights.w1],
      b1: [...this.weights.b1],
      w2: [...this.weights.w2],
      b2: [...this.weights.b2],
      w3: [...this.weights.w3],
      b3: [...this.weights.b3],
    });
  }

  mutate(sigma: number, seed: number): ResidualMlp {
    const next = this.clone();
    const rand = mulberry32(seed);
    const outSigma = sigma;
    const hidSigma = sigma * 0.25;

    for (let i = 0; i < next.weights.w3.length; i += 1) {
      next.weights.w3[i] = clamp(
        next.weights.w3[i] + gaussian(rand) * outSigma,
        -1.5,
        1.5
      );
    }
    for (let i = 0; i < next.weights.b3.length; i += 1) {
      next.weights.b3[i] = clamp(
        next.weights.b3[i] + gaussian(rand) * outSigma * 0.5,
        -0.8,
        0.8
      );
    }
    for (let i = 0; i < next.weights.w2.length; i += 1) {
      next.weights.w2[i] = clamp(
        next.weights.w2[i] + gaussian(rand) * hidSigma,
        -2.0,
        2.0
      );
    }
    for (let i = 0; i < next.weights.w1.length; i += 1) {
      next.weights.w1[i] = clamp(
        next.weights.w1[i] + gaussian(rand) * hidSigma * 0.5,
        -2.0,
        2.0
      );
    }
    return next;
  }

  serialize(): ResidualMlpWeights {
    return this.clone().weights;
  }

  static deserialize(data: ResidualMlpWeights): ResidualMlp {
    return new ResidualMlp({
      inputSize: data.inputSize,
      hidden1: data.hidden1,
      hidden2: data.hidden2,
      outputSize: data.outputSize,
      w1: [...data.w1],
      b1: [...data.b1],
      w2: [...data.w2],
      b2: [...data.b2],
      w3: [...data.w3],
      b3: [...data.b3],
    });
  }
}

export class OnlineGoldOptimizer {
  public readonly profileId: string;
  public readonly segmentCount: number;
  public generation = 0;
  public bestReward = -Infinity;
  public bestLapTimeSec: number | null = null;
  public sigma = 0.08;

  public bestSegments: SegmentTrim[];
  public bestMlp: ResidualMlp;
  public candidateSegments: SegmentTrim[];
  public candidateMlp: ResidualMlp;
  public history: AttemptSummary[] = [];

  private rngState: number;
  private consecutiveFailures = 0;

  constructor(profileId: string, totalLengthM: number, seed = 1337) {
    this.profileId = profileId;
    this.segmentCount = Math.max(1, Math.ceil(totalLengthM / SEGMENT_LENGTH_M));
    this.rngState = seed >>> 0;
    this.bestSegments = Array.from({ length: this.segmentCount }, () =>
      createDefaultSegmentTrim()
    );
    this.bestMlp = ResidualMlp.createZero(seed);
    this.candidateSegments = cloneSegmentTrims(this.bestSegments);
    this.candidateMlp = this.bestMlp.clone();
  }

  getSegmentIndex(s: number): number {
    return Math.max(0, Math.min(this.segmentCount - 1, Math.floor(s / SEGMENT_LENGTH_M)));
  }

  getActiveCandidate(): { segments: SegmentTrim[]; mlp: ResidualMlp } {
    return {
      segments: this.candidateSegments,
      mlp: this.candidateMlp,
    };
  }

  /**
   * Computes scalar reward for an attempt.
   * Completed laps always score >= 500; beating Gold target exceeds 1000.
   */
  static computeReward(params: {
    outcome: AttemptSummary["outcome"];
    lapTimeSec: number | null;
    goldTargetSec: number;
    progressRatio: number;
    rmsLateralErrorM: number;
  }): number {
    if (
      params.outcome === "GOLD" ||
      (params.outcome === "COMPLETED" && params.lapTimeSec !== null)
    ) {
      const lap = params.lapTimeSec ?? params.goldTargetSec + 10;
      return 1000 + (params.goldTargetSec - lap) * 100 - params.rmsLateralErrorM * 5;
    }

    return params.progressRatio * 450 - params.rmsLateralErrorM * 10;
  }

  recordAttemptAndPrepareNext(
    summary: Omit<AttemptSummary, "attempt" | "reward" | "improvedBest">,
    options?: {
      failLateralNudgeM?: number;
      failIsOutsideWall?: boolean;
      isSegmentLatAllowed?: (segIdx: number) => boolean;
    }
  ): AttemptSummary {
    const attempt = this.history.length + 1;
    const reward = OnlineGoldOptimizer.computeReward({
      outcome: summary.outcome,
      lapTimeSec: summary.lapTimeSec,
      goldTargetSec: summary.goldTargetSec,
      progressRatio: summary.progressRatio,
      rmsLateralErrorM: summary.rmsLateralErrorM,
    });

    const isCompleted =
      summary.outcome === "GOLD" || summary.outcome === "COMPLETED";
    const improvedBest =
      attempt === 1 || reward > this.bestReward;

    if (improvedBest) {
      this.bestReward = reward;
      this.bestSegments = cloneSegmentTrims(this.candidateSegments);
      if (isCompleted || this.bestLapTimeSec !== null) {
        this.bestMlp = this.candidateMlp.clone();
      }
      if (isCompleted && summary.lapTimeSec !== null) {
        if (this.bestLapTimeSec === null || summary.lapTimeSec < this.bestLapTimeSec) {
          this.bestLapTimeSec = summary.lapTimeSec;
        }
      }
    }

    const fullSummary: AttemptSummary = {
      ...summary,
      attempt,
      reward: Number(reward.toFixed(2)),
      improvedBest,
    };
    this.history.push(fullSummary);
    this.generation += 1;

    // Prepare next candidate
    this.rngState = (this.rngState + 9973 + attempt * 31) >>> 0;
    const rand = mulberry32(this.rngState);

    if (summary.outcome === "GOLD") {
      this.consecutiveFailures = 0;
      // Keep the winning policy
      this.candidateSegments = cloneSegmentTrims(this.bestSegments);
      this.candidateMlp = this.bestMlp.clone();
      return fullSummary;
    }

    if (
      summary.outcome === "FAILED_OFFTRACK" ||
      summary.outcome === "FAILED_STUCK" ||
      summary.outcome === "FAILED_GAME_FLAG"
    ) {
      this.consecutiveFailures += 1;
      // Accumulate failure trims across consecutive crashes so a chronically
      // crashing segment cannot oscillate forever back to bestSegments.
      const baseSegs =
        this.consecutiveFailures >= 2 ? this.candidateSegments : this.bestSegments;
      const nextSegs = cloneSegmentTrims(baseSegs);
      const failIdx =
        summary.failSegmentIndex !== null
          ? clamp(summary.failSegmentIndex, 0, this.segmentCount - 1)
          : this.getSegmentIndex(summary.maxProgressM);

      const latNudge = options?.failLateralNudgeM ?? 0;
      const allowLatAt = (idx: number): boolean =>
        options?.isSegmentLatAllowed ? options.isSegmentLatAllowed(idx) : true;
      if (Math.abs(latNudge) > 0.05) {
        const trimSteps: Array<{
          offset: number;
          speedDelta: number;
          brakeAdv: number;
          latDelta: number;
        }> = options?.failIsOutsideWall
          ? [
              { offset: -2, speedDelta: -0.03, brakeAdv: 3.0, latDelta: latNudge * 0.7 },
              { offset: -1, speedDelta: -0.03, brakeAdv: 3.0, latDelta: latNudge },
              { offset: 0, speedDelta: -0.02, brakeAdv: 2.0, latDelta: latNudge },
              { offset: 1, speedDelta: -0.01, brakeAdv: 1.0, latDelta: latNudge * 0.7 },
            ]
          : [
              { offset: -2, speedDelta: 0, brakeAdv: 0, latDelta: latNudge * 0.65 },
              { offset: -1, speedDelta: 0, brakeAdv: 0, latDelta: latNudge },
              { offset: 0, speedDelta: 0, brakeAdv: 0, latDelta: latNudge * 0.85 },
            ];
        let anyPreLatApplied = false;
        for (const { offset, speedDelta, brakeAdv, latDelta } of trimSteps) {
          const idx = failIdx + offset;
          if (idx >= 0 && idx < this.segmentCount) {
            const appliedLat = allowLatAt(idx) ? latDelta : 0;
            if (offset <= 0 && Math.abs(appliedLat) > 0.01) {
              anyPreLatApplied = true;
            }
            nextSegs[idx] = clampSegmentTrim({
              speedScaleDelta: nextSegs[idx].speedScaleDelta + speedDelta,
              brakeAdvanceM: nextSegs[idx].brakeAdvanceM + brakeAdv,
              lateralOffsetM: nextSegs[idx].lateralOffsetM + appliedLat,
            });
          }
        }
        if (
          !options?.failIsOutsideWall &&
          !anyPreLatApplied &&
          this.consecutiveFailures >= 3
        ) {
          for (const offset of [-1, 0]) {
            const idx = failIdx + offset;
            if (idx >= 0 && idx < this.segmentCount) {
              nextSegs[idx] = clampSegmentTrim({
                speedScaleDelta: nextSegs[idx].speedScaleDelta - 0.02,
                brakeAdvanceM: nextSegs[idx].brakeAdvanceM + 2.0,
                lateralOffsetM: nextSegs[idx].lateralOffsetM,
              });
            }
          }
        }
        if (
          !options?.failIsOutsideWall &&
          !allowLatAt(failIdx) &&
          failIdx + 1 < this.segmentCount &&
          allowLatAt(failIdx + 1)
        ) {
          const idxNext = failIdx + 1;
          nextSegs[idxNext] = clampSegmentTrim({
            speedScaleDelta: nextSegs[idxNext].speedScaleDelta,
            brakeAdvanceM: nextSegs[idxNext].brakeAdvanceM,
            lateralOffsetM: nextSegs[idxNext].lateralOffsetM + latNudge * 0.8,
          });
        }
      } else {
        const trimSteps: Array<{ offset: number; speedDelta: number; brakeAdv: number }> = [
          { offset: -2, speedDelta: -0.03, brakeAdv: 3.0 },
          { offset: -1, speedDelta: -0.03, brakeAdv: 3.0 },
          { offset: 0, speedDelta: -0.02, brakeAdv: 2.0 },
        ];
        for (const { offset, speedDelta, brakeAdv } of trimSteps) {
          const idx = failIdx + offset;
          if (idx >= 0 && idx < this.segmentCount) {
            nextSegs[idx] = clampSegmentTrim({
              speedScaleDelta: nextSegs[idx].speedScaleDelta + speedDelta,
              brakeAdvanceM: nextSegs[idx].brakeAdvanceM + brakeAdv,
              lateralOffsetM: nextSegs[idx].lateralOffsetM * 0.5,
            });
          }
        }
      }

      // Persist conservative fix as baseline if previous best hadn't completed
      // or after 6+ consecutive crashes on a fragile "lucky best" policy.
      if (this.bestLapTimeSec === null) {
        this.bestSegments = cloneSegmentTrims(nextSegs);
      }
      this.candidateSegments = nextSegs;
      if (this.consecutiveFailures >= 6 && this.bestLapTimeSec !== null) {
        const zeroMlp = ResidualMlp.createZero(this.rngState);
        this.bestSegments = cloneSegmentTrims(nextSegs);
        this.bestMlp = zeroMlp.clone();
        this.candidateMlp = zeroMlp;
      } else if (this.consecutiveFailures >= 4) {
        this.candidateMlp = ResidualMlp.createZero(this.rngState);
      } else {
        this.candidateMlp = this.bestMlp.clone();
      }
      return fullSummary;
    }

    if (isCompleted) {
      this.consecutiveFailures = 0;
      // Lap completed cleanly: decay lingering failure conservatism and sparsely explore
      const nextSegs = cloneSegmentTrims(this.bestSegments);
      const perturbProb = this.segmentCount > 12 ? 0.30 : 1.0;
      for (let i = 0; i < this.segmentCount; i += 1) {
        let spd = nextSegs[i].speedScaleDelta;
        let brk = nextSegs[i].brakeAdvanceM;
        let lat = nextSegs[i].lateralOffsetM;
        if (spd < 0) spd *= 0.88;
        if (brk > 0) brk *= 0.88;
        lat *= 0.90;
        if (rand() < perturbProb) {
          const nudge = improvedBest ? 0.008 : 0.0;
          spd += nudge + gaussian(rand) * this.sigma * 0.20;
          brk += gaussian(rand) * 0.9;
          lat += gaussian(rand) * 0.08;
        }
        nextSegs[i] = clampSegmentTrim({
          speedScaleDelta: spd,
          brakeAdvanceM: brk,
          lateralOffsetM: lat,
        });
      }
      this.candidateSegments = nextSegs;
      const mlpSigma = this.segmentCount > 12 ? this.sigma * 0.55 : this.sigma;
      this.candidateMlp = this.bestMlp.mutate(mlpSigma, this.rngState);
      this.sigma = Math.max(0.015, this.sigma * 0.96);
      return fullSummary;
    }

    // Aborted run: revert cleanly to best without mutating
    this.candidateSegments = cloneSegmentTrims(this.bestSegments);
    this.candidateMlp = this.bestMlp.clone();
    return fullSummary;
  }

  toCheckpoint(): OptimizerCheckpoint {
    return {
      profileId: this.profileId,
      generation: this.generation,
      bestReward: Number.isFinite(this.bestReward) ? this.bestReward : -99999,
      bestLapTimeSec: this.bestLapTimeSec,
      sigma: this.sigma,
      bestSegments: cloneSegmentTrims(this.bestSegments),
      bestMlp: this.bestMlp.serialize(),
      history: this.history.slice(-100),
    };
  }

  static fromCheckpoint(
    checkpoint: OptimizerCheckpoint,
    totalLengthM: number
  ): OnlineGoldOptimizer {
    const opt = new OnlineGoldOptimizer(checkpoint.profileId, totalLengthM);
    opt.generation = checkpoint.generation || 0;
    opt.bestReward =
      typeof checkpoint.bestReward === "number" ? checkpoint.bestReward : -Infinity;
    opt.bestLapTimeSec = checkpoint.bestLapTimeSec ?? null;
    opt.sigma = typeof checkpoint.sigma === "number" ? checkpoint.sigma : 0.08;

    if (
      Array.isArray(checkpoint.bestSegments) &&
      checkpoint.bestSegments.length === opt.segmentCount
    ) {
      opt.bestSegments = cloneSegmentTrims(checkpoint.bestSegments);
    }
    if (checkpoint.bestMlp) {
      opt.bestMlp = ResidualMlp.deserialize(checkpoint.bestMlp);
    }
    opt.candidateSegments = cloneSegmentTrims(opt.bestSegments);
    opt.candidateMlp = opt.bestMlp.clone();
    opt.history = Array.isArray(checkpoint.history) ? [...checkpoint.history] : [];
    return opt;
  }
}

export const saveOptimizerCheckpoint = (
  modelsDir: string,
  optimizer: OnlineGoldOptimizer
): string => {
  if (!existsSync(modelsDir)) {
    mkdirSync(modelsDir, { recursive: true });
  }
  const filePath = path.join(modelsDir, `${optimizer.profileId}.optimizer.json`);
  writeFileSync(filePath, JSON.stringify(optimizer.toCheckpoint()), "utf8");
  return filePath;
};

export const loadOptimizerCheckpoint = (
  modelsDir: string,
  profileId: string
): OptimizerCheckpoint | null => {
  const filePath = path.join(modelsDir, `${profileId}.optimizer.json`);
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as OptimizerCheckpoint;
  } catch {
    return null;
  }
};
