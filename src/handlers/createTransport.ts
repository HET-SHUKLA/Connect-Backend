import { networkInterfaces } from "node:os";
import type { TransportListenInfo } from "mediasoup/types";
import { getOrCreateRouter } from "../mediasoup/router.js";
import type { CreateTransportMessage, PeerSocket, TransportCreatedMessage } from "../types.js";
import { send } from "../utils/helper.js";
import { config } from "../config.js";
import { addTransport } from "../mediasoup/transport.js";
import { generateTurnCredentials } from "../utils/turn.js"

const turnCreds = generateTurnCredentials()

const portRange = { min: 40000, max: 49151 }

function localIPv4Addresses(): string[] {
    const found: string[] = []
    for (const addrs of Object.values(networkInterfaces())) {
        for (const a of addrs ?? []) {
            if (a.family === "IPv4" && !a.internal) found.push(a.address)
        }
    }
    return found
}

// Offer media candidates on every local interface (UDP, plus TCP as a fallback for
// networks that drop UDP) instead of trusting one configured address. A stale or
// wrong ANNOUNCED_IP then no longer silently breaks media for other devices.
// ANNOUNCED_IP is still announced when it is not a local address (public IP, NAT, Docker).
function buildListenInfos(): TransportListenInfo[] {
    const local = new Set(localIPv4Addresses())
    const infos: TransportListenInfo[] = []
    for (const ip of local) {
        infos.push({ protocol: "udp", ip, portRange }, { protocol: "tcp", ip, portRange })
    }
    if (!local.has(config.ANNOUNCED_IP)) {
        infos.push(
            { protocol: "udp", ip: "0.0.0.0", announcedAddress: config.ANNOUNCED_IP, portRange },
            { protocol: "tcp", ip: "0.0.0.0", announcedAddress: config.ANNOUNCED_IP, portRange },
        )
    }
    return infos
}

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
        listenInfos: buildListenInfos(),
        enableUdp: true,
        enableTcp: true,
        preferUdp: true,
    });

    // Server-side view of the media connection, to tell network problems from E2EE problems
    transport.on("icestatechange", (state) => {
        if (state === "disconnected" || state === "closed") console.log(`[media] ${direction} transport ${transport.id.slice(0, 8)} ICE ${state}`)
    });
    transport.on("dtlsstatechange", (state) => {
        console.log(`[media] ${direction} transport ${transport.id.slice(0, 8)} DTLS ${state}${state === "connected" ? ` via ${transport.iceSelectedTuple?.protocol} ${transport.iceSelectedTuple?.remoteIp}` : ""}`)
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