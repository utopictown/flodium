// Flodium Phase-3 Pro Piano Roll & Expression Lane Controller (Dark-Flat-Minty).
// Features:
//   - C2..C6 (MIDI 36..84) piano roll grid with clickable audition gutter
//   - Scale-lock row tinting (Chromatic, Major, Nat Minor, Dorian, Min Pent, Harm Minor)
//   - Quantize + odd-step Swing controls synced to Blood WASM engine
//   - Draw, drag-move, right-edge resize, and double-click/right-click delete notes
//   - Interactive 48px Expression Lane: Velocity stems, CC1 Mod curve, Pitch Bend (-12..+12)

import {
  pushCommand8,
  floatToBits,
  CMD_NOTE_ON,
  CMD_NOTE_OFF,
  CMD_MIDI_NOTE_UPSERT,
  CMD_MIDI_NOTE_DELETE,
  CMD_MIDI_CC_UPSERT,
  CMD_MIDI_CLIP_QUANTIZE,
  CMD_MIDI_CLIP_SCALE_LOCK,
} from './shared_ring.js';

const PITCH_MIN = 36; // C2
const PITCH_MAX = 84; // C6
const PITCH_COUNT = PITCH_MAX - PITCH_MIN + 1;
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
  if (scaleId === 0) return Math.max(0, Math.min(127, pitch));
  const p = Math.max(0, Math.min(127, pitch));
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
    this.hooks = hooks; // { getSabI32, getMidiClips, onClipsChanged }
    this.selectedClipUid = 'm0';
    this.gridBeats = 0.25; // 1/16
    this.swing = 0.0;
    this.scaleIdx = 0; // index into SCALE_PRESETS
    this.laneMode = 'vel'; // 'vel' | 'mod' | 'pb'
    this.prCanvas = null;
    this.prCtx = null;
    this.exprCanvas = null;
    this.exprCtx = null;
    this.dragState = null;
    this.auditionNote = -1;
    this.lastBeat = 0;

    this.renderShell();
    this.bindEvents();
    this.draw(0);
  }

  getActiveClip() {
    const list = this.hooks.getMidiClips();
    if (!list.length) return null;
    return list.find((c) => c.uid === this.selectedClipUid) || list[0];
  }

  setActiveClip(clip) {
    if (!clip || clip.kind !== 'midi') return;
    this.selectedClipUid = clip.uid;
    this.refreshClipOptions();
    this.draw(this.lastBeat);
  }

  refreshClipOptions() {
    const sel = this.root.querySelector('[data-pr-clip]');
    if (!sel) return;
    const list = this.hooks.getMidiClips();
    if (!list.some((c) => c.uid === this.selectedClipUid) && list.length > 0) {
      this.selectedClipUid = list[0].uid;
    }
    sel.innerHTML = list.map((c) =>
      `<option value="${c.uid}" ${c.uid === this.selectedClipUid ? 'selected' : ''}>${c.name} (${c.notes.length}n)</option>`
    ).join('');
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
    if (!clip) return;
    const used = new Set(clip.notes.map((n) => n.idx));
    let slot = 0;
    while (used.has(slot) && slot < 128) slot++;
    if (slot >= 128) return;
    const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];
    const beat = (clip.offsetBeats || 0) + ((clip.notes.length * this.gridBeats) % Math.max(1, clip.lenBeats));
    const pitch = scaleSnapJs(62 + (clip.notes.length % 5) * 3, sc.root, sc.id);
    const note = { idx: slot, pitch, vel: 0.82, startBeat: beat, durBeat: Math.max(0.25, this.gridBeats) };
    clip.notes.push(note);
    this.syncNote(clip, note);
    this.refreshClipOptions();
    this.draw(this.lastBeat);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Add Note ${clip.name}`);
  }

  clearNotes() {
    const clip = this.getActiveClip();
    if (!clip) return;
    for (const n of clip.notes) this.syncDeleteNote(clip, n.idx);
    clip.notes = [];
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
          <button id="btn-pr-add" data-pr-add>+ Note</button>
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

  beatToX(beat, clip, width) {
    const off = clip.offsetBeats || 0;
    const len = Math.max(1, clip.lenBeats);
    return GUTTER_W + ((beat - off) / len) * (width - GUTTER_W);
  }

  xToBeat(x, clip, width) {
    const off = clip.offsetBeats || 0;
    const len = Math.max(1, clip.lenBeats);
    return off + ((x - GUTTER_W) / Math.max(1, width - GUTTER_W)) * len;
  }

  pitchToY(pitch, height) {
    const rowH = height / PITCH_COUNT;
    return (PITCH_MAX - pitch) * rowH;
  }

  yToPitch(y, height) {
    const rowH = height / PITCH_COUNT;
    return Math.max(PITCH_MIN, Math.min(PITCH_MAX, PITCH_MAX - Math.floor(y / rowH)));
  }

  draw(globalBeat = 0) {
    this.lastBeat = globalBeat;
    const clip = this.getActiveClip();
    const pr = this.prCanvas;
    const ctx = this.prCtx;
    if (!pr || !ctx || !clip) return;

    const w = pr.width;
    const h = pr.height;
    const rowH = h / PITCH_COUNT;
    const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];

    ctx.fillStyle = '#0B0F10';
    ctx.fillRect(0, 0, w, h);

    // Horizontal pitch rows with subtle scale-lock tint
    for (let p = PITCH_MIN; p <= PITCH_MAX; p++) {
      const y = this.pitchToY(p, h);
      const pc = p % 12;
      const inSc = sc.id !== 0 && inScaleMask((p + 12 - sc.root) % 12, sc.id);
      ctx.fillStyle = inSc ? '#132421' : (IS_BLACK[pc] ? '#0D1314' : '#111718');
      ctx.fillRect(GUTTER_W, y, w - GUTTER_W, Math.max(1, rowH));
    }

    // Vertical grid lines
    const off = clip.offsetBeats || 0;
    const g = this.gridBeats;
    for (let b = Math.floor(off / g) * g; b <= off + clip.lenBeats + 0.001; b += g) {
      const x = this.beatToX(b, clip, w);
      if (x < GUTTER_W || x > w) continue;
      const isBar = Math.abs((b % 4)) < 0.01;
      const isBeat = Math.abs((b % 1)) < 0.01;
      ctx.fillStyle = isBar ? '#2E4347' : (isBeat ? '#1E2C2F' : '#141D1F');
      ctx.fillRect(x, 0, 1, h);
    }

    // Notes
    for (const n of clip.notes) {
      if (n.pitch < PITCH_MIN || n.pitch > PITCH_MAX) continue;
      const x = this.beatToX(n.startBeat, clip, w);
      const nw = Math.max(5, (n.durBeat / Math.max(1, clip.lenBeats)) * (w - GUTTER_W));
      if (x + nw < GUTTER_W || x > w) continue;
      const y = this.pitchToY(n.pitch, h);
      const alpha = 0.45 + n.vel * 0.52;
      ctx.fillStyle = `rgba(63, 224, 181, ${alpha.toFixed(2)})`;
      ctx.fillRect(Math.max(GUTTER_W, x), y, nw, Math.max(2.6, rowH + 0.5));
      ctx.fillStyle = '#64F2C9';
      ctx.fillRect(Math.max(GUTTER_W, x) + nw - 2, y, 2, Math.max(2.6, rowH + 0.5));
    }

    // Left piano gutter
    ctx.fillStyle = '#111718';
    ctx.fillRect(0, 0, GUTTER_W, h);
    for (let p = PITCH_MIN; p <= PITCH_MAX; p++) {
      const y = this.pitchToY(p, h);
      const pc = p % 12;
      ctx.fillStyle = IS_BLACK[pc] ? '#172426' : '#DCEEE9';
      ctx.fillRect(2, y, GUTTER_W - 5, Math.max(1.5, rowH - 0.1));
      if (pc === 0) {
        ctx.fillStyle = '#0B0F10';
        ctx.font = '8px monospace';
        ctx.fillText(`${NOTE_NAMES[pc]}${Math.floor(p / 12) - 1}`, 4, y + Math.max(3, rowH));
      }
    }
    ctx.fillStyle = '#223033';
    ctx.fillRect(GUTTER_W - 1, 0, 1, h);

    // Playhead inside clip
    const localPlayBeat = globalBeat - clip.startBeat + off;
    if (localPlayBeat >= off && localPlayBeat <= off + clip.lenBeats) {
      const px = this.beatToX(localPlayBeat, clip, w);
      ctx.fillStyle = '#64F2C9';
      ctx.fillRect(px, 0, 1.5, h);
    }

    this.drawExprLane(clip, localPlayBeat);
  }

  drawExprLane(clip, localPlayBeat) {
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
        ctx.fillStyle = '#3FE0B5';
        ctx.fillRect(x, h - barH - 2, 5, barH);
        ctx.fillStyle = '#64F2C9';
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
    if (localPlayBeat >= off && localPlayBeat <= off + clip.lenBeats) {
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

  bindEvents() {
    this.root.querySelector('[data-pr-clip]').addEventListener('change', (e) => {
      this.selectedClipUid = e.target.value;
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
    this.root.querySelector('[data-pr-add]').addEventListener('click', () => this.addQuickNote());
    this.root.querySelector('[data-pr-clear]').addEventListener('click', () => this.clearNotes());

    this.root.querySelectorAll('[data-pr-lane]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.laneMode = btn.dataset.prLane;
        this.root.querySelectorAll('[data-pr-lane]').forEach((b) => b.classList.toggle('active', b === btn));
        this.draw(this.lastBeat);
      });
    });

    // Piano roll pointer interaction (gutter audition, draw, move, resize)
    this.prCanvas.addEventListener('pointerdown', (e) => {
      const clip = this.getActiveClip();
      if (!clip) return;
      const { x, y } = this.getCanvasCoords(this.prCanvas, e);
      const pitch = this.yToPitch(y, this.prCanvas.height);

      if (x < GUTTER_W) {
        const i32 = this.hooks.getSabI32();
        this.auditionNote = pitch;
        if (i32) pushCommand8(i32, CMD_NOTE_ON, clip.instKind, pitch, floatToBits(0.85));
        return;
      }

      const beatRaw = this.xToBeat(x, clip, this.prCanvas.width);
      // Hit test existing notes
      for (let i = clip.notes.length - 1; i >= 0; i--) {
        const n = clip.notes[i];
        const nx = this.beatToX(n.startBeat, clip, this.prCanvas.width);
        const nw = Math.max(5, (n.durBeat / Math.max(1, clip.lenBeats)) * (this.prCanvas.width - GUTTER_W));
        const ny = this.pitchToY(n.pitch, this.prCanvas.height);
        const rowH = this.prCanvas.height / PITCH_COUNT;
        if (x >= nx && x <= nx + nw && y >= ny - 1 && y <= ny + rowH + 2) {
          this.dragState = {
            kind: x >= nx + nw - 6 ? 'resize' : 'move',
            note: n,
            origBeat: n.startBeat,
            origDur: n.durBeat,
            startBeat: beatRaw,
          };
          return;
        }
      }

      // Draw new note snapped to grid & scale lock
      const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];
      const snappedPitch = scaleSnapJs(pitch, sc.root, sc.id);
      const snappedBeat = Math.max(0, Math.floor(beatRaw / this.gridBeats) * this.gridBeats);
      const used = new Set(clip.notes.map((n) => n.idx));
      let slot = 0;
      while (used.has(slot) && slot < 128) slot++;
      if (slot < 128) {
        const nt = { idx: slot, pitch: snappedPitch, vel: 0.82, startBeat: snappedBeat, durBeat: Math.max(0.25, this.gridBeats) };
        clip.notes.push(nt);
        this.syncNote(clip, nt);
        this.refreshClipOptions();
        this.draw(this.lastBeat);
        if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Draw Note ${clip.name}`);
      }
    });

    this.prCanvas.addEventListener('pointermove', (e) => {
      if (!this.dragState) return;
      const clip = this.getActiveClip();
      if (!clip) return;
      const { x, y } = this.getCanvasCoords(this.prCanvas, e);
      const beat = this.xToBeat(x, clip, this.prCanvas.width);
      const delta = beat - this.dragState.startBeat;
      const n = this.dragState.note;
      if (this.dragState.kind === 'resize') {
        n.durBeat = Math.max(0.125, Math.round((this.dragState.origDur + delta) / this.gridBeats) * this.gridBeats);
      } else {
        const sc = SCALE_PRESETS[this.scaleIdx] || SCALE_PRESETS[0];
        n.startBeat = Math.max(0, Math.round((this.dragState.origBeat + delta) / this.gridBeats) * this.gridBeats);
        n.pitch = scaleSnapJs(this.yToPitch(y, this.prCanvas.height), sc.root, sc.id);
      }
      this.syncNote(clip, n);
      this.draw(this.lastBeat);
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
    });

    window.addEventListener('pointerup', () => {
      if (this.auditionNote >= 0) {
        const clip = this.getActiveClip();
        const i32 = this.hooks.getSabI32();
        if (i32 && clip) pushCommand8(i32, CMD_NOTE_OFF, clip.instKind, this.auditionNote);
        this.auditionNote = -1;
      }
      if (this.dragState) {
        const ds = this.dragState;
        this.dragState = null;
        if (this.hooks.onStateMutated) {
          this.hooks.onStateMutated(ds.kind === 'resize' ? 'Resize Note' : 'Move Note');
        }
      }
    });

    this.prCanvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const clip = this.getActiveClip();
      if (!clip) return;
      const { x, y } = this.getCanvasCoords(this.prCanvas, e);
      for (let i = clip.notes.length - 1; i >= 0; i--) {
        const n = clip.notes[i];
        const nx = this.beatToX(n.startBeat, clip, this.prCanvas.width);
        const nw = Math.max(5, (n.durBeat / Math.max(1, clip.lenBeats)) * (this.prCanvas.width - GUTTER_W));
        const ny = this.pitchToY(n.pitch, this.prCanvas.height);
        const rowH = this.prCanvas.height / PITCH_COUNT;
        if (x >= nx && x <= nx + nw && y >= ny - 1 && y <= ny + rowH + 2) {
          this.syncDeleteNote(clip, n.idx);
          clip.notes.splice(i, 1);
          this.refreshClipOptions();
          this.draw(this.lastBeat);
          if (this.hooks.onClipsChanged) this.hooks.onClipsChanged();
          if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Delete Note ${clip.name}`);
          break;
        }
      }
    });

    // Expression lane click/drag (velocity stems or CC/PB points)
    this.exprCanvas.addEventListener('pointerdown', (e) => {
      const clip = this.getActiveClip();
      if (!clip) return;
      const { x, y } = this.getCanvasCoords(this.exprCanvas, e);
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
          this.draw(this.lastBeat);
          if (this.hooks.onStateMutated) this.hooks.onStateMutated('Edit Velocity', `vel_${clip.uid}_${best.idx}`);
        }
      } else {
        const kind = this.laneMode === 'mod' ? 0 : 1;
        const val = kind === 0 ? norm : (norm * 24 - 12);
        const snappedBeat = Math.max(0, Math.round(beat / this.gridBeats) * this.gridBeats);
        const existing = clip.ccs.find((p) => p.kind === kind && Math.abs(p.beat - snappedBeat) < this.gridBeats * 0.6);
        if (existing) {
          existing.value = val;
          this.syncCc(clip, existing);
        } else {
          const used = new Set(clip.ccs.map((p) => p.idx));
          let slot = 0;
          while (used.has(slot) && slot < 64) slot++;
          if (slot < 64) {
            const pt = { idx: slot, kind, beat: snappedBeat, value: val };
            clip.ccs.push(pt);
            this.syncCc(clip, pt);
          }
        }
        this.draw(this.lastBeat);
        if (this.hooks.onStateMutated) {
          this.hooks.onStateMutated(kind === 0 ? 'Edit CC1 Mod' : 'Edit Pitch Bend', `cc_${clip.uid}_${kind}`);
        }
      }
    });
  }
}
