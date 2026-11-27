import express from "express"
import { createRoom, roomExists } from "./rooms.js"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { generateTurnCredentials } from "./utils/turn.js"
import { config } from "./config.js"
import { audit } from "./utils/audit.js"

export const router = express.Router()

// POST /api/rooms — create a new room
router.post("/rooms", (req, res) => {
    const room = createRoom()
    audit("room", `room ${room.roomId} created`)
    res.json({ roomId: room.roomId })
})

// GET /api/rooms/:roomId — check if room exists
router.get("/rooms/:roomId", (req, res) => {
    const { roomId } = req.params
    if (!roomExists(roomId)) {
        res.status(404).json({ error: "Room not found" })
        return
    }
    res.json({ roomId })
})

// POST /api/audit/login — the web app reports a completed login so it shows up in Grafana.
// Informational only (client-reported, unauthenticated): never use it for security decisions.
router.post("/audit/login", (req, res) => {
    const user = typeof req.body?.user === "string" ? req.body.user.replace(/[^\w@.\- ]/g, "").slice(0, 64) : ""
    if (user) audit("login", `${user} logged in`)
    res.status(204).end()
})

router.get("/mediasoup-client.js", (req, res) => {
    const filePath = join(
        process.cwd(), 
        "node_modules/mediasoup-client/dist/mediasoup-client.min.js"
    )
    res.setHeader("Content-Type", "application/javascript")
    res.send(readFileSync(filePath))
});

router.get("/turn-credentials", (req, res) => {
    const creds = generateTurnCredentials()

    // For hosting
    // res.json({
    //     iceServers: [
    //         {
    //             urls: "stun:stun.l.google.com:19302",
    //         },
    //         {
    //             urls: [
    //                 `turn:${config.TURN_HOST}:3478?transport=udp`,
    //                 `turns:${config.TURN_HOST}:5349?transport=tcp`,
    //             ],
    //             username: creds.username,
    //             credential: creds.credential,
    //         },
    //     ],
    // })

    res.json({
        iceServers: config.TURN_SERVERS
    })
})