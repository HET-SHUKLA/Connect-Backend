import type { TransportListenInfo } from "mediasoup/types";
import { getOrCreateRouter } from "../mediasoup/router.js";
import type { CreateTransportMessage, PeerSocket, TransportCreatedMessage } from "../types.js";
import { send } from "../utils/helper.js";
import { config } from "../config.js";
import { addTransport } from "../mediasoup/transport.js";
import { generateTurnCredentials } from "../utils/turn.js"

const turnCreds = generateTurnCredentials()

const listenInfos: TransportListenInfo[] = [
    {
        protocol: "udp",
        ip: "0.0.0.0",
        announcedAddress: config.ANNOUNCED_IP,
        portRange: { min: 40000, max: 49151 },
    }
]

export async function handleCreateTransport(
    ws: PeerSocket,
    message: CreateTransportMessage
) {
    const direction = message.direction;
    if (direction !== "send" && direction !== "receive") {
        throw new Error("Invalid transport direction");
    }
    // One transport per direction and peer
    if ((direction === "send" ? ws.sendTransportId : ws.recvTransportId)) {
        throw new Error(`Peer already has a ${direction} transport`);
    }

    const router = await getOrCreateRouter(message.roomId);
    const transport = await router.createWebRtcTransport({
        listenInfos,
        enableUdp: true,
        enableTcp: true,
        preferUdp: true,
    });

    // The peer may have left while the transport was being created
    if (ws.disconnected) {
        transport.close();
        return;
    }

    if (direction === "send") {
        ws.sendTransportId = transport.id;
    } else {
        ws.recvTransportId = transport.id;
    }

    addTransport(transport.id, transport);

    const newTransportMessage: TransportCreatedMessage = {
        type: "transport-created",
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
        direction,
        iceServers: config.TURN_SERVERS
    }

    // iceServers: [{
    //             urls: "stun:stun.l.google.com:19302",
    //         },
    //         {
    //             urls: [
    //                 `turn:${config.TURN_HOST}:3478?transport=udp`,
    //                 `turns:${config.TURN_HOST}:5349?transport=tcp`,
    //             ],
    //             username: turnCreds.username,
    //             credential: turnCreds.credential,
    //         }]

    send(ws, newTransportMessage);
}