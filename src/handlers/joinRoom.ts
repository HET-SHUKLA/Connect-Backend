import { audit } from "../utils/audit.js";
import { addPeerToRoom, getPeerInRoom, getProducersInRoom } from "../mediasoup/room.js";
import { getOrCreateRouter } from "../mediasoup/router.js";
import { roomExists } from "../rooms.js";
import type { JoinedRoomMessage, JoinRoomMessage, NewProducer, PeerSocket, RouterRtpCapabilitiesMessage } from "../types.js";
import { peerInfo, send } from "../utils/helper.js";

const MAX_NAME_LENGTH = 40
// SPKI-encoded P-256 public key, base64 (~124 chars)
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]{80,200}={0,2}$/

function reject(ws: PeerSocket, reason: string) {
    send(ws, { type: "join-error", reason })
    ws.disconnect(true)
}

export async function handleJoinRoom(
    ws: PeerSocket,
    message: JoinRoomMessage
) {

    if (ws.roomId) return

    if (typeof message.roomId !== "string" || !roomExists(message.roomId)) {
        reject(ws, "Room not found")
        return
    }
    if (typeof message.publicKey !== "string" || !PUBLIC_KEY_PATTERN.test(message.publicKey)) {
        reject(ws, "Invalid encryption key")
        return
    }

    const roomId = message.roomId;
    const router = await getOrCreateRouter(roomId);

    // The socket may have left, or joined through a duplicate request, while awaiting the router
    if (ws.disconnected || ws.roomId) return

    // Everything below is synchronous, so "who is already in the room" is
    // decided atomically. The first peer generates the room key.
    const name = typeof message.name === "string" ? message.name.trim().slice(0, MAX_NAME_LENGTH) : ""
    ws.name = name || "Guest"
    ws.publicKey = message.publicKey
    ws.micOn = true
    ws.camOn = true

    const existingPeers = [...getPeerInRoom(roomId)];
    const producers = getProducersInRoom(roomId);

    // Register membership before replying so later requests pass the room check
    ws.roomId = roomId;
    addPeerToRoom(roomId, ws);
    audit("meeting", `${ws.name} joined room ${roomId}`);

    const joinedRoom: JoinedRoomMessage = {
        type: "joined-room",
        peerId: ws.peerId,
        peers: existingPeers.map(peerInfo),
    };
    send(ws, joinedRoom);

    // Existing peers learn about the newcomer (and their public key) so
    // those holding the room key can hand it over.
    existingPeers.forEach((peer) => {
        send(peer, { type: "peer-joined", peer: peerInfo(ws) })
    })
    producers.forEach(({ peerId, producerIds }) => {
        producerIds.forEach((producerId) => {
            const newProducerMessage: NewProducer = {
                type: "new-producer",
                producerId,
                peerId,
            }
            send(ws, newProducerMessage);
        });
    });

    // send capabilities to client
    const routerRtpCapabilities: RouterRtpCapabilitiesMessage = {
        type: "router-rtp-capabilities",
        rtpCapabilities: router.rtpCapabilities
    }
    send(ws, routerRtpCapabilities)
}