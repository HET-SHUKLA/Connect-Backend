import { Server } from "socket.io"
import { createWorkers } from "./mediasoup/worker.js"
import type { ClientMessage, PeerLeft, PeerSocket } from "./types.js"
import { randomUUID } from "node:crypto";
import { handleJoinRoom } from "./handlers/joinRoom.js";
import { config } from "./config.js";
import { handleCreateTransport } from "./handlers/createTransport.js";
import { handleConnectTransport } from "./handlers/connectTransport.js";
import { handleProduce } from "./handlers/createProducer.js";
import { handleConsume } from "./handlers/createConsume.js";
import { getPeerInRoom, removePeerFromRoom } from "./mediasoup/room.js";
import { audit } from "./utils/audit.js";
import { closeTransport } from "./mediasoup/transport.js";
import { scheduleRoomExpiry } from "./rooms.js";
import { send } from "./utils/helper.js";
import { deleteRouter } from "./mediasoup/router.js";
import { router } from "./api.js";
import express from "express"
import { createServer } from "node:http";
import cors from "cors"

const MAX_CHAT_LENGTH = 8192

const clientEvents: ClientMessage["type"][] = [
    "join-room", "create-transport", "connect-transport",
    "produce", "consume", "key-exchange", "media-state", "chat-message",
]

const MAX_WRAPPED_KEY_LENGTH = 1024

const handleMessage = async (ws: PeerSocket, message: ClientMessage) => {
    // Only join-room is allowed before the peer is a room member, and every
    // later message must target the room the peer actually joined.
    if (message.type !== "join-room") {
        if (!ws.roomId) return
        if ("roomId" in message && message.roomId !== ws.roomId) return
    }

    switch (message.type) {
        case "join-room":
            await handleJoinRoom(ws, message);
            break;
        case "create-transport":
            await handleCreateTransport(ws, message);
            break;
        case "connect-transport":
            await handleConnectTransport(ws, message);
            break;
        case "produce":
            await handleProduce(ws, message);
            break;
        case "consume":
            await handleConsume(ws, message);
            break;
        case "media-state": {
            ws.micOn = message.micOn === true
            ws.camOn = message.camOn === true
            getPeerInRoom(ws.roomId!).forEach(peer => {
                if (peer.peerId !== ws.peerId) {
                    send(peer, {
                        type: "peer-media-state",
                        peerId: ws.peerId,
                        micOn: ws.micOn,
                        camOn: ws.camOn,
                    })
                }
            })
            break;
        }
        case "chat-message": {
            // Ciphertext only: the room key never reaches the server
            if (typeof message.ciphertext !== "string"
                || message.ciphertext.length === 0
                || message.ciphertext.length > MAX_CHAT_LENGTH) break
            getPeerInRoom(ws.roomId!).forEach(peer => {
                if (peer.peerId !== ws.peerId) {
                    send(peer, { type: "chat-received", fromPeerId: ws.peerId, ciphertext: message.ciphertext })
                }
            })
            break;
        }
        case "key-exchange": {
            // Relayed opaquely: the server never sees the room key in clear
            if (typeof message.encryptedRoomKey !== "string"
                || message.encryptedRoomKey.length > MAX_WRAPPED_KEY_LENGTH) break
            const target = getPeerInRoom(ws.roomId!)
                .find(p => p.peerId === message.targetPeerId)
            if (target) {
                send(target, {
                    type: "key-exchange-received",
                    fromPeerId: ws.peerId,
                    encryptedRoomKey: message.encryptedRoomKey
                })
            }
            break;
        }
        default: {
            const _exhaustive: never = message;
            console.warn("Unhandled message type");
        }
    }
}

async function main() {
    await createWorkers()

    const corsOrigin = config.CORS_ORIGIN ?? "*"
    const app = express()
    app.use(cors({ origin: corsOrigin }))
    app.use(express.json())
    app.use("/api", router);

    const httpServer = createServer(app)

    const io = new Server(httpServer, { cors: { origin: corsOrigin } })
    console.log(`Socket.IO server running on http://0.0.0.0:${config.WS_PORT}/socket.io`);

    httpServer.listen(config.WS_PORT, "0.0.0.0", () => {
        console.log(`Server running on http://0.0.0.0:${config.WS_PORT}`)
    })

    io.on("connection", (socket) => {
        console.log("Client connected");

        const ws = socket as PeerSocket
        ws.peerId = randomUUID();
        ws.name = "Guest";
        ws.publicKey = "";
        ws.micOn = true;
        ws.camOn = true;
        ws.producerIds = [];

        // Each client message is a Socket.IO event named after its `type`
        for (const type of clientEvents) {
            ws.on(type, async (payload: unknown) => {
                if (typeof payload !== "object" || payload === null) return
                try {
                    const message = { ...payload, type } as ClientMessage
                    await handleMessage(ws, message)
                } catch (err) {
                    console.error(`Error handling "${type}":`, err)
                }
            })
        }

        ws.on("disconnect", () => {
            if (!ws.roomId) {
                return;
            }

            removePeerFromRoom(ws.roomId, ws);
            audit("meeting", `${ws.name} left room ${ws.roomId}`);
            for (const transportId of [ws.sendTransportId, ws.recvTransportId]) {
                if (!transportId) continue
                closeTransport(transportId)
            }

            const peers = getPeerInRoom(ws.roomId);
            peers.forEach((peer) => {
                const peerLeftMessage: PeerLeft = {
                    type: "peer-left",
                    peerId: ws.peerId,
                }
                send(peer, peerLeftMessage);
            });

            if (peers.length === 0) {
                deleteRouter(ws.roomId)
                scheduleRoomExpiry(ws.roomId)
            }
        })
    })
}

main().catch(console.error)