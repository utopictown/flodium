// Flodium Phase-3 Arrangement Timeline & Non-Destructive Audio/MIDI Clip Controller.
// Mirrors the 3 seeded MIDI clips (CH 01–03) and 2 seeded Audio clips (CH 04)
// and syncs all moves, resizes, splits (with equal-power crossfade), warp/pitch,
// fades, and uploaded WAV stems to the Blood WASM engine over the lock-free SAB ring.

import {
  pushCommand8,
  floatToBits,
  CMD_MIDI_CLIP_UPSERT,
  CMD_MIDI_CLIP_SPLIT,
  CMD_MIDI_NOTE_UPSERT,
  CMD_MIDI_CC_UPSERT,
  CMD_AUDIO_CLIP_UPSERT,
  CMD_AUDIO_CLIP_SPLIT,
  CMD_CLEAR_CLIPS,
  SRC_VA_SYNTH,
  SRC_FM_SYNTH,
  SRC_SAMPLER,
} from './shared_ring.js';

const MAX_MIDI_CLIPS = 32;
const MAX_AUDIO_CLIPS = 32;
const POOL_NAMES = ['Studio Drum Groove', 'Analog Bass Riff', 'Mint Pad Texture', 'Percussion Top Loop'];
const SNAP_BEATS = 0.25;

function snapBeat(b) {
  return Math.max(0, Math.round(b / SNAP_BEATS) * SNAP_BEATS);
}

function makeSeededClips() {
  const bassNotes = [38, 38, 41, 43, 45, 43, 41, 40].map((pitch, i) => ({
    idx: i, pitch, vel: 0.85, startBeat: i * 2.0, durBeat: 1.5,
  }));
  const fmNotes = [
    ...[62, 65, 69, 72].map((pitch, i) => ({ idx: i, pitch, vel: 0.65, startBeat: 0.0, durBeat: 7.5 })),
    ...[55, 58, 62, 65].map((pitch, i) => ({ idx: i + 4, pitch, vel: 0.65, startBeat: 8.0, durBeat: 7.5 })),
  ];
  const fmCcs = [
    { idx: 0, kind: 0, beat: 0.0, value: 0.25 },
    { idx: 1, kind: 0, beat: 8.0, value: 0.85 },
    { idx: 2, kind: 0, beat: 16.0, value: 0.25 },
  ];
  const melBeats = [0.0, 1.5, 2.5, 4.0, 5.5, 6.5];
  const melNotes = [74, 77, 81, 79, 76, 74].map((pitch, i) => ({
    idx: i, pitch, vel: 0.72, startBeat: melBeats[i], durBeat: 0.85,
  }));

  return [
    {
      uid: 'm0', engineId: 0, kind: 'midi', name: 'VA Bass · Dm',
      track: 0, instKind: SRC_VA_SYNTH, startBeat: 0, lenBeats: 16, offsetBeats: 0,
      notes: bassNotes, ccs: [],
    },
    {
      uid: 'm1', engineId: 1, kind: 'midi', name: 'FM Chords · Dm9',
      track: 1, instKind: SRC_FM_SYNTH, startBeat: 0, lenBeats: 16, offsetBeats: 0,
      notes: fmNotes, ccs: fmCcs,
    },
    {
      uid: 'm2', engineId: 2, kind: 'midi', name: 'Sampler · Motif',
      track: 2, instKind: SRC_SAMPLER, startBeat: 4, lenBeats: 8, offsetBeats: 0,
      notes: melNotes, ccs: [],
    },
    {
      uid: 'a0', engineId: 0, kind: 'audio', name: 'Drum Groove',
      track: 3, poolId: 0, startBeat: 0, lenBeats: 8, srcOffsetSec: 0,
      fadeInBeats: 0.25, fadeOutBeats: 0.25, fadeCurve: 1, gain: 0.85,
      warpEnabled: true, warpRatio: 1.0, pitchSemi: 0.0,
    },
    {
      uid: 'a1', engineId: 1, kind: 'audio', name: 'Mint Pad Stem',
      track: 3, poolId: 2, startBeat: 8, lenBeats: 8, srcOffsetSec: 0,
      fadeInBeats: 0.25, fadeOutBeats: 0.25, fadeCurve: 1, gain: 0.78,
      warpEnabled: true, warpRatio: 1.0, pitchSemi: 0.0,
    },
  ];
}

export class ArrangementController {
  constructor(canvas, inspectorEl, renderer, hooks) {
    this.canvas = canvas;
    this.inspectorEl = inspectorEl;
    this.renderer = renderer;
    this.hooks = hooks; // { getSabI32, getAudioCtx, getWorkletNode, getBpm, getPlayheadBeat, getPunchState, onSelectMidiClip, onClipsChanged }

    this.clips = makeSeededClips();
    this.selectedUid = 'm0';
    this.dragMode = null; // 'move' | 'resize' | null
    this.dragClip = null;
    this.dragStartBeat = 0;
    this.dragOrigStart = 0;
    this.dragOrigLen = 0;

    this.syncOverlay();
    this.renderInspector();
    this.bindInspectorEvents();
  }

  getSelectedClip() {
    return this.clips.find((c) => c.uid === this.selectedUid) || this.clips[0] || null;
  }

  getMidiClips() {
    return this.clips.filter((c) => c.kind === 'midi');
  }

  selectClip(uid) {
    const found = this.clips.find((c) => c.uid === uid);
    if (!found) return;
    this.selectedUid = found.uid;
    this.syncOverlay();
    this.renderInspector();
    if (found.kind === 'midi' && this.hooks.onSelectMidiClip) {
      this.hooks.onSelectMidiClip(found);
    }
  }

  syncOverlay() {
    this.renderer.setOverlayClips(this.clips, this.selectedUid, this.hooks.getPunchState());
  }

  packAudioUpsert(i32, clip) {
    const w1 = (clip.engineId & 0xFF)
      | ((clip.track & 0xFF) << 8)
      | ((clip.poolId & 0xFF) << 16)
      | ((clip.fadeCurve & 3) << 24)
      | ((clip.warpEnabled ? 1 : 0) << 26);
    const fi = Math.max(0, Math.min(65535, Math.round(clip.fadeInBeats * 1000)));
    const fo = Math.max(0, Math.min(65535, Math.round(clip.fadeOutBeats * 1000)));
    const gn = Math.max(0, Math.min(65535, Math.round(clip.gain * 1000)));
    const wr = Math.max(0, Math.min(65535, Math.round(clip.warpRatio * 1000)));
    pushCommand8(
      i32, CMD_AUDIO_CLIP_UPSERT, w1,
      floatToBits(clip.startBeat),
      floatToBits(clip.lenBeats),
      floatToBits(clip.srcOffsetSec),
      fi | (fo << 16),
      gn | (wr << 16),
      floatToBits(clip.pitchSemi),
    );
  }

  syncClipToWorklet(clip) {
    const i32 = this.hooks.getSabI32();
    if (!i32 || !clip) return;
    if (clip.kind === 'midi') {
      pushCommand8(
        i32, CMD_MIDI_CLIP_UPSERT, clip.engineId, clip.track, clip.instKind,
        floatToBits(clip.startBeat), floatToBits(clip.lenBeats),
      );
    } else {
      this.packAudioUpsert(i32, clip);
    }
  }

  syncClipFullToWorklet(clip) {
    const i32 = this.hooks.getSabI32();
    if (!i32 || !clip) return;
    if (clip.kind === 'midi') {
      pushCommand8(
        i32, CMD_MIDI_CLIP_UPSERT, clip.engineId, clip.track, clip.instKind,
        floatToBits(clip.startBeat), floatToBits(clip.lenBeats),
      );
      for (const n of clip.notes || []) {
        const packed = (clip.engineId & 0xFFFF) | (((n.idx || 0) & 0xFFFF) << 16);
        pushCommand8(
          i32, CMD_MIDI_NOTE_UPSERT, packed, n.pitch >>> 0,
          floatToBits(n.vel ?? 0.8), floatToBits(n.startBeat || 0), floatToBits(n.durBeat || 0.25),
        );
      }
      for (const pt of clip.ccs || []) {
        const packed = (clip.engineId & 0xFFFF) | (((pt.idx || 0) & 0xFFFF) << 16);
        pushCommand8(
          i32, CMD_MIDI_CC_UPSERT, packed, (pt.kind || 0) >>> 0,
          floatToBits(pt.beat || 0), floatToBits(pt.value || 0),
        );
      }
    } else {
      this.packAudioUpsert(i32, clip);
    }
  }

  syncAllToWorklet(clearFirst = false) {
    const i32 = this.hooks.getSabI32();
    if (!i32) return;
    if (clearFirst) pushCommand8(i32, CMD_CLEAR_CLIPS);
    for (const c of this.clips) {
      this.syncClipFullToWorklet(c);
    }
  }

  getState() {
    return {
      selectedUid: this.selectedUid,
      clips: this.clips.map((c) => c.kind === 'midi'
        ? { ...c, notes: (c.notes || []).map((n) => ({ ...n })), ccs: (c.ccs || []).map((p) => ({ ...p })) }
        : { ...c }),
    };
  }

  setState(st, syncWorklet = true) {
    if (!st || !Array.isArray(st.clips)) return;
    this.clips = st.clips.map((c) => c.kind === 'midi'
      ? { ...c, notes: (c.notes || []).map((n) => ({ ...n })), ccs: (c.ccs || []).map((p) => ({ ...p })) }
      : { ...c });
    this.selectedUid = st.selectedUid && this.clips.some((c) => c.uid === st.selectedUid)
      ? st.selectedUid
      : (this.clips[0]?.uid || null);
    this.syncOverlay();
    this.renderInspector();
    if (syncWorklet) this.syncAllToWorklet(true);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, this.getSelectedClip());
  }

  addOrUpdateAudioPoolClip(poolId, label) {
    const pid = Math.max(0, Math.min(3, poolId | 0));
    const existing = this.clips.find((c) => c.kind === 'audio' && c.poolId === pid);
    if (existing) {
      existing.name = label || existing.name;
      this.selectClip(existing.uid);
      this.syncClipToWorklet(existing);
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Import Audio ${existing.name}`);
      return existing;
    }
    const newId = this.allocateEngineId('audio');
    if (newId < 0) return null;
    const clip = {
      uid: `a${newId}`,
      engineId: newId,
      kind: 'audio',
      name: label || `Audio Pool ${pid + 1}`,
      track: 3,
      poolId: pid,
      startBeat: 0,
      lenBeats: 8,
      srcOffsetSec: 0,
      fadeInBeats: 0.25,
      fadeOutBeats: 0.25,
      fadeCurve: 1,
      gain: 0.85,
      warpEnabled: true,
      warpRatio: 1.0,
      pitchSemi: 0.0,
    };
    this.clips.push(clip);
    this.selectClip(clip.uid);
    this.syncClipToWorklet(clip);
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Import Audio ${clip.name}`);
    return clip;
  }

  allocateEngineId(kind) {
    const cap = kind === 'midi' ? MAX_MIDI_CLIPS : MAX_AUDIO_CLIPS;
    const used = new Set(this.clips.filter((c) => c.kind === kind).map((c) => c.engineId));
    for (let i = 0; i < cap; i++) {
      if (!used.has(i)) return i;
    }
    return -1;
  }

  splitSelectedClip(explicitBeat = null) {
    const clip = this.getSelectedClip();
    if (!clip) return null;
    const cEnd = clip.startBeat + clip.lenBeats;
    const midBeat = clip.startBeat + clip.lenBeats * 0.5;
    let splitBeat = explicitBeat !== null ? explicitBeat : this.hooks.getPlayheadBeat();
    if (!(splitBeat > clip.startBeat + 0.25 && splitBeat < cEnd - 0.25)) {
      splitBeat = snapBeat(midBeat);
    } else {
      splitBeat = snapBeat(splitBeat);
    }
    if (splitBeat <= clip.startBeat + 0.125 || splitBeat >= cEnd - 0.125) {
      return null;
    }

    const newId = this.allocateEngineId(clip.kind);
    if (newId < 0) return null;

    const i32 = this.hooks.getSabI32();
    if (clip.kind === 'midi') {
      const leftLen = splitBeat - clip.startBeat;
      const rightLen = cEnd - splitBeat;
      const rightClip = {
        uid: `m${newId}`,
        engineId: newId,
        kind: 'midi',
        name: `${clip.name.split(' [')[0]} [R${newId}]`,
        track: clip.track,
        instKind: clip.instKind,
        startBeat: splitBeat,
        lenBeats: rightLen,
        offsetBeats: (clip.offsetBeats || 0) + leftLen,
        notes: clip.notes.map((n) => ({ ...n })),
        ccs: clip.ccs.map((p) => ({ ...p })),
      };
      clip.lenBeats = leftLen;
      this.clips.push(rightClip);
      if (i32) pushCommand8(i32, CMD_MIDI_CLIP_SPLIT, clip.engineId, floatToBits(splitBeat));
      this.selectedUid = rightClip.uid;
      this.syncOverlay();
      this.renderInspector();
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, rightClip);
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Split ${rightClip.name}`);
      return rightClip;
    }

    // Audio clip non-destructive split with equal-power crossfade overlap
    const maxXf = Math.min(splitBeat - clip.startBeat, cEnd - splitBeat) * 1.5;
    const xf = Math.min(0.25, maxXf);
    const half = xf * 0.5;
    const leftEnd = Math.min(cEnd, splitBeat + half);
    const rightStart = Math.max(clip.startBeat, splitBeat - half);
    const secPerBeat = 60.0 / Math.max(20, this.hooks.getBpm());
    const rate = clip.warpEnabled ? clip.warpRatio : 1.0;
    const newOff = clip.srcOffsetSec + (rightStart - clip.startBeat) * secPerBeat * rate;

    const rightAudio = {
      ...clip,
      uid: `a${newId}`,
      engineId: newId,
      name: `${clip.name.split(' [')[0]} [R${newId}]`,
      startBeat: rightStart,
      lenBeats: cEnd - rightStart,
      srcOffsetSec: Math.max(0, newOff),
      fadeInBeats: xf,
      fadeCurve: 1,
    };
    clip.lenBeats = leftEnd - clip.startBeat;
    clip.fadeOutBeats = xf;
    clip.fadeCurve = 1;
    this.clips.push(rightAudio);
    if (i32) pushCommand8(i32, CMD_AUDIO_CLIP_SPLIT, clip.engineId, floatToBits(splitBeat), floatToBits(xf));
    this.selectedUid = rightAudio.uid;
    this.syncOverlay();
    this.renderInspector();
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, rightAudio);
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Split ${rightAudio.name}`);
    return rightAudio;
  }

  hitTest(sx, sy) {
    for (let i = this.clips.length - 1; i >= 0; i--) {
      const c = this.clips[i];
      const r = this.renderer.getClipScreenRect(c);
      if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) {
        return { clip: c, mode: sx >= r.x + r.w - 8 ? 'resize' : 'move' };
      }
    }
    return null;
  }

  handlePointerDown(e) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const hit = this.hitTest(sx, sy);
    if (!hit) return false;
    this.selectClip(hit.clip.uid);
    this.dragClip = hit.clip;
    this.dragMode = hit.mode;
    this.dragStartBeat = this.renderer.screenToWorld(sx, sy).beat;
    this.dragOrigStart = hit.clip.startBeat;
    this.dragOrigLen = hit.clip.lenBeats;
    return true;
  }

  handlePointerMove(e) {
    if (!this.dragClip) return false;
    const rect = this.canvas.getBoundingClientRect();
    const curBeat = this.renderer.screenToWorld(e.clientX - rect.left, e.clientY - rect.top).beat;
    const delta = curBeat - this.dragStartBeat;
    if (this.dragMode === 'move') {
      this.dragClip.startBeat = snapBeat(this.dragOrigStart + delta);
    } else if (this.dragMode === 'resize') {
      this.dragClip.lenBeats = Math.max(0.5, snapBeat(this.dragOrigLen + delta));
    }
    this.syncOverlay();
    this.syncClipToWorklet(this.dragClip);
    this.renderInspector();
    return true;
  }

  handlePointerUp() {
    if (!this.dragClip) return false;
    const c = this.dragClip;
    const mode = this.dragMode;
    const changed = c.startBeat !== this.dragOrigStart || c.lenBeats !== this.dragOrigLen;
    this.dragClip = null;
    this.dragMode = null;
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, c);
    if (changed && this.hooks.onStateMutated) {
      this.hooks.onStateMutated(`${mode === 'resize' ? 'Resize' : 'Move'} ${c.name}`);
    }
    return true;
  }

  async handleLoadWav(file) {
    const clip = this.getSelectedClip();
    const audioCtx = this.hooks.getAudioCtx();
    const node = this.hooks.getWorkletNode();
    if (!file || !clip || clip.kind !== 'audio' || !audioCtx || !node) return;
    const buf = await file.arrayBuffer();
    const decoded = await audioCtx.decodeAudioData(buf);
    const l = decoded.getChannelData(0);
    const r = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : l;
    const len = Math.min(48000, l.length);
    const lCopy = new Float32Array(l.subarray(0, len));
    const rCopy = new Float32Array(r.subarray(0, len));
    node.port.postMessage({ type: 'load_audio_pool', poolId: clip.poolId, left: lCopy, right: rCopy }, [lCopy.buffer, rCopy.buffer]);
  }

  renderInspector() {
    const el = this.inspectorEl;
    if (!el) return;
    const c = this.getSelectedClip();
    if (!c) {
      el.innerHTML = '<span class="insp-tag">No clip selected</span>';
      return;
    }
    const base = `<span class="insp-tag">${c.kind === 'midi' ? 'MIDI' : 'AUDIO'}</span>
      <strong class="insp-name">${c.name}</strong>
      <span class="insp-pos">${c.startBeat.toFixed(2)}–${(c.startBeat + c.lenBeats).toFixed(2)} B</span>`;

    if (c.kind === 'midi') {
      el.innerHTML = `${base}
        <span class="insp-meta">${c.notes.length} notes · CH ${String(c.track + 1).padStart(2, '0')} · Drag clip to move, right edge to resize, Shift+S to split</span>`;
      return;
    }

    const poolOpts = POOL_NAMES.map((n, i) => `<option value="${i}" ${c.poolId === i ? 'selected' : ''}>${n}</option>`).join('');
    el.innerHTML = `${base}
      <select data-insp-pool title="Audio stem pool">${poolOpts}</select>
      <button class="toggle ${c.warpEnabled ? 'active' : ''}" data-insp-warp>Warp</button>
      <label class="insp-lbl">Spd <input type="range" min="50" max="200" step="5" value="${Math.round(c.warpRatio * 100)}" data-insp-ratio /> <span>${c.warpRatio.toFixed(2)}x</span></label>
      <label class="insp-lbl">Pitch <input type="range" min="-12" max="12" step="1" value="${Math.round(c.pitchSemi)}" data-insp-pitch /> <span>${c.pitchSemi >= 0 ? '+' : ''}${Math.round(c.pitchSemi)}st</span></label>
      <label class="insp-lbl">Fade <input type="range" min="0" max="100" step="5" value="${Math.round(c.fadeInBeats * 100)}" data-insp-fade /> <span>${c.fadeInBeats.toFixed(2)}b</span></label>
      <label class="file-btn">Load Audio WAV<input type="file" accept="audio/*" data-insp-wav hidden /></label>`;
  }

  bindInspectorEvents() {
    if (!this.inspectorEl) return;
    this.inspectorEl.addEventListener('click', (e) => {
      const c = this.getSelectedClip();
      if (!c || c.kind !== 'audio') return;
      if (e.target.matches('[data-insp-warp]')) {
        c.warpEnabled = !c.warpEnabled;
        this.syncOverlay();
        this.syncClipToWorklet(c);
        this.renderInspector();
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Warp ${c.name}`);
      }
    });
    this.inspectorEl.addEventListener('input', (e) => {
      const c = this.getSelectedClip();
      if (!c || c.kind !== 'audio') return;
      if (e.target.matches('[data-insp-ratio]')) {
        c.warpRatio = Number(e.target.value) / 100.0;
        this.syncClipToWorklet(c);
        this.renderInspector();
        if (this.hooks.onStateMutated) this.hooks.onStateMutated('Warp Ratio', `warp_${c.uid}`);
      } else if (e.target.matches('[data-insp-pitch]')) {
        c.pitchSemi = Number(e.target.value);
        this.syncClipToWorklet(c);
        this.renderInspector();
        if (this.hooks.onStateMutated) this.hooks.onStateMutated('Clip Pitch', `pitch_${c.uid}`);
      } else if (e.target.matches('[data-insp-fade]')) {
        const fv = Number(e.target.value) / 100.0;
        c.fadeInBeats = fv;
        c.fadeOutBeats = fv;
        this.syncOverlay();
        this.syncClipToWorklet(c);
        this.renderInspector();
        if (this.hooks.onStateMutated) this.hooks.onStateMutated('Clip Fade', `fade_${c.uid}`);
      }
    });
    this.inspectorEl.addEventListener('change', (e) => {
      const c = this.getSelectedClip();
      if (!c || c.kind !== 'audio') return;
      if (e.target.matches('[data-insp-pool]')) {
        c.poolId = Number(e.target.value);
        c.name = POOL_NAMES[c.poolId] || c.name;
        this.syncClipToWorklet(c);
        this.renderInspector();
        if (this.hooks.onStateMutated) this.hooks.onStateMutated('Audio Pool');
      } else if (e.target.matches('[data-insp-wav]')) {
        const file = e.target.files && e.target.files[0];
        if (file) this.handleLoadWav(file);
        e.target.value = '';
      }
    });
  }
}
