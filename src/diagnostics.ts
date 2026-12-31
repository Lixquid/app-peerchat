import { state } from "./state";

const ICE_STAT_TYPES = new Set([
    "candidate-pair",
    "local-candidate",
    "remote-candidate",
    "transport",
    "ice-transport",
]);

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

type DiagnosticStat = {
    id?: string;
    type?: string;
    candidateType?: string;
    localCandidateId?: string;
    remoteCandidateId?: string;
    selectedCandidatePairId?: string;
    nominated?: boolean;
    selected?: boolean;
};

function getRoute(stats: DiagnosticStat[]): string {
    const selectedPairId = stats.find((stat) => stat.selectedCandidatePairId)
        ?.selectedCandidatePairId;
    const pair = selectedPairId
        ? stats.find((stat) => stat.id === selectedPairId)
        : stats.find(
              (stat) =>
                  stat.type === "candidate-pair" && (stat.nominated || stat.selected),
          );

    if (!pair) return "unknown (selected pair unavailable)";

    const local = stats.find((stat) => stat.id === pair.localCandidateId);
    const remote = stats.find((stat) => stat.id === pair.remoteCandidateId);
    const candidateTypes = [local?.candidateType, remote?.candidateType];

    if (candidateTypes.includes("relay")) return "TURN (relay candidate)";
    if (candidateTypes.includes("srflx")) {
        return "STUN (srflx candidate; direct data path)";
    }
    if (candidateTypes.includes("host") || candidateTypes.includes("prflx")) {
        return "direct (host/peer-reflexive candidate)";
    }
    return "unknown";
}

/** Build a snapshot of the current connection and its ICE statistics. */
export async function getConnectionDiagnostics(): Promise<string> {
    const connection = state.conn;
    const peerConnection = connection?.peerConnection;
    const lines = [
        `Connection: ${connection?.open ? "connected" : "not connected"}`,
        `Peer: ${connection?.peer ?? "none"}`,
        `Data channel: ${connection?.dataChannel?.readyState ?? "unavailable"}`,
        `PeerChat ID: ${state.peer?.id ?? "unavailable"}`,
    ];

    if (!connection || !peerConnection) {
        lines.push("Route: unavailable", "ICE: no active RTCPeerConnection");
        return lines.join("\n");
    }

    lines.push(
        `ICE connection: ${peerConnection.iceConnectionState}`,
        `ICE gathering: ${peerConnection.iceGatheringState}`,
        `Signaling: ${peerConnection.signalingState}`,
        `Connection state: ${peerConnection.connectionState ?? "unavailable"}`,
    );

    try {
        const report = await peerConnection.getStats();
        const iceStats = [...report.values()]
            .filter((stat) => ICE_STAT_TYPES.has(stat.type))
            .map((stat) => stat as DiagnosticStat);
        lines.push(`Route: ${getRoute(iceStats)}`);
        lines.push("", "ICE stats (JSON):", JSON.stringify(iceStats, null, 2));
    } catch (error) {
        lines.push("Route: unknown", "", `ICE stats unavailable: ${describeError(error)}`);
    }

    return lines.join("\n");
}
