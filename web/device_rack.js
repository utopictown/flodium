// Flodium Horizontal Device Chain & FX Rack (Dark-Flat-Minty)
// Includes:
//   1. Per-track Instrument Rack (16 independent slots): PolyBLEP / 2x ZDF VA / 4-Op FM / Stereo Sampler / Audio Clip
//      + persisted per-track macros + 2-octave keyboard + QWERTY + WebMIDI I/O + WAV sample loader
//   2. Per-track ZDF EQ-4 + Live 64-Bin Radix-2 FFT Spectrum Canvas (with Bypass & Remove)
//   3. Per-track Insert Filter Cards (Add/Remove Low-Pass, High-Pass, Band-Pass, Notch, Bell, LS, HS)
//   4. Per-track Warm Soft-Clip Drive (Add/Remove & Bypass)
//   5. Per-track Stereo Soft-Knee Compressor + live GR meter (Bypass & Remove)
//   6. True-Stereo Partitioned-FFT Convolution Reverb (dedicated send slot 2 -> Ret C)

import {
  pushCommand8,
  floatToBits,
  CMD_TRACK_NOTE_ON,
  CMD_TRACK_NOTE_OFF,
  CMD_SET_TRACK_SOURCE,
  CMD_SET_TRACK_FX_FLAGS,
  CMD_SET_TRACK_FILTER,
  CMD_SET_EQ_BAND,
  CMD_SET_TRACK_COMP,
  CMD_TRACK_INST_PRESET,
  CMD_TRACK_INST_PARAM,
  CMD_SET_CONV_PRESET,
  CMD_SET_TRACK_SEND,
  CMD_TRACK_LIVE_EXPR,
  FLAG_CONVOLVER,
  FX_EQ,
  FX_COMP,
  FX_FILTERS,
  FX_DRIVE,
  FX_DEFAULT,
  SRC_POLYBLEP,
  SRC_VA_SYNTH,
  SRC_FM_SYNTH,
  SRC_SAMPLER,
  SRC_AUDIO_CLIP,
  BUS_RETURN_CONVOLVER,
  INST_TRACKS,
  TEL_SPECTRUM_OFFSET,
  SPECTRUM_BINS,
  TEL_TRACKS_OFFSET,
} from './shared_ring.js';

const PRESETS = {
  [SRC_POLYBLEP]: ['Saw Chorus'],
  [SRC_VA_SYNTH]: ['Moog Sub Bass', 'Prophet Brass', 'Juno Warm Pad', 'Mint Acid Pluck'],
  [SRC_FM_SYNTH]: ['DX7 Rhodes E-Piano', 'Lately FM Bass', 'Crystal Glass Bell', 'Mint Choir Pad'],
  [SRC_SAMPLER]: ['Acoustic Piano', 'Warm Rhodes', '808 Sub Bass', 'Studio Perc Hit'],
  [SRC_AUDIO_CLIP]: ['Audio Stem Clip'],
};

const MACROS = {
  [SRC_VA_SYNTH]: [
    { id: 0, label: 'Cutoff', min: 60, max: 12000, step: 10, val: 1200 },
    { id: 1, label: 'Reso', min: 0, max: 0.95, step: 0.01, val: 0.35 },
    { id: 2, label: 'Drive', min: 0.5, max: 3.5, step: 0.05, val: 1.4 },
    { id: 3, label: 'Env Amt', min: 0, max: 8000, step: 50, val: 2800 },
    { id: 4, label: 'Attack', min: 0.002, max: 1.5, step: 0.005, val: 0.01 },
    { id: 5, label: 'Release', min: 0.02, max: 2.5, step: 0.01, val: 0.25 },
  ],
  [SRC_FM_SYNTH]: [
    { id: 0, label: 'FM Index', min: 0, max: 2.2, step: 0.02, val: 0.65 },
    { id: 1, label: 'Feedback', min: 0, max: 1.2, step: 0.02, val: 0.18 },
    { id: 2, label: 'Algo 0-3', min: 0, max: 3, step: 1, val: 1 },
    { id: 3, label: 'Op2 Ratio', min: 0.5, max: 14, step: 0.5, val: 14 },
    { id: 4, label: 'Attack', min: 0.002, max: 1.5, step: 0.005, val: 0.004 },
    { id: 5, label: 'Release', min: 0.02, max: 2.5, step: 0.01, val: 0.45 },
  ],
  [SRC_SAMPLER]: [
    { id: 0, label: 'LP Cutoff', min: 100, max: 18000, step: 50, val: 12000 },
    { id: 1, label: 'LP Q', min: 0.4, max: 5.0, step: 0.05, val: 0.71 },
    { id: 2, label: 'Loop', min: 0, max: 1, step: 1, val: 0 },
    { id: 3, label: 'Attack', min: 0.002, max: 1.5, step: 0.005, val: 0.004 },
    { id: 4, label: 'Release', min: 0.02, max: 2.5, step: 0.01, val: 0.25 },
  ],
};

const EQ_MODE_BYPASS = 0;
const EQ_MODE_HP = 1;
const EQ_MODE_LS = 2;
const EQ_MODE_BELL = 3;
const EQ_MODE_HS = 4;
const EQ_MODE_LP = 5;
const EQ_MODE_BP = 6;
const EQ_MODE_NOTCH = 7;

const FILTER_MODE_NAMES = {
  [EQ_MODE_LP]: 'Low-Pass',
  [EQ_MODE_HP]: 'High-Pass',
  [EQ_MODE_BP]: 'Band-Pass',
  [EQ_MODE_NOTCH]: 'Notch',
  [EQ_MODE_BELL]: 'Bell',
  [EQ_MODE_LS]: 'Low-Shelf',
  [EQ_MODE_HS]: 'High-Shelf',
};

const KEY_MAP = {
  KeyA: 60, KeyW: 61, KeyS: 62, KeyE: 63, KeyD: 64,
  KeyF: 65, KeyT: 66, KeyG: 67, KeyY: 68, KeyH: 69,
  KeyU: 70, KeyJ: 71, KeyK: 72, KeyO: 73, KeyL: 74,
};

function makeDefaultMacros() {
  return {
    [SRC_VA_SYNTH]: MACROS[SRC_VA_SYNTH].map((m) => m.val),
    [SRC_FM_SYNTH]: MACROS[SRC_FM_SYNTH].map((m) => m.val),
    [SRC_SAMPLER]: MACROS[SRC_SAMPLER].map((m) => m.val),
  };
}

function makeDefaultEqBands(trackIdx) {
  const t = trackIdx % 8;
  return [
    { mode: EQ_MODE_HP, freq: 30 + t * 8, q: 0.707, gain: 0 },
    { mode: EQ_MODE_LS, freq: 140 + t * 15, q: 0.707, gain: -1.5 + t * 0.4 },
    { mode: EQ_MODE_BELL, freq: 600 + t * 280, q: 1.4, gain: -2.0 + t * 0.55 },
    { mode: EQ_MODE_HS, freq: 6500 + t * 450, q: 0.707, gain: 1.2 - t * 0.25 },
  ];
}

function freqToSlider(f) {
  return Math.round((Math.log(Math.max(20, Math.min(18000, f)) / 20) / Math.log(900)) * 1000);
}

function sliderToFreq(v) {
  return 20 * Math.pow(900, Math.max(0, Math.min(1, v / 1000)));
}

/** Analytical SVF magnitude response in dB at frequency `f` (Hz) for plotting. */
function bandMagnitudeDb(band, f) {
  if (!band || band.mode === EQ_MODE_BYPASS) return 0;
  const ratio = f / Math.max(12, band.freq);
  const x2 = ratio * ratio;
  const q = Math.max(0.25, band.q || 0.707);
  if (band.mode === EQ_MODE_HP) {
    const mag = x2 / Math.sqrt((1 - x2) * (1 - x2) + x2 / (q * q));
    return 20 * Math.log10(Math.max(1e-4, mag));
  }
  if (band.mode === EQ_MODE_LP) {
    const mag = 1.0 / Math.sqrt((1 - x2) * (1 - x2) + x2 / (q * q));
    return 20 * Math.log10(Math.max(1e-4, mag));
  }
  if (band.mode === EQ_MODE_BP) {
    const mag = (ratio / q) / Math.sqrt((1 - x2) * (1 - x2) + x2 / (q * q));
    return 20 * Math.log10(Math.max(1e-4, mag));
  }
  if (band.mode === EQ_MODE_NOTCH) {
    const mag = Math.abs(1 - x2) / Math.sqrt((1 - x2) * (1 - x2) + x2 / (q * q));
    return 20 * Math.log10(Math.max(1e-4, mag));
  }
  const g = band.gain || 0;
  if (Math.abs(g) < 0.02) return 0;
  const logDist = Math.log2(Math.max(1e-4, ratio));
  if (band.mode === EQ_MODE_BELL) {
    const bw = 1.0 / q;
    return g * Math.exp(-(logDist * logDist) / (bw * bw * 0.65));
  }
  if (band.mode === EQ_MODE_LS) {
    return g / (1 + Math.exp(logDist * Math.max(1.2, q * 3.0)));
  }
  if (band.mode === EQ_MODE_HS) {
    return g / (1 + Math.exp(-logDist * Math.max(1.2, q * 3.0)));
  }
  return 0;
}

export class DeviceRackController {
  constructor(rootEl, hooks) {
    this.root = rootEl;
    this.hooks = hooks;
    this.selectedTrack = 0;
    this.trackCount = 4;
    this.sourceKinds = Array.from({ length: INST_TRACKS }, (_, i) => {
      if (i === 0) return SRC_VA_SYNTH;
      if (i === 1) return SRC_FM_SYNTH;
      if (i === 2 || i === 3) return SRC_AUDIO_CLIP;
      return SRC_VA_SYNTH;
    });
    this.presets = Array.from({ length: INST_TRACKS }, () => 0);
    this.macros = Array.from({ length: INST_TRACKS }, () => makeDefaultMacros());
    this.eqBands = Array.from({ length: INST_TRACKS }, (_, i) => makeDefaultEqBands(i));
    this.comps = Array.from({ length: INST_TRACKS }, () => ({
      thresh: -18, ratio: 3.0, knee: 6.0, attack: 8, release: 120, makeup: 1.5,
    }));
    this.fxFlags = Array.from({ length: INST_TRACKS }, () => FX_DEFAULT);
    this.driveAmt = Array.from({ length: INST_TRACKS }, () => 1.0);
    this.hasEqCard = Array.from({ length: INST_TRACKS }, () => true);
    this.hasCompCard = Array.from({ length: INST_TRACKS }, () => true);
    this.hasDriveCard = Array.from({ length: INST_TRACKS }, () => false);
    this.filters = Array.from({ length: INST_TRACKS }, () => []);
    this.convSends = Array.from({ length: INST_TRACKS }, () => 0.0);
    this.convPreset = 0;
    this.convWet = 0.45;
    this.midiStatus = 'Keys / WebMIDI';
    this.activeNotes = new Set();
    this.draggingBand = -1;
    this.eqCanvas = null;
    this.eqCtx = null;
    this.compGrEl = null;
    this.compBarEl = null;

    this.render();
    this.bindKeyboardAndMidi();
  }

  setTrackCount(count) {
    this.trackCount = Math.max(1, Math.min(INST_TRACKS, count));
    if (this.selectedTrack >= this.trackCount) {
      this.selectedTrack = this.trackCount - 1;
    }
    this.render();
  }

  setSelectedTrack(t, renderNow = true) {
    const idx = Math.max(0, Math.min(this.trackCount - 1, t | 0));
    if (this.selectedTrack === idx && !renderNow) return;
    this.selectedTrack = idx;
    if (renderNow) this.render();
  }

  pushNoteOn(note, vel = 0.85) {
    this.activeNotes.add(note);
    const kEl = this.root.querySelector(`[data-note="${note}"]`);
    if (kEl) kEl.classList.add('down');

    const tr = this.selectedTrack;
    const i32Now = this.hooks.getSabI32();
    if (i32Now) {
      pushCommand8(i32Now, CMD_TRACK_NOTE_ON, tr, note, floatToBits(vel));
      return;
    }
    if (this.hooks.ensureAudio) {
      this.hooks.ensureAudio().then(() => {
        const i32 = this.hooks.getSabI32();
        if (!i32) return;
        pushCommand8(i32, CMD_TRACK_NOTE_ON, tr, note, floatToBits(vel));
        if (!this.activeNotes.has(note)) {
          setTimeout(() => {
            const cur = this.hooks.getSabI32();
            if (cur) pushCommand8(cur, CMD_TRACK_NOTE_OFF, tr, note);
          }, 90);
        }
      }).catch(() => {});
    }
  }

  pushNoteOff(note) {
    const tr = this.selectedTrack;
    this.activeNotes.delete(note);
    const kEl = this.root.querySelector(`[data-note="${note}"]`);
    if (kEl) kEl.classList.remove('down');
    const i32 = this.hooks.getSabI32();
    if (i32) pushCommand8(i32, CMD_TRACK_NOTE_OFF, tr, note);
  }

  syncTrackToWorklet(t) {
    const i32 = this.hooks.getSabI32();
    if (!i32) return;
    const sk = this.sourceKinds[t];
    pushCommand8(i32, CMD_SET_TRACK_SOURCE, t, sk);
    if (sk >= SRC_VA_SYNTH && sk <= SRC_SAMPLER) {
      pushCommand8(i32, CMD_TRACK_INST_PRESET, t, this.presets[t] || 0);
      const mVals = this.macros[t]?.[sk] || [];
      for (let id = 0; id < mVals.length; id++) {
        if (typeof mVals[id] === 'number') {
          pushCommand8(i32, CMD_TRACK_INST_PARAM, t, id, floatToBits(mVals[id]));
        }
      }
    }
    const bands = this.eqBands[t];
    for (let b = 0; b < 4; b++) {
      const bd = bands[b];
      pushCommand8(i32, CMD_SET_EQ_BAND, t, b, bd.mode, floatToBits(bd.freq), floatToBits(bd.q), floatToBits(bd.gain));
    }
    const c = this.comps[t];
    pushCommand8(
      i32, CMD_SET_TRACK_COMP, t,
      floatToBits(c.thresh), floatToBits(c.ratio), floatToBits(c.knee),
      floatToBits(c.attack), floatToBits(c.release), floatToBits(c.makeup),
    );
    pushCommand8(i32, CMD_SET_TRACK_FX_FLAGS, t, this.fxFlags[t], floatToBits(this.driveAmt[t]));
    for (let slot = 0; slot < 4; slot++) {
      pushCommand8(i32, CMD_SET_TRACK_FILTER, t, slot, EQ_MODE_BYPASS, floatToBits(1000), floatToBits(0.707), floatToBits(0));
    }
    for (const flt of this.filters[t] || []) {
      const mode = flt.enabled === false ? EQ_MODE_BYPASS : flt.mode;
      pushCommand8(i32, CMD_SET_TRACK_FILTER, t, flt.slot, mode, floatToBits(flt.freq), floatToBits(flt.q), floatToBits(flt.gain || 0));
    }
    const packedConv = (t & 0xFF) | (2 << 8) | (BUS_RETURN_CONVOLVER << 10);
    pushCommand8(i32, CMD_SET_TRACK_SEND, packedConv, floatToBits(this.convSends[t] || 0));
  }

  syncAllToWorklet() {
    const i32 = this.hooks.getSabI32();
    if (!i32) return;
    for (let t = 0; t < this.trackCount; t++) {
      this.syncTrackToWorklet(t);
    }
    pushCommand8(i32, CMD_SET_CONV_PRESET, this.convPreset, floatToBits(this.convWet));
  }

  getState() {
    return {
      selectedTrack: this.selectedTrack,
      sourceKinds: [...this.sourceKinds],
      presets: [...this.presets],
      macros: this.macros.map((m) => ({
        [SRC_VA_SYNTH]: [...(m[SRC_VA_SYNTH] || [])],
        [SRC_FM_SYNTH]: [...(m[SRC_FM_SYNTH] || [])],
        [SRC_SAMPLER]: [...(m[SRC_SAMPLER] || [])],
      })),
      eqBands: this.eqBands.map((list) => list.map((b) => ({ ...b }))),
      comps: this.comps.map((c) => ({ ...c })),
      fxFlags: [...this.fxFlags],
      driveAmt: [...this.driveAmt],
      hasEqCard: [...this.hasEqCard],
      hasCompCard: [...this.hasCompCard],
      hasDriveCard: [...this.hasDriveCard],
      filters: this.filters.map((list) => list.map((f) => ({ ...f }))),
      convSends: [...this.convSends],
      convPreset: this.convPreset,
      convWet: this.convWet,
    };
  }

  setState(st, syncWorklet = true) {
    if (!st) return;
    if (typeof st.selectedTrack === 'number') this.selectedTrack = st.selectedTrack;
    if (Array.isArray(st.sourceKinds)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.sourceKinds.length); i++) this.sourceKinds[i] = st.sourceKinds[i];
    }
    if (Array.isArray(st.presets)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.presets.length); i++) this.presets[i] = st.presets[i];
    }
    if (Array.isArray(st.macros)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.macros.length); i++) {
        const src = st.macros[i];
        if (!src) continue;
        this.macros[i] = {
          [SRC_VA_SYNTH]: [...(src[SRC_VA_SYNTH] || MACROS[SRC_VA_SYNTH].map((m) => m.val))],
          [SRC_FM_SYNTH]: [...(src[SRC_FM_SYNTH] || MACROS[SRC_FM_SYNTH].map((m) => m.val))],
          [SRC_SAMPLER]: [...(src[SRC_SAMPLER] || MACROS[SRC_SAMPLER].map((m) => m.val))],
        };
      }
    }
    if (Array.isArray(st.eqBands)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.eqBands.length); i++) {
        this.eqBands[i] = st.eqBands[i].map((b) => ({ ...b }));
      }
    }
    if (Array.isArray(st.comps)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.comps.length); i++) {
        this.comps[i] = { ...st.comps[i] };
      }
    }
    if (Array.isArray(st.fxFlags)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.fxFlags.length); i++) this.fxFlags[i] = st.fxFlags[i];
    }
    if (Array.isArray(st.driveAmt)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.driveAmt.length); i++) this.driveAmt[i] = st.driveAmt[i];
    }
    if (Array.isArray(st.hasEqCard)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.hasEqCard.length); i++) this.hasEqCard[i] = !!st.hasEqCard[i];
    }
    if (Array.isArray(st.hasCompCard)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.hasCompCard.length); i++) this.hasCompCard[i] = !!st.hasCompCard[i];
    }
    if (Array.isArray(st.hasDriveCard)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.hasDriveCard.length); i++) this.hasDriveCard[i] = !!st.hasDriveCard[i];
    }
    if (Array.isArray(st.filters)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.filters.length); i++) {
        this.filters[i] = (st.filters[i] || []).map((f) => ({ ...f }));
      }
    }
    if (Array.isArray(st.convSends)) {
      for (let i = 0; i < Math.min(INST_TRACKS, st.convSends.length); i++) this.convSends[i] = st.convSends[i];
    }
    if (typeof st.convPreset === 'number') this.convPreset = st.convPreset;
    if (typeof st.convWet === 'number') this.convWet = st.convWet;
    this.render();
    if (syncWorklet) this.syncAllToWorklet();
  }

  addFxToTrack(kind) {
    const t = this.selectedTrack;
    if (kind === 'eq') {
      this.hasEqCard[t] = true;
      this.fxFlags[t] |= FX_EQ;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Add EQ-4`);
      return;
    }
    if (kind === 'comp') {
      this.hasCompCard[t] = true;
      this.fxFlags[t] |= FX_COMP;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Add Comp`);
      return;
    }
    if (kind === 'drive') {
      this.hasDriveCard[t] = true;
      this.fxFlags[t] |= FX_DRIVE;
      if (this.driveAmt[t] < 1.2) this.driveAmt[t] = 2.0;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Add Drive`);
      return;
    }
    const modeMap = { lp: EQ_MODE_LP, hp: EQ_MODE_HP, bp: EQ_MODE_BP, notch: EQ_MODE_NOTCH };
    const freqMap = { lp: 1800, hp: 220, bp: 1200, notch: 1000 };
    const qMap = { lp: 0.707, hp: 0.707, bp: 1.8, notch: 2.5 };
    const mode = modeMap[kind];
    if (!mode) return;
    const list = this.filters[t];
    const used = new Set(list.map((f) => f.slot));
    let slot = -1;
    for (let s = 0; s < 4; s++) {
      if (!used.has(s)) { slot = s; break; }
    }
    if (slot < 0) {
      if (this.hooks.onStatus) this.hooks.onStatus('Max 4 insert filters per channel');
      return;
    }
    this.fxFlags[t] |= FX_FILTERS;
    list.push({ slot, mode, freq: freqMap[kind], q: qMap[kind], gain: 0, enabled: true });
    this.syncTrackToWorklet(t);
    this.render();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Add ${FILTER_MODE_NAMES[mode]}`);
  }

  removeFilterSlot(slot) {
    const t = this.selectedTrack;
    this.filters[t] = this.filters[t].filter((f) => f.slot !== slot);
    const i32 = this.hooks.getSabI32();
    if (i32) {
      pushCommand8(i32, CMD_SET_TRACK_FILTER, t, slot, EQ_MODE_BYPASS, floatToBits(1000), floatToBits(0.707), floatToBits(0));
    }
    this.render();
    if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Remove Filter ${slot + 1}`);
  }

  bindKeyboardAndMidi() {
    window.addEventListener('keydown', (e) => {
      if (e.repeat) return;
      const tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const note = KEY_MAP[e.code];
      if (note !== undefined) {
        this.pushNoteOn(note, 0.85);
      }
    });
    window.addEventListener('keyup', (e) => {
      const note = KEY_MAP[e.code];
      if (note !== undefined && this.activeNotes.has(note)) {
        this.pushNoteOff(note);
      }
    });

    if (navigator.requestMIDIAccess) {
      navigator.requestMIDIAccess().then((access) => {
        const bindInputs = () => {
          let count = 0;
          for (const input of access.inputs.values()) {
            count++;
            input.onmidimessage = (msg) => {
              if (!msg.data || msg.data.length < 2) return;
              const status = msg.data[0];
              const d1 = msg.data[1];
              const d2 = msg.data[2] ?? 0;
              const cmd = status & 0xF0;
              const i32 = this.hooks.getSabI32();
              const tr = this.selectedTrack;
              if (cmd === 0x90 && d2 > 0) {
                this.pushNoteOn(d1, d2 / 127.0);
                if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(`Note On ${d1} vel ${d2}`);
              } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
                this.pushNoteOff(d1);
                if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(`Note Off ${d1}`);
              } else if (cmd === 0xB0 && d1 === 1) {
                const modVal = d2 / 127.0;
                if (i32) pushCommand8(i32, CMD_TRACK_LIVE_EXPR, tr, 0, floatToBits(modVal));
                if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(`CC1 Mod ${d2}`);
              } else if (cmd === 0xE0) {
                const pb14 = (d2 << 7) | d1;
                const semi = ((pb14 - 8192) / 8192.0) * 2.0;
                if (i32) pushCommand8(i32, CMD_TRACK_LIVE_EXPR, tr, 1, floatToBits(semi));
                if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(`Pitch Bend ${semi >= 0 ? '+' : ''}${semi.toFixed(2)} st`);
              }
            };
          }
          this.midiStatus = count > 0 ? `WebMIDI (${count} dev)` : 'Keys / WebMIDI Ready';
          const badge = this.root.querySelector('[data-midi-badge]');
          if (badge) badge.textContent = this.midiStatus;
          if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(this.midiStatus, true);
        };
        bindInputs();
        access.onstatechange = bindInputs;
      }).catch(() => {});
    }
  }

  async handleAudioFile(file, kind) {
    if (!file) return;
    try {
      if (this.hooks.ensureAudio) await this.hooks.ensureAudio();
      const audioCtx = this.hooks.getAudioCtx();
      const node = this.hooks.getWorkletNode();
      if (!audioCtx || !node) throw new Error('Audio engine unavailable');
      const arr = await file.arrayBuffer();
      const decoded = await audioCtx.decodeAudioData(arr);
      const left = decoded.getChannelData(0);
      const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : left;
      const maxLen = kind === 'ir' ? 4096 : 48000;
      const lCopy = new Float32Array(left.subarray(0, Math.min(maxLen, left.length)));
      const rCopy = new Float32Array(right.subarray(0, Math.min(maxLen, right.length)));
      if (kind === 'ir') {
        node.port.postMessage({ type: 'load_convolver_ir', left: lCopy, right: rCopy }, [lCopy.buffer, rCopy.buffer]);
        if (this.hooks.onStatus) this.hooks.onStatus(`Loaded IR ${file.name} (${lCopy.length} frames)`);
      } else {
        node.port.postMessage({
          type: 'load_sampler_pcm',
          track: this.selectedTrack,
          rootNote: 60,
          loopStart: 0,
          loopEnd: lCopy.length,
          left: lCopy,
          right: rCopy,
        }, [lCopy.buffer, rCopy.buffer]);
        if (this.hooks.onStatus) this.hooks.onStatus(`Loaded Sampler ${file.name} on CH ${this.selectedTrack + 1}`);
      }
    } catch (err) {
      if (this.hooks.onStatus) this.hooks.onStatus(`File error: ${err.message || err}`);
    }
  }

  render() {
    const t = this.selectedTrack;
    const sk = this.sourceKinds[t];
    const presetList = PRESETS[sk] || PRESETS[SRC_VA_SYNTH];
    const macroList = MACROS[sk] || [];
    const savedMacros = this.macros[t]?.[sk] || [];
    const comp = this.comps[t];
    const fx = this.fxFlags[t];
    const eqOn = (fx & FX_EQ) !== 0;
    const compOn = (fx & FX_COMP) !== 0;
    const drvOn = (fx & FX_DRIVE) !== 0;
    const convActive = (this.hooks.getDspFlags() & FLAG_CONVOLVER) !== 0;
    const convSend = this.convSends[t] || 0;

    const keysHtml = [];
    const isBlack = [false, true, false, true, false, false, true, false, true, false, true, false];
    for (let note = 60; note <= 76; note++) {
      const blk = isBlack[note % 12];
      keysHtml.push(`<button class="piano-key ${blk ? 'black' : 'white'}" data-note="${note}" title="MIDI ${note}"></button>`);
    }

    const chOpts = Array.from({ length: this.trackCount }, (_, i) => {
      const ti = this.hooks.getTrackInfo ? this.hooks.getTrackInfo(i) : null;
      const lbl = ti ? `CH ${String(i + 1).padStart(2, '0')} · ${ti.name}` : `CH ${String(i + 1).padStart(2, '0')}`;
      return `<option value="${i}" ${i === t ? 'selected' : ''}>${lbl}</option>`;
    }).join('');

    const presetOpts = presetList.map((name, i) =>
      `<option value="${i}" ${i === this.presets[t] ? 'selected' : ''}>${name}</option>`
    ).join('');

    const macroHtml = macroList.length > 0
      ? macroList.map((m) => {
          const val = typeof savedMacros[m.id] === 'number' ? savedMacros[m.id] : m.val;
          const disp = val >= 100 ? String(Math.round(val)) : (Number.isInteger(m.step) ? String(Math.round(val)) : val.toFixed(2));
          return `
          <div class="dev-row">
            <span>${m.label}</span>
            <input type="range" min="${m.min}" max="${m.max}" step="${m.step}" value="${val}" data-macro="${m.id}" />
            <span class="dev-val" data-macro-val="${m.id}">${disp}</span>
          </div>`;
        }).join('')
      : `<div class="dev-empty">${sk === SRC_AUDIO_CLIP ? 'Audio stem track.<br/>Drop WAV or edit clips on timeline.' : '64-ch PolyBLEP benchmark voice.<br/>Switch to VA, FM, or Sampler to play live.'}</div>`;

    const eqCardHtml = this.hasEqCard[t] ? `
        <section class="device-card eq-card ${eqOn ? '' : 'bypassed'}">
          <div class="dev-head">
            <span class="dev-title">ZDF EQ-4 + FFT</span>
            <div class="dev-head-btns">
              <button class="toggle btn-mini ${eqOn ? 'active' : ''}" data-eq-tog>${eqOn ? 'ON' : 'OFF'}</button>
              <button class="btn-mini danger" data-eq-rem title="Remove EQ-4">×</button>
            </div>
          </div>
          <canvas class="eq-canvas" data-eq-canvas width="380" height="156"></canvas>
        </section>` : '';

    const filterCardsHtml = (this.filters[t] || []).map((flt) => {
      const modeOpts = Object.entries(FILTER_MODE_NAMES).map(([id, name]) =>
        `<option value="${id}" ${Number(id) === flt.mode ? 'selected' : ''}>${name}</option>`
      ).join('');
      return `
        <section class="device-card filter-card ${flt.enabled ? '' : 'bypassed'}" data-filter-slot="${flt.slot}">
          <div class="dev-head">
            <select data-flt-mode="${flt.slot}">${modeOpts}</select>
            <div class="dev-head-btns">
              <button class="toggle btn-mini ${flt.enabled ? 'active' : ''}" data-flt-bypass="${flt.slot}">${flt.enabled ? 'ON' : 'OFF'}</button>
              <button class="btn-mini danger" data-flt-remove="${flt.slot}" title="Remove Filter">×</button>
            </div>
          </div>
          <div class="dev-macros">
            <div class="dev-row"><span>Freq</span><input type="range" min="0" max="1000" value="${freqToSlider(flt.freq)}" data-flt-freq="${flt.slot}" /><span class="dev-val" data-flt-freq-val="${flt.slot}">${Math.round(flt.freq)}Hz</span></div>
            <div class="dev-row"><span>Q</span><input type="range" min="0.3" max="12" step="0.05" value="${flt.q}" data-flt-q="${flt.slot}" /><span class="dev-val" data-flt-q-val="${flt.slot}">${flt.q.toFixed(2)}</span></div>
            <div class="dev-row"><span>Gain</span><input type="range" min="-18" max="18" step="0.5" value="${flt.gain || 0}" data-flt-gain="${flt.slot}" /><span class="dev-val" data-flt-gain-val="${flt.slot}">${(flt.gain || 0).toFixed(1)}dB</span></div>
          </div>
          <div class="dev-sub">ZDF SVF Insert Slot ${flt.slot + 1}</div>
        </section>`;
    }).join('');

    const driveCardHtml = this.hasDriveCard[t] ? `
        <section class="device-card drive-card ${drvOn ? '' : 'bypassed'}">
          <div class="dev-head">
            <span class="dev-title">Warm Drive</span>
            <div class="dev-head-btns">
              <button class="toggle btn-mini ${drvOn ? 'active' : ''}" data-drv-tog>${drvOn ? 'ON' : 'OFF'}</button>
              <button class="btn-mini danger" data-drv-rem title="Remove Drive">×</button>
            </div>
          </div>
          <div class="dev-macros">
            <div class="dev-row"><span>Drive</span><input type="range" min="1" max="8" step="0.1" value="${this.driveAmt[t]}" data-drv-amt /><span class="dev-val" data-drv-val>${this.driveAmt[t].toFixed(1)}x</span></div>
          </div>
          <div class="dev-sub">Soft-clip odd-harmonic saturator</div>
        </section>` : '';

    const compCardHtml = this.hasCompCard[t] ? `
        <section class="device-card comp-card ${compOn ? '' : 'bypassed'}">
          <div class="dev-head">
            <span class="dev-title">Stereo Comp</span>
            <div class="dev-head-btns">
              <span class="dev-sub" data-comp-gr>0.0 dB</span>
              <button class="toggle btn-mini ${compOn ? 'active' : ''}" data-comp-tog>${compOn ? 'ON' : 'OFF'}</button>
              <button class="btn-mini danger" data-comp-rem title="Remove Comp">×</button>
            </div>
          </div>
          <div class="dev-macros">
            <div class="dev-row"><span>Thresh</span><input type="range" min="-48" max="0" step="0.5" value="${comp.thresh}" data-comp="thresh" /><span class="dev-val">${comp.thresh}dB</span></div>
            <div class="dev-row"><span>Ratio</span><input type="range" min="1" max="12" step="0.2" value="${comp.ratio}" data-comp="ratio" /><span class="dev-val">${comp.ratio}:1</span></div>
            <div class="dev-row"><span>Knee</span><input type="range" min="0" max="18" step="0.5" value="${comp.knee}" data-comp="knee" /><span class="dev-val">${comp.knee}dB</span></div>
            <div class="dev-row"><span>Attack</span><input type="range" min="0.5" max="80" step="0.5" value="${comp.attack}" data-comp="attack" /><span class="dev-val">${comp.attack}ms</span></div>
            <div class="dev-row"><span>Release</span><input type="range" min="20" max="500" step="5" value="${comp.release}" data-comp="release" /><span class="dev-val">${comp.release}ms</span></div>
            <div class="dev-row"><span>Makeup</span><input type="range" min="0" max="12" step="0.5" value="${comp.makeup}" data-comp="makeup" /><span class="dev-val">${comp.makeup}dB</span></div>
          </div>
          <div class="strip-meter"><div class="strip-meter-fill amber-fill" data-comp-bar></div></div>
        </section>` : '';

    this.root.innerHTML = `
      <div class="device-chain">
        <section class="device-card inst-card">
          <div class="dev-head">
            <select data-ch-sel class="dev-title-sel">${chOpts}</select>
            <select data-src-sel>
              <option value="0" ${sk === 0 ? 'selected' : ''}>PolyBLEP Bench</option>
              <option value="1" ${sk === 1 ? 'selected' : ''}>VA Ladder 2x</option>
              <option value="2" ${sk === 2 ? 'selected' : ''}>4-Op FM Synth</option>
              <option value="3" ${sk === 3 ? 'selected' : ''}>Stereo Sampler</option>
              <option value="4" ${sk === 4 ? 'selected' : ''}>Audio Clip</option>
            </select>
            <select data-preset-sel>${presetOpts}</select>
            <span class="badge" data-midi-badge>${this.midiStatus}</span>
          </div>
          <div class="dev-macros">${macroHtml}</div>
          <div class="dev-foot">
            <div class="piano-strip">${keysHtml.join('')}</div>
            ${sk === SRC_SAMPLER ? '<label class="file-btn">Load WAV<input type="file" accept="audio/*" data-load-pcm hidden /></label>' : ''}
          </div>
        </section>

        ${eqCardHtml}
        ${filterCardsHtml}
        ${driveCardHtml}
        ${compCardHtml}

        <section class="device-card add-fx-card">
          <div class="dev-title">+ Add Filter / FX</div>
          <select id="sel-add-fx" data-add-fx-sel>
            <option value="lp">Low-Pass Filter</option>
            <option value="hp">High-Pass Filter</option>
            <option value="bp">Band-Pass Filter</option>
            <option value="notch">Notch Filter</option>
            <option value="drive">Warm Drive</option>
            ${!this.hasEqCard[t] ? '<option value="eq">ZDF EQ-4</option>' : ''}
            ${!this.hasCompCard[t] ? '<option value="comp">Stereo Comp</option>' : ''}
          </select>
          <button id="btn-add-fx" class="primary" data-add-fx-btn>+ Add</button>
          <div class="dev-sub">Per-channel insert</div>
        </section>

        <section class="device-card conv-card">
          <div class="dev-head">
            <span class="dev-title">Conv IR (Ret C)</span>
            <button class="toggle ${convActive ? 'active' : ''}" data-conv-tog>${convActive ? 'ON' : 'OFF'}</button>
          </div>
          <div class="dev-macros">
            <div class="dev-row">
              <span>Space</span>
              <select data-conv-preset>
                <option value="0" ${this.convPreset === 0 ? 'selected' : ''}>Studio Room</option>
                <option value="1" ${this.convPreset === 1 ? 'selected' : ''}>EMT Plate</option>
                <option value="2" ${this.convPreset === 2 ? 'selected' : ''}>Concert Chamber</option>
                <option value="3" ${this.convPreset === 3 ? 'selected' : ''}>Guitar Cab 4x12</option>
              </select>
            </div>
            <div class="dev-row"><span>Wet</span><input type="range" min="0" max="150" value="${Math.round(this.convWet * 100)}" data-conv-wet /><span class="dev-val" data-conv-wet-val>${this.convWet.toFixed(2)}</span></div>
            <div class="dev-row"><span>Send</span><input type="range" min="0" max="100" value="${Math.round(convSend * 100)}" data-conv-send /><span class="dev-val" data-conv-send-val>${Math.round(convSend * 100)}%</span></div>
            <div class="dev-row"><span>Custom</span><label class="file-btn">Load IR WAV<input type="file" accept="audio/*" data-load-ir hidden /></label></div>
          </div>
          <div class="dev-sub">0-latency 128-smpl uniform FFT · slot 2</div>
        </section>
      </div>
    `;

    this.eqCanvas = this.root.querySelector('[data-eq-canvas]');
    this.eqCtx = this.eqCanvas ? this.eqCanvas.getContext('2d') : null;
    this.compGrEl = this.root.querySelector('[data-comp-gr]');
    this.compBarEl = this.root.querySelector('[data-comp-bar]');

    this.wireCardEvents();
  }

  wireCardEvents() {
    const t = this.selectedTrack;
    this.root.querySelector('[data-ch-sel]').addEventListener('change', (e) => {
      this.selectedTrack = Number(e.target.value);
      this.render();
      if (this.hooks.onSelectTrack) this.hooks.onSelectTrack(this.selectedTrack, true);
    });

    this.root.querySelector('[data-src-sel]').addEventListener('change', (e) => {
      const kind = Number(e.target.value);
      this.sourceKinds[t] = kind;
      this.presets[t] = 0;
      const i32 = this.hooks.getSabI32();
      if (i32) {
        pushCommand8(i32, CMD_SET_TRACK_SOURCE, t, kind);
        if (kind >= SRC_VA_SYNTH && kind <= SRC_SAMPLER) {
          pushCommand8(i32, CMD_TRACK_INST_PRESET, t, 0);
          const mVals = this.macros[t]?.[kind] || [];
          for (let id = 0; id < mVals.length; id++) {
            pushCommand8(i32, CMD_TRACK_INST_PARAM, t, id, floatToBits(mVals[id]));
          }
        }
      }
      if (this.hooks.onSourceChanged) this.hooks.onSourceChanged(t, kind);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Source`);
    });

    this.root.querySelector('[data-preset-sel]').addEventListener('change', (e) => {
      const preset = Number(e.target.value);
      this.presets[t] = preset;
      const i32 = this.hooks.getSabI32();
      const kind = this.sourceKinds[t];
      if (i32 && kind >= SRC_VA_SYNTH && kind <= SRC_SAMPLER) {
        pushCommand8(i32, CMD_TRACK_INST_PRESET, t, preset);
      }
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Preset`);
    });

    for (const inp of this.root.querySelectorAll('[data-macro]')) {
      const id = Number(inp.getAttribute('data-macro'));
      const valEl = this.root.querySelector(`[data-macro-val="${id}"]`);
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        const kind = this.sourceKinds[t];
        if (!this.macros[t][kind]) this.macros[t][kind] = [];
        this.macros[t][kind][id] = v;
        if (valEl) valEl.textContent = v >= 100 ? String(Math.round(v)) : (Number.isInteger(Number(inp.step)) ? String(Math.round(v)) : v.toFixed(2));
        const i32 = this.hooks.getSabI32();
        if (i32 && kind >= SRC_VA_SYNTH && kind <= SRC_SAMPLER) {
          pushCommand8(i32, CMD_TRACK_INST_PARAM, t, id, floatToBits(v));
        }
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Macro ${id}`, `macro_${t}_${kind}_${id}`);
      });
    }

    for (const key of this.root.querySelectorAll('[data-note]')) {
      const note = Number(key.getAttribute('data-note'));
      key.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.pushNoteOn(note, 0.85);
      });
      key.addEventListener('pointerup', () => this.pushNoteOff(note));
      key.addEventListener('pointerleave', () => {
        if (this.activeNotes.has(note)) this.pushNoteOff(note);
      });
    }

    const pcmInp = this.root.querySelector('[data-load-pcm]');
    if (pcmInp) {
      pcmInp.addEventListener('change', (e) => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (f) this.handleAudioFile(f, 'pcm');
      });
    }

    // Add Filter / FX button
    this.root.querySelector('[data-add-fx-btn]')?.addEventListener('click', () => {
      const sel = this.root.querySelector('[data-add-fx-sel]');
      if (sel) this.addFxToTrack(sel.value);
    });

    // EQ Bypass / Remove
    this.root.querySelector('[data-eq-tog]')?.addEventListener('click', () => {
      this.fxFlags[t] ^= FX_EQ;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} EQ Toggle`);
    });
    this.root.querySelector('[data-eq-rem]')?.addEventListener('click', () => {
      this.hasEqCard[t] = false;
      this.fxFlags[t] &= ~FX_EQ;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Remove EQ`);
    });

    // Comp Bypass / Remove
    this.root.querySelector('[data-comp-tog]')?.addEventListener('click', () => {
      this.fxFlags[t] ^= FX_COMP;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Comp Toggle`);
    });
    this.root.querySelector('[data-comp-rem]')?.addEventListener('click', () => {
      this.hasCompCard[t] = false;
      this.fxFlags[t] &= ~FX_COMP;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Remove Comp`);
    });

    // Drive controls
    this.root.querySelector('[data-drv-tog]')?.addEventListener('click', () => {
      this.fxFlags[t] ^= FX_DRIVE;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Drive Toggle`);
    });
    this.root.querySelector('[data-drv-rem]')?.addEventListener('click', () => {
      this.hasDriveCard[t] = false;
      this.fxFlags[t] &= ~FX_DRIVE;
      this.syncTrackToWorklet(t);
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Remove Drive`);
    });
    this.root.querySelector('[data-drv-amt]')?.addEventListener('input', (e) => {
      this.driveAmt[t] = Number(e.target.value);
      const lbl = this.root.querySelector('[data-drv-val]');
      if (lbl) lbl.textContent = `${this.driveAmt[t].toFixed(1)}x`;
      const i32 = this.hooks.getSabI32();
      if (i32) pushCommand8(i32, CMD_SET_TRACK_FX_FLAGS, t, this.fxFlags[t], floatToBits(this.driveAmt[t]));
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Drive`, `drv_${t}`);
    });

    // Dynamic Filter Insert Slot bindings
    const sendFilter = (flt) => {
      const i32 = this.hooks.getSabI32();
      if (i32) {
        const mode = flt.enabled === false ? EQ_MODE_BYPASS : flt.mode;
        pushCommand8(i32, CMD_SET_TRACK_FILTER, t, flt.slot, mode, floatToBits(flt.freq), floatToBits(flt.q), floatToBits(flt.gain || 0));
      }
    };
    for (const flt of this.filters[t] || []) {
      const s = flt.slot;
      this.root.querySelector(`[data-flt-mode="${s}"]`)?.addEventListener('change', (e) => {
        flt.mode = Number(e.target.value);
        sendFilter(flt);
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Filter Mode`);
      });
      this.root.querySelector(`[data-flt-bypass="${s}"]`)?.addEventListener('click', () => {
        flt.enabled = !flt.enabled;
        sendFilter(flt);
        this.render();
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${t + 1} Filter Bypass`);
      });
      this.root.querySelector(`[data-flt-remove="${s}"]`)?.addEventListener('click', () => {
        this.removeFilterSlot(s);
      });
      this.root.querySelector(`[data-flt-freq="${s}"]`)?.addEventListener('input', (e) => {
        flt.freq = sliderToFreq(Number(e.target.value));
        const valEl = this.root.querySelector(`[data-flt-freq-val="${s}"]`);
        if (valEl) valEl.textContent = `${Math.round(flt.freq)}Hz`;
        sendFilter(flt);
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Filter Freq`, `flt_f_${t}_${s}`);
      });
      this.root.querySelector(`[data-flt-q="${s}"]`)?.addEventListener('input', (e) => {
        flt.q = Number(e.target.value);
        const valEl = this.root.querySelector(`[data-flt-q-val="${s}"]`);
        if (valEl) valEl.textContent = flt.q.toFixed(2);
        sendFilter(flt);
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Filter Q`, `flt_q_${t}_${s}`);
      });
      this.root.querySelector(`[data-flt-gain="${s}"]`)?.addEventListener('input', (e) => {
        flt.gain = Number(e.target.value);
        const valEl = this.root.querySelector(`[data-flt-gain-val="${s}"]`);
        if (valEl) valEl.textContent = `${flt.gain.toFixed(1)}dB`;
        sendFilter(flt);
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Filter Gain`, `flt_g_${t}_${s}`);
      });
    }

    // Compressor sliders
    for (const inp of this.root.querySelectorAll('[data-comp]')) {
      const key = inp.getAttribute('data-comp');
      const valEl = inp.nextElementSibling;
      inp.addEventListener('input', () => {
        const c = this.comps[t];
        c[key] = Number(inp.value);
        const unit = key === 'ratio' ? ':1' : key === 'attack' || key === 'release' ? 'ms' : 'dB';
        if (valEl) valEl.textContent = `${c[key]}${unit}`;
        const i32 = this.hooks.getSabI32();
        if (i32) {
          pushCommand8(
            i32, CMD_SET_TRACK_COMP, t,
            floatToBits(c.thresh), floatToBits(c.ratio), floatToBits(c.knee),
            floatToBits(c.attack), floatToBits(c.release), floatToBits(c.makeup),
          );
        }
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Comp ${key}`, `comp_${t}_${key}`);
      });
    }

    // Convolver controls (dedicated send slot 2 -> Ret C)
    this.root.querySelector('[data-conv-tog]').addEventListener('click', () => {
      this.hooks.toggleFlag(FLAG_CONVOLVER);
      const active = (this.hooks.getDspFlags() & FLAG_CONVOLVER) !== 0;
      const btn = this.root.querySelector('[data-conv-tog]');
      btn.classList.toggle('active', active);
      btn.textContent = active ? 'ON' : 'OFF';
    });

    this.root.querySelector('[data-conv-preset]').addEventListener('change', (e) => {
      this.convPreset = Number(e.target.value);
      const i32 = this.hooks.getSabI32();
      if (i32) pushCommand8(i32, CMD_SET_CONV_PRESET, this.convPreset, floatToBits(this.convWet));
      if (this.hooks.onStateMutated) this.hooks.onStateMutated('Convolver Preset');
    });

    this.root.querySelector('[data-conv-wet]').addEventListener('input', (e) => {
      this.convWet = Number(e.target.value) / 100.0;
      this.root.querySelector('[data-conv-wet-val]').textContent = this.convWet.toFixed(2);
      const i32 = this.hooks.getSabI32();
      if (i32) pushCommand8(i32, CMD_SET_CONV_PRESET, this.convPreset, floatToBits(this.convWet));
      if (this.hooks.onStateMutated) this.hooks.onStateMutated('Convolver Wet', 'conv_wet');
    });

    this.root.querySelector('[data-conv-send]').addEventListener('input', (e) => {
      this.convSends[t] = Number(e.target.value) / 100.0;
      this.root.querySelector('[data-conv-send-val]').textContent = `${Math.round(this.convSends[t] * 100)}%`;
      const i32 = this.hooks.getSabI32();
      if (i32) {
        const packed = (t & 0xFF) | (2 << 8) | (BUS_RETURN_CONVOLVER << 10);
        pushCommand8(i32, CMD_SET_TRACK_SEND, packed, floatToBits(this.convSends[t]));
      }
      if (this.hooks.onStateMutated) this.hooks.onStateMutated('Convolver Send', `conv_send_${t}`);
    });

    const irInp = this.root.querySelector('[data-load-ir]');
    if (irInp) {
      irInp.addEventListener('change', (e) => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (f) this.handleAudioFile(f, 'ir');
      });
    }

    const cv = this.eqCanvas;
    if (cv) {
      const toCoords = (band) => {
        const x = (Math.log(band.freq / 20) / Math.log(1000)) * cv.width;
        const y = ((18 - band.gain) / 36) * cv.height;
        return [x, y];
      };
      const sendBand = (b) => {
        const i32 = this.hooks.getSabI32();
        const bd = this.eqBands[t][b];
        if (i32) {
          pushCommand8(
            i32, CMD_SET_EQ_BAND, t, b, bd.mode,
            floatToBits(bd.freq), floatToBits(bd.q), floatToBits(bd.gain),
          );
        }
      };

      cv.addEventListener('pointerdown', (e) => {
        const rect = cv.getBoundingClientRect();
        const mx = ((e.clientX - rect.left) / rect.width) * cv.width;
        const my = ((e.clientY - rect.top) / rect.height) * cv.height;
        let best = -1;
        let bestD = 18;
        const bands = this.eqBands[t];
        for (let b = 0; b < 4; b++) {
          const [bx, by] = toCoords(bands[b]);
          const d = Math.hypot(mx - bx, my - by);
          if (d < bestD) { bestD = d; best = b; }
        }
        this.draggingBand = best;
        if (best >= 0) cv.setPointerCapture(e.pointerId);
      });

      cv.addEventListener('pointermove', (e) => {
        if (this.draggingBand < 0) return;
        const rect = cv.getBoundingClientRect();
        const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const band = this.eqBands[t][this.draggingBand];
        band.freq = Math.max(20, Math.min(18000, 20 * Math.pow(1000, nx)));
        if (band.mode !== EQ_MODE_HP && band.mode !== EQ_MODE_LP) {
          band.gain = Math.max(-18, Math.min(18, 18 - ny * 36));
        }
        sendBand(this.draggingBand);
      });

      cv.addEventListener('pointerup', (e) => {
        if (this.draggingBand >= 0 && this.hooks.onStateMutated) {
          this.hooks.onStateMutated(`EQ Band ${this.draggingBand + 1}`, `eq_${t}_${this.draggingBand}`);
        }
        this.draggingBand = -1;
        if (cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId);
      });

      cv.addEventListener('wheel', (e) => {
        const rect = cv.getBoundingClientRect();
        const mx = ((e.clientX - rect.left) / rect.width) * cv.width;
        const my = ((e.clientY - rect.top) / rect.height) * cv.height;
        const bands = this.eqBands[t];
        for (let b = 0; b < 4; b++) {
          const [bx, by] = toCoords(bands[b]);
          if (Math.hypot(mx - bx, my - by) < 24) {
            e.preventDefault();
            bands[b].q = Math.max(0.3, Math.min(12, bands[b].q * Math.exp(-e.deltaY * 0.002)));
            sendBand(b);
            break;
          }
        }
      }, { passive: false });
    }
  }

  drawVisuals(telSnap) {
    const grOff = TEL_TRACKS_OFFSET + this.selectedTrack * 3 + 2;
    const grDb = telSnap[grOff] || 0;
    if (this.compGrEl) this.compGrEl.textContent = `${grDb.toFixed(1)} dB`;
    if (this.compBarEl) this.compBarEl.style.width = `${Math.min(100, grDb * 5.5).toFixed(1)}%`;

    const cv = this.eqCanvas;
    const ctx = this.eqCtx;
    if (!cv || !ctx) return;
    const W = cv.width;
    const H = cv.height;

    ctx.fillStyle = '#0B0F10';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = '#1B272A';
    ctx.lineWidth = 1;
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const gx = (Math.log(f / 20) / Math.log(1000)) * W;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, H);
      ctx.stroke();
    }
    for (const db of [-12, 0, 12]) {
      const gy = ((18 - db) / 36) * H;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(W, gy);
      ctx.stroke();
    }

    ctx.fillStyle = 'rgba(63, 224, 181, 0.16)';
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (let i = 0; i < SPECTRUM_BINS; i++) {
      const raw = telSnap[TEL_SPECTRUM_OFFSET + i];
      const db = Number.isFinite(raw) ? raw : -96;
      const norm = Math.max(0, Math.min(1, (db + 96) / 96));
      const sx = (i / (SPECTRUM_BINS - 1)) * W;
      const sy = H - norm * H;
      ctx.lineTo(sx, sy);
    }
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fill();

    const bands = this.eqBands[this.selectedTrack];
    const activeFilters = (this.filters[this.selectedTrack] || []).filter((f) => f.enabled);
    ctx.strokeStyle = '#64F2C9';
    ctx.lineWidth = 2;
    ctx.beginPath();
    const steps = 96;
    for (let i = 0; i <= steps; i++) {
      const nx = i / steps;
      const f = 20 * Math.pow(1000, nx);
      let db = 0;
      for (let b = 0; b < 4; b++) db += bandMagnitudeDb(bands[b], f);
      for (const flt of activeFilters) db += bandMagnitudeDb(flt, f);
      db = Math.max(-24, Math.min(24, db));
      const px = nx * W;
      const py = ((18 - db) / 36) * H;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    for (let b = 0; b < 4; b++) {
      const bd = bands[b];
      const bx = (Math.log(bd.freq / 20) / Math.log(1000)) * W;
      const by = ((18 - bd.gain) / 36) * H;
      ctx.fillStyle = b === this.draggingBand ? '#64F2C9' : '#0B0F10';
      ctx.strokeStyle = '#3FE0B5';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(bx, by, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
}
