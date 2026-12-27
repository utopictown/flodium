// Flodium Pro Piano Roll & Expression Lane Controller (Dark-Flat-Minty).
// Features:
//   - Dynamic canvas sizing (`resize()`) for Dock Expand / Collapse / Window Resize
//   - Horizontal zoom (H-/H+, Ctrl+Wheel), Vertical zoom (V-/V+, Shift+Wheel), Pitch scroll (Wheel)
//   - Clickable audition gutter (auto-boots audio via ensureAudio() before clicking Play)
//   - Draw notes (drag right to set duration), single/multi-select (Shift+Click, Ctrl+A),
//     move, resize, Duplicate (Dup / Ctrl+D), Delete (Del / Backspace / Right-click),
//     Transpose (ArrowUp/Down ±1, Shift ±12)
//   - Only commits Undo when a gesture actually modifies a note
//   - Scale-lock tinting, Quantize + odd-step Swing
//   - Interactive drag-paintable Expression Lane: Velocity, CC1 Mod, Pitch Bend (-12..+12)

import {
  pushCommand8,
  floatToBits,
  CMD_TRACK_NOTE_ON,
  CMD_TRACK_NOTE_OFF,
  CMD_MIDI_NOTE_UPSERT,
  CMD_MIDI_NOTE_DELETE,
  CMD_MIDI_CC_UPSERT,
  CMD_MIDI_CLIP_QUANTIZE,
  CMD_MIDI_CLIP_SCALE_LOCK,
} from './shared_ring.js';

const PITCH_HARD_MIN = 24; // C1
const PITCH_HARD_MAX = 96; // C7
const GUTTER_W = 46;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const IS_BLACK = [false, true, false, true, false, false, true, false, true, false, true, false];

const SCALE_PRESETS = [
  { id: 0, root: 2, label: 'Off (Chromatic)' },
  { id: 1, root: 0, label: 'C Major' },
  { id: 2, root: 2, label: 'D Nat Minor' },
  { id: 3, root: 2, label: 'D Dorian' },
  { id: 4, root: 2, label: 'D Min Pent' },
  { id: 5, root: 2, label: 'D Harm Minor' },
];

function inScaleMask(semi, scaleId) {
  const s = ((semi % 12) + 12) % 12;
  if (scaleId === 1) return [0, 2, 4, 5, 7, 9, 11].includes(s);
  if (scaleId === 2) return [0, 2, 3, 5, 7, 8, 10].includes(s);
  if (scaleId === 3) return [0, 2, 3, 5, 7, 9, 10].includes(s);
  if (scaleId === 4) return [0, 3, 5, 7, 10].includes(s);
  if (scaleId === 5) return [0, 2, 3, 5, 7, 8, 11].includes(s);
  return true;
}

function scaleSnapJs(pitch, root, scaleId) {
  const p = Math.max(0, Math.min(127, pitch));
  if (scaleId === 0) return p;
  const r = root % 12;
  if (inScaleMask((p + 12 - r) % 12, scaleId)) return p;
  for (let d = 1; d < 7; d++) {
    if (p >= d && inScaleMask((p - d + 12 - r) % 12, scaleId)) return p - d;
    if (p + d <= 127 && inScaleMask((p + d + 12 - r) % 12, scaleId)) return p + d;
  }
  return p;
}

export class PianoRollController {
  constructor(rootEl, hooks) {
    this.root = rootEl;
    this.hooks = hooks;
    this.selectedClipUid = 'm0';
    this.selectedNoteIdxs = new Set();
    this.gridBeats = 0.25;
    this.swing = 0.0;
    this.scaleIdx = 0;
    this.laneMode = 'vel';
    this.zoomX = 1.0;
    this.scrollBeat = 0.0;
    this.visibleRows = 28;
    this.pitchTop = 84;
    this.prCanvas = null;
    this.prCtx = null;
    this.exprCanvas = null;
    this.exprCtx = null;
    this.dragState = null;
    this.exprDragging = false;
    this.exprChanged = false;
    this.auditionNote = -1;
    this.auditionTrack = 0;
    this.lastBeat = 0;

    this.renderShell();
    this.bindEvents();
    this.autoFrameClip(this.getActiveClip());
    this.resize();
    this.draw(0);
  }

  getActiveClip() {
    const list = this.hooks.getMidiClips();
    if (!list.length) return null;
    return list.find((c) => c.uid === this.selectedClipUid) || list[0];
  }

  autoFrameClip(clip) {
    if (!clip || !clip.notes || clip.notes.length === 0) {
      this.pitchTop = 76;
      return;
    }
    const maxP = Math.max(...clip.notes.map((n) => n.pitch));
    const minP = Math.min(...clip.notes.map((n) => n.pitch));
    const mid = Math.round((maxP + minP) * 0.5);
    this.pitchTop = Math.max(PITCH_HARD_MIN + this.visibleRows - 1, Math.min(PITCH_HARD_MAX, mid + Math.floor(this.visibleRows * 0.5)));
  }

  setActiveClip(clip) {
    if (!clip || clip.kind !== 'midi') return;
    if (this.selectedClipUid !== clip.uid) {
      this.selectedNoteIdxs.clear();
      this.scrollBeat = 0;
      this.autoFrameClip(clip);
    }
    this.selectedClipUid = clip.uid;
    this.refreshClipOptions();
    this.draw(this.lastBeat);
  }

  refreshClipOptions() {
    const sel = this.root.querySelector('[data-pr-clip]');
    if (!sel) return;
    const list = this.hooks.getMidiClips();
    if (list.length === 0) {
      this.selectedClipUid = null;
      this.selectedNoteIdxs.clear();
      sel.innerHTML = '<option value="">(no MIDI clips)</option>';
      return;
    }
    if (!list.some((c) => c.uid === this.selectedClipUid)) {
      this.selectedClipUid = list[0].uid;
      this.selectedNoteIdxs.clear();
    }
    sel.innerHTML = list.map((c) =>
      `<option value="${c.uid}" ${c.uid === this.selectedClipUid ? 'selected' : ''}>${c.name} (${c.notes.length}n)</option>`
    ).join('');
  }

  resize() {
    if (!this.prCanvas || !this.exprCanvas) return;
    const prRect = this.prCanvas.getBoundingClientRect();
    const exRect = this.exprCanvas.getBoundingClientRect();
    if (prRect.width > 20 && prRect.height > 20) {
      const w = Math.floor(prRect.width);
      const h = Math.floor(prRect.height);
      if (this.prCanvas.width !== w || this.prCanvas.height !== h) {
        this.prCanvas.width = w;
        this.prCanvas.height = h;
      }
    }
    if (exRect.width > 20 && exRect.height > 20) {
      const w = Math.floor(exRect.width);
      const h = Math.floor(exRect.height);
      if (this.exprCanvas.width !== w || this.exprCanvas.height !== h) {
        this.exprCanvas.width = w;
        this.exprCanvas.height = h;
      }
    }
    this.draw(this.lastBeat);
  }

  setHZoom(factor) {
    this.zoomX = Math.max(0.5, Math.min(8.0, this.zoomX * factor));
    const lbl = this.root.querySelector('[data-pr-zoom-lbl]');
    if (lbl) lbl.textContent = `${this.zoomX.toFixed(1)}x`;
    this.draw(this.lastBeat);
  }

  setVZoom(deltaRows) {
    this.visibleRows = Math.max(12, Math.min(52, this.visibleRows + deltaRows));
    this.pitchTop = Math.max(PITCH_HARD_MIN + this.visibleRows - 1, Math.min(PITCH_HARD_MAX, this.pitchTop));
    this.draw(this.lastBeat);
  }

  getPitchMin() {
    return Math.max(PITCH_HARD_MIN, this.pitchTop - this.visibleRows + 1);
  }

  syncNote(clip, note) {
    const i32 = this.hooks.getSabI32();
    if (!i32 || !clip) return;
    const packed = (clip.engineId & 0xFFFF) | ((note.idx & 0xFFFF) << 16);
    pushCommand8(
      i32, CMD_MIDI_NOTE_UPSERT, packed, note.pitch,
      floatToBits(note.vel), floatToBits(note.startBeat), floatToBits(note.durBeat),
    );
  }

  syncDeleteNote(clip, noteIdx) {
    const i32 = this.hooks.getSabI32();
    if (!i32 || !clip) return;
    pushCommand8(i32, CMD_MIDI_NOTE_DELETE, clip.engineId, noteIdx);
  }

  syncCc(clip, pt) {
    const i32 = this.hooks.getSabI32();
    if (!i32 || !clip) return;
    const packed = (clip.engineId & 0xFFFF) | ((pt.idx & 0xFFFF) << 16);
    pushCommand8(i32, CMD_MIDI_CC_UPSERT, packed, pt.kind, floatToBits(pt.beat), floatToBits(pt.value));
  }

  applyQuantize() {
    const clip = this.getActiveClip();
    if (!clip) return;
    const g = this.gridBeats;
    const sw = this.swing;
    for (const n of clip.notes) {
      const step = Math.max(0, Math.round(n.startBeat / g));
      const swingOff = (step & 1) === 1 ? sw * 0.33 * g : 0;
      n.startBeat = step * g + swingOff;
    }
    const i32 = this.hooks.getSabI32();
    if (i32) {
      pushCommand8(i32, CMD_MIDI_CLIP_QUANTIZE, clip.engineId, floatToBits(g), floatToBits(sw), floatToBits(1.0));
    }
    this.draw(this.lastBeat);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Quantize ${clip.name}`);
  }

  applyScaleLock(idx) {
    this.scaleIdx = idx;
    const sc = SCALE_PRESETS[idx] || SCALE_PRESETS[0];
    const clip = this.getActiveClip();
    if (clip && sc.id !== 0) {
      for (const n of clip.notes) {
        n.pitch = scaleSnapJs(n.pitch, sc.root, sc.id);
      }
      const i32 = this.hooks.getSabI32();
      if (i32) {
        pushCommand8(i32, CMD_MIDI_CLIP_SCALE_LOCK, clip.engineId, sc.root, sc.id);
      }
    }
    this.draw(this.lastBeat);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    if (this.hooks.onStateMutated && clip && sc.id !== 0) {
      this.hooks.onStateMutated(`Scale Lock ${sc.label}`);
    }
  }

  addQuickNote() {
    const clip = this.getActiveClip();
    if (!clip) return null;
    const used = new Set(clip.notes.map((n) => n.idx));
    let slot = 0;
    while (used.has(slot) && slot < 128) slot++;
    if (slot >= 128) return null;
    const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];
    const beat = (clip.offsetBeats || 0) + ((clip.notes.length * this.gridBeats) % Math.max(1, clip.lenBeats));
    const pitch = scaleSnapJs(62 + (clip.notes.length % 5) * 3, sc.root, sc.id);
    const note = { idx: slot, pitch, vel: 0.82, startBeat: beat, durBeat: Math.max(0.25, this.gridBeats) };
    clip.notes.push(note);
    this.selectedNoteIdxs = new Set([slot]);
    this.syncNote(clip, note);
    this.refreshClipOptions();
    this.draw(this.lastBeat);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Add Note ${clip.name}`);
    return note;
  }

  selectAllNotes() {
    const clip = this.getActiveClip();
    if (!clip) return;
    this.selectedNoteIdxs = new Set(clip.notes.map((n) => n.idx));
    this.draw(this.lastBeat);
  }

  duplicateSelectedNotes() {
    const clip = this.getActiveClip();
    if (!clip || clip.notes.length === 0) return [];
    const src = this.selectedNoteIdxs.size > 0
      ? clip.notes.filter((n) => this.selectedNoteIdxs.has(n.idx))
      : [...clip.notes];
    if (src.length === 0) return [];

    const minStart = Math.min(...src.map((n) => n.startBeat));
    const maxEnd = Math.max(...src.map((n) => n.startBeat + n.durBeat));
    const shift = Math.max(this.gridBeats, maxEnd - minStart);
    const used = new Set(clip.notes.map((n) => n.idx));
    const created = [];

    for (const orig of src) {
      let slot = 0;
      while (used.has(slot) && slot < 128) slot++;
      if (slot >= 128) break;
      used.add(slot);
      const copy = { ...orig, idx: slot, startBeat: orig.startBeat + shift };
      clip.notes.push(copy);
      this.syncNote(clip, copy);
      created.push(copy);
    }

    if (created.length > 0) {
      const off = clip.offsetBeats || 0;
      const farEnd = Math.max(...created.map((n) => n.startBeat + n.durBeat - off));
      if (farEnd > clip.lenBeats) {
        clip.lenBeats = Math.ceil(farEnd / 0.25) * 0.25;
      }
      this.selectedNoteIdxs = new Set(created.map((n) => n.idx));
      this.refreshClipOptions();
      this.draw(this.lastBeat);
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Duplicate ${created.length} note(s)`);
    }
    return created;
  }

  deleteSelectedNotes() {
    const clip = this.getActiveClip();
    if (!clip || this.selectedNoteIdxs.size === 0) return 0;
    const before = clip.notes.length;
    const kept = [];
    for (const n of clip.notes) {
      if (this.selectedNoteIdxs.has(n.idx)) {
        this.syncDeleteNote(clip, n.idx);
      } else {
        kept.push(n);
      }
    }
    const removed = before - kept.length;
    if (removed > 0) {
      clip.notes = kept;
      this.selectedNoteIdxs.clear();
      this.refreshClipOptions();
      this.draw(this.lastBeat);
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Delete ${removed} note(s)`);
    }
    return removed;
  }

  transposeSelectedNotes(deltaSemi) {
    const clip = this.getActiveClip();
    if (!clip || clip.notes.length === 0) return;
    const targets = this.selectedNoteIdxs.size > 0
      ? clip.notes.filter((n) => this.selectedNoteIdxs.has(n.idx))
      : clip.notes;
    if (targets.length === 0) return;
    for (const n of targets) {
      n.pitch = Math.max(PITCH_HARD_MIN, Math.min(PITCH_HARD_MAX, n.pitch + deltaSemi));
      this.syncNote(clip, n);
    }
    this.draw(this.lastBeat);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Transpose ${deltaSemi > 0 ? '+' : ''}${deltaSemi} st`);
  }

  clearNotes() {
    const clip = this.getActiveClip();
    if (!clip) return;
    for (const n of clip.notes) this.syncDeleteNote(clip, n.idx);
    clip.notes = [];
    this.selectedNoteIdxs.clear();
    this.refreshClipOptions();
    this.draw(this.lastBeat);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Clear ${clip.name}`);
  }

  renderShell() {
    const scaleOpts = SCALE_PRESETS.map((s, i) => `<option value="${i}">${s.label}</option>`).join('');
    this.root.innerHTML = `
      <div class="pr-shell">
        <div class="pr-toolbar">
          <select data-pr-clip title="Active MIDI Clip"></select>
          <select data-pr-grid title="Grid resolution">
            <option value="1">1/4</option>
            <option value="0.5">1/8</option>
            <option value="0.25" selected>1/16</option>
            <option value="0.3333">1/8T</option>
          </select>
          <button id="btn-quantize" data-pr-quant>Quantize</button>
          <label class="pr-lbl">Swing <input type="range" min="0" max="100" value="0" data-pr-swing /> <span data-pr-swing-lbl>0%</span></label>
          <select data-pr-scale title="Scale Lock">${scaleOpts}</select>
          <div class="pr-lane-tabs">
            <button class="toggle active" data-pr-lane="vel">Velocity</button>
            <button class="toggle" data-pr-lane="mod">CC1 Mod</button>
            <button class="toggle" data-pr-lane="pb">Pitch Bend</button>
          </div>
          <div class="pr-zoom-grp">
            <button data-pr-hzoom-out title="Zoom Out Horizontal">H-</button>
            <span class="dev-sub" data-pr-zoom-lbl>1.0x</span>
            <button data-pr-hzoom-in title="Zoom In Horizontal">H+</button>
            <button data-pr-vzoom-out title="Zoom Out Vertical (more rows)">V-</button>
            <button data-pr-vzoom-in title="Zoom In Vertical (bigger keys)">V+</button>
          </div>
          <button id="btn-pr-add" data-pr-add>+ Note</button>
          <button id="btn-pr-dup" data-pr-dup title="Duplicate selected/all notes (Ctrl+D)">Dup</button>
          <button id="btn-pr-del" data-pr-del title="Delete selected notes">Del</button>
          <button id="btn-pr-clear" data-pr-clear>Clear</button>
        </div>
        <div class="pr-canvases">
          <canvas class="pr-canvas" data-pr-canvas width="1100" height="106"></canvas>
          <canvas class="expr-canvas" data-expr-canvas width="1100" height="48"></canvas>
        </div>
      </div>
    `;
    this.prCanvas = this.root.querySelector('[data-pr-canvas]');
    this.prCtx = this.prCanvas.getContext('2d');
    this.exprCanvas = this.root.querySelector('[data-expr-canvas]');
    this.exprCtx = this.exprCanvas.getContext('2d');
    this.refreshClipOptions();
  }

  getVisibleBeatSpan(clip) {
    return Math.max(0.5, clip.lenBeats / this.zoomX);
  }

  beatToX(beat, clip, width) {
    const off = (clip.offsetBeats || 0) + this.scrollBeat;
    const span = this.getVisibleBeatSpan(clip);
    return GUTTER_W + ((beat - off) / span) * (width - GUTTER_W);
  }

  xToBeat(x, clip, width) {
    const off = (clip.offsetBeats || 0) + this.scrollBeat;
    const span = this.getVisibleBeatSpan(clip);
    return off + ((x - GUTTER_W) / Math.max(1, width - GUTTER_W)) * span;
  }

  pitchToY(pitch, height) {
    const rowH = height / this.visibleRows;
    return (this.pitchTop - pitch) * rowH;
  }

  yToPitch(y, height) {
    const rowH = height / this.visibleRows;
    const pMin = this.getPitchMin();
    return Math.max(pMin, Math.min(this.pitchTop, this.pitchTop - Math.floor(y / rowH)));
  }

  draw(globalBeat = 0) {
    this.lastBeat = globalBeat;
    const clip = this.getActiveClip();
    const pr = this.prCanvas;
    const ctx = this.prCtx;
    if (!pr || !ctx) return;

    if (!clip) {
      const w = pr.width;
      const h = pr.height;
      ctx.fillStyle = '#0B0F10';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#111718';
      ctx.fillRect(0, 0, GUTTER_W, h);
      ctx.fillStyle = '#223033';
      ctx.fillRect(GUTTER_W - 1, 0, 1, h);
      ctx.fillStyle = '#7F9A95';
      ctx.font = '12px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No MIDI clip — click + on a MIDI track or double-click a MIDI lane', GUTTER_W + (w - GUTTER_W) * 0.5, h * 0.5);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      const ec = this.exprCanvas;
      const ectx = this.exprCtx;
      if (ec && ectx) {
        ectx.fillStyle = '#0B0F10';
        ectx.fillRect(0, 0, ec.width, ec.height);
        ectx.fillStyle = '#111718';
        ectx.fillRect(0, 0, GUTTER_W, ec.height);
        ectx.fillStyle = '#223033';
        ectx.fillRect(GUTTER_W - 1, 0, 1, ec.height);
      }
      return;
    }

    const w = pr.width;
    const h = pr.height;
    const pMin = this.getPitchMin();
    const rowH = h / this.visibleRows;
    const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];

    ctx.fillStyle = '#0B0F10';
    ctx.fillRect(0, 0, w, h);

    for (let p = pMin; p <= this.pitchTop; p++) {
      const y = this.pitchToY(p, h);
      const pc = p % 12;
      const inSc = sc.id !== 0 && inScaleMask((p + 12 - sc.root) % 12, sc.id);
      ctx.fillStyle = inSc ? '#132421' : (IS_BLACK[pc] ? '#0D1314' : '#111718');
      ctx.fillRect(GUTTER_W, y, w - GUTTER_W, Math.max(1, rowH));
    }

    const off = clip.offsetBeats || 0;
    const span = this.getVisibleBeatSpan(clip);
    const g = this.gridBeats;
    const startB = Math.floor((off + this.scrollBeat) / g) * g;
    const endB = off + this.scrollBeat + span + 0.001;
    for (let b = startB; b <= endB; b += g) {
      const x = this.beatToX(b, clip, w);
      if (x < GUTTER_W || x > w) continue;
      const isBar = Math.abs(b % 4) < 0.01;
      const isBeat = Math.abs(b % 1) < 0.01;
      ctx.fillStyle = isBar ? '#2E4347' : (isBeat ? '#1E2C2F' : '#141D1F');
      ctx.fillRect(x, 0, 1, h);
    }

    for (const n of clip.notes) {
      if (n.pitch < pMin || n.pitch > this.pitchTop) continue;
      const x = this.beatToX(n.startBeat, clip, w);
      const nw = Math.max(5, (n.durBeat / span) * (w - GUTTER_W));
      if (x + nw < GUTTER_W || x > w) continue;
      const y = this.pitchToY(n.pitch, h);
      const sel = this.selectedNoteIdxs.has(n.idx);
      const alpha = 0.45 + n.vel * 0.52;
      const dx = Math.max(GUTTER_W, x);
      const dw = Math.max(2, nw - (dx - x));
      ctx.fillStyle = sel ? '#64F2C9' : `rgba(63, 224, 181, ${alpha.toFixed(2)})`;
      ctx.fillRect(dx, y, dw, Math.max(2.6, rowH + 0.5));
      ctx.fillStyle = sel ? '#E6F4F1' : '#64F2C9';
      ctx.fillRect(dx + dw - 2, y, 2, Math.max(2.6, rowH + 0.5));
    }

    ctx.fillStyle = '#111718';
    ctx.fillRect(0, 0, GUTTER_W, h);
    for (let p = pMin; p <= this.pitchTop; p++) {
      const y = this.pitchToY(p, h);
      const pc = p % 12;
      ctx.fillStyle = IS_BLACK[pc] ? '#172426' : '#DCEEE9';
      ctx.fillRect(2, y, GUTTER_W - 5, Math.max(1.5, rowH - 0.1));
      if (pc === 0 || rowH >= 11) {
        ctx.fillStyle = IS_BLACK[pc] ? '#7F9A95' : '#0B0F10';
        ctx.font = '8px monospace';
        ctx.fillText(`${NOTE_NAMES[pc]}${Math.floor(p / 12) - 1}`, 4, y + Math.max(3, rowH - 1));
      }
    }
    ctx.fillStyle = '#223033';
    ctx.fillRect(GUTTER_W - 1, 0, 1, h);

    const localPlayBeat = globalBeat - clip.startBeat + off;
    if (localPlayBeat >= off + this.scrollBeat && localPlayBeat <= off + this.scrollBeat + span) {
      const px = this.beatToX(localPlayBeat, clip, w);
      ctx.fillStyle = '#64F2C9';
      ctx.fillRect(px, 0, 1.5, h);
    }

    this.drawExprLane(clip, localPlayBeat, span);
  }

  drawExprLane(clip, localPlayBeat, span) {
    const ec = this.exprCanvas;
    const ctx = this.exprCtx;
    if (!ec || !ctx) return;
    const w = ec.width;
    const h = ec.height;

    ctx.fillStyle = '#0B0F10';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#223033';
    ctx.fillRect(GUTTER_W - 1, 0, 1, h);
    ctx.fillRect(GUTTER_W, Math.round(h * 0.5), w - GUTTER_W, 1);

    ctx.fillStyle = '#7F9A95';
    ctx.font = '9px monospace';
    const lbl = this.laneMode === 'vel' ? 'VEL' : (this.laneMode === 'mod' ? 'CC1' : 'PB');
    ctx.fillText(lbl, 10, 28);

    if (this.laneMode === 'vel') {
      for (const n of clip.notes) {
        const x = this.beatToX(n.startBeat, clip, w);
        if (x < GUTTER_W || x > w) continue;
        const barH = Math.max(3, n.vel * (h - 8));
        ctx.fillStyle = this.selectedNoteIdxs.has(n.idx) ? '#64F2C9' : '#3FE0B5';
        ctx.fillRect(x, h - barH - 2, 5, barH);
        ctx.fillStyle = '#E6F4F1';
        ctx.fillRect(x - 1, h - barH - 3, 7, 2);
      }
    } else {
      const kind = this.laneMode === 'mod' ? 0 : 1;
      const pts = clip.ccs.filter((p) => p.kind === kind).sort((a, b) => a.beat - b.beat);
      ctx.strokeStyle = this.laneMode === 'mod' ? '#3FE0B5' : '#F4C152';
      ctx.lineWidth = 1.6;
      if (pts.length > 0) {
        ctx.beginPath();
        pts.forEach((p, idx) => {
          const x = this.beatToX(p.beat, clip, w);
          const norm = kind === 0 ? p.value : (p.value + 12) / 24;
          const y = h - 4 - Math.max(0, Math.min(1, norm)) * (h - 8);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        for (const p of pts) {
          const x = this.beatToX(p.beat, clip, w);
          const norm = kind === 0 ? p.value : (p.value + 12) / 24;
          const y = h - 4 - Math.max(0, Math.min(1, norm)) * (h - 8);
          ctx.fillStyle = this.laneMode === 'mod' ? '#64F2C9' : '#F4C152';
          ctx.fillRect(x - 3, y - 3, 6, 6);
        }
      }
    }

    const off = clip.offsetBeats || 0;
    if (localPlayBeat >= off + this.scrollBeat && localPlayBeat <= off + this.scrollBeat + span) {
      const px = this.beatToX(localPlayBeat, clip, w);
      ctx.fillStyle = 'rgba(100,242,201,0.7)';
      ctx.fillRect(px, 0, 1.5, h);
    }
  }

  getCanvasCoords(canvas, ev) {
    const r = canvas.getBoundingClientRect();
    return {
      x: ((ev.clientX - r.left) / Math.max(1, r.width)) * canvas.width,
      y: ((ev.clientY - r.top) / Math.max(1, r.height)) * canvas.height,
    };
  }

  paintExprAt(ev) {
    const clip = this.getActiveClip();
    if (!clip) return;
    const { x, y } = this.getCanvasCoords(this.exprCanvas, ev);
    if (x < GUTTER_W) return;
    const norm = Math.max(0, Math.min(1, 1 - (y - 4) / (this.exprCanvas.height - 8)));
    const beat = this.xToBeat(x, clip, this.exprCanvas.width);
    if (this.laneMode === 'vel') {
      let best = null;
      let bestDist = 14;
      for (const n of clip.notes) {
        const d = Math.abs(this.beatToX(n.startBeat, clip, this.exprCanvas.width) - x);
        if (d < bestDist) { bestDist = d; best = n; }
      }
      if (best) {
        best.vel = Math.max(0.05, norm);
        this.syncNote(clip, best);
        this.exprChanged = true;
        this.draw(this.lastBeat);
      }
    } else {
      const kind = this.laneMode === 'mod' ? 0 : 1;
      const val = kind === 0 ? norm : (norm * 24 - 12);
      const snappedBeat = Math.max(0, Math.round(beat / this.gridBeats) * this.gridBeats);
      const existing = clip.ccs.find((p) => p.kind === kind && Math.abs(p.beat - snappedBeat) < this.gridBeats * 0.6);
      if (existing) {
        existing.value = val;
        this.syncCc(clip, existing);
        this.exprChanged = true;
      } else {
        const used = new Set(clip.ccs.map((p) => p.idx));
        let slot = 0;
        while (used.has(slot) && slot < 64) slot++;
        if (slot < 64) {
          const pt = { idx: slot, kind, beat: snappedBeat, value: val };
          clip.ccs.push(pt);
          this.syncCc(clip, pt);
          this.exprChanged = true;
        }
      }
      this.draw(this.lastBeat);
    }
  }

  bindEvents() {
    this.root.querySelector('[data-pr-clip]').addEventListener('change', (e) => {
      this.selectedClipUid = e.target.value;
      this.selectedNoteIdxs.clear();
      this.scrollBeat = 0;
      this.autoFrameClip(this.getActiveClip());
      this.draw(this.lastBeat);
    });
    this.root.querySelector('[data-pr-grid]').addEventListener('change', (e) => {
      this.gridBeats = Number(e.target.value);
      this.draw(this.lastBeat);
    });
    this.root.querySelector('[data-pr-quant]').addEventListener('click', () => this.applyQuantize());
    this.root.querySelector('[data-pr-swing]').addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      this.swing = pct / 100.0;
      this.root.querySelector('[data-pr-swing-lbl]').textContent = `${pct}%`;
    });
    this.root.querySelector('[data-pr-scale]').addEventListener('change', (e) => {
      this.applyScaleLock(Number(e.target.value));
    });
    this.root.querySelector('[data-pr-hzoom-in]').addEventListener('click', () => this.setHZoom(1.4));
    this.root.querySelector('[data-pr-hzoom-out]').addEventListener('click', () => this.setHZoom(1 / 1.4));
    this.root.querySelector('[data-pr-vzoom-in]').addEventListener('click', () => this.setVZoom(-4));
    this.root.querySelector('[data-pr-vzoom-out]').addEventListener('click', () => this.setVZoom(4));
    this.root.querySelector('[data-pr-add]').addEventListener('click', () => this.addQuickNote());
    this.root.querySelector('[data-pr-dup]').addEventListener('click', () => this.duplicateSelectedNotes());
    this.root.querySelector('[data-pr-del]').addEventListener('click', () => this.deleteSelectedNotes());
    this.root.querySelector('[data-pr-clear]').addEventListener('click', () => this.clearNotes());

    this.root.querySelectorAll('[data-pr-lane]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.laneMode = btn.dataset.prLane;
        this.root.querySelectorAll('[data-pr-lane]').forEach((b) => b.classList.toggle('active', b === btn));
        this.draw(this.lastBeat);
      });
    });

    this.prCanvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        this.setHZoom(e.deltaY < 0 ? 1.2 : 1 / 1.2);
      } else if (e.shiftKey) {
        this.setVZoom(e.deltaY < 0 ? -3 : 3);
      } else {
        const step = e.deltaY > 0 ? -2 : 2;
        this.pitchTop = Math.max(PITCH_HARD_MIN + this.visibleRows - 1, Math.min(PITCH_HARD_MAX, this.pitchTop + step));
        this.draw(this.lastBeat);
      }
    }, { passive: false });

    this.prCanvas.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      const clip = this.getActiveClip();
      if (!clip) return;
      const { x, y } = this.getCanvasCoords(this.prCanvas, e);
      const pitch = this.yToPitch(y, this.prCanvas.height);

      if (x < GUTTER_W) {
        this.auditionNote = pitch;
        this.auditionTrack = clip.track || 0;
        const trigger = async () => {
          if (this.hooks.ensureAudio) await this.hooks.ensureAudio();
          const i32 = this.hooks.getSabI32();
          if (i32) pushCommand8(i32, CMD_TRACK_NOTE_ON, this.auditionTrack, pitch, floatToBits(0.85));
        };
        trigger().catch(() => {});
        return;
      }

      const span = this.getVisibleBeatSpan(clip);
      const beatRaw = this.xToBeat(x, clip, this.prCanvas.width);
      for (let i = clip.notes.length - 1; i >= 0; i--) {
        const n = clip.notes[i];
        const nx = this.beatToX(n.startBeat, clip, this.prCanvas.width);
        const nw = Math.max(5, (n.durBeat / span) * (this.prCanvas.width - GUTTER_W));
        const ny = this.pitchToY(n.pitch, this.prCanvas.height);
        const rowH = this.prCanvas.height / this.visibleRows;
        if (x >= nx && x <= nx + nw && y >= ny - 1 && y <= ny + rowH + 2) {
          if (e.shiftKey) {
            if (this.selectedNoteIdxs.has(n.idx)) this.selectedNoteIdxs.delete(n.idx);
            else this.selectedNoteIdxs.add(n.idx);
          } else if (!this.selectedNoteIdxs.has(n.idx)) {
            this.selectedNoteIdxs = new Set([n.idx]);
          }
          const origNotes = clip.notes
            .filter((item) => this.selectedNoteIdxs.has(item.idx))
            .map((item) => ({ note: item, origBeat: item.startBeat, origDur: item.durBeat, origPitch: item.pitch }));
          this.dragState = {
            kind: x >= nx + nw - 6 ? 'resize' : 'move',
            note: n,
            origNotes,
            startBeat: beatRaw,
            startPitch: pitch,
            changed: false,
          };
          this.draw(this.lastBeat);
          return;
        }
      }

      const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];
      const snappedPitch = scaleSnapJs(pitch, sc.root, sc.id);
      const snappedBeat = Math.max(0, Math.floor(beatRaw / this.gridBeats) * this.gridBeats);
      const used = new Set(clip.notes.map((n) => n.idx));
      let slot = 0;
      while (used.has(slot) && slot < 128) slot++;
      if (slot < 128) {
        const nt = { idx: slot, pitch: snappedPitch, vel: 0.82, startBeat: snappedBeat, durBeat: Math.max(0.25, this.gridBeats) };
        clip.notes.push(nt);
        this.selectedNoteIdxs = new Set([slot]);
        this.syncNote(clip, nt);
        this.refreshClipOptions();
        this.draw(this.lastBeat);
        if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
        this.dragState = {
          kind: 'draw',
          note: nt,
          origNotes: [{ note: nt, origBeat: nt.startBeat, origDur: nt.durBeat, origPitch: nt.pitch }],
          startBeat: snappedBeat,
          startPitch: snappedPitch,
          changed: true,
        };
      }
    });

    this.prCanvas.addEventListener('pointermove', (e) => {
      if (!this.dragState) return;
      const clip = this.getActiveClip();
      if (!clip) return;
      const { x, y } = this.getCanvasCoords(this.prCanvas, e);
      const beat = this.xToBeat(x, clip, this.prCanvas.width);
      const pitch = this.yToPitch(y, this.prCanvas.height);
      const deltaB = beat - this.dragState.startBeat;
      const deltaP = pitch - this.dragState.startPitch;
      const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];

      if (this.dragState.kind === 'draw') {
        const n = this.dragState.note;
        const rawDur = beat - n.startBeat;
        n.durBeat = Math.max(Math.max(0.25, this.gridBeats), Math.round(rawDur / this.gridBeats) * this.gridBeats);
        this.syncNote(clip, n);
      } else if (this.dragState.kind === 'resize') {
        for (const item of this.dragState.origNotes) {
          const nextDur = Math.max(0.125, Math.round((item.origDur + deltaB) / this.gridBeats) * this.gridBeats);
          if (nextDur !== item.note.durBeat) {
            item.note.durBeat = nextDur;
            this.dragState.changed = true;
            this.syncNote(clip, item.note);
          }
        }
      } else {
        for (const item of this.dragState.origNotes) {
          const nextBeat = Math.max(0, Math.round((item.origBeat + deltaB) / this.gridBeats) * this.gridBeats);
          const nextPitch = scaleSnapJs(
            Math.max(PITCH_HARD_MIN, Math.min(PITCH_HARD_MAX, item.origPitch + deltaP)),
            sc.root, sc.id,
          );
          if (nextBeat !== item.note.startBeat || nextPitch !== item.note.pitch) {
            item.note.startBeat = nextBeat;
            item.note.pitch = nextPitch;
            this.dragState.changed = true;
            this.syncNote(clip, item.note);
          }
        }
      }
      this.draw(this.lastBeat);
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    });

    window.addEventListener('pointerup', () => {
      if (this.auditionNote >= 0) {
        const i32 = this.hooks.getSabI32();
        if (i32) pushCommand8(i32, CMD_TRACK_NOTE_OFF, this.auditionTrack, this.auditionNote);
        this.auditionNote = -1;
      }
      if (this.dragState) {
        const ds = this.dragState;
        this.dragState = null;
        if (ds.changed && this.hooks.onStateMutated) {
          this.hooks.onStateMutated(ds.kind === 'resize' ? 'Resize Note' : ds.kind === 'draw' ? 'Draw Note' : 'Move Note');
        }
      }
      if (this.exprDragging) {
        this.exprDragging = false;
        if (this.exprChanged && this.hooks.onStateMutated) {
          this.hooks.onStateMutated(this.laneMode === 'vel' ? 'Edit Velocity' : (this.laneMode === 'mod' ? 'Edit CC1 Mod' : 'Edit Pitch Bend'));
        }
        this.exprChanged = false;
      }
    });

    this.prCanvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const clip = this.getActiveClip();
      if (!clip) return;
      const { x, y } = this.getCanvasCoords(this.prCanvas, e);
      const span = this.getVisibleBeatSpan(clip);
      for (let i = clip.notes.length - 1; i >= 0; i--) {
        const n = clip.notes[i];
        const nx = this.beatToX(n.startBeat, clip, this.prCanvas.width);
        const nw = Math.max(5, (n.durBeat / span) * (this.prCanvas.width - GUTTER_W));
        const ny = this.pitchToY(n.pitch, this.prCanvas.height);
        const rowH = this.prCanvas.height / this.visibleRows;
        if (x >= nx && x <= nx + nw && y >= ny - 1 && y <= ny + rowH + 2) {
          this.syncDeleteNote(clip, n.idx);
          this.selectedNoteIdxs.delete(n.idx);
          clip.notes.splice(i, 1);
          this.refreshClipOptions();
          this.draw(this.lastBeat);
          if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
          if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Delete Note ${clip.name}`);
          break;
        }
      }
    });

    this.exprCanvas.addEventListener('pointerdown', (e) => {
      this.exprDragging = true;
      this.exprChanged = false;
      this.paintExprAt(e);
    });
    this.exprCanvas.addEventListener('pointermove', (e) => {
      if (!this.exprDragging) return;
      this.paintExprAt(e);
    });
  }
}
