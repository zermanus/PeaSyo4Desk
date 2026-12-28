const path = require("node:path");
const assert = require("node:assert/strict");

const addonPath = path.resolve(__dirname, "..", "bin", "peasyo-native-player.win32-x64-msvc.node");
console.log("[node_addon_test] Loading:", addonPath);

const native = require(addonPath);
assert.equal(typeof native.getCapabilities, "function", "getCapabilities must be a function");
assert.equal(typeof native.createPlayer, "function", "createPlayer must be a function");
assert.equal(typeof native.start, "function", "start must be a function");
assert.equal(typeof native.stop, "function", "stop must be a function");
assert.equal(typeof native.destroy, "function", "destroy must be a function");
assert.equal(typeof native.getStats, "function", "getStats must be a function");

const caps = native.getCapabilities();
console.log("[node_addon_test] Capabilities:", caps);
assert.equal(typeof caps.supported, "boolean");
assert.equal(typeof caps.h264, "boolean");
assert.equal(typeof caps.tearingSupported, "boolean");
assert.ok(caps.refreshRateHz > 0, "refreshRateHz must be > 0");

const events = [];
const handle = native.createPlayer(
  {
    width: 1280,
    height: 720,
    fps: 60,
    codec: 0, // H264
    fullscreen: false,
    allowTearing: true,
    showHud: true,
    videoFormat: "default",
    brightness: 1.0,
    title: "PeaSyo Addon Test",
  },
  {
    onControllerState: () => {},
    onEvent: (ev) => events.push(ev),
  }
);

assert.ok(handle, "createPlayer must return a handle");
const started = native.start(handle);
assert.equal(started, true, "start must return true");

native.updateNetStats(handle, {
  rttMs: 2.5,
  packetLossRatio: 0.0,
  measuredBitrateMbps: 18.4,
});
native.setHudVisible(handle, true);
native.setMuted(handle, true);

setTimeout(() => {
  const stats = native.getStats(handle);
  console.log("[node_addon_test] Stats:", stats);
  assert.equal(typeof stats.codecName, "string");
  assert.equal(stats.hudVisible, true);
  assert.equal(stats.muted, true);
  assert.equal(stats.rttMs, 2.5);

  native.stop(handle);
  native.destroy(handle);
  console.log("[node_addon_test] Lifecycle PASS, events:", events);
  process.exit(0);
}, 200);
