import { BridgeAdapter, BridgeEnvelope } from '../index.js';

interface MockAdapter extends BridgeAdapter {
    readonly platform: "mock";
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
