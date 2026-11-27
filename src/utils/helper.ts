import type { PeerInfo, PeerSocket, ServerMessage } from "../types.js";

export const send = (ws: PeerSocket, message: ServerMessage) => {
    ws.emit(message.type, message);
}

export const peerInfo = (ws: PeerSocket): PeerInfo => ({
    peerId: ws.peerId,
    name: ws.name,
    publicKey: ws.publicKey,
    micOn: ws.micOn,
    camOn: ws.camOn,
})