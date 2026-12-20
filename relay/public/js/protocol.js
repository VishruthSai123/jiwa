// Wire constants for the phone app. Keep in sync with app/mobile/protocol.js.
export const V = 1;
export const SCOPES = ["voice", "screen", "commands"];
export const HANDSHAKE = 1;
export const SEALED = 2;
export const KIND = { control: 1, audioIn: 2, audioOut: 3, screen: 4 };
export const DIR = { deviceToHost: 0, hostToDevice: 1 };
export const MAX_FRAME = 256 * 1024;
export const MAX_NATIVE_FRAME = MAX_FRAME + 17;
export const CLOSE = {
  badCredential: 4401,
  revoked: 4403,
  hostOffline: 4404,
  peerDropped: 4408,
  protocol: 4409,
  limit: 4429,
  draining: 4503,
};
export const HEARTBEAT_MS = 10000;
export const SILENCE_MS = 30000;
