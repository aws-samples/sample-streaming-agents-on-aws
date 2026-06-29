/**
 * Constants shared between infra observability wiring and tests. Keeping the
 * namespace string in exactly one place (mirroring `backend/app/metrics.py
 * NAMESPACE`) — if we ever re-namespace the agent's EMF output, both sides
 * move together.
 */

export const METRICS_NAMESPACE = 'AgenticStreamingPattern/Agent';
