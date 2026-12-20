# Jiwa Mobile: bridge + phone companion

Status: **implemented (v1)**. The research and design record is kept below; the
working code lives in `app/mobile/` (desktop bridge), `relay/` (blind relay and
installable phone app) and `test/mobile-*.test.js`. Deployment of the relay is
the only external prerequisite; see `relay/README.md`.

## Run it

1. Start a relay: `npm run relay` for local testing (`http://127.0.0.1:8787`),
   or deploy `relay/` behind HTTPS (`relay/README.md`).
2. Open **Jiwa → Phone**, save the relay URL, turn **Phone access** on, choose
   Voice / Screen / Commands, and click **Show pairing code**.
3. Scan the QR with the phone camera, or open the relay address on the phone
   and enter the 6-digit code. Manual code pairing asks you to tap **Allow
   phone** on the PC after comparing the confirmation code.
4. Approvals stay on the PC. Stop / Esc / pointer takeover on the PC still win.
   The PC must stay on, awake, online and running Jiwa.

## 1. What we are building

A phone companion that reaches Jiwa on a PC **while the PC is on, awake, online
and Jiwa is running**:

- remote voice: talk to Jiwa from the phone; audio goes phone -> PC -> the
  provider already configured on the PC, and spoken replies come back to the
  phone;
- screen: live view of the PC's primary display (view only in v1);
- commands and status: send a typed request, see progress, transcripts and the
  activity feed.

Out of scope for v1: remote mouse/keyboard control, remote approvals, API-key
or settings access, files/terminal, waking a sleeping PC, and notifications
while the app is closed.

## 2. Research: how official companions do it

### OpenCode Mobile

- Official iOS/Android app; the computer keeps running the sessions and the app
  steers them. It supports calling a session (voice) and push notifications.
- Pairing: `opencode pair` (local) or `opencode pair --remote` prints a
  one-time link and QR. `POST /api/pair` (authenticated) mints a 16-byte
  base64url code, TTL 5 minutes, single-use, in-memory capacity 1000. The QR
  payload is JSON `{code, urls}` with non-loopback URLs only;
  `/auth/connect/{code}` consumes the code for JSON clients and returns a
  session token (`<expiry>.<HMAC-SHA256>` keyed from the server password, 400
  days), or redirects a browser to `/#pair=<code>` without consuming it.
  Changing the server password invalidates every paired session; Basic auth
  with the password still works. Loopback is the default bind (port 49374 on
  macOS/Linux, 28894 on Windows).
- Anywhere path: `--remote` exposes the server through **OpenTunnel**
  (`opentunnel.xyz`), an outbound blind TLS tunnel. TLS terminates on the
  computer; the relay forwards encrypted ClientHello by SNI and never sees HTTP
  plaintext. First use asks for explicit consent; the route is stored 0600 and
  disabling remote access forgets it. Self-hosting uses `OPENTUNNEL_API` (set
  for both the CLI and the background service). Plain LAN (`0.0.0.0`) has no
  TLS: use it only behind HTTPS/Tailscale/SSH/VPN.
- Protocol: HTTP JSON API + live-only SSE at `/api/event` with a
  `server.connected` marker, 15s heartbeats and a bounded 4096-frame queue per
  subscriber (slow subscriber dropped, not back-pressured); there is no global
  replay/`Last-Event-ID`, so clients resync by refetching state after
  reconnect. Push uses phone-registered P-256 keys + callback: ECDH P-256 ->
  HKDF-SHA256 -> AES-256-GCM sealed boxes, so the push relay never sees
  plaintext. Voice sessions are server-brokered over WebRTC or WebSocket.
- Origin hardening: explicit CORS allowlist, same-origin/`Sec-Fetch-Site`
  checks on `/api/*`, and auth independent of CORS. An enterprise policy
  (`experimental.server.pair` deny) blocks pairing, paired sessions, non-loopback
  peers and tunnel start.

Sources: https://opencode.ai/docs/cli/web/ , https://opencode.ai/docs/build/api/ ,
https://opencode.ai/mobile , https://github.com/anomalyco/opentunnel ,
`anomalyco/opencode` `dev`: `packages/server/src/{pairing,auth,cors,request-site}.ts`,
`packages/server/src/handlers/server.ts`, `packages/cli/src/commands/handlers/pair.ts`,
`packages/core/src/push/crypto.ts`, `specs/v2/event-stream-architecture.md`.

### OpenMausBot companion

- A separate **sidecar** (`companion`, default port 8810) sits in front of the
  loopback-only harness (8799). The harness stays loopback-only; the sidecar
  owns pairing, device tokens, network exposure, default-deny route allowlist,
  SSE scrubbing and Origin rejection. Browser `Origin` headers are refused on
  the device socket.
- Pairing: QR `openmausbot://pair?...` carries a P-256 host key, 16-byte host
  id, relay nodes and a 32-byte pairing token; a six-digit manual fallback has
  5 attempts. The window is 2 minutes locally (10 minutes on the relay).
  Redeeming returns a phone-generated device token stored only as a SHA-256
  digest; limit 20 devices; re-pairing with `replacesToken` replaces instead of
  adding. A loopback-only control page is protected by a per-launch token in
  the URL fragment.
- Transport: separate per-route switches for trusted LAN + Bonjour, Tailscale,
  hosted HTTPS through an outbound Cloudflare Tunnel/guardian, and **MausBot
  Relay** (PC dials out WSS to relay cells, phone attaches through the relay).
  Hosted/relay paths are recommended; LAN HTTP is documented as
  trusted-network only.
- Current E2E: **Noise_NKpsk0_P256_AESGCM_SHA256** over WebSocket with a
  credential-derived PSK, carrying yamux streams (bounded stream count/windows,
  ping timeouts), each stream a raw HTTP/1.1 pipe. Relay host auth uses
  short-lived Ed25519 tokens; relay stores only an admission HMAC hash.
- Security: routes are default-deny and new harness routes stay closed until
  listed; computer access is a separate per-device capability, off by default;
  credential cards use HPKE P-256 envelopes bound to authenticated device, bot,
  thread and message; durable revocation closes relays; closed-app push is
  content-free (APNs/FCM via control plane, no message text).
- Streams: resumable SSE with `<streamId>:<seq>` cursors, `hello` frame,
  replay or hydration on gaps, and cursor commits only after hydration. Native
  Android/iOS apps add Calls, Walkie-talkie mode, Computer viewing (stills by
  default, opt-in live view under a revocable control lease) and push.

Sources: https://github.com/milind-soni/OpenMausBot/blob/main/companion/README.md ,
https://github.com/milind-soni/OpenMausBot/blob/main/docs/ios-companion.md ,
`companion/src/e2e/README.md`, `docs/phone-relay-server.md`,
`docs/connection-lifecycle.md` (local Seeds source at `Downloads/dotz-3.0`).

### Local prior art: NEXUS

An earlier local project (`Downloads/dotx`, README, `docs/ARCHITECTURE.md`,
`docs/SECURITY.md`) already targets nearly the same companion feature set and
is useful evidence for the media design:

- 256-bit invitation token in the QR (never sent; possession proven by
  HMAC-SHA256 over the transcript), 8-character typed code, 5-minute expiry,
  hashes only on the relay, mandatory desktop approval of the device name.
- Long-term P-256 ECDSA desktop identity; ephemeral P-256 ECDH session keys;
  mutual HMAC-SHA256 challenge/response; separate client->server and
  server->client AES-256 keys via HKDF; AES-GCM frames with a 4-byte direction
  prefix and monotonic 8-byte counter, rejecting replay/reorder.
- Same encrypted WebSocket for media: adaptive JPEG screen frames (width,
  quality and FPS adjusted from client feedback; capture stops when nobody is
  watching), 16 kHz linear16 mic PCM up and 24 kHz linear16 speech PCM down.
- Honest limitations: relay uses HTTP in development, WebRTC is not
  implemented, and measurable gaps are documented rather than hidden.

This independently confirms the relay + E2E + WebSocket-media approach we
choose below; Jiwa adds the browser PWA, per-device public-key auth (no shared
device secret) and the PC's existing voice/safety pipeline.

### Orca Mobile

- React Native/Expo companion plus a relay cloud (`cloud/apps/relay`,
  `relay-edge`, `relay-contract`) and optional Remote Orca Server.
- Pairing: `orca://pair?code=<base64url(JSON)>` deep link/QR. Offer v2 carries
  `{v:2, endpoint, deviceToken, publicKeyB64 (Curve25519 host E2EE key),
  pairedDeviceId?, scope?, relay?: {directorUrl, cellUrl, relayHostId,
  inviteToken, inviteExpiresAt, e2eeFraming:2}, hostDescriptor?}`. Desktop UI
  mobile offers expire after 10 minutes (runtime offers 60 minutes); headless
  offers can live until scanned. There is no mDNS/Bonjour discovery: endpoints
  come from the offer, and the phone can later edit/refetch direct endpoints.
  The phone exchanges the scanned ticket for a device token generated on the
  phone (10-minute single-use fallback for older hosts); pending tokens are
  stored only as SHA-256 hashes.
- Both paths can be offered: Orca Relay (requires desktop sign-in, works over
  cellular) and direct LAN/Tailscale. A 25-second pairing coordinator races
  direct and relay candidates; direct wins exact ties; only the winner stays
  connected. Loopback is excluded from mixed candidate lists.
- Relay: `relayHostId` is the first 16 base64url characters of the host E2EE
  public key hash; the phone connects `wss://<cell>/v1/connect/<relayHostId>`.
  Host outbound control/data sockets attach to a cell assigned by a director;
  cells splice opaque frames. Host proof is a 10-second challenge (encrypted
  transcript + random secret) answered with HMAC-SHA256, so the relay never
  learns the long-term host secret. Limits: 10-minute invite / 5 attempts,
  8 MiB frames, 8 connections per host, 10-minute idle, 15s control ping.
- Cryptography: pairing pins the host Curve25519 key. E2EE v2 has a hello/ready
  handshake (host key must equal the pinned key, downgrade latch refuses
  legacy) and derives separate mobile->desktop and desktop->mobile keys plus a
  32-byte session id via HKDF-SHA256. Frames use AES-256-GCM (or
  XSalsa20-Poly1305) with a 42-byte header (session id, version, kind, 8-byte
  counter) as AAD and a strict expected counter; encryption happens only when
  a frame is admitted to the outbound backpressure queue, so a dropped frame
  never burns a counter. After pairing the phone registers an Ed25519 device
  key with a transcript-bound proof; later `e2ee_auth` proofs are bound to that
  connection's transcript, preventing replay.
- Relay close codes separate bad credential (4401), host offline (4404), peer
  dropped (4408), wrong cell (4409), limit (4429) and draining (4503).
- Trust: paired access is broad (files, terminal, agents), not a sandbox.
  Revocation closes sockets and queues relay cleanup durably. Mobile has no
  whole-desktop screen mirroring and no live voice streaming: audio is
  dictation, and the only pixel stream is browser-tab screencast (binary
  JPEG/PNG frames over an RPC subscription).

Sources: `C:\Users\VISHRUTH\supdev\orca\cloud\packages\relay-contract\src\`,
`src\shared\remote-runtime\e2ee\`, `src\shared\remote-runtime\pairing\`,
`docs/site/content/docs/mobile.mdx`.

### Cross-cutting lessons

- Relayed traffic is not local: the relay origin, loopback sockets (OpenTunnel
  forwards remote traffic over loopback) and any tunnel URL must never be
  treated as authentication. Every frame is authorized on the host.
- Exchange the one-time pairing credential for a per-device credential that can
  be revoked. OpenCode derives 400-day session tokens from the server password
  (so password rotation signs everything out); OpenMausBot stores only a token
  digest; Orca exchanges the scanned ticket for a phone-generated device token.
- Live event streams need explicit resync: OpenCode's SSE is live-only with a
  `server.connected` marker and clients refetch state; OpenMausBot adds
  resumable cursors and hydrates after gaps. A full snapshot on every reconnect
  plus a bounded replay ring is the simple, safe version.
- Bound every queue (OpenCode 4096 frames per subscriber, Orca outbound
  backpressure queue) and evict the slow consumer rather than buffering
  without limit.
- Defense in depth: explicit CORS/Origin/`Sec-Fetch-Site` checks, auth
  independent of CORS, no redirects while redeeming a code, capped response
  sizes, constant-time comparisons, redacted URLs/logs, and a policy switch
  that turns phone access off completely.
- Every product keeps the computer as the source of truth; the phone is a thin
  client. None of them can wake a sleeping/off computer.

### What we take, and what we reject

Take:

1. **Outbound relay, no inbound ports.** Works on Wi-Fi and cellular behind
   NAT/CGNAT; no port forwarding, no firewall rule.
2. **Short-lived, single-use pairing** with QR carrying a high-entropy secret
   and the pinned host key; 6-digit fallback is rate-limited and confirmed on
   the desktop.
3. **Per-device keys, not reusable bearer tokens.** Host and phone each have a
   signing keypair; sessions use fresh ephemeral ECDH keys.
4. **Relay is blind.** Application frames are encrypted end to end; the relay
   only routes small opaque frames, enforces limits and keeps TTL metadata.
5. **Default-deny surface.** Only purpose-built messages for voice, screen,
   commands and state; never generic settings, files, terminal or provider
   keys.
6. **Keep the existing local safety.** Stop/Escape and pointer takeover still
   win; approvals stay on the PC; local UI shows when the phone is viewing.
7. **Bounded queues and clean failure.** No unbounded buffering, no queued
   actions executed later, voice stops when its owner disconnects.

Reject for v1:

- OpenTunnel/Cloudflare Tunnel as a dependency: they solve TLS exposure for an
  HTTP server, but we would still need app-layer authentication and a public
  endpoint. A small relay is simpler to self-host and auditable.
- WebRTC for transport: public STUN fails on symmetric NAT/cellular without
  TURN; a relay is needed anyway. JPEG screen frames over the encrypted
  WebSocket are deterministic and enough for companion viewing (1 fps).
- Broad host access: Jiwa is a desktop-control agent, so the phone surface must
  stay narrower than Orca's.

## 3. Architecture

```
  Phone (installable PWA, HTTPS)            Relay (HTTPS + WSS, blind)              PC: Jiwa main process
  ┌──────────────────────────┐   WSS    ┌────────────────────────────┐   WSS    ┌────────────────────────┐
  │ Home Voice Screen        │◀────────▶│ static PWA + WS router     │◀────────▶│ app/mobile/bridge.js   │
  │ Activity Settings        │ cipher-  │ per-host Durable Object /  │ cipher-  │ pairing, sessions,     │
  │ WebCrypto P-256 + AES-GCM│ text     │ in-memory room, TTL offers │ text     │ scopes, voice, screen  │
  └──────────────────────────┘          └────────────────────────────┘          └───────────┬────────────┘
                                                                                             │ existing main hooks
                                                                                   ┌─────────▼─────────┐
                                                                                   │ connect()/live    │
                                                                                   │ media("frame")    │
                                                                                   │ run()/stop()/ui() │
                                                                                   └───────────────────┘
```

- **PC host bridge** lives in the Electron main process, not in the renderer.
  It owns keys, device registry, relay socket, pairing, sessions and message
  validation. Renderer gets only status/devices/QR URL through narrow IPC.
- **Relay** serves the PWA and routes WebSocket frames between one host channel
  and its devices. It stores only channel/token hashes, device id/token hashes
  and short-lived pairing descriptors (never ciphertext content or keys).
- **Phone app** is an installable PWA served by the relay:
  - HTTPS is required for microphone access in mobile browsers; serving the app
    and WebSocket from the same relay origin avoids mixed content and CORS.
  - No store signing, no per-platform codebase; updates ship with the relay.
  - Android/iOS can add it to the home screen. A native shell can wrap the same
    protocol later for OS keychain, closed-app push and a pinned-TLS LAN fast
    path. In v1 the relay also serves phones on the same Wi-Fi, so there is one
    connection path to test and secure.
- **Why not WebRTC screen/voice?** The relay WebSocket already carries an
  authenticated encrypted channel. PCM audio at 16/24 kHz is tiny; 1 fps JPEG
  screen frames are ~100-300 KB. This avoids TURN/ICE failure modes and keeps
  one connection state machine.

## 4. Connection establishment (the part that must not break)

### 4.1 Keys and encoding

- P-256 ECDSA identity keys (host and device); P-256 ECDH ephemeral keys per
  session; HKDF-SHA256; AES-256-GCM. All are native in Node `crypto` and
  WebCrypto, with no new desktop dependency.
- Canonical base64url (no padding), strict length checks, UTF-8 JSON validated
  by an allowlist schema (no `JSON.parse` data passed onward unchecked).
  Public keys are JWK restricted to `{kty:"EC", crv:"P-256", x, y}` with
  canonical coordinates; no other curves or key types are accepted. Inputs
  that fail validation never reach key import or signing.
- Signatures are raw 64-byte P1363 in both implementations: WebCrypto ECDSA
  already returns that; Node uses `dsaEncoding: "ieee-p1363"`.
- `hostId` = first 16 bytes of SHA-256("jiwa-host-id/v1\0" || host public key);
  `deviceId` = same with "jiwa-device-id/v1\0". These are routing ids, not
  secrets.
- Host identity private key and registry are stored encrypted with
  `safeStorage.encryptString` (the pattern already used by `context-memory.js`,
  including the Linux `basic_text` refusal). If encryption is unavailable, phone
  pairing is disabled rather than storing keys in clear text.
- Phone device private key is a non-extractable WebCrypto `CryptoKey` in
  IndexedDB; host public key and relay token are stored beside it.

### 4.2 Pairing offer (on the PC)

1. User opens **Phone** tab (dashboard focused), turns **Phone access** on,
   chooses scopes (Voice, Screen, Commands off by default), and clicks
   **Show pairing code**.
2. Host generates: `pairId` (16 random bytes), `pairSecret` (32 random bytes),
   a 6-digit `code` (random, shown on PC), 2-minute expiry, and a descriptor
   `{v:1, relay, hostId, hostName, hostSignPub, pairId, scopes, exp}`.
3. Host registers the descriptor + code (and `pairId` TTL) with the relay so
   the manual-code path and pairing lane work. The relay immediately reduces
   the code to a keyed hash for lookup; it never receives `pairSecret` or any
   private key.
4. Dashboard shows QR (URL `https://relay/#p=<base64url(descriptor + pairSecret)>`),
   the 6-digit code, and a countdown. The payload is in the URL fragment, so
   the browser never sends it to the relay. Offer is single-use; generating a
   new one cancels the old one; 5 failed attempts cancels it.

### 4.3 QR pairing (primary)

1. Phone opens the relay URL with `#p=...`; the app parses it locally, checks
   that the offer's relay origin matches the page origin, calls
   `history.replaceState` to remove the fragment, and shows a confirmation card:
   PC name, relay host, requested scopes, host key fingerprint.
2. Phone generates a fresh device P-256 identity keypair (non-extractable), an
   ephemeral ECDH keypair, and a random 32-byte `relayToken` (kept locally;
   only its hash is ever given to the relay). It connects
   `wss://relay/ws/device` and sends `attach {v:1, hostId, pairId}`. The relay
   forwards only if that `pairId` is a live pending offer.
3. Phone sends `pairRequest`: device id/name/platform, device signing public
   key, ephemeral public key, `clientNonce`, and `proof = HMAC-SHA256(pairSecret,
   "jiwa-pair-request/v1" || transcript)`.
4. Host checks offer is live and unused, constant-time proof match, scopes and
   attempt count. It generates its ephemeral ECDH keypair and `hostNonce`,
   derives the pair key with HKDF-SHA256 over the ECDH secret with salt =
   clientNonce||hostNonce and info = `jiwa-pair/v1` || transcript hash.
5. Host replies `pairOk`: its ephemeral public key, `hostNonce`, device id, and
   an ECDSA signature over the full transcript. Phone verifies the signature
   with the **host key pinned from the QR** and derives the same pair key.
6. Phone sends `pairComplete` encrypted under the pair key, containing
   `relayTokenHash = SHA-256("jiwa-relay-token/v1" || relayToken)`. Host verifies
   it, stores the device (public signing key, scopes, token hash), registers the
   hash with the relay and marks the offer used. Dashboard shows the phone in
   "Paired phones"; the phone stores the pairing, shows "Connected to <PC
   name>", closes the pairing socket and reconnects on the normal authenticated
   lane. The relay never learns `relayToken` itself, only its hash.

### 4.4 Manual 6-digit pairing (fallback)

- User opens the relay URL on the phone (no QR), enters the 6-digit code.
- Phone asks the relay `POST /api/pair/lookup {code}` (rate-limited, generic
  failures); the relay returns the pending descriptor **without** `pairSecret`.
- Phone connects on the pairing lane, sends `pairRequest` with the code proof
  (code itself, verified by the host; max 5 attempts per offer, 5 lookups per
  IP/10 min). Because the code is low entropy and the host key was learned from
  the relay, the host **requires a local Allow click** on the pairing card and
  both screens display the same 6-digit SAS derived from the handshake
  transcript. The user confirms name + SAS before allowing.
- On Allow, the host completes `pairOk`, signed by its identity key; the phone
  pins that key for all future connections. Manual pairing is a fallback, not
  the default.

### 4.5 Reconnect and every later session (mutual authentication)

1. Phone connects to relay with `attach {v:1, hostId, deviceId, token}`. Relay
   verifies `SHA-256("jiwa-relay-token/v1" || token)` against the token hash
   the host registered and closes with 4401 if not; host offline closes with
   4404. New connection for the same device replaces the old one (4408).
2. Phone sends `clientHello {v:1, deviceId, ephPub, clientNonce}` as the first
   payload on the attached lane (relay-routed, not yet encrypted). Host looks
   up `deviceId`; revoked/unknown closes without details. Host replies
   `serverHello {v:1, ephPub, hostNonce, sigHost}` where `sigHost` is the
   host's ECDSA signature over the domain-separated transcript of both hello
   payloads. Phone verifies `sigHost` against the pinned `hostSignPub`, derives
   the session keys, signs the same transcript including `sigHost` with its
   device key, and sends `clientAuth {sigDevice}`. Host verifies `sigDevice`
   against the stored `deviceSignPub` before accepting any application frame.
3. HKDF-SHA256 derives `k_m2h`, `k_h2m` (32 bytes each) and `sessionId` from the
   ECDH secret, salt = clientNonce||hostNonce, info = `jiwa-session/v1` ||
   transcript hash. Ephemeral keys give forward secrecy; nonces prevent replay
   of an old handshake. Neither side sends application data before the other's
   signature is verified.
4. Every application frame is sealed with AES-256-GCM. Header (32 bytes):
   `sessionId(16) || version(1) || kind(1) || direction(1) || counter(8) ||
   reserved(5)`; AAD = header; IV = first 4 bytes of sessionId XOR direction
   byte || counter (8 bytes big-endian). Each direction has its own key and
   strictly increasing counter starting at 0. Replay, reorder, a reflected
   frame, a tampered header or counter overflow fails authentication and closes
   the session. WebSocket ordering makes strict counters safe; reconnect starts
   a new session at 0. Frames are capped at 256 KiB (screen frames retried at
   lower quality/size if larger).
5. Keepalive: phone sends an app-level ping every 15s and treats 45s of silence
   as a timeout only while visible (a frozen/backgrounded tab is not a dead
   link); the relay pings sockets and tolerates three missed pongs before
   terminating; the host never reaps established sessions on a quiet timer
   (only abandoned handshakes). Reconnect backoff is capped short (phone 5s,
   host 10s, jitter) and retries immediately on `online`/foreground. Phone
   never queues control messages across offline; the user sees "PC offline"
   instead of actions executing later. On reconnect the host sends a full
   `state.snapshot` plus up to 50 activity events. Protocol mismatch returns a
   clear "update Jiwa on PC / reload phone app" state, not infinite retry.

## 5. Relay protocol and self-hosting

- One small Node service (`relay/server.js`, `ws` only) + static PWA; deployable
  to any host with TLS (Dockerfile provided). A Cloudflare Worker/Durable Object
  port can be added later for an official hosted endpoint. Local development
  uses `http://127.0.0.1:8787` (browsers allow microphone on localhost); real
  phones require HTTPS/WSS. For a quick real-phone smoke test before a relay is
  hosted, the local relay can be fronted temporarily by Caddy or an HTTPS tunnel
  — that is only a test convenience, not the architecture.
- Endpoints:
  - `GET /` and static assets: PWA. Strict CSP, no third-party scripts, frame
    ancestors denied. `POST /api/pair/lookup` requires JSON and same-origin
    (`Sec-Fetch-Site`/Origin); no CORS headers are emitted.
  - `GET /api/health`: version/capabilities.
  - `POST /api/pair/lookup`: manual-code lookup; rate-limited; returns pending
    public descriptor only.
  - `WS /ws/host`: first JSON `register {v, hostId, hostToken, deviceTokens,
    offers}`. Requests carrying a browser `Origin` header are refused. Relay
    claims a new hostId only on first use (random 128-bit id); later connects
    must match the stored host token hash. Host control JSON: `offer`,
    `cancel-offer`, `register-device`, `revoke-device`, `pause`, `resume`.
  - `WS /ws/device`: requires `Origin` equal to the relay's public origin;
    first JSON `attach`. Only after attach are binary frames routed.
- Binary routing: host and device sockets exchange opaque payloads. The relay
  tags device->host frames with a 16-byte peer tag (`deviceId` or `pairId`) and
  routes host->relay frames by the tag in a 1-byte kind + 16-byte tag header.
  JSON control messages use the text channel. Relay never parses the encrypted
  payload except the one-byte handshake/sealed discriminator.
- Limits: 256 KiB max frame, 2 MiB / 64 frames buffered per device (overflow
  closes that device), connection rate per IP, 5 code lookups per IP per 10
  min, 5 pairing attempts per offer, 5s attach timeout. Close codes: 4401 bad
  credential, 4403 revoked, 4404 host offline, 4408 replaced/peer dropped, 4409
  protocol mismatch, 4429 limit, 4503 draining.
- Privacy: no message logging; host token, device tokens and manual pairing
  codes are stored as keyed/hashed values, offers TTL 2 min. No ciphertext
  persistence. Turning **Phone access** off
  sends `pause` (relay refuses new attaches) and closes the host socket; the
  phone shows PC offline. Revoking a device removes its hash and sends 4403 /
  closes its socket in the same operation when online; cleanup repeats on next
  host connect.

## 6. Message surface (host-enforced, default deny)

Every message has a schema, size cap and scope check. Unknown kinds are denied
and counted; repeated invalid input closes the session.

| Message | Scope | Behaviour on PC |
| --- | --- | --- |
| `state.snapshot` / `state` / `event` | any paired | sanitized state + bounded activity ring (max 50) |
| `voice.start` | voice | starts remote voice if PC is idle, provider is direct and local voice is inactive; returns `{rate, chunkMs:20}` or a plain error |
| `voice.audio` (binary) | voice | 100 ms PCM16LE mono packets split into 20 ms chunks for the live session; dropped while muted; never fed to approval voice recognition |
| `voice.muted` / `voice.stop` | voice | same mute and stop semantics as the bar; Stop ends the session |
| `voice.ended` / audio out | voice | downlink PCM16LE 24 kHz from the provider; `silence` flushes the phone queue on barge-in |
| `screen.subscribe` / `unsubscribe` | screen | start/stop 1 fps JPEG loop through existing `media("frame")`; frames capped at 1280px/300 KB and recompressed if needed |
| `screen.frame` / `screen.error` | screen | encrypted frame with sequence/timestamp; friendly error if capture permission is missing |
| `command.send` | commands | 1..5000 chars; runs only when PC is not busy/listening/reviewing; never focuses the dashboard; result arrives as normal events |
| `command.stop` | commands | same as pressing Stop on PC |
| `device.unpair` | own device | revoke self on host (equivalent to desktop revoke), then wipe local state |

Not exposed: settings, provider/API configuration, keys, files, terminal,
shell, power controls, clipboard, window enumeration, raw desktop actions,
other devices, approval responses, pairing creation or revocation of other
devices. Approvals remain local to the PC; when a review opens mid-session,
phone audio is dropped and state shows "Waiting for approval on PC".

## 7. Wiring into Jiwa

### New files

- `app/mobile/crypto.js` — key generation, JWK/raw conversion, P1363 sign/verify,
  ECDH, HKDF, sealed frame open/seal, fingerprints.
- `app/mobile/protocol.js` — version, limits, message validators, error codes.
- `app/mobile/store.js` — safeStorage-encrypted `mobile.json`, atomic write,
  device registry, host identity.
- `app/mobile/bridge.js` — relay client, pairing state machine, sessions,
  device registry, dispatch, state/event fan-out, keep-awake guard.
- `app/mobile/qr.js` — small vendored MIT QR encoder used by the dashboard
  renderer.
- `relay/server.js`, `relay/package.json`, `relay/Dockerfile`, `relay/README.md`.
- `relay/public/` — PWA (`index.html`, `app.js`, `crypto.js`, `connection.js`,
  `audio.js`, `audio-worklet.js`, `styles.css`, `manifest.webmanifest`, `sw.js`,
  icons).
- Tests: `test/mobile-crypto.test.js`, `test/mobile-bridge.test.js`,
  `test/mobile-relay.test.js` (fast, fake relay + real PWA crypto module under
  Node WebCrypto for host<->phone interop).

### `app/main.js` hooks

- Instantiate `mobileBridge` once `hub` exists (after `jiwa.start(...)`), pass
  callbacks:
  - `getState()` — sanitized snapshot built from existing state fields (no keys,
    paths, provider secrets or window titles).
  - `onCommand(text)` — `runRemoteText(text)`: try `hub.web(text)`, otherwise
    `run(text)` without `show()`/`ui("prepare")` so the local dashboard and
    focused app are not hijacked; reject when busy/voice/reviewing.
  - `startVoice()` / `feedAudio(bytes)` / `stopVoice()` / `setMuted(on)`.
    Refactor `startListening()` into a shared session start with a `remote`
    branch that skips `release()`/`inFront`/bar mic setup, sets
    `voice = true`, `awaitingMic = false`, and returns `client.rate`. The
    existing `ipcMain.on("audio")` body becomes `feedVoiceAudio(bytes)` so bar
    and bridge use the same path; `reviewing()` drops remote audio instead of
    forwarding it to `answer.audio`.
  - Local bar start while remote voice owns the session takes over for the
    person at the PC and tells the phone voice moved to the PC. Local Stop /
    Esc / pointer takeover still calls `stop()` and ends remote voice.
  - `playAudio` in `connect()`: when a remote device owns voice, send chunks to
    `mobileBridge.voiceOut(chunk)` instead of the bar; `stopAudio` calls
    `mobileBridge.silence()`. Normal local voice is unchanged.
  - `captureFrame()` — `media("frame")` then optional `nativeImage` resize/JPEG
    to fit the cap. Screen loop runs only while subscribed and access is on.
  - `getRecentEvents()` — bounded ring buffer filled from `ui()` and hub
    notifications.
- `ui(name, data)` calls `mobileBridge?.onUi(name, data)` (state deltas,
  transcript, reply, review/mute/end). `stop()` and `finish()` notify the bridge
  so an owned voice session ends cleanly. `cleanup()` closes the bridge and
  stops the power-save blocker.
- `adapter.state()` adds `mobile: mobileBridge?.status()` (enabled, relay
  state, devices, pair offer QR URL + code + expiry, session viewers, keep
  awake, encryption availability).
- `adapter.mobile(data, win)` handles dashboard ops from `jiwa.js`:
  `status`, `enable`, `pairStart` (requires `win.isFocused()`), `pairCancel`,
  `pairAllow`, `revoke`, `relay` (HTTPS/WSS, validated), `keepAwake`,
  `stopSession`. `enable`/`pairStart` refuse when safeStorage is unavailable.
- `jiwa.start({ ..., onEvent })`: in `jiwa.js notify()`, after building the
  event object, call `adapter.onEvent?.(payload)` so hub-level events (tasks,
  web opens, voice ended) reach the phone without touching the renderer.
- `applyPresence`/tray tooltip includes "Phone viewing screen" while a screen
  subscription is active; local indicator plus desktop pairing confirmation.

### `app/jiwa.js`, `app/jiwa.html`, `app/jiwa-view.js`, `app/jiwa.css`

- `jiwa.js` `jiwa:action`: route `op === "mobile"` to `adapter.mobile(data, w)`
  after the existing sender/frame check; focus checks live in main.
- `jiwa.html`: add nav button `data-tab="phone"` (icon phone) and
  `<section id="phone" hidden>` with: access toggle, scope checkboxes, pairing
  card (QR canvas/SVG, link, 6-digit code, countdown, Cancel, Allow request
  card), paired devices list with Revoke, live remote-session card with Stop,
  relay URL field, keep-awake toggle, encryption-unavailable notice.
- `jiwa-view.js`: phone icon; in `paint(d)` render `d.mobile`; QR drawn locally
  from the URL (never sent to a QR service); countdown timer refreshes expiry;
  buttons call `action("mobile", { op, ... })`. `jiwa-preload.js` needs no
  changes because `pilot.send` already forwards to `jiwa:action`.
- `jiwa.css`: styles using existing tokens.

### `app/gemini.js`, `app/realtime.js`, `app/bar.js`

No protocol changes. `gemini.js` already forwards input audio, screen frames
and `playAudio`/`stopAudio`; the bridge sits at the `connect()` callbacks in
`main.js`. `bar.js` keeps working for local voice; remote screen capture uses
its existing `media` handler while hidden (window has
`backgroundThrottling: false`). If hidden capture proves unreliable in a
platform build, add a small dedicated hidden capture window using the same
`getDisplayMedia` handler; do not widen the handler's frame check.

## 8. Phone app (PWA): one calm area + Visi agent

The phone app (v2) follows the light-first `Supr Agent` reference and reduces
the old five tabs to one main area plus separate Settings and pairing screens.
It is built on the vendored MIT `visi` core (`relay/public/js/visi.js`, commit
`a33c738`) rendered on a WebGL canvas with an accessible CSS fallback.

**Main area (single scroll, no bottom tabs):**

- Top bar: `Jiwa Agent` wordmark, status pill (Connected / Connecting / PC
  offline / Pair again; tap to retry), and a separate gear button that opens
  Settings. Inside a call the status pill and gear are replaced by round Mute
  and End call buttons at the top-right (no bottom controls or timer row).
- Idle: `Remote session` heading + `<PC> · Connected from your phone`
  subtitle, black `Windows Preview` card with LIVE pill and tappable
  fullscreen preview (short/wide body, mock workspace placeholder while waiting,
  real frame once streaming), optional `Work in progress` card with step
  counter and Done / Working / Next checklist, the live Visi agent, and the
  `Voice call` row with `Start call`. When a plan/busy task is active the work
  card takes the middle and the Visi stage steps aside to keep everything above
  the composer. A reply or error appears as a soft bubble above the idle Visi.
- Call: heading/plan hide; the preview collapses to a black `Windows Preview`
  card with a centered Show/Hide pill (paused while collapsed to save
  bandwidth); a large Visi character listens, thinks, speaks and works with a
  centered live speech/transcript line above it. Calls survive app
  switching/screen dim; screen streaming pauses while hidden and resumes on
  return.
- Fixed bottom composer: round `+` quick-actions button, `Send instructions…`
  input and black send button. Quick actions open a bottom sheet with Activity
  (all recent events), Show/Hide preview, mute/end call, Stop everything and
  Settings. Typed instructions are rejected while a call is active.
- Rendering: `#screenRoot` and `#overlayRoot` stay mounted. Snapshot/event
  updates patch slots in place (status pill, work card, voice row, preview
  frame, speech line, transcript) and only rebuild the main view when the
  layout changes (idle <-> call <-> work card); the Visi WebGL canvas, composer
  and scroll position are never remounted by state updates, sheets or toasts.
  This removes the flicker and lost taps of the old full-`innerHTML` render.
- Visi mapping: activity follows connection/voice/task state (idle, listening,
  thinking, speaking driven by playback level, working -> ball); feelings stay
  in the calm blue reference palette (own blue colours for all eleven feelings,
  activity hue rotation disabled in the vendored bundle) and express events
  through accents and small activity changes.
- Settings (separate page, gear icon / back button): host card with
  fingerprint, relay, pair date, scope chips and Reconnect, Appearance
  segmented control (Light / Dark / Auto, persisted in localStorage, dark
  palette via CSS variables), Forget this PC (two-tap, revokes self when
  online) and Pair another PC. Tokens and keys never render.

**Onboarding:** welcome (Visi + steps + 6-digit code + saved computers), QR
confirm card (host, fingerprint, scopes), and pairing progress/SAS cards use
the same light/dark theme tokens.

**Layering / beneath mechanism:** sticky top bar (30) < fixed composer dock
(40, gradient fade over scroll content) < quick-action/activity bottom sheet
backdrop (60) and sheet (70) < toast (80). Main content reserves bottom padding
so the composer never covers a control. All transitions respect
`prefers-reduced-motion`.

## 9. Failure cases and invariants

- PC off/asleep/Jiwa closed -> relay reports host offline (4404); phone retries
  with backoff; no action is queued for later. A sleeping PC is not reachable;
  the optional keep-awake toggle prevents app suspension while access is on and
  a device is paired, but closing a laptop lid may still sleep it.
- Local user takes over (mouse/keyboard, Esc, Stop, bar focus) -> existing guard
  pauses/stops; phone sees the same state; local wins.
- Phone loses network mid-voice -> host stops remote voice immediately; screen
  subscription ends; running desktop task is not cancelled silently and its
  result appears on reconnect.
- Relay restarts -> host reconnects and re-registers device token hashes from
  its encrypted registry; phone retries; voice reconnects only as a fresh call.
- Wrong/expired/replayed code, tampered frame, reflected frame, unknown device,
  revoked device, oversized frame, origin mismatch: rejected before any host
  action; close codes do not leak whether a code or device exists beyond the
  documented offline/unauthorized cases.
- Multiple phones: any paired phone can view state; voice is exclusive (second
  start gets "Voice already active"); screen has one capture loop broadcasting to
  subscribed devices in the same scope; commands reject while busy.
- Mirroring the relay: even a malicious relay sees only host/device ids, token
  hashes, timing, sizes and ciphertext. It cannot read audio, frames, commands
  or keys, and cannot forge a frame or device without breaking AES-GCM/ECDSA.

## 10. Implementation order

1. **Crypto + protocol** (`app/mobile/crypto.js`, `protocol.js`) and fast
   interop tests with the PWA crypto module; verify P1363 signatures, HKDF
   vectors, frame tamper/replay/counter tests.
2. **Relay** (`relay/server.js`, static stub PWA) with unit tests for attach,
   routing, lookup limits, expiry, revoke and frame caps.
3. **Host bridge** (`store.js`, `bridge.js`) with a fake relay in tests:
   pairing (QR + manual), reconnect, scopes, device limit, revocation, state
   fan-out, keep-awake.
4. **Main wiring + Desktop Phone tab**: voice session hooks, audio routing,
   screen loop, command path, dashboard UI, QR.
5. **PWA UI**: pairing, Home, Voice, Screen, Activity, Settings, service worker
   and manifest; manual browser check against local relay.
6. **Packaging/deploy notes**: `relay/README.md` with HTTPS deployment; no
   installer changes beyond shipping `app/mobile/**` (already covered by
   `app/**` in electron-builder) and the `relay` npm script.

Deliberately light verification while shipping (per request): run only the new
mobile test files plus affected existing unit tests (`preload`, `jiwa-090`,
`gemini`/`input-guard` if touched), not the whole suite; manual two-device check
later.

## 11. Open prerequisites

- **Relay URL**: "from anywhere" needs one deployed HTTPS/WSS relay (the PWA is
  served from it too). The code can ship with a configurable relay URL and a
  local dev relay; deploying the official instance needs a host/domain
  (Node/Docker anywhere, or a Cloudflare Worker port). No credentials for a
  cloud account are present in this workspace, so deployment is a separate
  decision.
- **PWA vs native first**: recommended PWA first (works on both platforms,
  instant updates, no signing/store), with the same protocol and server for a
  later native shell or Web Push. Native-first would require Android/iOS
  toolchains and store review before anything is testable.
