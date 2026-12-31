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

const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 15_000;
let reconnectTimer: number | undefined;
let reconnectAttempts = 0;
let pendingConnectTarget: string | null = null;
let activeConnectTarget: string | null = null;
let peerGeneration = 0;
let peerStartInProgress = false;
const fatalPeers = new WeakSet<Peer>();
const peerIds = new WeakMap<Peer, string>();

function clearReconnectTimer(): void {
    if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
    }
}

/** Reconnect the signaling socket without changing the peer's ID. */
function schedulePeerReconnect(peer: Peer): void {
    if (state.peer !== peer || fatalPeers.has(peer)) return;
    if (peer.destroyed) {
        restartPeer(peer);
        return;
    }
    if (!peer.disconnected || reconnectTimer !== undefined) return;

    const delay = Math.min(
        RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempts,
        RECONNECT_MAX_DELAY_MS,
    );
    reconnectAttempts += 1;
    reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined;
        if (state.peer !== peer || fatalPeers.has(peer)) return;
        if (peer.destroyed) {
            restartPeer(peer);
            return;
        }
        if (!peer.disconnected) return;
        try {
            peer.reconnect();
        } catch (err) {
            reportError(`Could not reconnect: ${describeError(err)}`);
            schedulePeerReconnect(peer);
        }
    }, delay);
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

function restartPeer(peer?: Peer, reuseId = true, resetRetry = false): void {
    clearReconnectTimer();
    if (resetRetry) reconnectAttempts = 0;
    const existingId = peer && reuseId ? peerIds.get(peer) : undefined;
    teardownConnection();
    state.peer = null;
    void startPeer(existingId);
}

/**
 * Drop a leftover connection that never opened (e.g. a connect attempt that
 * failed), so it can't block incoming connections.
 */
function dropConnection(c: DataConnection): void {
    if (state.conn !== c) return;
    // Clear first so the synchronous close event does not tear down twice.
    state.conn = null;
    c.close();
    teardownConnection();
}

function isConnectionHealthy(c: DataConnection): boolean {
    if (!c.open || !c.peerConnection) return false;
    const iceState = c.peerConnection.iceConnectionState;
    return iceState !== "disconnected" && iceState !== "failed" && iceState !== "closed";
}

function dropStaleConnection(): void {
    if (state.conn && !isConnectionHealthy(state.conn)) dropConnection(state.conn);
}

export function setupConnection(c: DataConnection): void {
    if (state.conn && state.conn !== c) dropConnection(state.conn);
    state.conn = c;
    state.connectedPeerId = null;
    resetEncryptionState();
    setLockTitle(false);
    updateComposer();

    c.on("open", () => {
        const target = shortPeerId(c.peer);
        if (activeConnectTarget === target) {
            activeConnectTarget = null;
            pendingConnectTarget = null;
        }
        state.connectedPeerId = c.peer;
        addSystem(`Connected to ${target}`);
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
        if (state.conn === c) dropConnection(c);
    });
    c.on("iceStateChanged", (iceState) => {
        if (state.conn !== c) return;
        if (iceState === "failed" || iceState === "closed") {
            showConnectError("Connection failed. Could not reach the peer.");
            reportError(`Connection failed: no route to ${shortPeerId(c.peer)}.`);
            dropConnection(c);
        }
        // ICE "disconnected" can be transient. Leave it alone and wait for
        // "failed" or "closed"; isConnectionHealthy() still lets a new peer
        // replace a stale connection if necessary.
    });
}

export async function startPeer(existingId?: string): Promise<void> {
    peerStartInProgress = true;
    const generation = ++peerGeneration;
    clearReconnectTimer();
    const id = existingId ? shortPeerId(existingId) : generateId();
    let config: RTCConfiguration;
    try {
        config = await createIceConfig();
    } catch (err) {
        if (generation === peerGeneration) {
            peerStartInProgress = false;
            reportError(
                `Could not initialize TURN credentials: ${describeError(err)}`,
            );
        }
        return;
    }
    if (generation !== peerGeneration) return;

    peerStartInProgress = false;
    const fullId = ID_PREFIX + id;
    const peer = new Peer(fullId, { config });
    peerIds.set(peer, fullId);
    state.peer = peer;
    elements.myId.textContent = "····";
    elements.connectMyId.textContent = "····";

    peer.on("open", (openedId) => {
        if (state.peer !== peer) return;
        peerIds.set(peer, openedId);
        clearReconnectTimer();
        reconnectAttempts = 0;
        const displayId = shortPeerId(openedId);
        elements.myId.textContent = displayId;
        elements.connectMyId.textContent = displayId;
        updateQrCode(displayId);
        addSystem(
            `Your ID is ${displayId}. Share it with a peer, or enter theirs to connect.`,
        );
        updateComposer();

        // Show the connect dialog as part of the load workflow. It stays
        // undismissable until a connection has been established.
        if (!state.conn?.open) openConnectDialog();

        const target = pendingConnectTarget ?? state.autoConnectTarget;
        pendingConnectTarget = null;
        state.autoConnectTarget = null;
        if (target) connectToPeer(target);
    });

    peer.on("connection", (incoming) => {
        if (state.peer !== peer) {
            incoming.close();
            return;
        }
        if (state.conn && isConnectionHealthy(state.conn)) {
            incoming.close();
            addSystem(
                "Rejected an incoming connection: already connected to a peer.",
            );
            return;
        }
        dropStaleConnection();
        setupConnection(incoming);
    });

    peer.on("disconnected", () => {
        if (state.peer !== peer || fatalPeers.has(peer)) return;
        if (activeConnectTarget && (!state.conn || !state.conn.open)) {
            pendingConnectTarget = activeConnectTarget;
            if (state.conn) dropConnection(state.conn);
        }
        reportError("Signaling connection lost. Reconnecting…");
        schedulePeerReconnect(peer);
    });

    peer.on("error", (err) => {
        if (state.peer !== peer) return;
        if (
            err.type === "invalid-key" ||
            err.type === "invalid-id" ||
            err.type === "browser-incompatible"
        ) {
            fatalPeers.add(peer);
            clearReconnectTimer();
            reportError(`Fatal PeerJS error: ${err.message ?? err.type}`);
            return;
        }

        switch (err.type) {
            case "unavailable-id":
                fatalPeers.add(peer);
                clearReconnectTimer();
                peer.destroy();
                restartPeer(peer, false, true);
                break;
            case "peer-unavailable":
                activeConnectTarget = null;
                pendingConnectTarget = null;
                dropStaleConnection();
                showConnectError("Peer not found. Check the ID and try again.");
                reportError("Could not connect: peer unavailable.");
                break;
            case "disconnected":
                schedulePeerReconnect(peer);
                break;
            case "network":
            case "server-error":
            case "socket-error":
            case "socket-closed":
                reportError(`Signaling error: ${err.message ?? err.type}`);
                schedulePeerReconnect(peer);
                break;
            default:
                reportError(`Error: ${err.type ?? "unknown"}`);
        }
    });
}

let connectTimer: number | undefined;

export function connectToPeer(shortId: string): void {
    const peer = state.peer;
    if (peer && fatalPeers.has(peer)) {
        showConnectError("This peer cannot reconnect. Reload to try again.");
        return;
    }

    pendingConnectTarget = shortId;
    activeConnectTarget = null;
    if (!peer) {
        showConnectError("Peer is starting. Reconnecting…");
        if (!peerStartInProgress) void startPeer();
        return;
    }
    if (!peer.open || peer.disconnected || peer.destroyed) {
        showConnectError(
            !peer.open && !peer.disconnected && !peer.destroyed
                ? "Peer is starting. Reconnecting…"
                : "Signaling connection lost. Reconnecting…",
        );
        if (peer.destroyed) restartPeer(peer);
        else schedulePeerReconnect(peer);
        return;
    }

    addSystem(`Connecting to ${shortId}…`);
    let c: DataConnection | undefined;
    try {
        c = peer.connect(ID_PREFIX + shortId, { reliable: true });
    } catch (err) {
        pendingConnectTarget = shortId;
        showConnectError(`Could not create connection: ${describeError(err)}`);
        schedulePeerReconnect(peer);
        return;
    }
    if (!c) {
        pendingConnectTarget = shortId;
        showConnectError("Could not create connection. Reconnecting…");
        schedulePeerReconnect(peer);
        return;
    }
    activeConnectTarget = shortId;
    pendingConnectTarget = null;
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
