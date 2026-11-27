Signaling and media backend for **Connect**, an end-to-end encrypted WebRTC video conferencing app. It runs a Selective Forwarding Unit (SFU) built on mediasoup - the server routes media frames that are encrypted by the clients, so it cannot decrypt them.

Part of the Connect system:

| Repo | Role |
|---|---|
| [Connect-Frontend](https://github.com/HET-SHUKLA/Connect-Frontend) | React web client (WebRTC + E2EE) |
| [Connect-Backend](https://github.com/HET-SHUKLA/Connect-Backend) (this repo) | Signaling + mediasoup SFU + TURN credentials |
| [authentication-service](https://github.com/HET-SHUKLA/authentication-service) | Accounts, JWT, sessions (not yet enforced by this backend) |

## Status

Working: room creation by code, Socket.IO signaling, mediasoup SFU with a per-core worker pool, Opus + VP8, client-side frame-level E2EE (push-based key distribution, fail-closed, security code), peer names and mic/cam state.
Not built yet: JWT authentication on REST/Socket.IO, persisted rooms (PostgreSQL), room passwords, host controls / end-room, simulcast and extra codecs, Dockerfile and metrics, room-key rotation. Rooms are currently kept **in memory** and are lost on restart.

## The Problem

A peer-to-peer mesh collapses past two participants - every new peer multiplies upload bandwidth for everyone. Without a TURN server, connections fail silently for users behind symmetric NAT (~15% of real-world traffic). And a standard SFU solves the scaling problem but introduces a new one: the server can inspect every frame it forwards. This backend addresses all three - an SFU for N-participant rooms, HMAC-signed short-lived TURN credentials for NAT traversal, and a per-room key exchange that keeps the forwarded RTP opaque to the server.

## Technical Highlights

- **mediasoup SFU with round-robin worker pool** - one mediasoup `Worker` process is spawned per CPU core. Rooms are assigned routers via round-robin across the worker pool, so media processing is parallelized across cores. (A worker death currently shuts the whole server down; isolating it per room is planned.)

- **Per-room E2EE key exchange over the signaling channel** - each client sends its ECDH public key inside `join-room`; the server returns the existing peers (with their keys) in `joined-room` and announces the newcomer with `peer-joined`. The first peer generates the room key; every peer that holds it wraps the key for each newcomer and sends `key-exchange`. The server relays that payload opaquely - it never holds the plaintext key, so the frames it forwards are undecipherable to the server. Clients show a short **security code** (hash of the room key) to compare out of band. Known limitations: the server relays the public keys, so a malicious server could substitute them (compare the security code), and the key is not rotated when peers leave; see [specs/03-e2ee.md](./specs/03-e2ee.md).

- **HMAC-SHA1 TURN credentials (helper ready, not yet wired)** - `utils/turn.ts` generates 1-hour credentials signed with the shared `TURN_SECRET` (coturn `use-auth-secret` style). Today `/api/turn-credentials` and transport creation return the static `TURN_SERVERS` list from the environment; switching them to the HMAC credentials is on the roadmap.

- **Fully typed Socket.IO message bus** - every client→server and server→client message shape is declared as a discriminated union in `types.ts`, and each message is emitted as an event named after its `type`. The message router in `index.ts` uses an exhaustive `switch` with a `never` guard, so TypeScript will catch an unhandled message type at compile time rather than silently dropping it at runtime.

## Architecture

The signaling server and SFU are colocated in a single Node.js process. The Socket.IO server handles all signaling (join, transport negotiation, key exchange, media state), Express handles REST (room creation, ICE server endpoint). mediasoup workers run as separate C++ child processes managed by the Node.js parent - media never passes through the JS event loop.

```
Client A                        Server                        Client B
   │                               │                               │
   │── POST /api/rooms ───────────▶│                               │
   │◀─ { roomId } ─────────────────│                               │
   │                               │                               │
   │── join-room {name,publicKey} ▶│                               │
   │◀─ joined-room {peers: []} ────│   (empty ⇒ A creates the key) │
   │── create-transport / produce ▶│                               │
   │                               │◀─ join-room {name,publicKey} ─│
   │◀─ peer-joined {B} ────────────│─ joined-room {peers:[A]} ────▶│
   │                               │                               │
   │  ── E2EE Key Exchange ──────────────────────────────────────  │
   │── key-exchange {to: B} ──────▶│── key-exchange-received ─────▶│
   │                               │                               │
   │                               │──── new-producer ────────────▶│
   │                               │◀─── consume ─────────────────│
   │◀════════ RTP (encrypted) ═════╪════════ RTP (encrypted) ═════│
   │           (SFU forwards,      │         server cannot read)   │
```

```
mediasoup Worker Pool
┌──────────┐ ┌──────────┐ ┌──────────┐
│ Worker 0 │ │ Worker 1 │ │ Worker N │  ← 1 per CPU core
│ Room A   │ │ Room B   │ │ Room C   │  ← round-robin assignment
└──────────┘ └──────────┘ └──────────┘
```

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js (ESM) |
| Language | TypeScript 5 |
| SFU | mediasoup 3 |
| Signaling | Socket.IO 4 |
| HTTP API | Express 5 |
| Validation | Zod 4 |
| NAT Traversal | TURN (HMAC-SHA1 short-lived credentials) |
| Encryption | Per-room key exchange over signaling (client-side E2EE) |

## Project Structure

```
src/
  index.ts            # HTTP + Socket.IO bootstrap, message router, disconnect cleanup
  api.ts              # REST routes
  rooms.ts            # In-memory room registry (codes, 1 h expiry when empty)
  config.ts           # Zod-validated environment
  types.ts            # Signaling message types (mirrored in Connect-Frontend)
  handlers/           # join-room, create-transport, connect-transport, produce, consume
  mediasoup/          # worker pool, router per room, transports, per-room peer/producer state
  utils/              # TURN credential helper, send helper, constants
```

Contributors and AI agents: see [AGENTS.md](./AGENTS.md). This repo is self-contained: specs, ADRs and agent prompts live in [specs/](./specs/README.md) and `.github/`.

## Local Setup

**Prerequisites:** Node.js 20+, Python 3 and a C++ build toolchain (`build-essential` on Linux / Xcode CLT on macOS) - required to compile the mediasoup native worker.

### 1. Clone and install

```bash
git clone https://github.com/HET-SHUKLA/Connect-Backend.git
cd Connect-Backend
npm install
```

The `postinstall` script automatically compiles the mediasoup C++ worker binary.

### 2. Configure environment

Create a `.env` file in the project root:

```env
WS_PORT=8080
ANNOUNCED_IP=127.0.0.1        # Your public/LAN IP - used in ICE candidates
TURN_SECRET=your-turn-secret  # Shared secret for HMAC TURN credential signing
TURN_HOST=your.turn.host      # Hostname of your TURN server
TURN_SERVERS=[]               # JSON array of ICE server objects (can be [] for local)
CORS_ORIGIN=http://localhost:3000
```

| Variable | Description |
|---|---|
| `WS_PORT` | Port the HTTP + WebSocket server listens on |
| `ANNOUNCED_IP` | Public/NAT address to announce in addition to the machine's own interface addresses (all local IPv4 addresses are always offered over UDP and TCP). `127.0.0.1` is fine for LAN development |
| `TURN_SECRET` | Shared secret for HMAC-SHA1 TURN credential generation |
| `TURN_HOST` | Hostname of your TURN server (e.g. `turn.yourdomain.com`) |
| `TURN_SERVERS` | Optional. JSON array of ICE server configs passed to clients. Use `[]` locally |
| `TURN_USERNAME` / `TURN_PASSWORD` | Optional static TURN credentials |
| `LOKI_URL` | Optional. Loki base URL (e.g. `http://localhost:3100`); audit events (logins, meetings joined/left) are pushed there for Grafana |
| `CORS_ORIGIN` | Optional. Applied to both REST and Socket.IO; defaults to `*` when unset. Set it to the frontend origin outside local development |

`WS_PORT`, `ANNOUNCED_IP`, `TURN_SECRET` and `TURN_HOST` are required; the server exits on startup if they are missing or invalid.

### 3. Start the server

```bash
npm run dev
```

The server is now running at `http://localhost:8080`. Other scripts: `npm run build` (compile to `dist/`) and `npm start` (run the build).

mediasoup uses ports 40000-49151 (UDP, with TCP as fallback) for media; they must be reachable from other devices.

**Troubleshooting: participants are visible but video/audio is black or silent.** Signaling (TCP) works but media (UDP/TCP 40000-49151) does not reach the server. Check: both devices are on the same WiFi and the router has no "client/AP isolation" or guest-network mode; the phone is not on mobile data or a VPN; a firewall allows `node`. The server log prints `[media] … DTLS connected via udp <client-ip>` when a browser connects; if you only see `DTLS connecting`, packets are not arriving. The web app also shows a "Media connection failed" toast. There is no automated test suite yet.

### Create a room and connect

```bash
# Create a room
curl -X POST http://localhost:8080/api/rooms
# → { "roomId": "AB3K7X" }

# Verify it exists
curl http://localhost:8080/api/rooms/AB3K7X
# → { "roomId": "AB3K7X" }

# Get ICE servers
curl http://localhost:8080/api/turn-credentials
```

### REST API

A **Bruno collection** with tests is in [`Connect Bruno Collection/`](<./Connect Bruno Collection>) (select the `Local` environment; headless: `npx @usebruno/cli run --env Local -r`). Real-time signaling is Socket.IO and is exercised by the web app; the collection covers REST and the Socket.IO handshake.

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/rooms` | Create a room, returns `{ roomId }` |
| `GET` | `/api/rooms/:roomId` | Check a room exists (404 otherwise) |
| `GET` | `/api/turn-credentials` | ICE server list for clients |
| `GET` | `/api/mediasoup-client.js` | Serves the mediasoup-client bundle (used by `src/sample.html`) |

Then connect a Socket.IO client to `http://localhost:8080` and emit `join-room` with `{ "type": "join-room", "roomId": "AB3K7X", "name": "Alice", "publicKey": "<base64 ECDH P-256 public key>" }`. Event name = message `type`. An unknown room or an invalid key yields a `join-error` event and a disconnect. Normally you use [Connect-Frontend](https://github.com/HET-SHUKLA/Connect-Frontend), which does all of this (and needs HTTPS off localhost for camera and WebCrypto).

## Signaling Message Reference

All messages are Socket.IO events named after the message `type`; the payload is the JSON message. The client→server and server→client contracts are fully typed as discriminated unions in `src/types.ts`; the field-level reference is in [specs/02-signaling-sfu.md](./specs/02-signaling-sfu.md).

**Client → Server**

| Message type | Purpose |
|---|---|
| `join-room` | Join an existing room: `roomId`, display `name`, ECDH `publicKey` |
| `create-transport` | Request a send or receive WebRTC transport |
| `connect-transport` | Complete DTLS handshake with transport DTLS params |
| `produce` | Start sending audio or video |
| `consume` | Start receiving a remote producer's stream |
| `media-state` | Tell the room whether mic / camera are on |
| `key-exchange` | Send an encrypted room key to a specific peer |
| `chat-message` | Send an end-to-end encrypted chat message (ciphertext) to the room |

**Server → Client**

| Message type | Purpose |
|---|---|
| `joined-room` | Confirms join: assigned `peerId` and the `peers` already in the room |
| `peer-joined` | A new peer arrived (name, public key, media state) |
| `router-rtp-capabilities` | Sends router codecs for client-side device loading |
| `transport-created` | ICE/DTLS params for the new transport |
| `produce-created` | Confirms producer creation with `producerId` |
| `new-producer` | Notifies peers of a new stream to consume |
| `consumer-created` | RTP params for the new consumer |
| `peer-left` | Notifies peers of a disconnection |
| `peer-media-state` | A peer toggled mic / camera |
| `join-error` | Room not found / invalid key; the server then disconnects the socket |
| `key-exchange-received` | Delivers an encrypted room key from another peer |
| `chat-received` | Delivers an encrypted chat message |