/**
 * Peer lifecycle: creating the peer, setting up data connections, and the
 * low-level send primitives.
 */

import Peer from "peerjs";
import type { DataConnection } from "peerjs";
import { ID_PREFIX, generateId, shortPeerId } from "./ids";
import { clearConnection, resetEncryptionState, state } from "./state";
import {
    addSystem,
    closeConnectDialog,
    describeError,
    elements,
    openConnectDialog,
    reportError,
    setLockTitle,
    showConnectError,
    updateComposer,
    updateQrCode,
} from "./ui";
import type { WireMessage } from "./protocol";
import { createCustomTurnServer } from "./turn";

type WireHandler = (data: unknown) => void;

/** How long an outbound connect attempt may take to open before it is
 * considered failed (WebRTC can stall silently when no route exists). */
const CONNECT_TIMEOUT_MS = 15_000;

/**
 * ICE servers: STUN for fast direct-path discovery plus TURN relays as a
 * fallback, so peers on restrictive networks (mobile carriers and other
 * symmetric NATs) can still connect when no direct path exists. PeerJS's
 * default single-STUN-server config is not enough for those cases.
 */
const RELAY_HOST = "openrelay.metered.ca";
const ICE_SERVERS: RTCIceServer[] = [
    { urls: ["stun:stun.l.google.com:19302", `stun:${RELAY_HOST}:80`] },
];

async function createIceConfig(): Promise<RTCConfiguration> {
    const turnServer = await createCustomTurnServer();
    return {
        iceServers: turnServer ? [...ICE_SERVERS, turnServer] : ICE_SERVERS,
    };
}

let wireHandler: WireHandler | null = null;

/** Register the callback invoked with every raw message from the peer. */
export function setWireHandler(handler: WireHandler): void {
    wireHandler = handler;
}

type DisconnectHandler = () => void;

let disconnectHandler: DisconnectHandler | null = null;

/** Register a callback invoked when the active connection goes away. */
export function setDisconnectHandler(handler: DisconnectHandler): void {
    disconnectHandler = handler;
}

function teardownConnection(): void {
    clearConnection();
    setLockTitle(false);
    updateComposer();
    disconnectHandler?.();
}

/**
 * Drop a leftover connection that never opened (e.g. a connect attempt that
 * failed), so it can't block incoming connections.
 */
function dropStaleConnection(): void {
    if (state.conn && !state.conn.open) {
        state.conn.close();
        teardownConnection();
    }
}

export function setupConnection(c: DataConnection): void {
    if (state.conn && state.conn !== c) {
        state.conn.close();
    }
    state.conn = c;
    state.connectedPeerId = null;
    resetEncryptionState();
    setLockTitle(false);
    updateComposer();

    c.on("open", () => {
        state.connectedPeerId = c.peer;
        addSystem(`Connected to ${shortPeerId(c.peer)}`);
        updateComposer();
        state.connectDialogDismissable = true;
        closeConnectDialog();
    });
    c.on("data", (data) => wireHandler?.(data));
    c.on("close", () => {
        if (state.conn !== c) return;
        teardownConnection();
        addSystem("Peer disconnected.");
    });
    c.on("error", (err) => {
        reportError(`Connection error: ${err.message ?? err}`);
        if (state.conn === c && !c.open) {
            teardownConnection();
        }
    });
    c.on("iceStateChanged", (iceState) => {
        // ICE negotiation failing (no direct path and no working relay)
        // otherwise surfaces as nothing at all: the connection just never
        // opens. Report it and drop the dead connection instead.
        if (iceState === "failed" && !c.open && state.conn === c) {
            showConnectError("Connection failed. Could not reach the peer.");
            reportError(
                `Connection failed: no route to ${shortPeerId(c.peer)}.`,
            );
            dropStaleConnection();
        }
    });
}

export async function startPeer(): Promise<void> {
    const id = generateId();
    let config: RTCConfiguration;
    try {
        config = await createIceConfig();
    } catch (err) {
        reportError(
            `Could not initialize TURN credentials: ${describeError(err)}`,
        );
        return;
    }
    const peer = new Peer(ID_PREFIX + id, { config });
    state.peer = peer;
    elements.myId.textContent = "····";
    elements.connectMyId.textContent = "····";

    peer.on("open", () => {
        elements.myId.textContent = id;
        elements.connectMyId.textContent = id;
        updateQrCode(id);
        addSystem(
            `Your ID is ${id}. Share it with a peer, or enter theirs to connect.`,
        );
        updateComposer();

        // Show the connect dialog as part of the load workflow. It stays
        // undismissable until a connection has been established.
        openConnectDialog();

        if (state.autoConnectTarget && !state.conn) {
            connectToPeer(state.autoConnectTarget);
        }
    });

    peer.on("connection", (incoming) => {
        if (state.conn && state.conn.open) {
            incoming.close();
            addSystem(
                "Rejected an incoming connection: already connected to a peer.",
            );
            return;
        }
        dropStaleConnection();
        setupConnection(incoming);
    });

    peer.on("error", (err) => {
        switch (err.type) {
            case "unavailable-id":
                peer.destroy();
                state.peer = null;
                void startPeer();
                break;
            case "peer-unavailable":
                dropStaleConnection();
                showConnectError("Peer not found. Check the ID and try again.");
                reportError("Could not connect: peer unavailable.");
                break;
            case "network":
            case "server-error":
            case "socket-error":
            case "socket-closed":
                reportError(`Network error: ${err.type}. Reconnecting…`);
                break;
            default:
                reportError(`Error: ${err.type ?? "unknown"}`);
        }
    });
}

let connectTimer: number | undefined;

export function connectToPeer(shortId: string): void {
    if (!state.peer) return;
    addSystem(`Connecting to ${shortId}…`);
    const c = state.peer.connect(ID_PREFIX + shortId, { reliable: true });
    setupConnection(c);

    // Watchdog: WebRTC stalls (e.g. ICE never completing on a hostile
    // network) may produce neither an open nor an error event, leaving the
    // undismissable connect dialog hanging forever.
    window.clearTimeout(connectTimer);
    connectTimer = window.setTimeout(() => {
        if (state.conn !== c || c.open) return;
        showConnectError("Connection timed out. Check the ID and try again.");
        reportError(`Connection to ${shortId} timed out.`);
        dropStaleConnection();
    }, CONNECT_TIMEOUT_MS);
}

export function sendToPeer(message: WireMessage): void {
    state.conn?.send(message);
}
