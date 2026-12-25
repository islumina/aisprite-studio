// AI Sprite Studio — where the atlas on screen came from, and whether it holds unsaved work

/** @typedef {'disk' | 'import' | 'demo'} AtlasOrigin */

/**
 * Tracks one loaded atlas at a time. Only an atlas read from assets/ may be written back:
 * an imported sheet or the demo is not on disk, so saving its atlas.json would replace the
 * character with one that points at another image.
 */
export function createEditSession() {
  /** @type {AtlasOrigin} */
  let origin = 'demo';
  let dirty = false;
  let exported = null; // JSON of the last atlas.json download, which counts as kept
  let generation = 0;

  return {
    get origin() { return origin; },
    /** The atlas differs from the one that was loaded or last saved. */
    get dirty() { return dirty; },
    /** @param {AtlasOrigin} from */
    open(from) {
      origin = from;
      dirty = false;
      exported = null;
      generation++;
    },
    edit() { dirty = true; },
    exported(json) { exported = json; },
    /** Whether leaving now would lose work. The demo is nobody's work. */
    unsaved: (json) => dirty && origin !== 'demo' && json !== exported,
    /** Why Save to disk must refuse, or null. */
    saveBlocker() {
      if (origin === 'import') return 'Not saved: use Export for an imported sheet';
      return origin === 'demo' ? 'Not saved: this is the demo' : null;
    },
    /**
     * Call when a save is sent; call the result when it succeeds. Edits made in between stay
     * unsaved. Returns false when another atlas was opened meanwhile, whose state is left alone.
     */
    beginSave(sentJson) {
      const started = generation;
      return (currentJson) => {
        if (started !== generation) return false;
        dirty = currentJson !== sentJson;
        return true;
      };
    },
  };
}
