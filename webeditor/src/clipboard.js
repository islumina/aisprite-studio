// AI Sprite Studio — safe clipboard helper
//
// navigator.clipboard is undefined on non-secure HTTP origins (such as a LAN IP
// with ?mode=local) and writeText() rejects when focus or permission is missing.
// Fall back to an off-screen <textarea> + execCommand('copy') and return true/false
// without throwing into click handlers.

/**
 * Copy plain text to the system clipboard.
 * @param {string} text
 * @param {{ navigator?: any, document?: any }} [env]
 * @returns {Promise<boolean>}
 */
export async function writeClipboard(text, env = globalThis) {
  const value = String(text ?? '');
  const writeText = env?.navigator?.clipboard?.writeText;
  if (typeof writeText === 'function') {
    try {
      await writeText.call(env.navigator.clipboard, value);
      return true;
    } catch {
      // Fall through to the textarea fallback below.
    }
  }
  const doc = env?.document;
  if (!doc?.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
    return false;
  }
  const textarea = doc.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute?.('readonly', '');
  if (textarea.style) {
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
  }
  const previousFocus = doc.activeElement;
  doc.body.appendChild(textarea);
  try {
    textarea.focus?.({ preventScroll: true });
    textarea.select?.();
    return Boolean(doc.execCommand('copy'));
  } catch {
    return false;
  } finally {
    textarea.remove?.();
    if (previousFocus && typeof previousFocus.focus === 'function') {
      try { previousFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }
}
