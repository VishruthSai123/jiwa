// Encrypted on-disk registry for phone access: host identity, relay settings
// and paired device public keys. No private key is written in clear text.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const identity = require("./crypto");
const { protocolVersion, defaultRelayUrl, hostNameMax } = require("./protocol");

function cleanHostName(value) {
  const text = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, hostNameMax);
  return text || "Jiwa PC";
}

class MobileStore {
  constructor({ file, storage, hostName, now = () => Date.now() }) {
    this.file = file;
    this.storage = storage;
    this.hostName = cleanHostName(hostName || os.hostname() || "Jiwa PC");
    this.now = now;
  }

  available() {
    return (
      !!this.storage?.isEncryptionAvailable?.() &&
      (process.platform !== "linux" ||
        this.storage.getSelectedStorageBackend?.() !== "basic_text")
    );
  }

  // A complete record is created only on first save. Until then, load returns
  // null so a failed encryption check never leaves a half-written file.
  fresh() {
    const identityKeys = identity.generateIdentity();
    const publicJwk = identity.cleanPublicJwk(identityKeys.publicJwk);
    return {
      v: protocolVersion,
      hostId: identity.hostIdFor(publicJwk),
      hostName: this.hostName,
      hostSignPub: publicJwk,
      hostSignKey: identityKeys.privateJwk,
      hostToken: identity.b64u(crypto.randomBytes(32)),
      relayUrl: defaultRelayUrl,
      enabled: false,
      keepAwake: false,
      devices: [],
      createdAt: this.now(),
    };
  }

  valid(record) {
    if (!record || typeof record !== "object" || record.v !== protocolVersion)
      throw Error("Unsupported mobile record.");
    const pub = identity.cleanPublicJwk(record.hostSignPub);
    identity.privateKeyFor(record.hostSignKey);
    if (record.hostId !== identity.hostIdFor(pub))
      throw Error("Host identity does not match its key.");
    identity.unb64u(record.hostToken, 32);
    if (typeof record.relayUrl !== "string" || typeof record.enabled !== "boolean")
      throw Error("Invalid mobile record.");
    if (!Array.isArray(record.devices)) record.devices = [];
    record.hostName = cleanHostName(record.hostName);
    record.hostSignPub = pub;
    record.keepAwake = record.keepAwake === true;
    return record;
  }

  load() {
    if (!fs.existsSync(this.file)) return null;
    if (!this.available()) return null;
    const raw = fs.readFileSync(this.file);
    const text = this.storage.decryptString(raw);
    const record = this.valid(JSON.parse(text));
    // Pair records are validated strictly; a damaged device is dropped rather
    // than trusted with a malformed key.
    record.devices = record.devices.flatMap((device) => {
      try {
        const signPub = identity.cleanPublicJwk(device.signPub);
        if (device.id !== identity.deviceIdFor(signPub))
          throw Error("Device key mismatch.");
        if (typeof device.tokenHash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(device.tokenHash))
          throw Error("Bad token hash.");
        return [
          {
            id: device.id,
            name: String(device.name || "Phone").slice(0, 48),
            platform: String(device.platform || "web").slice(0, 16),
            signPub,
            tokenHash: device.tokenHash,
            scopes: require("./protocol").cleanScopes(device.scopes),
            pairedAt: Number.isFinite(device.pairedAt) ? device.pairedAt : this.now(),
            lastSeenAt: Number.isFinite(device.lastSeenAt) ? device.lastSeenAt : 0,
          },
        ];
      } catch {
        return [];
      }
    });
    return record;
  }

  save(record) {
    if (!this.available()) throw Error("Device encryption unavailable.");
    const checked = this.valid(JSON.parse(JSON.stringify(record)));
    const data = this.storage.encryptString(JSON.stringify(checked));
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = this.file + ".tmp";
    fs.writeFileSync(temp, data, { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  remove() {
    fs.rmSync(this.file, { force: true });
  }
}

module.exports = { MobileStore, cleanHostName };
