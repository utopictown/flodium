// Flodium Phase-4 Command-Pattern Undo/Redo History Manager.
// Pure ES module (works identically in Browser and Node).
// Supports deep snapshot cloning, bounded depth (default 100), and rapid-edit coalescing.

function cloneSnapshot(value) {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

export class HistoryManager {
  constructor(initialSnapshot, maxDepth = 100) {
    this.maxDepth = Math.max(2, maxDepth | 0);
    this.undoStack = [];
    this.redoStack = [];
    this.current = {
      label: 'Initial State',
      timestamp: Date.now(),
      coalesceKey: null,
      snapshot: cloneSnapshot(initialSnapshot),
    };
  }

  commit(label, nextSnapshot, coalesceKey = null) {
    const now = Date.now();
    const cloned = cloneSnapshot(nextSnapshot);
    if (
      coalesceKey !== null &&
      this.current.coalesceKey === coalesceKey &&
      now - this.current.timestamp <= 350
    ) {
      this.current.label = label;
      this.current.timestamp = now;
      this.current.snapshot = cloned;
      this.redoStack.length = 0;
      return;
    }

    this.undoStack.push(this.current);
    if (this.undoStack.length > this.maxDepth) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
    this.current = {
      label,
      timestamp: now,
      coalesceKey,
      snapshot: cloned,
    };
  }

  undo() {
    if (this.undoStack.length === 0) return null;
    this.redoStack.push(this.current);
    this.current = this.undoStack.pop();
    return cloneSnapshot(this.current.snapshot);
  }

  redo() {
    if (this.redoStack.length === 0) return null;
    this.undoStack.push(this.current);
    this.current = this.redoStack.pop();
    return cloneSnapshot(this.current.snapshot);
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  getUndoLabel() {
    return this.undoStack.length > 0 ? this.current.label : '';
  }

  getRedoLabel() {
    return this.redoStack.length > 0 ? this.redoStack[this.redoStack.length - 1].label : '';
  }

  getRecentLog(limit = 6) {
    const entries = [...this.undoStack.slice(-Math.max(0, limit - 1)), this.current];
    return entries.slice(-limit).reverse().map((e, i) => ({
      label: e.label,
      timestamp: e.timestamp,
      isCurrent: i === 0,
    }));
  }

  reset(snapshot, label = 'Reset Project') {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.current = {
      label,
      timestamp: Date.now(),
      coalesceKey: null,
      snapshot: cloneSnapshot(snapshot),
    };
  }
}
