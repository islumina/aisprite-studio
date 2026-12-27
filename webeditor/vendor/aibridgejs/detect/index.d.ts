import { FlutterAdapterOptions } from '../flutter/index.js';
import { IframeAdapterOptions } from '../iframe/index.js';
import { BridgeAdapter } from '../index.js';

/**
 * `detectBridgeAdapter()` prefers Flutter, then iframe for a distinct parent, then mock.
 * Invalid settings for the selected adapter throw instead of triggering a fallback.
 */
interface DetectOptions {
    /** Required when iframe wins. Omitting it or its exact `targetOrigin` throws `BridgeError`. */
    iframe?: IframeAdapterOptions;
    /**
     * Used when `flutter_inappwebview.callHandler` is truthy and both host listener methods
     * are callable, even if the host also has a parent.
     */
    flutter?: FlutterAdapterOptions;
}
type ListenerFn = (...args: never[]) => void;
interface DetectHost {
    flutter_inappwebview?: {
        callHandler?: unknown;
    };
    parent?: unknown;
    addEventListener?: ListenerFn;
    removeEventListener?: ListenerFn;
}
/**
 * Auto-detect and create the most appropriate bridge adapter.
 *
 * Pure-web safety: `pure-web safe (auto-fallback)` — falls back to mock when no shell is detected.
 *
 * See the [stability contract](https://github.com/islumina/aibridgejs/blob/main/STABILITY.md).
 */
declare function detectBridgeAdapter(host: DetectHost, options?: DetectOptions): BridgeAdapter;

export { detectBridgeAdapter };
export type { DetectOptions };
