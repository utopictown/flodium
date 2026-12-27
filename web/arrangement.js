// Flodium Ableton-Style Arrangement Timeline & Non-Destructive Audio/MIDI Clip Controller.
// Supports:
//   - Multi-select clips (Shift+Click) across MIDI and Audio tracks
//   - Double-click empty lane (or + Clip) to create new clips matching track type
//   - Drag-move horizontally (0.25-beat snap) & vertically across compatible tracks only
//   - Left-edge trim (updating offsetBeats/srcOffsetSec) & right-edge resize (min 0.5 beats)
//   - Split (Shift+S / Ctrl+E), Duplicate (Ctrl+D), Merge/Consolidate (Ctrl+J),
//     Cut/Copy/Paste (Ctrl+X/C/V), Mute (0), Delete (Delete/Backspace)
//   - Syncs offsetBeats, muted, warp/pitch, fades, and uploaded WAV stems to Blood WASM over SAB.

import {
  pushCommand8,
  floatToBits,
  CMD_MIDI_CLIP_UPSERT,
  CMD_MIDI_CLIP_SET_META,
  CMD_MIDI_CLIP_DELETE,
  CMD_MIDI_CLIP_SPLIT,
  CMD_MIDI_NOTE_UPSERT,
  CMD_MIDI_CC_UPSERT,
  CMD_AUDIO_CLIP_UPSERT,
  CMD_AUDIO_CLIP_DELETE,
  CMD_AUDIO_CLIP_SPLIT,
  CMD_CLEAR_CLIPS,
  SRC_VA_SYNTH,
  SRC_FM_SYNTH,
  SRC_SAMPLER,
} from './shared_ring.js';

const MAX_MIDI_CLIPS = 32;
const MAX_AUDIO_CLIPS = 32;
const POOL_NAMES = [
  'Studio Drum Groove',
  'Analog Bass Riff',
  'Mint Pad Texture',
  'Percussion Top Loop',
  'User / Merged 1',
  'User / Merged 2',
  'User / Merged 3',
  'User / Merged 4',
];
const SNAP_BEATS = 0.25;

function snapBeat(b) {
  return Math.max(0, Math.round(b / SNAP_BEATS) * SNAP_BEATS);
}

function cloneClip(c) {
  if (c.kind === 'midi') {
    return {
      ...c,
      notes: (c.notes || []).map((n) => ({ ...n })),
      ccs: (c.ccs || []).map((p) => ({ ...p })),
    };
  }
  return { ...c };
}

export function makeDemoClips() {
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
      track: 0, instKind: SRC_VA_SYNTH, startBeat: 0, lenBeats: 16, offsetBeats: 0, muted: false,
      notes: bassNotes, ccs: [],
    },
    {
      uid: 'm1', engineId: 1, kind: 'midi', name: 'FM Chords · Dm9',
      track: 1, instKind: SRC_FM_SYNTH, startBeat: 0, lenBeats: 16, offsetBeats: 0, muted: false,
      notes: fmNotes, ccs: fmCcs,
    },
    {
      uid: 'm2', engineId: 2, kind: 'midi', name: 'Sampler · Motif',
      track: 2, instKind: SRC_SAMPLER, startBeat: 4, lenBeats: 8, offsetBeats: 0, muted: false,
      notes: melNotes, ccs: [],
    },
    {
      uid: 'a0', engineId: 0, kind: 'audio', name: 'Drum Groove',
      track: 3, poolId: 0, startBeat: 0, lenBeats: 8, srcOffsetSec: 0, muted: false,
      fadeInBeats: 0.25, fadeOutBeats: 0.25, fadeCurve: 1, gain: 0.85,
      warpEnabled: true, warpRatio: 1.0, pitchSemi: 0.0,
    },
    {
      uid: 'a1', engineId: 1, kind: 'audio', name: 'Mint Pad Stem',
      track: 3, poolId: 2, startBeat: 8, lenBeats: 8, srcOffsetSec: 0, muted: false,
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
    this.hooks = hooks;

    this.clips = [];
    this.selectedUid = null;
    this.selectedUids = new Set();
    this.clipboard = [];
    this.dragMode = null; // 'move' | 'resize' | 'trim_left' | null
    this.dragClip = null;
    this.dragStartBeat = 0;
    this.dragOrigStart = 0;
    this.dragOrigLen = 0;
    this.dragOrigTrack = 0;
    this.dragOrigOffset = 0;
    this.dragOrigSrcOff = 0;
    this.uidCounter = 100;

    this.syncOverlay();
    this.renderInspector();
    this.bindInspectorEvents();
  }

  getSelectedClip() {
    return this.clips.find((c) => c.uid === this.selectedUid) || this.clips[0] || null;
  }

  getSelectedClips() {
    return this.clips.filter((c) => this.selectedUids.has(c.uid));
  }

  getMidiClips() {
    return this.clips.filter((c) => c.kind === 'midi');
  }

  selectClip(uid, additive = false) {
    const found = this.clips.find((c) => c.uid === uid);
    if (!found) return;
    if (additive) {
      if (this.selectedUids.has(uid) && this.selectedUids.size > 1) {
        this.selectedUids.delete(uid);
        if (this.selectedUid === uid) {
          this.selectedUid = this.selectedUids.values().next().value || null;
        }
      } else {
        this.selectedUids.add(uid);
        this.selectedUid = uid;
      }
    } else {
      this.selectedUids = new Set([found.uid]);
      this.selectedUid = found.uid;
    }
    this.syncOverlay();
    this.renderInspector();
    if (found.kind === 'midi' && this.hooks.onSelectMidiClip) {
      this.hooks.onSelectMidiClip(found);
    }
    if (this.hooks.onSelectTrack) {
      this.hooks.onSelectTrack(found.track, false);
    }
  }

  syncOverlay() {
    this.renderer.setOverlayClips(this.clips, this.selectedUids, this.hooks.getPunchState());
  }

  packAudioUpsert(i32, clip) {
    const w1 = (clip.engineId & 0xFF)
      | ((clip.track & 0xFF) << 8)
      | ((clip.poolId & 0xFF) << 16)
      | ((clip.fadeCurve & 3) << 24)
      | ((clip.warpEnabled ? 1 : 0) << 26)
      | ((clip.muted ? 1 : 0) << 27);
    const fi = Math.max(0, Math.min(65535, Math.round((clip.fadeInBeats || 0) * 1000)));
    const fo = Math.max(0, Math.min(65535, Math.round((clip.fadeOutBeats || 0) * 1000)));
    const gn = Math.max(0, Math.min(65535, Math.round((clip.gain ?? 0.85) * 1000)));
    const wr = Math.max(0, Math.min(65535, Math.round((clip.warpRatio ?? 1.0) * 1000)));
    pushCommand8(
      i32, CMD_AUDIO_CLIP_UPSERT, w1,
      floatToBits(clip.startBeat || 0),
      floatToBits(clip.lenBeats || 0.5),
      floatToBits(clip.srcOffsetSec || 0),
      fi | (fo << 16),
      gn | (wr << 16),
      floatToBits(clip.pitchSemi || 0),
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
      pushCommand8(
        i32, CMD_MIDI_CLIP_SET_META, clip.engineId,
        floatToBits(clip.offsetBeats || 0), clip.muted ? 1 : 0,
      );
    } else {
      this.packAudioUpsert(i32, clip);
    }
  }

  syncDeleteClip(clip) {
    const i32 = this.hooks.getSabI32();
    if (!i32 || !clip) return;
    if (clip.kind === 'midi') {
      pushCommand8(i32, CMD_MIDI_CLIP_DELETE, clip.engineId);
    } else {
      pushCommand8(i32, CMD_AUDIO_CLIP_DELETE, clip.engineId);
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
      pushCommand8(
        i32, CMD_MIDI_CLIP_SET_META, clip.engineId,
        floatToBits(clip.offsetBeats || 0), clip.muted ? 1 : 0,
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
      clips: this.clips.map(cloneClip),
    };
  }

  setState(st, syncWorklet = true) {
    if (!st || !Array.isArray(st.clips)) return;
    this.clips = st.clips.map(cloneClip);
    this.selectedUid = st.selectedUid && this.clips.some((c) => c.uid === st.selectedUid)
      ? st.selectedUid
      : (this.clips[0]?.uid || null);
    this.selectedUids = this.selectedUid ? new Set([this.selectedUid]) : new Set();
    this.syncOverlay();
    this.renderInspector();
    if (syncWorklet) this.syncAllToWorklet(true);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, this.getSelectedClip());
  }

  allocateEngineId(kind) {
    const cap = kind === 'midi' ? MAX_MIDI_CLIPS : MAX_AUDIO_CLIPS;
    const used = new Set(this.clips.filter((c) => c.kind === kind).map((c) => c.engineId));
    for (let i = 0; i < cap; i++) {
      if (!used.has(i)) return i;
    }
    return -1;
  }

  allocateUid(prefix) {
    let uid;
    do {
      uid = `${prefix}${this.uidCounter++}`;
    } while (this.clips.some((c) => c.uid === uid));
    return uid;
  }

  updateTrackInstrumentKind(trackIdx, instKind) {
    let changed = false;
    for (const c of this.clips) {
      if (c.kind === 'midi' && c.track === trackIdx && c.instKind !== instKind) {
        c.instKind = instKind;
        this.syncClipToWorklet(c);
        changed = true;
      }
    }
    if (changed) this.renderInspector();
  }

  removeClipsOnTrack(trackIdx) {
    const kept = [];
    for (const c of this.clips) {
      if (c.track === trackIdx) this.syncDeleteClip(c);
      else kept.push(c);
    }
    this.clips = kept;
    if (!this.clips.some((c) => c.uid === this.selectedUid)) {
      this.selectedUid = this.clips[0]?.uid || null;
      this.selectedUids = this.selectedUid ? new Set([this.selectedUid]) : new Set();
    }
    this.syncOverlay();
    this.renderInspector();
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, this.getSelectedClip());
  }

  createClipOnTrack(trackIdx, startBeat = null, lenBeats = 4.0) {
    const track = this.hooks.getTrackInfo ? this.hooks.getTrackInfo(trackIdx) : null;
    if (!track) return null;
    const kind = track.type === 'audio' ? 'audio' : 'midi';
    const engineId = this.allocateEngineId(kind);
    if (engineId < 0) {
      if (this.hooks.onStatus) this.hooks.onStatus(`Clip limit reached (${kind === 'midi' ? MAX_MIDI_CLIPS : MAX_AUDIO_CLIPS})`);
      return null;
    }
    const existingEnd = this.clips
      .filter((c) => c.track === trackIdx)
      .reduce((acc, c) => Math.max(acc, c.startBeat + c.lenBeats), 0);
    const sb = snapBeat(startBeat !== null ? startBeat : (existingEnd < 16 ? existingEnd : 0));

    let clip;
    if (kind === 'midi') {
      const inst = track.sourceKind >= 1 && track.sourceKind <= 3 ? track.sourceKind : SRC_VA_SYNTH;
      clip = {
        uid: this.allocateUid('m'),
        engineId,
        kind: 'midi',
        name: `${track.name} Clip`,
        track: trackIdx,
        instKind: inst,
        startBeat: sb,
        lenBeats: Math.max(0.5, lenBeats),
        offsetBeats: 0,
        muted: false,
        notes: [
          { idx: 0, pitch: 60, vel: 0.82, startBeat: 0, durBeat: 0.5 },
          { idx: 1, pitch: 64, vel: 0.78, startBeat: 1, durBeat: 0.5 },
        ],
        ccs: [],
      };
    } else {
      clip = {
        uid: this.allocateUid('a'),
        engineId,
        kind: 'audio',
        name: `${track.name} Clip`,
        track: trackIdx,
        poolId: 0,
        startBeat: sb,
        lenBeats: Math.max(0.5, lenBeats),
        srcOffsetSec: 0,
        muted: false,
        fadeInBeats: 0.1,
        fadeOutBeats: 0.1,
        fadeCurve: 1,
        gain: 0.85,
        warpEnabled: true,
        warpRatio: 1.0,
        pitchSemi: 0.0,
      };
    }
    this.clips.push(clip);
    this.syncClipFullToWorklet(clip);
    this.selectClip(clip.uid);
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, clip);
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`New ${clip.name}`);
    return clip;
  }

  addOrUpdateAudioPoolClip(poolId, label) {
    const pid = Math.max(0, Math.min(7, poolId | 0));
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
    let destTrack = 0;
    if (this.hooks.getTrackInfo) {
      const selIdx = this.hooks.getSelectedTrack ? this.hooks.getSelectedTrack() : 0;
      const selInfo = this.hooks.getTrackInfo(selIdx);
      if (selInfo && selInfo.type === 'audio') {
        destTrack = selIdx;
      } else {
        for (let i = 0; i < 16; i++) {
          const ti = this.hooks.getTrackInfo(i);
          if (ti && ti.type === 'audio') { destTrack = i; break; }
        }
      }
    }
    const clip = {
      uid: this.allocateUid('a'),
      engineId: newId,
      kind: 'audio',
      name: label || `Audio Pool ${pid + 1}`,
      track: destTrack,
      poolId: pid,
      startBeat: 0,
      lenBeats: 8,
      srcOffsetSec: 0,
      muted: false,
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
      if (this.hooks.onStatus) this.hooks.onStatus('Clip too short to split');
      return null;
    }

    const newId = this.allocateEngineId(clip.kind);
    if (newId < 0) {
      if (this.hooks.onStatus) this.hooks.onStatus('Clip limit reached');
      return null;
    }

    const i32 = this.hooks.getSabI32();
    if (clip.kind === 'midi') {
      const leftLen = splitBeat - clip.startBeat;
      const rightLen = cEnd - splitBeat;
      const rightClip = {
        uid: this.allocateUid('m'),
        engineId: newId,
        kind: 'midi',
        name: `${clip.name.split(' [')[0]} [R${newId}]`,
        track: clip.track,
        instKind: clip.instKind,
        startBeat: splitBeat,
        lenBeats: rightLen,
        offsetBeats: (clip.offsetBeats || 0) + leftLen,
        muted: !!clip.muted,
        notes: clip.notes.map((n) => ({ ...n })),
        ccs: clip.ccs.map((p) => ({ ...p })),
      };
      clip.lenBeats = leftLen;
      this.clips.push(rightClip);
      if (i32) {
        pushCommand8(i32, CMD_MIDI_CLIP_SPLIT, clip.engineId, floatToBits(splitBeat));
        this.syncClipFullToWorklet(clip);
        this.syncClipFullToWorklet(rightClip);
      }
      this.selectedUid = rightClip.uid;
      this.selectedUids = new Set([rightClip.uid]);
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
      uid: this.allocateUid('a'),
      engineId: newId,
      name: `${clip.name.split(' [')[0]} [R${newId}]`,
      startBeat: rightStart,
      lenBeats: cEnd - rightStart,
      srcOffsetSec: Math.max(0, newOff),
      fadeInBeats: xf,
      fadeCurve: 1,
      muted: !!clip.muted,
    };
    clip.lenBeats = leftEnd - clip.startBeat;
    clip.fadeOutBeats = xf;
    clip.fadeCurve = 1;
    this.clips.push(rightAudio);
    if (i32) {
      pushCommand8(i32, CMD_AUDIO_CLIP_SPLIT, clip.engineId, floatToBits(splitBeat), floatToBits(xf));
      this.syncClipToWorklet(clip);
      this.syncClipToWorklet(rightAudio);
    }
    this.selectedUid = rightAudio.uid;
    this.selectedUids = new Set([rightAudio.uid]);
    this.syncOverlay();
    this.renderInspector();
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, rightAudio);
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Split ${rightAudio.name}`);
    return rightAudio;
  }

  duplicateSelectedClips() {
    const sel = this.getSelectedClips();
    if (sel.length === 0) return [];
    const minStart = Math.min(...sel.map((c) => c.startBeat));
    const maxEnd = Math.max(...sel.map((c) => c.startBeat + c.lenBeats));
    const shift = Math.max(SNAP_BEATS, maxEnd - minStart);
    const created = [];
    for (const orig of sel) {
      const engineId = this.allocateEngineId(orig.kind);
      if (engineId < 0) break;
      const copy = cloneClip(orig);
      copy.uid = this.allocateUid(orig.kind === 'midi' ? 'm' : 'a');
      copy.engineId = engineId;
      copy.name = `${orig.name.split(' [')[0]} [D${engineId}]`;
      copy.startBeat = snapBeat(orig.startBeat + shift);
      this.clips.push(copy);
      this.syncClipFullToWorklet(copy);
      created.push(copy);
    }
    if (created.length > 0) {
      this.selectedUids = new Set(created.map((c) => c.uid));
      this.selectedUid = created[0].uid;
      this.syncOverlay();
      this.renderInspector();
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, created[0]);
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Duplicate ${created.length} clip${created.length > 1 ? 's' : ''}`);
    }
    return created;
  }

  cutSelectedClips() {
    const sel = this.getSelectedClips();
    if (sel.length === 0) return 0;
    this.clipboard = sel.map(cloneClip);
    this.deleteSelectedClips(false);
    if (this.hooks.onStatus) this.hooks.onStatus(`Cut ${this.clipboard.length} clip(s)`);
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Cut ${this.clipboard.length} clip(s)`);
    return this.clipboard.length;
  }

  copySelectedClips() {
    const sel = this.getSelectedClips();
    if (sel.length === 0) return 0;
    this.clipboard = sel.map(cloneClip);
    if (this.hooks.onStatus) this.hooks.onStatus(`Copied ${this.clipboard.length} clip(s)`);
    return this.clipboard.length;
  }

  pasteClips(targetBeat = null, targetTrack = null) {
    if (!this.clipboard || this.clipboard.length === 0) return [];
    const baseBeat = Math.min(...this.clipboard.map((c) => c.startBeat));
    const pasteAt = snapBeat(targetBeat !== null ? targetBeat : this.hooks.getPlayheadBeat());
    const selTrack = targetTrack !== null ? targetTrack : (this.hooks.getSelectedTrack ? this.hooks.getSelectedTrack() : null);
    const created = [];
    for (const orig of this.clipboard) {
      const engineId = this.allocateEngineId(orig.kind);
      if (engineId < 0) break;
      const copy = cloneClip(orig);
      copy.uid = this.allocateUid(orig.kind === 'midi' ? 'm' : 'a');
      copy.engineId = engineId;
      copy.startBeat = snapBeat(pasteAt + (orig.startBeat - baseBeat));
      if (selTrack !== null && this.hooks.getTrackInfo) {
        const ti = this.hooks.getTrackInfo(selTrack);
        if (ti && ((ti.type === 'midi' && copy.kind === 'midi') || (ti.type === 'audio' && copy.kind === 'audio'))) {
          copy.track = selTrack;
          if (copy.kind === 'midi' && ti.sourceKind >= 1 && ti.sourceKind <= 3) {
            copy.instKind = ti.sourceKind;
          }
        }
      }
      copy.name = `${orig.name.split(' [')[0]} [P${engineId}]`;
      this.clips.push(copy);
      this.syncClipFullToWorklet(copy);
      created.push(copy);
    }
    if (created.length > 0) {
      this.selectedUids = new Set(created.map((c) => c.uid));
      this.selectedUid = created[0].uid;
      this.syncOverlay();
      this.renderInspector();
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, created[0]);
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Paste ${created.length} clip(s)`);
    }
    return created;
  }

  toggleMuteSelectedClips() {
    const sel = this.getSelectedClips();
    if (sel.length === 0) return;
    const nextMute = !sel[0].muted;
    for (const c of sel) {
      c.muted = nextMute;
      this.syncClipToWorklet(c);
    }
    this.syncOverlay();
    this.renderInspector();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(nextMute ? `Mute ${sel[0].name}` : `Unmute ${sel[0].name}`);
  }

  deleteSelectedClips(commit = true) {
    const sel = this.getSelectedClips();
    if (sel.length === 0) return 0;
    const remSet = new Set(sel.map((c) => c.uid));
    for (const c of sel) this.syncDeleteClip(c);
    this.clips = this.clips.filter((c) => !remSet.has(c.uid));
    this.selectedUid = this.clips[0]?.uid || null;
    this.selectedUids = this.selectedUid ? new Set([this.selectedUid]) : new Set();
    this.syncOverlay();
    this.renderInspector();
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, this.getSelectedClip());
    if (commit && this.hooks.onStateMutated) this.hooks.onStateMutated(`Delete ${sel.length} clip(s)`);
    return sel.length;
  }

  async mergeSelectedClips() {
    let targets = this.getSelectedClips();
    if (targets.length === 0) return null;
    const primary = this.getSelectedClip();
    const track = primary.track;
    const kind = primary.kind;
    targets = targets.filter((c) => c.track === track && c.kind === kind);

    // If only 1 clip is selected, auto-pair with the next clip on the same track (user-friendly!)
    if (targets.length === 1) {
      const sameTrack = this.clips
        .filter((c) => c.track === track && c.kind === kind && c.uid !== primary.uid)
        .sort((a, b) => Math.abs(a.startBeat - primary.startBeat) - Math.abs(b.startBeat - primary.startBeat));
      if (sameTrack.length > 0) targets.push(sameTrack[0]);
    }
    if (targets.length < 2) {
      if (this.hooks.onStatus) this.hooks.onStatus('Select 2+ clips on the same track to merge');
      return null;
    }

    targets.sort((a, b) => a.startBeat - b.startBeat);
    const minStart = targets[0].startBeat;
    const maxEnd = Math.max(...targets.map((c) => c.startBeat + c.lenBeats));
    const totalLen = Math.max(0.5, maxEnd - minStart);

    if (kind === 'midi') {
      const notes = [];
      const ccs = [];
      let nSlot = 0;
      let cSlot = 0;
      for (const c of targets) {
        if (c.muted) continue;
        const off = c.offsetBeats || 0;
        const cEnd = c.startBeat + c.lenBeats;
        for (const n of c.notes || []) {
          const absOn = c.startBeat + (n.startBeat - off);
          if (absOn < c.startBeat - 1e-5 || absOn >= cEnd - 1e-5) continue;
          const absEnd = Math.min(cEnd, absOn + Math.max(0.03125, n.durBeat));
          if (nSlot < 128) {
            notes.push({
              idx: nSlot++,
              pitch: n.pitch,
              vel: n.vel,
              startBeat: Math.max(0, absOn - minStart),
              durBeat: Math.max(0.0625, absEnd - absOn),
            });
          }
        }
        for (const p of c.ccs || []) {
          const absB = c.startBeat + (p.beat - off);
          if (absB < c.startBeat - 1e-5 || absB > cEnd + 1e-5) continue;
          if (cSlot < 64) {
            ccs.push({
              idx: cSlot++,
              kind: p.kind,
              beat: Math.max(0, absB - minStart),
              value: p.value,
            });
          }
        }
      }
      const keep = targets[0];
      for (let i = 1; i < targets.length; i++) {
        this.syncDeleteClip(targets[i]);
      }
      const rmSet = new Set(targets.slice(1).map((c) => c.uid));
      this.clips = this.clips.filter((c) => !rmSet.has(c.uid));
      keep.name = `${keep.name.split(' [')[0]} [Merged]`;
      keep.startBeat = minStart;
      keep.lenBeats = totalLen;
      keep.offsetBeats = 0;
      keep.muted = false;
      keep.notes = notes;
      keep.ccs = ccs;
      this.selectedUid = keep.uid;
      this.selectedUids = new Set([keep.uid]);
      this.syncAllToWorklet(true);
      this.syncOverlay();
      this.renderInspector();
      if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, keep);
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Merge ${targets.length} MIDI clips`);
      if (this.hooks.onStatus) this.hooks.onStatus(`Merged ${targets.length} MIDI clips (${notes.length} notes)`);
      return keep;
    }

    // Audio clip consolidation: bake heterogeneous clips into a free pool slot (4..7)
    const samePool = targets.every((c) => c.poolId === targets[0].poolId && c.warpEnabled === targets[0].warpEnabled && c.warpRatio === targets[0].warpRatio && c.pitchSemi === targets[0].pitchSemi);
    const keep = targets[0];
    let mergedPoolId = keep.poolId;
    let mergedSrcOff = keep.srcOffsetSec;
    let mergedWarp = keep.warpEnabled;
    let mergedRatio = keep.warpRatio;
    let mergedPitch = keep.pitchSemi;

    if (!samePool && this.hooks.onConsolidateAudio) {
      const baked = await this.hooks.onConsolidateAudio(targets);
      if (!baked) {
        if (this.hooks.onStatus) this.hooks.onStatus('Audio merge unavailable');
        return null;
      }
      mergedPoolId = baked.poolId;
      mergedSrcOff = 0;
      mergedWarp = false;
      mergedRatio = 1.0;
      mergedPitch = 0.0;
    }

    for (let i = 1; i < targets.length; i++) this.syncDeleteClip(targets[i]);
    const rmSet = new Set(targets.slice(1).map((c) => c.uid));
    this.clips = this.clips.filter((c) => !rmSet.has(c.uid));
    keep.name = `${keep.name.split(' [')[0]} [Merged]`;
    keep.poolId = mergedPoolId;
    keep.startBeat = minStart;
    keep.lenBeats = totalLen;
    keep.srcOffsetSec = mergedSrcOff;
    keep.warpEnabled = mergedWarp;
    keep.warpRatio = mergedRatio;
    keep.pitchSemi = mergedPitch;
    keep.fadeInBeats = 0.05;
    keep.fadeOutBeats = 0.05;
    keep.muted = false;
    this.selectedUid = keep.uid;
    this.selectedUids = new Set([keep.uid]);
    this.syncAllToWorklet(true);
    this.syncOverlay();
    this.renderInspector();
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, keep);
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Merge ${targets.length} Audio clips`);
    if (this.hooks.onStatus) this.hooks.onStatus(`Merged ${targets.length} Audio clips → Pool ${mergedPoolId + 1}`);
    return keep;
  }

  hitTest(sx, sy) {
    for (let i = this.clips.length - 1; i >= 0; i--) {
      const c = this.clips[i];
      const r = this.renderer.getClipScreenRect(c);
      if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) {
        if (sx <= r.x + 6 && r.w > 18) return { clip: c, mode: 'trim_left' };
        if (sx >= r.x + r.w - 8) return { clip: c, mode: 'resize' };
        return { clip: c, mode: 'move' };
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
    this.selectClip(hit.clip.uid, !!e.shiftKey);
    this.dragClip = hit.clip;
    this.dragMode = hit.mode;
    this.dragStartBeat = this.renderer.screenToWorld(sx, sy).beat;
    this.dragOrigStart = hit.clip.startBeat;
    this.dragOrigLen = hit.clip.lenBeats;
    this.dragOrigTrack = hit.clip.track;
    this.dragOrigOffset = hit.clip.offsetBeats || 0;
    this.dragOrigSrcOff = hit.clip.srcOffsetSec || 0;
    return true;
  }

  handlePointerMove(e) {
    if (!this.dragClip) return false;
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const cur = this.renderer.screenToWorld(sx, sy);
    const delta = cur.beat - this.dragStartBeat;
    const c = this.dragClip;

    if (this.dragMode === 'move') {
      c.startBeat = snapBeat(this.dragOrigStart + delta);
      // Vertical drag across compatible tracks only (MIDI->MIDI, Audio->Audio)
      if (this.hooks.getTrackInfo && cur.track >= 0) {
        const dest = this.hooks.getTrackInfo(cur.track);
        if (dest && ((dest.type === 'midi' && c.kind === 'midi') || (dest.type === 'audio' && c.kind === 'audio'))) {
          if (c.track !== cur.track) {
            c.track = cur.track;
            if (c.kind === 'midi' && dest.sourceKind >= 1 && dest.sourceKind <= 3) {
              c.instKind = dest.sourceKind;
            }
          }
        }
      }
    } else if (this.dragMode === 'resize') {
      c.lenBeats = Math.max(0.5, snapBeat(this.dragOrigLen + delta));
    } else if (this.dragMode === 'trim_left') {
      const maxTrim = this.dragOrigLen - 0.5;
      const trim = Math.max(-this.dragOrigStart, Math.min(maxTrim, snapBeat(this.dragOrigStart + delta) - this.dragOrigStart));
      c.startBeat = this.dragOrigStart + trim;
      c.lenBeats = this.dragOrigLen - trim;
      if (c.kind === 'midi') {
        c.offsetBeats = Math.max(0, this.dragOrigOffset + trim);
      } else {
        const secPerBeat = 60.0 / Math.max(20, this.hooks.getBpm());
        const rate = c.warpEnabled ? c.warpRatio : 1.0;
        c.srcOffsetSec = Math.max(0, this.dragOrigSrcOff + trim * secPerBeat * rate);
      }
    }
    this.syncOverlay();
    this.syncClipToWorklet(c);
    this.renderInspector();
    return true;
  }

  handlePointerUp() {
    if (!this.dragClip) return false;
    const c = this.dragClip;
    const mode = this.dragMode;
    const changed = c.startBeat !== this.dragOrigStart || c.lenBeats !== this.dragOrigLen || c.track !== this.dragOrigTrack;
    this.dragClip = null;
    this.dragMode = null;
    if (this.hooks.onClipsChanged) this.hooks.onClipsChanged(this.clips, c);
    if (changed && this.hooks.onStateMutated) {
      this.hooks.onStateMutated(`${mode === 'resize' ? 'Resize' : mode === 'trim_left' ? 'Trim' : 'Move'} ${c.name}`);
    }
    return true;
  }

  handleDoubleClick(e) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (this.hitTest(sx, sy)) return false;
    const world = this.renderer.screenToWorld(sx, sy);
    if (world.track >= 0 && this.hooks.getTrackInfo && this.hooks.getTrackInfo(world.track)) {
      this.createClipOnTrack(world.track, snapBeat(world.beat), 4.0);
      return true;
    }
    return false;
  }

  renderInspector() {
    const el = this.inspectorEl;
    if (!el) return;
    const c = this.getSelectedClip();
    if (!c) {
      const selTrack = this.hooks.getSelectedTrack ? this.hooks.getSelectedTrack() : 0;
      el.innerHTML = `<span class="insp-tag">No clip</span>
        <button data-insp-new>New Clip CH ${String(selTrack + 1).padStart(2, '0')}</button>
        <span class="insp-meta">Double-click timeline lane or click + on a track header</span>`;
      return;
    }
    const selCount = this.selectedUids.size;
    const multiBadge = selCount > 1 ? ` <span class="insp-tag">${selCount} sel</span>` : '';
    const base = `<span class="insp-tag">${c.kind === 'midi' ? 'MIDI' : 'AUDIO'}</span>${multiBadge}
      <strong class="insp-name">${c.name}</strong>
      <span class="insp-pos">CH ${String(c.track + 1).padStart(2, '0')} · ${c.startBeat.toFixed(2)}–${(c.startBeat + c.lenBeats).toFixed(2)} B</span>`;

    const actions = `<div class="insp-actions">
      <button data-insp-new title="New clip on this track">+</button>
      <button data-insp-split title="Split (Shift+S / Ctrl+E)">Split</button>
      <button data-insp-dup title="Duplicate (Ctrl+D)">Dup</button>
      <button data-insp-merge title="Merge selected / next clip (Ctrl+J)">Merge</button>
      <button data-insp-mute class="${c.muted ? 'active' : ''}" title="Mute clip (0)">${c.muted ? 'Unmute' : 'Mute'}</button>
      <button data-insp-del title="Delete clip (Del)">Del</button>
    </div>`;

    if (c.kind === 'midi') {
      el.innerHTML = `${base}${actions}<span class="insp-meta">${c.notes.length} notes · off ${(c.offsetBeats || 0).toFixed(2)}B</span>`;
      return;
    }

    const poolOpts = POOL_NAMES.map((n, i) => `<option value="${i}" ${c.poolId === i ? 'selected' : ''}>${n}</option>`).join('');
    el.innerHTML = `${base}${actions}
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
      if (e.target.matches('[data-insp-new]')) {
        const c = this.getSelectedClip();
        const tr = c ? c.track : (this.hooks.getSelectedTrack ? this.hooks.getSelectedTrack() : 0);
        this.createClipOnTrack(tr, null, 4.0);
        return;
      }
      if (e.target.matches('[data-insp-split]')) { this.splitSelectedClip(); return; }
      if (e.target.matches('[data-insp-dup]')) { this.duplicateSelectedClips(); return; }
      if (e.target.matches('[data-insp-merge]')) { this.mergeSelectedClips(); return; }
      if (e.target.matches('[data-insp-mute]')) { this.toggleMuteSelectedClips(); return; }
      if (e.target.matches('[data-insp-del]')) { this.deleteSelectedClips(true); return; }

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
    this.inspectorEl.addEventListener('change', async (e) => {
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
        e.target.value = '';
        if (file && this.hooks.onImportAudioFile) {
          try {
            await this.hooks.onImportAudioFile(file, c.poolId);
          } catch (err) {
            if (this.hooks.onStatus) this.hooks.onStatus(`Audio import error: ${err.message || err}`);
          }
        }
      }
    });
  }
}
