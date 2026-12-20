// Wire constants shared by the desktop host bridge and its tests. The relay
// and the phone app keep matching copies; tests assert the important limits.
const protocolVersion = 1;
const scopes = ["voice", "screen", "commands"];
const handshake = 1;
const sealed = 2;
const kind = { control: 1, audioIn: 2, audioOut: 3, screen: 4 };
const direction = { deviceToHost: 0, hostToDevice: 1 };

const pairOfferTtlMs = 2 * 60 * 1000;
const pairApprovalTtlMs = 30 * 1000;
const pairingCodeAttempts = 5;
const maxDevices = 10;
const maxPairSecretBytes = 32;
const maxPairIdBytes = 16;
const maxNonceBytes = 32;
const maxDeviceName = 48;
const maxCommandChars = 5000;
const maxTokenHashBytes = 32;
const maxE2eFrame = 256 * 1024;
const maxJpegBytes = 250000;
const maxScreenWidth = 1280;
const minScreenIntervalMs = 500;
const maxScreenIntervalMs = 2000;
const maxAudioPacketBytes = 32 * 1024;
const maxPendingVoiceBytes = 2 * 1024 * 1024;
const eventLimit = 50;
const hostNameMax = 48;
const relayPaths = { host: "/ws/host", device: "/ws/device", lookup: "/api/pair/lookup", health: "/api/health" };
const closeCodes = {
  badCredential: 4401,
  revoked: 4403,
  hostOffline: 4404,
  peerDropped: 4408,
  protocol: 4409,
  limit: 4429,
  draining: 4503,
};
const limits = {
  maxRelayFrameBytes: maxE2eFrame,
  hostRegisterTimeoutMs: 10000,
  attachTimeoutMs: 5000,
  heartbeatMs: 15000,
  silenceTimeoutMs: 45000,
  lookupPerIp: 5,
  lookupWindowMs: 10 * 60 * 1000,
};
const defaultRelayUrl = "http://127.0.0.1:8787";

function cleanScopes(list) {
  if (!Array.isArray(list)) return [];
  return scopes.filter((name) => list.includes(name));
}

module.exports = {
  protocolVersion,
  scopes,
  handshake,
  sealed,
  kind,
  direction,
  pairOfferTtlMs,
  pairApprovalTtlMs,
  pairingCodeAttempts,
  maxDevices,
  maxPairSecretBytes,
  maxPairIdBytes,
  maxNonceBytes,
  maxDeviceName,
  maxCommandChars,
  maxTokenHashBytes,
  maxE2eFrame,
  maxJpegBytes,
  maxScreenWidth,
  minScreenIntervalMs,
  maxScreenIntervalMs,
  maxAudioPacketBytes,
  maxPendingVoiceBytes,
  eventLimit,
  hostNameMax,
  relayPaths,
  closeCodes,
  limits,
  defaultRelayUrl,
  cleanScopes,
};
