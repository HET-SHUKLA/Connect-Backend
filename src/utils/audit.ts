import { config } from "../config.js"

// Audit events are written to the console and, when LOKI_URL is set, pushed to
// Grafana Loki (query {app="connect"} in Grafana). Fire-and-forget: telemetry
// must never break or slow a call, so failures are ignored.
export function audit(event: string, message: string) {
    console.log(`[audit] ${event}: ${message}`)
    if (!config.LOKI_URL) return

    const body = {
        streams: [{
            stream: { app: "connect", service: "connect-backend", event },
            values: [[`${Date.now()}000000`, message]],
        }],
    }
    fetch(`${config.LOKI_URL}/loki/api/v1/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(2000),
    }).catch(() => { /* Loki not running */ })
}
