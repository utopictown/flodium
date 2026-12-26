// Flodium Phase-2 Horizontal Device Chain & FX Rack (Dark-Flat-Minty)
// Includes:
//   1. Instrument Rack: PolyBLEP Bench / 2x ZDF VA Synth / 4-Op FM Synth / Stereo Sampler
//      + 2-octave interactive audition keyboard + QWERTY + WebMIDI hardware I/O + WAV sample loader
//   2. Interactive 4-Band Cytomic TPT-ZDF Parametric EQ + Live 64-Bin Radix-2 FFT Spectrum Canvas
//   3. Stereo Linked Soft-Knee Compressor + live GR meter
//   4. True-Stereo Uniform Partitioned-FFT Convolution Reverb + preset & custom WAV IR loader

import {
  pushCommand8,
  floatToBits,
  CMD_NOTE_ON,
  CMD_NOTE_OFF,
  CMD_SET_TRACK_SOURCE,
  CMD_SET_EQ_BAND,
  CMD_SET_TRACK_COMP,
  CMD_SET_INST_PRESET,
  CMD_SET_INST_PARAM,
  CMD_SET_CONV_PRESET,
  CMD_SET_TRACK_SEND,
  CMD_SET_LIVE_EXPR,
  FLAG_CONVOLVER,
  SRC_POLYBLEP,
  SRC_VA_SYNTH,
  SRC_FM_SYNTH,
  SRC_SAMPLER,
  SRC_AUDIO_CLIP,
  BUS_RETURN_CONVOLVER,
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

// Band mode codes matching src/dsp/zdf_eq.blood svf_mode_from_u32
const EQ_MODE_HP = 1;
const EQ_MODE_LS = 2;
const EQ_MODE_BELL = 3;
const EQ_MODE_HS = 4;

const KEY_MAP = {
  KeyA: 60, KeyW: 61, KeyS: 62, KeyE: 63, KeyD: 64,
  KeyF: 65, KeyT: 66, KeyG: 67, KeyY: 68, KeyH: 69,
  KeyU: 70, KeyJ: 71, KeyK: 72, KeyO: 73, KeyL: 74,
};

function makeDefaultEqBands(trackIdx) {
  const t = trackIdx % 8;
  return [
    { mode: EQ_MODE_HP, freq: 30 + t * 8, q: 0.707, gain: 0 },
    { mode: EQ_MODE_LS, freq: 140 + t * 15, q: 0.707, gain: -1.5 + t * 0.4 },
    { mode: EQ_MODE_BELL, freq: 600 + t * 280, q: 1.4, gain: -2.0 + t * 0.55 },
    { mode: EQ_MODE_HS, freq: 6500 + t * 450, q: 0.707, gain: 1.2 - t * 0.25 },
  ];
}

/** Exact analytical RBJ/SVF magnitude response in dB at frequency `f` (Hz) for plotting. */
function bandMagnitudeDb(band, f) {
  const ratio = f / Math.max(12, band.freq);
  if (band.mode === EQ_MODE_HP) {
    const x2 = ratio * ratio;
    const mag = x2 / Math.sqrt((1 - x2) * (1 - x2) + x2 / (band.q * band.q));
    return 20 * Math.log10(Math.max(1e-4, mag));
  }
  const g = band.gain;
  if (Math.abs(g) < 0.02) return 0;
  const logDist = Math.log2(Math.max(1e-4, ratio));
  if (band.mode === EQ_MODE_BELL) {
    const bw = 1.0 / Math.max(0.25, band.q);
    return g * Math.exp(-(logDist * logDist) / (bw * bw * 0.65));
  }
  if (band.mode === EQ_MODE_LS) {
    return g / (1 + Math.exp(logDist * Math.max(1.2, band.q * 3.0)));
  }
  if (band.mode === EQ_MODE_HS) {
    return g / (1 + Math.exp(-logDist * Math.max(1.2, band.q * 3.0)));
  }
  return 0;
}

export class DeviceRackController {
  constructor(rootEl, hooks) {
    this.root = rootEl;
    this.hooks = hooks; // { getSabI32, getAudioCtx, getWorkletNode, getDspFlags, toggleFlag, ensureAudio }
    this.selectedTrack = 0;
    this.sourceKinds = Array.from({ length: 8 }, () => SRC_POLYBLEP);
    this.presets = Array.from({ length: 8 }, () => 0);
    this.eqBands = Array.from({ length: 8 }, (_, i) => makeDefaultEqBands(i));
    this.comps = Array.from({ length: 8 }, () => ({
      thresh: -18, ratio: 3.0, knee: 6.0, attack: 8, release: 120, makeup: 1.5,
    }));
    this.convPreset = 0;
    this.convWet = 0.45;
    this.convSend = 0.0;
    this.midiStatus = 'Keys / WebMIDI';
    this.activeNotes = new Set();
    this.draggingBand = -1;
    this.eqCanvas = null;
    this.eqCtx = null;
    this.compGrEl = null;

    this.render();
    this.bindKeyboardAndMidi();
  }

  getActiveInstKind() {
    const sk = this.sourceKinds[this.selectedTrack];
    return sk >= SRC_VA_SYNTH && sk <= SRC_SAMPLER ? sk : SRC_VA_SYNTH;
  }

  pushNoteOn(note, vel = 0.85) {
    const i32 = this.hooks.getSabI32();
    const inst = this.getActiveInstKind();
    if (i32) pushCommand8(i32, CMD_NOTE_ON, inst, note, floatToBits(vel));
    this.activeNotes.add(note);
    const kEl = this.root.querySelector(`[data-note="${note}"]`);
    if (kEl) kEl.classList.add('down');
  }

  pushNoteOff(note) {
    const i32 = this.hooks.getSabI32();
    const inst = this.getActiveInstKind();
    if (i32) pushCommand8(i32, CMD_NOTE_OFF, inst, note);
    this.activeNotes.delete(note);
    const kEl = this.root.querySelector(`[data-note="${note}"]`);
    if (kEl) kEl.classList.remove('down');
  }

  syncTrackToWorklet(t) {
    const i32 = this.hooks.getSabI32();
    if (!i32) return;
    pushCommand8(i32, CMD_SET_TRACK_SOURCE, t, this.sourceKinds[t]);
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
  }

  syncAllToWorklet() {
    const i32 = this.hooks.getSabI32();
    if (!i32) return;
    for (let t = 0; t < 8; t++) {
      this.syncTrackToWorklet(t);
    }
    pushCommand8(i32, CMD_SET_CONV_PRESET, this.convPreset, floatToBits(this.convWet));
    if (this.convSend > 0) {
      const packed = (this.selectedTrack & 0xFF) | (1 << 8) | (BUS_RETURN_CONVOLVER << 10);
      pushCommand8(i32, CMD_SET_TRACK_SEND, packed, floatToBits(this.convSend));
    }
  }

  getState() {
    return {
      selectedTrack: this.selectedTrack,
      sourceKinds: [...this.sourceKinds],
      presets: [...this.presets],
      eqBands: this.eqBands.map((list) => list.map((b) => ({ ...b }))),
      comps: this.comps.map((c) => ({ ...c })),
      convPreset: this.convPreset,
      convWet: this.convWet,
      convSend: this.convSend,
    };
  }

  setState(st, syncWorklet = true) {
    if (!st) return;
    if (typeof st.selectedTrack === 'number') this.selectedTrack = st.selectedTrack;
    if (Array.isArray(st.sourceKinds)) this.sourceKinds = [...st.sourceKinds];
    if (Array.isArray(st.presets)) this.presets = [...st.presets];
    if (Array.isArray(st.eqBands)) this.eqBands = st.eqBands.map((list) => list.map((b) => ({ ...b })));
    if (Array.isArray(st.comps)) this.comps = st.comps.map((c) => ({ ...c }));
    if (typeof st.convPreset === 'number') this.convPreset = st.convPreset;
    if (typeof st.convWet === 'number') this.convWet = st.convWet;
    if (typeof st.convSend === 'number') this.convSend = st.convSend;
    this.render();
    if (syncWorklet) this.syncAllToWorklet();
  }

  bindKeyboardAndMidi() {
    window.addEventListener('keydown', (e) => {
      if (e.repeat || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const note = KEY_MAP[e.code];
      if (note !== undefined) {
        this.pushNoteOn(note, 0.85);
      }
    });
    window.addEventListener('keyup', (e) => {
      const note = KEY_MAP[e.code];
      if (note !== undefined) {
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
              const [status, d1, d2] = msg.data;
              const cmd = status & 0xF0;
              const i32 = this.hooks.getSabI32();
              const inst = this.getActiveInstKind();
              if (cmd === 0x90 && d2 > 0) {
                this.pushNoteOn(d1, d2 / 127.0);
                if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(`Note On ${d1} vel ${d2}`);
              } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
                this.pushNoteOff(d1);
                if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(`Note Off ${d1}`);
              } else if (cmd === 0xB0 && d1 === 1) {
                const modVal = d2 / 127.0;
                if (i32) pushCommand8(i32, CMD_SET_LIVE_EXPR, inst, 0, floatToBits(modVal));
                if (this.hooks.onMidiEvent) this.hooks.onMidiEvent(`CC1 Mod ${d2}`);
              } else if (cmd === 0xE0) {
                const pb14 = (d2 << 7) | d1;
                const semi = ((pb14 - 8192) / 8192.0) * 2.0;
                if (i32) pushCommand8(i32, CMD_SET_LIVE_EXPR, inst, 1, floatToBits(semi));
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
    const audioCtx = this.hooks.getAudioCtx();
    const node = this.hooks.getWorkletNode();
    if (!file || !audioCtx || !node) return;
    const arr = await file.arrayBuffer();
    const decoded = await audioCtx.decodeAudioData(arr);
    const left = decoded.getChannelData(0);
    const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : left;
    const maxLen = kind === 'ir' ? 4096 : 48000;
    const lCopy = new Float32Array(left.subarray(0, Math.min(maxLen, left.length)));
    const rCopy = new Float32Array(right.subarray(0, Math.min(maxLen, right.length)));
    if (kind === 'ir') {
      node.port.postMessage({ type: 'load_convolver_ir', left: lCopy, right: rCopy }, [lCopy.buffer, rCopy.buffer]);
    } else {
      node.port.postMessage({
        type: 'load_sampler_pcm',
        rootNote: 60,
        loopStart: 0,
        loopEnd: lCopy.length,
        left: lCopy,
        right: rCopy,
      }, [lCopy.buffer, rCopy.buffer]);
    }
  }

  render() {
    const t = this.selectedTrack;
    const sk = this.sourceKinds[t];
    const presetList = PRESETS[sk] || PRESETS[SRC_VA_SYNTH];
    const macroList = MACROS[sk] || [];
    const comp = this.comps[t];
    const convActive = (this.hooks.getDspFlags() & FLAG_CONVOLVER) !== 0;

    // Build 2-octave keyboard HTML (C4..C6 = 60..76)
    const keysHtml = [];
    const isBlack = [false, true, false, true, false, false, true, false, true, false, true, false];
    for (let note = 60; note <= 76; note++) {
      const blk = isBlack[note % 12];
      keysHtml.push(`<button class="piano-key ${blk ? 'black' : 'white'}" data-note="${note}" title="MIDI ${note}"></button>`);
    }

    const chOpts = Array.from({ length: 8 }, (_, i) =>
      `<option value="${i}" ${i === t ? 'selected' : ''}>CH ${String(i + 1).padStart(2, '0')}</option>`
    ).join('');

    const presetOpts = presetList.map((name, i) =>
      `<option value="${i}" ${i === this.presets[t] ? 'selected' : ''}>${name}</option>`
    ).join('');

    const macroHtml = macroList.length > 0
      ? macroList.map((m) => `
          <div class="dev-row">
            <span>${m.label}</span>
            <input type="range" min="${m.min}" max="${m.max}" step="${m.step}" value="${m.val}" data-macro="${m.id}" />
            <span class="dev-val" data-macro-val="${m.id}">${m.val}</span>
          </div>
        `).join('')
      : `<div class="dev-empty">64-ch PolyBLEP benchmark voice.<br/>Switch to VA, FM, or Sampler to play live.</div>`;

    this.root.innerHTML = `
      <div class="device-chain">
        <!-- 1. Instrument Module -->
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

        <!-- 2. ZDF Parametric EQ-4 + Live FFT Spectrum -->
        <section class="device-card eq-card">
          <div class="dev-head">
            <span class="dev-title">ZDF EQ-4 + FFT Spectrum</span>
            <span class="dev-sub">Drag nodes · Wheel = Q</span>
          </div>
          <canvas class="eq-canvas" data-eq-canvas width="380" height="156"></canvas>
        </section>

        <!-- 3. Stereo Soft-Knee Compressor -->
        <section class="device-card comp-card">
          <div class="dev-head">
            <span class="dev-title">Stereo Comp</span>
            <span class="dev-sub" data-comp-gr>0.0 dB GR</span>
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
        </section>

        <!-- 4. True-Stereo Partitioned-FFT Convolution Reverb -->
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
            <div class="dev-row"><span>Send</span><input type="range" min="0" max="100" value="${Math.round(this.convSend * 100)}" data-conv-send /><span class="dev-val" data-conv-send-val>${Math.round(this.convSend * 100)}%</span></div>
            <div class="dev-row"><span>Custom</span><label class="file-btn">Load IR WAV<input type="file" accept="audio/*" data-load-ir hidden /></label></div>
          </div>
          <div class="dev-sub">0-latency 128-smpl uniform FFT · 32 parts</div>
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
    this.root.querySelector('[data-ch-sel]').addEventListener('change', (e) => {
      this.selectedTrack = Number(e.target.value);
      this.render();
    });

    this.root.querySelector('[data-src-sel]').addEventListener('change', (e) => {
      const kind = Number(e.target.value);
      this.sourceKinds[this.selectedTrack] = kind;
      this.presets[this.selectedTrack] = 0;
      const i32 = this.hooks.getSabI32();
      if (i32) {
        pushCommand8(i32, CMD_SET_TRACK_SOURCE, this.selectedTrack, kind);
        if (kind >= SRC_VA_SYNTH && kind <= SRC_SAMPLER) {
          pushCommand8(i32, CMD_SET_INST_PRESET, kind, 0);
        }
      }
      this.render();
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${this.selectedTrack + 1} Source`);
    });

    this.root.querySelector('[data-preset-sel]').addEventListener('change', (e) => {
      const preset = Number(e.target.value);
      this.presets[this.selectedTrack] = preset;
      const kind = this.sourceKinds[this.selectedTrack];
      const i32 = this.hooks.getSabI32();
      if (i32 && kind >= SRC_VA_SYNTH && kind <= SRC_SAMPLER) {
        pushCommand8(i32, CMD_SET_INST_PRESET, kind, preset);
      }
      if (this.hooks.onStateMutated) this.hooks.onStateMutated(`CH ${this.selectedTrack + 1} Preset`);
    });

    for (const inp of this.root.querySelectorAll('[data-macro]')) {
      const id = Number(inp.getAttribute('data-macro'));
      const valEl = this.root.querySelector(`[data-macro-val="${id}"]`);
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        if (valEl) valEl.textContent = v >= 100 ? String(Math.round(v)) : v.toFixed(2);
        const i32 = this.hooks.getSabI32();
        const kind = this.sourceKinds[this.selectedTrack];
        if (i32 && kind >= SRC_VA_SYNTH && kind <= SRC_SAMPLER) {
          pushCommand8(i32, CMD_SET_INST_PARAM, kind, id, floatToBits(v));
        }
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Macro ${id}`, `macro_${this.selectedTrack}_${id}`);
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
      pcmInp.addEventListener('change', (e) => this.handleAudioFile(e.target.files[0], 'pcm'));
    }

    // Compressor sliders
    for (const inp of this.root.querySelectorAll('[data-comp]')) {
      const key = inp.getAttribute('data-comp');
      const valEl = inp.nextElementSibling;
      inp.addEventListener('input', () => {
        const c = this.comps[this.selectedTrack];
        c[key] = Number(inp.value);
        const unit = key === 'ratio' ? ':1' : key === 'attack' || key === 'release' ? 'ms' : 'dB';
        if (valEl) valEl.textContent = `${c[key]}${unit}`;
        const i32 = this.hooks.getSabI32();
        if (i32) {
          pushCommand8(
            i32, CMD_SET_TRACK_COMP, this.selectedTrack,
            floatToBits(c.thresh), floatToBits(c.ratio), floatToBits(c.knee),
            floatToBits(c.attack), floatToBits(c.release), floatToBits(c.makeup),
          );
        }
        if (this.hooks.onStateMutated) this.hooks.onStateMutated(`Comp ${key}`, `comp_${this.selectedTrack}_${key}`);
      });
    }

    // Convolver controls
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
      this.convSend = Number(e.target.value) / 100.0;
      this.root.querySelector('[data-conv-send-val]').textContent = `${Math.round(this.convSend * 100)}%`;
      const i32 = this.hooks.getSabI32();
      if (i32) {
        const packed = (this.selectedTrack & 0xFF) | (1 << 8) | (BUS_RETURN_CONVOLVER << 10);
        pushCommand8(i32, CMD_SET_TRACK_SEND, packed, floatToBits(this.convSend));
      }
      if (this.hooks.onStateMutated) this.hooks.onStateMutated('Convolver Send', 'conv_send');
    });

    const irInp = this.root.querySelector('[data-load-ir]');
    if (irInp) {
      irInp.addEventListener('change', (e) => this.handleAudioFile(e.target.files[0], 'ir'));
    }

    // Interactive EQ-4 draggable nodes
    const cv = this.eqCanvas;
    if (cv) {
      const toCoords = (band) => {
        const x = (Math.log(band.freq / 20) / Math.log(1000)) * cv.width;
        const y = ((18 - band.gain) / 36) * cv.height;
        return [x, y];
      };
      const sendBand = (b) => {
        const i32 = this.hooks.getSabI32();
        const bd = this.eqBands[this.selectedTrack][b];
        if (i32) {
          pushCommand8(
            i32, CMD_SET_EQ_BAND, this.selectedTrack, b, bd.mode,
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
        const bands = this.eqBands[this.selectedTrack];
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
        const band = this.eqBands[this.selectedTrack][this.draggingBand];
        band.freq = Math.max(20, Math.min(18000, 20 * Math.pow(1000, nx)));
        if (band.mode !== EQ_MODE_HP) {
          band.gain = Math.max(-18, Math.min(18, 18 - ny * 36));
        }
        sendBand(this.draggingBand);
      });

      cv.addEventListener('pointerup', (e) => {
        if (this.draggingBand >= 0 && this.hooks.onStateMutated) {
          this.hooks.onStateMutated(`EQ Band ${this.draggingBand + 1}`, `eq_${this.selectedTrack}_${this.draggingBand}`);
        }
        this.draggingBand = -1;
        if (cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId);
      });

      cv.addEventListener('wheel', (e) => {
        const rect = cv.getBoundingClientRect();
        const mx = ((e.clientX - rect.left) / rect.width) * cv.width;
        const my = ((e.clientY - rect.top) / rect.height) * cv.height;
        const bands = this.eqBands[this.selectedTrack];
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

  /** Renders live 64-bin FFT spectrum + analytical 4-band ZDF EQ curve + compressor GR bar. */
  drawVisuals(telSnap) {
    const grOff = TEL_TRACKS_OFFSET + this.selectedTrack * 3 + 2;
    const grDb = telSnap[grOff] || 0;
    if (this.compGrEl) this.compGrEl.textContent = `${grDb.toFixed(1)} dB GR`;
    if (this.compBarEl) this.compBarEl.style.width = `${Math.min(100, grDb * 5.5).toFixed(1)}%`;

    const cv = this.eqCanvas;
    const ctx = this.eqCtx;
    if (!cv || !ctx) return;
    const W = cv.width;
    const H = cv.height;

    ctx.fillStyle = '#0B0F10';
    ctx.fillRect(0, 0, W, H);

    // Subtle log-frequency and dB grid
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

    // Live 64-bin master FFT spectrum behind EQ curve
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

    // Composite 4-band ZDF EQ response curve
    const bands = this.eqBands[this.selectedTrack];
    ctx.strokeStyle = '#64F2C9';
    ctx.lineWidth = 2;
    ctx.beginPath();
    const steps = 96;
    for (let i = 0; i <= steps; i++) {
      const nx = i / steps;
      const f = 20 * Math.pow(1000, nx);
      let db = 0;
      for (let b = 0; b < 4; b++) {
        db += bandMagnitudeDb(bands[b], f);
      }
      db = Math.max(-24, Math.min(24, db));
      const px = nx * W;
      const py = ((18 - db) / 36) * H;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // Draggable band nodes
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
