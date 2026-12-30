import { toBase64 } from "./crypto";

const TURN_HOST = import.meta.env.VITE_TURN_HOST as string | undefined;
const TURN_SECRET = import.meta.env.VITE_TURN_SECRET as string | undefined;
const TURN_CREDENTIAL_TTL_SECONDS = 3600;
const textEncoder = new TextEncoder();

/** Create temporary credentials for the configured coturn REST-auth server. */
export async function createCustomTurnServer(): Promise<RTCIceServer | null> {
    // TURN is optional. Without both settings, use only the other ICE servers.
    if (!TURN_HOST || !TURN_SECRET) {
        return null;
    }

    const username = `${Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SECONDS}:peerchat`;
    const key = await crypto.subtle.importKey(
        "raw",
        textEncoder.encode(TURN_SECRET),
        { name: "HMAC", hash: "SHA-1" },
        false,
        ["sign"],
    );
    const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        textEncoder.encode(username),
    );

    return {
        urls: [
            `turn:${TURN_HOST}?transport=udp`,
            `turn:${TURN_HOST}?transport=tcp`,
        ],
        username,
        credential: toBase64(signature),
    };
}
