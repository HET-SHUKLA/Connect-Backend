import { getTransport } from "../mediasoup/transport.js";
import type { ConnectTransport, PeerSocket } from "../types.js";

export async function handleConnectTransport(
    ws: PeerSocket,
    message: ConnectTransport
) {
    // A peer may only connect the transports created for it
    if (message.transportId !== ws.sendTransportId && message.transportId !== ws.recvTransportId) {
        throw new Error("Transport does not belong to this peer");
    }

    const transport = getTransport(message.transportId);

    await transport.connect({ dtlsParameters: message.dtlsParameters });
}