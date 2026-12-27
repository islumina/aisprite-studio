import { BridgeAdapter, BridgeEnvelope } from '../index.js';

/** Native interface used for outbound messages and their replies. */
interface FlutterInAppWebView {
    /**
     * Receives the handler name followed by one envelope. Return a response envelope to answer
     * a request or `null` for no reply. Rejection propagates through `post()`.
     */
    callHandler(name: string, ...args: unknown[]): Promise<unknown>;
}
/**
 * Construction throws `BridgeError` if the host lacks either listener method, even when
 * waiting for readiness is disabled.
 */
interface FlutterHost {
    /** Looked up on each send. A missing interface or handler makes `post()` reject with `Error`. */
    flutter_inappwebview?: FlutterInAppWebView;
    /** Registers a one-shot readiness listener at construction if waiting is necessary. */
    addEventListener(type: string, listener: () => void, options?: {
        once?: boolean;
    }): void;
    /** Called on disposal even if the readiness event has already fired. */
    removeEventListener(type: string, listener: () => void): void;
}
/** Native handler and readiness settings read at construction. */
interface FlutterAdapterOptions {
    /** Dart handler to invoke, defaulting to `"aibridgejs"`. */
    handlerName?: string;
    /**
     * Defaults to true. The adapter is ready immediately if this is false or the native
     * `_platformReady` flag is already true. Disable waiting if the event has passed without a flag.
     */
    waitForReadyEvent?: boolean;
    /** Defaults to `"flutterInAppWebViewPlatformReady"`. */
    readyEventName?: string;
}
/** `post()` awaits `callHandler` and forwards any valid envelope it returns to subscribers. */
interface FlutterAdapter extends BridgeAdapter {
    /** Identifies the native transport even before the readiness event. */
    readonly platform: "flutter";
    /**
     * Host integration code calls this for native pushes outside `callHandler` replies.
     * It delivers valid envelopes synchronously to subscribers and ignores messages after disposal.
     */
    receive(envelope: BridgeEnvelope): void;
}
/**
 * Create a Flutter bridge adapter.
 *
 * Pure-web safety: `requires native shell` — needs `host.flutter_inappwebview.callHandler`.
 *
 * See the [stability contract](https://github.com/islumina/aibridgejs/blob/main/STABILITY.md).
 */
declare function createFlutterAdapter(host: FlutterHost, options?: FlutterAdapterOptions): FlutterAdapter;

export { createFlutterAdapter };
export type { FlutterAdapter, FlutterAdapterOptions, FlutterHost, FlutterInAppWebView };
