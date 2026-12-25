use balatro_core::{ProgressStore, Stake};
use balatro_policy::{decide_action, BotConfig, RunObservation};
use balatro_vision::{classify_screen, AnimationSettleDetector, Nv12Frame, ScreenState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::path::Path;

#[derive(Debug, Deserialize)]
struct RpcRequest {
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct RpcResponse {
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

struct DaemonState {
    config: BotConfig,
    progress: ProgressStore,
    settle: AnimationSettleDetector,
    last_screen: ScreenState,
    last_frame_seq: u64,
    last_decision_reason: String,
    last_target_label: String,
    frames_processed: u64,
}

impl Default for DaemonState {
    fn default() -> Self {
        Self {
            config: BotConfig::default(),
            progress: ProgressStore::default(),
            settle: AnimationSettleDetector::default(),
            last_screen: ScreenState::Unknown,
            last_frame_seq: 0,
            last_decision_reason: "Idle".to_string(),
            last_target_label: String::new(),
            frames_processed: 0,
        }
    }
}

impl DaemonState {
    fn handle(&mut self, method: &str, params: Value) -> Result<Value, String> {
        match method {
            "ping" => Ok(json!({
                "ok": true,
                "name": "balatro-daemon",
                "version": env!("CARGO_PKG_VERSION"),
            })),
            "get_state" => Ok(json!({
                "last_screen": self.last_screen,
                "last_frame_seq": self.last_frame_seq,
                "last_decision_reason": self.last_decision_reason,
                "last_target_label": self.last_target_label,
                "frames_processed": self.frames_processed,
                "summary": self.progress.summary(),
                "config": self.config,
            })),
            "set_config" => {
                let cfg: BotConfig = serde_json::from_value(params)
                    .map_err(|e| format!("invalid config: {e}"))?;
                self.config = cfg;
                Ok(json!({ "ok": true, "config": self.config }))
            }
            "load_progress" => {
                let mut store: ProgressStore = serde_json::from_value(params)
                    .map_err(|e| format!("invalid progress: {e}"))?;
                store.normalize();
                self.progress = store;
                Ok(json!({ "ok": true, "summary": self.progress.summary() }))
            }
            "update_progress" => {
                let kind = params.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                let key = params.get("key").and_then(|v| v.as_str()).unwrap_or("");
                let now_ms = params.get("now_ms").and_then(|v| v.as_u64()).unwrap_or(0);
                let mut changed = false;
                match kind {
                    "deck" => {
                        let gold = params.get("gold_cleared").and_then(|v| v.as_bool()).unwrap_or(false);
                        let stake: Option<Stake> = params
                            .get("highest_cleared_stake")
                            .and_then(|v| serde_json::from_value(v.clone()).ok());
                        if let Some(entry) = self.progress.decks.get_mut(key) {
                            entry.gold_cleared = gold;
                            entry.highest_cleared_stake = if gold { Some(Stake::Gold) } else { stake };
                            entry.unlocked_up_to = entry
                                .highest_cleared_stake
                                .and_then(|s| s.next())
                                .unwrap_or(if gold { Stake::Gold } else { Stake::White });
                            entry.auto_detected = false;
                            entry.last_verified_ms = now_ms;
                            changed = true;
                        }
                    }
                    "challenge" => {
                        let cleared = params.get("cleared").and_then(|v| v.as_bool()).unwrap_or(false);
                        if let Some(entry) = self.progress.challenges.get_mut(key) {
                            entry.cleared = cleared;
                            entry.auto_detected = false;
                            entry.last_verified_ms = now_ms;
                            changed = true;
                        }
                    }
                    "joker" => {
                        let gold = params.get("gold_sticker").and_then(|v| v.as_bool()).unwrap_or(false);
                        if let Some(entry) = self.progress.jokers.get_mut(key) {
                            entry.gold_sticker = gold;
                            entry.highest_sticker = if gold { Some(Stake::Gold) } else { None };
                            entry.auto_detected = false;
                            entry.last_verified_ms = now_ms;
                            changed = true;
                        }
                    }
                    _ => return Err(format!("unknown progress kind: {kind}")),
                }
                Ok(json!({
                    "ok": true,
                    "changed": changed,
                    "progress": self.progress,
                    "summary": self.progress.summary(),
                }))
            }
            "get_progress" => Ok(json!({
                "progress": self.progress,
                "summary": self.progress.summary(),
            })),
            "reset_session" => {
                self.settle.reset();
                self.last_screen = ScreenState::Unknown;
                self.last_decision_reason = "Session reset".to_string();
                Ok(json!({ "ok": true }))
            }
            "run_self_check" => Ok(balatro_sim::run_self_check()),
            "ingest_frame_nv12" => {
                let path = params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing frame path".to_string())?;
                let width = params
                    .get("width")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "missing width".to_string())? as usize;
                let height = params
                    .get("height")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "missing height".to_string())? as usize;
                let frame_seq = params.get("frame_seq").and_then(|v| v.as_u64()).unwrap_or(0);

                let bytes = std::fs::read(Path::new(path))
                    .map_err(|e| format!("failed reading NV12 frame {path}: {e}"))?;
                let frame = Nv12Frame::new(&bytes, width, height)
                    .ok_or_else(|| format!("invalid NV12 buffer size {} for {}x{}", bytes.len(), width, height))?;

                let (settled, luma_diff) = self.settle.observe(&frame);
                let screen_cls = classify_screen(&frame);
                self.last_screen = screen_cls.state;
                self.last_frame_seq = frame_seq;
                self.frames_processed += 1;

                let (rec_deck, rec_stake) =
                    balatro_policy::recommended_deck_for_goal(&self.progress, &self.config);
                let obs = RunObservation {
                    screen: screen_cls.state,
                    settled,
                    deck: rec_deck,
                    stake: rec_stake,
                    ..Default::default()
                };

                let decision = decide_action(&obs, &self.progress, &self.config);
                if decision.should_fast_reset {
                    self.progress.stats.fast_resets += 1;
                }
                self.last_decision_reason = decision.reason.clone();
                self.last_target_label = decision.target_label.clone();

                Ok(json!({
                    "frame_seq": frame_seq,
                    "settled": settled,
                    "luma_diff": luma_diff,
                    "screen": screen_cls,
                    "decision": decision,
                    "progress_changed": decision.should_fast_reset,
                    "summary": self.progress.summary(),
                }))
            }
            _ => Err(format!("unknown method: {method}")),
        }
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut state = DaemonState::default();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: RpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let resp = RpcResponse {
                    id: Value::Null,
                    result: None,
                    error: Some(json!({ "code": -32700, "message": format!("parse error: {e}") })),
                };
                let _ = writeln!(out, "{}", serde_json::to_string(&resp).unwrap_or_default());
                let _ = out.flush();
                continue;
            }
        };

        let resp = match state.handle(&req.method, req.params) {
            Ok(result) => RpcResponse {
                id: req.id,
                result: Some(result),
                error: None,
            },
            Err(message) => RpcResponse {
                id: req.id,
                result: None,
                error: Some(json!({ "code": -32000, "message": message })),
            },
        };
        let _ = writeln!(out, "{}", serde_json::to_string(&resp).unwrap_or_default());
        let _ = out.flush();
    }
}
