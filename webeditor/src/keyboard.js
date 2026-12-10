// Focus inside any of these keeps its native keyboard behaviour (Space activates
// a button, toggles a <summary>, opens a <select>, types into a field).
const INTERACTIVE = 'button, select, summary, a, input, textarea, [contenteditable]:not([contenteditable="false"])';

/**
 * Whether a key event target is, or sits inside, a control that owns its keys.
 * @param {EventTarget|null} target
 * @returns {boolean}
 */
export function isInteractiveTarget(target) {
  return typeof target?.closest === 'function' && target.closest(INTERACTIVE) !== null;
}

/**
 * Whether a keyboard event carries a system/browser shortcut modifier.
 * @param {KeyboardEvent|null|undefined} event
 * @returns {boolean}
 */
export function hasShortcutModifier(event) {
  return Boolean(event?.metaKey || event?.ctrlKey || event?.altKey);
}

/**
 * Setup and initialize document keyboard event listeners.
 * @param {object} initialFsm - initial FSM state machine instance.
 * @param {function} highlightKeyCallback - callback (key, on) to highlight keys in the DOM UI.
 * @param {{ document?: any, window?: any }} [env] - host globals (injectable for tests).
 * @returns {object} keyboard handler controller.
 */
export function initKeyboard(initialFsm, highlightKeyCallback, env = globalThis) {
  let fsm = initialFsm;
  const doc = env?.document;
  const win = env?.window ?? env;
  const KEY_EVENTS = {
    w: ['MOVE_UP', 'MOVE'],
    a: ['MOVE_LEFT', 'MOVE'],
    s: ['MOVE_DOWN', 'MOVE'],
    d: ['MOVE_RIGHT', 'MOVE'],
  };
  const held = new Set();

  function sendFirstHandled(candidates) {
    if (!fsm) return;
    for (const ev of candidates) {
      if (fsm.can(ev)) {
        fsm.send(ev);
        return;
      }
    }
  }

  function releaseAll() {
    if (held.size === 0) return;
    const wasMoving = ['w', 'a', 's', 'd'].some((m) => held.has(m));
    for (const k of [...held]) {
      held.delete(k);
      highlightKeyCallback?.(k, false);
    }
    if (wasMoving) sendFirstHandled(['STOP']);
  }

  const onKeyDown = (e) => {
    if (hasShortcutModifier(e) || isInteractiveTarget(e.target)) return;
    const k = typeof e.key === 'string' ? e.key.toLowerCase() : '';
    if (k !== ' ' && !KEY_EVENTS[k]) return;
    if (k === ' ') e.preventDefault?.(); // also on auto-repeat, so Space never scrolls a panel
    if (held.has(k)) return;
    held.add(k);
    highlightKeyCallback?.(k, true);
    if (k === ' ') sendFirstHandled(['ATTACK', 'DAMAGE']);
    else sendFirstHandled(KEY_EVENTS[k]);
  };

  const onKeyUp = (e) => {
    const k = typeof e.key === 'string' ? e.key.toLowerCase() : '';
    // Only release keys whose keydown was handled, so typing "d" in a field never sends STOP.
    if (!held.delete(k)) return;
    highlightKeyCallback?.(k, false);
    if (KEY_EVENTS[k] && !['w', 'a', 's', 'd'].some((m) => held.has(m))) {
      sendFirstHandled(['STOP']);
    }
  };

  const onVisibilityChange = () => {
    if (doc?.hidden) releaseAll();
  };

  doc?.addEventListener?.('keydown', onKeyDown);
  doc?.addEventListener?.('keyup', onKeyUp);
  doc?.addEventListener?.('visibilitychange', onVisibilityChange);
  win?.addEventListener?.('blur', releaseAll);

  return {
    destroy: () => {
      releaseAll();
      doc?.removeEventListener?.('keydown', onKeyDown);
      doc?.removeEventListener?.('keyup', onKeyUp);
      doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      win?.removeEventListener?.('blur', releaseAll);
    },
    updateFsm: (newFsm) => {
      fsm = newFsm;
    }
  };
}
