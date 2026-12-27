import { BridgeAdapter, BridgeEnvelope } from '../index.js';

/**
 * `post()` synchronously loops every valid envelope back to all subscribers, including the
 * bridge, so the game receives its own events. Requests get no automatic reply.
 */
interface MockAdapter extends BridgeAdapter {
    /** Identifies the in-memory loopback even after disposal. */
    readonly platform: "mock";
    /**
     * Tests or a simulated host call this to inject an event or answer a request. All subscribers
     * also see these envelopes, so filter by `kind` before replying. Invalid envelopes and messages
     * after disposal are ignored.
     *
     * @example
     * ```ts
     * adapter.subscribe((request) => {
     *   if (request.kind === "request") {
     *     adapter.receive({ kind: "response", id: request.id, ok: true, timestamp: Date.now() });
     *   }
     * });
     * ```
     */
    receive(envelope: BridgeEnvelope): void;
}
/**
 * Create a mock bridge adapter.
 *
 * Pure-web safety: `dev only` — in-memory loopback; not for production traffic.
 *
 * See the [stability contract](https://github.com/islumina/aibridgejs/blob/main/STABILITY.md).
 */
declare function createMockAdapter(): MockAdapter;

export { createMockAdapter };
export type { MockAdapter };
