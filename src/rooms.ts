import { randomInt } from "node:crypto"
import { getPeerInRoom } from "./mediasoup/room.js"

interface Room {
    roomId: string
    createdAt: Date
}

// A room that nobody is in is forgotten after this long
const EMPTY_ROOM_TTL_MS = 60 * 60 * 1000

const rooms = new Map<string, Room>()
const expiryTimers = new Map<string, NodeJS.Timeout>()

function generateShortCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    let code: string
    do {
        code = ""
        for (let i = 0; i < 6; i++) {
            code += chars[randomInt(chars.length)]
        }
    } while (rooms.has(code))
    return code
}

export function createRoom(): Room {
    const roomId = generateShortCode();
    const room: Room = { roomId, createdAt: new Date() }
    rooms.set(roomId, room)
    scheduleRoomExpiry(roomId)
    return room
}

// (Re)start the expiry countdown; the room is only dropped if still empty when it fires
export function scheduleRoomExpiry(roomId: string): void {
    clearTimeout(expiryTimers.get(roomId))
    const timer = setTimeout(() => {
        expiryTimers.delete(roomId)
        if (getPeerInRoom(roomId).length === 0) {
            rooms.delete(roomId)
        } else {
            scheduleRoomExpiry(roomId)
        }
    }, EMPTY_ROOM_TTL_MS)
    timer.unref()
    expiryTimers.set(roomId, timer)
}

export function roomExists(roomId: string): boolean {
    return rooms.has(roomId)
}

export function getRoom(roomId: string): Room | undefined {
    return rooms.get(roomId)
}