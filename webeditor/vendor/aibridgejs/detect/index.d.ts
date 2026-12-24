import { FlutterAdapterOptions } from '../flutter/index.js';
import { IframeAdapterOptions } from '../iframe/index.js';
import { BridgeAdapter } from '../index.js';

interface DetectOptions {
    iframe?: IframeAdapterOptions;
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
