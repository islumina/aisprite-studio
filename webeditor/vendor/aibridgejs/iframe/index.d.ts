import { BridgeAdapter } from '../index.js';

/** The peer window that receives outbound envelopes. */
interface IframePostTarget {
    /** Receives the envelope and exact destination origin. A throw rejects `post()`. */
    postMessage(message: unknown, targetOrigin: string): void;
}
/**
 * Local window that receives messages. Construction throws `BridgeError` if either listener
 * method is missing.
 */
interface IframeHost {
    /** Registers the adapter's message handler at construction, before any subscription. */
    addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
    /** Detaches the same handler when the adapter is disposed. */
    removeEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
}
/** Fields the adapter reads from an inbound `message` event. */
interface MessageEventLike {
    /** Checked for a valid envelope after the sender passes the origin and source checks. */
    readonly data: unknown;
    /** Must match `targetOrigin` exactly or the adapter silently drops the message. */
    readonly origin: string;
    /** Sender reference compared by identity with `expectedSource` when enabled. */
    readonly source: unknown;
}
/** The adapter selects its destination and trusted sender at construction. */
interface IframeAdapterOptions {
    /**
     * Exact origin for both directions. A wildcard, opaque origin, path or trailing slash
     * causes construction to throw `BridgeError`.
     */
    targetOrigin: string;
    /**
     * Defaults to a distinct `host.parent` with callable `postMessage`, then to `host` if it
     * supports `postMessage`. Without either target, `post()` rejects with `Error`.
     */
    postTarget?: IframePostTarget;
    /**
     * Omitting this or passing `undefined` uses the selected post target. Passing `null` disables
     * the source check, as does omitting this when no target exists.
     */
    expectedSource?: unknown;
}
/**
 * Listens immediately and forwards matching messages with sender metadata. Readiness does
 * not establish that the peer can receive messages. The internal `dispatchTestMessage()`
 * applies the same checks and uses the expected source when `meta.source` is omitted.
 */
interface IframeAdapter extends BridgeAdapter {
    /** Identifies the transport even when the host posts to itself. */
    readonly platform: "iframe";
    /** @internal Test-only helper. Not part of the public contract. */
    dispatchTestMessage(envelope: unknown, meta: {
        origin: string;
        source?: unknown;
    }): void;
}
/**
 * Create an iframe bridge adapter.
 *
 * Pure-web safety: `pure-web safe` — pure postMessage API; requires exact targetOrigin (wildcard rejected).
 *
 * See the [stability contract](https://github.com/islumina/aibridgejs/blob/main/STABILITY.md).
 *
 * **Security baseline — origin allowlisting:**
 * Every inbound message is checked against `targetOrigin`; messages from any
 * other origin are silently discarded. Exact-origin allowlisting is the
 * primary security gate and cannot be disabled.
 *
 * **`event.source` check — defense-in-depth:**
 * When `expectedSource` is a non-null value the adapter additionally verifies
 * that `event.source` matches exactly, providing a second layer of protection
 * against same-origin pages that share the targetOrigin. This check is
 * defense-in-depth: it can be disabled by passing `expectedSource: null`, in
 * which case only the origin is validated.
 *
 * **Default `expectedSource` derivation:**
 * - If `options.postTarget` is provided, `expectedSource` defaults to that
 *   same object (the target you post to is the source you trust).
 * - If no `postTarget` is given, the adapter tries to infer one from
 *   `host.parent` or `host` itself. If inference succeeds the inferred target
 *   becomes the default `expectedSource`.
 * - If inference fails (no parent, no `postMessage` on host), `expectedSource`
 *   defaults to `null` — origin-only validation applies. Callers in this
 *   configuration accept messages from any `event.source` as long as the
 *   origin matches. This is the safe fallback; pass an explicit
 *   `expectedSource` to re-enable the source check.
 */
declare function createIframeAdapter(host: IframeHost, options: IframeAdapterOptions): IframeAdapter;

export { createIframeAdapter };
export type { IframeAdapter, IframeAdapterOptions, IframeHost, IframePostTarget, MessageEventLike };
