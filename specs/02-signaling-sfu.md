# 02 — Signaling, Rooms and SFU (Connect-Backend)

Repo: Connect-Backend · one Node.js process: Express (REST, `/api`) + Socket.IO 4 (default path `/socket.io`) + mediasoup workers. Port `WS_PORT` (default 8080). **This repo owns this contract**; Connect-Frontend mirrors it by hand (`src/types.ts`).

## Room lifecycle (target, report §4.4)

| State | Trigger | Next | Side effects |
|---|---|---|---|
| PENDING | Host calls `POST /rooms` | ACTIVE | Room row created, host assigned, room ID generated |
| ACTIVE | Participant joins via WebSocket | ACTIVE | Participant row, mediasoup transports created |
| ACTIVE | Host ends room (`room:end`) | CLOSING | Transports destroyed, disconnect broadcast |
| CLOSING | All sockets closed | CLOSED | Status persisted, audit log |
| CLOSED | Rejoin attempt | CLOSED | `403 Forbidden`, no state change |

**Current:** a room is an in-memory `{ roomId, createdAt }` (6 chars from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`). Router is created on first join and deleted when the last peer leaves. There is no host concept, persistence, password, or end-room.

## REST (as implemented)

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/rooms` | Create room → `{ roomId }` (no auth) |
| GET | `/api/rooms/:roomId` | Exists? else 404 |
| GET | `/api/turn-credentials` | `{ iceServers }` from `TURN_SERVERS` env (HMAC credential generator exists in `utils/turn.ts`, endpoint code for it is commented out) |
| GET | `/api/mediasoup-client.js` | Serves the mediasoup-client bundle (used by `src/sample.html`) |

| POST | `/api/audit/login` | `{ user }` → 204; records `<user> logged in` in the audit log (client-reported, informational only) |

Audit events (`room created`, `<name> joined/left room`, logins) are printed and, when `LOKI_URL` is set, pushed to Grafana Loki with labels `app=connect`, `event=login|meeting|room` (`src/utils/audit.ts`).

The former `/api/keys/:peerId` public-key registry was **removed**: public keys now travel inside `join-room` / `peer-joined` (see `03-e2ee.md`).

Target: version prefix `/api/v1`, JWT middleware on room create/join, RFC 7807 errors.

## Signaling contract (as implemented: Socket.IO, [ADR-0003](./adr/0003-signaling-transport.md))

Each message is emitted as a Socket.IO event **named after its `type`** (e.g. `emit("join-room", { type: "join-room", roomId, name, publicKey })`). Only `join-room` is accepted before the peer has joined; every later message must carry the `roomId` the peer joined (or none, for `media-state` / `key-exchange`) or it is ignored. An unknown room or an invalid public key yields `join-error { reason }` and the server disconnects the socket. Source of truth: `src/types.ts` (**Connect-Frontend keeps a mirror in its `src/types.ts` — a breaking change here must be announced for the frontend**). The server router in `index.ts` uses an exhaustive `switch` with a `never` guard — adding a `ClientMessage` variant without a case is a compile error; keep it that way, and add the type to `clientEvents`.

Join sequence (all server work after the router is ready is synchronous, so no event can interleave): `joined-room { peerId, peers[] }` → `peer-joined { peer }` broadcast to the others → `new-producer` replay for existing producers → `router-rtp-capabilities`. `peers[]` is empty only for the first peer, which therefore generates the room key.

| Dir | `type` | Payload | Behaviour |
|---|---|---|---|
| C→S | `join-room` | `roomId, name, publicKey` | Name trimmed to 40 chars (default "Guest"). `publicKey` = base64 ECDH P-256 key, validated by regex. Unknown room / bad key ⇒ `join-error`, socket closed |
| S→C | `join-error` | `reason` | |
| S→C | `joined-room` | `peerId, peers: PeerInfo[]` | `PeerInfo = { peerId, name, publicKey, micOn, camOn }` of everyone already in the room |
| S→C | `peer-joined` | `peer: PeerInfo` | Sent to existing peers; they answer with `key-exchange` |
| S→C | `router-rtp-capabilities` | `rtpCapabilities` | Client loads mediasoup `Device` |
| S→C | `new-producer` | `producerId, peerId` | Sent for existing producers on join and for each new producer |
| C→S | `create-transport` | `roomId, direction: send|receive` | One transport per direction; invalid direction ignored |
| S→C | `transport-created` | `id, iceParameters, iceCandidates, dtlsParameters, direction, iceServers` | |
| C→S | `connect-transport` | `transportId, dtlsParameters` | Must be the peer's own send/recv transport |
| C→S | `produce` | `roomId, kind, rtpParameters` | Requires send transport |
| S→C | `produce-created` | `producerId` | |
| C→S | `consume` | `roomId, producerId, rtpCapabilities` | |
| S→C | `consumer-created` | `consumerId, producerId, kind, rtpParameters` | Client matches it to the request by `producerId` |
| C→S | `media-state` | `micOn, camOn` | Stored on the socket and broadcast as `peer-media-state` |
| S→C | `peer-media-state` | `peerId, micOn, camOn` | |
| C→S | `chat-message` | `ciphertext` | Text encrypted by the sender with the room key (AES-GCM, base64 IV+ciphertext); ≤ 8192 chars; relayed to the other peers as `chat-received` |
| S→C | `chat-received` | `fromPeerId, ciphertext` | Opaque to the server |
| C→S | `key-exchange` | `targetPeerId, encryptedRoomKey` | Relayed opaquely; ≤ 1024 chars; target must be in the same room |
| S→C | `key-exchange-received` | `fromPeerId, encryptedRoomKey` | |
| S→C | `peer-left` | `peerId` | On socket close |

Removed in this revision: `request-key`, `key-requested` (key distribution is push-based now).

Heartbeat: Socket.IO ping/pong (25 s interval, 20 s timeout). Disconnect cleanup: remove peer, close send/recv transports (`closeTransport`), broadcast `peer-left`, delete the router and schedule room expiry (1 h TTL) when the room is empty.

### Target contract (report §5.4, Socket.IO style) — not implemented

`room:join {roomId, token, password?}` → `room:joined {routerRtpCapabilities, participants[]}`; `transport:create/created/connect`; `producer:create` / `producer:new`; `consumer:create/created`; `room:leave`; `room:end` (host only). The transport already matches the report (Socket.IO, ADR-0003); only the event vocabulary differs. Renaming is a breaking change for Connect-Frontend (which mirrors the types): do it in one coordinated change, update this file, `types.ts`, and `gap-analysis.md` (G1).

## mediasoup

- One `Worker` per CPU core (`os.cpus().length`); `getWorker()` round-robin; a dead worker currently `process.exit(1)` (README claims a crash doesn't take down all rooms — it does today).
- One `Router` per room. Codecs: `audio/opus` 48k stereo, `video/VP8`. Target adds VP9, H.264 and VP8 simulcast (three spatial layers).
- `WebRtcTransport`: listens on **every local IPv4 interface**, UDP and TCP (TCP is a fallback for networks that drop UDP; UDP preferred), port range 40000–49151 (hard-coded; report default 40000–49999). `ANNOUNCED_IP` is additionally announced (on `0.0.0.0`) only when it is not a local interface address (public IP, NAT, Docker). A stale `ANNOUNCED_IP` therefore no longer breaks LAN media. Server logs `[media] <dir> transport … DTLS connected via udp <client ip>` per transport.
- Producer/Consumer: each peer has one send and one recv transport; consumers are created per remote producer.
- The SFU forwards RTP whose payload is already frame-encrypted by clients (see `03-e2ee.md`).

## Configuration (`src/config.ts`, Zod)

`ANNOUNCED_IP` (required — the address browsers send media to; use the machine's LAN IP for phone testing), `WS_PORT` (required), `TURN_SECRET` (required), `TURN_HOST` (required), `TURN_SERVERS` (optional JSON array), `TURN_USERNAME`/`TURN_PASSWORD` (optional), `CORS_ORIGIN` (optional; applied to REST and Socket.IO, `*` when unset — the frontend normally reaches the backend same-origin through its dev proxy, so CORS is not exercised).

## Integration to build (see features)

Auth middleware (JWT) → persisted rooms with host/password (PostgreSQL via Prisma) → host controls and `room:end` → chat events → metrics (`prom-client`) → Dockerfile with host networking.
