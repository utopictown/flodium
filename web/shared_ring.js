// Lock-free SharedArrayBuffer ABI between Main Thread (UI/GPU) and AudioWorklet (Blood WASM DSP).
// Phase 2: Transport, Automation, 64-Track + 8-Bus DAG Mixer, Auto-PDC,
//          VA/FM/Sampler Instruments, Live EQ4+FFT, Dynamics, and True-Stereo Convolver.

export const SAB_BYTES = 65536;

// Cache-line aligned Int32 indices (each 64 bytes = 16 i32 slots)
export const I32_CMD_HEAD = 0;   // byte 0   (written by UI, read by Worklet)
export const I32_CMD_TAIL = 16;  // byte 64  (written by Worklet, read by UI)
export const I32_TEL_SEQ = 32;   // byte 128 (odd = writer active, even = consistent snapshot)

// Command ring: 1024 slots * 8 i32s = 8192 i32s = 32768 bytes starting at i32 index 64 (byte 256)
export const CMD_RING_CAP = 1024;
export const CMD_RING_MASK = 1023;
export const CMD_SLOT_WORDS = 8;
export const CMD_RING_I32_BASE = 64;

export const CMD_SET_PLAYING = 1;
export const CMD_SET_TRACKS = 2;
export const CMD_SET_MASTER_GAIN = 3;
export const CMD_SET_FLAGS = 4;
export const CMD_SET_TRACK_GAIN = 5;
export const CMD_SET_TRACK_PAN = 6;
export const CMD_RESET_STATS = 7;
// Phase-1 Commands
export const CMD_SEEK = 8;
export const CMD_SET_BPM = 9;
export const CMD_SET_LOOP = 10;
export const CMD_SET_METRONOME = 11;
export const CMD_SET_AUTO_ENABLED = 12;
export const CMD_SET_TRACK_WIDTH = 13;
export const CMD_SET_TRACK_MUTE_SOLO = 14;
export const CMD_SET_TRACK_ROUTING = 15;
export const CMD_SET_TRACK_SEND = 16;
export const CMD_SET_BUS_PARAMS = 17;
// Phase-2 Commands
export const CMD_NOTE_ON = 18;
export const CMD_NOTE_OFF = 19;
export const CMD_SET_TRACK_SOURCE = 20;
export const CMD_SET_EQ_BAND = 21;
export const CMD_SET_TRACK_COMP = 22;
export const CMD_SET_INST_PRESET = 23;
export const CMD_SET_INST_PARAM = 24;
export const CMD_SET_CONV_PRESET = 25;
// Phase-3 Commands
export const CMD_SET_SEQ_ENABLED = 26;
export const CMD_SET_RECORD_PUNCH = 27;
export const CMD_MIDI_CLIP_UPSERT = 28;
export const CMD_MIDI_CLIP_SPLIT = 29;
export const CMD_MIDI_NOTE_UPSERT = 30;
export const CMD_MIDI_NOTE_DELETE = 31;
export const CMD_MIDI_CC_UPSERT = 32;
export const CMD_MIDI_CLIP_QUANTIZE = 33;
export const CMD_MIDI_CLIP_SCALE_LOCK = 34;
export const CMD_AUDIO_CLIP_UPSERT = 35;
export const CMD_AUDIO_CLIP_SPLIT = 36;
// Phase-4 Commands
export const CMD_SET_LIVE_EXPR = 37;
export const CMD_CLEAR_CLIPS = 38;
export const CMD_RESET_DSP = 39;
// Phase-5 Ableton-Essential Per-Track Commands
export const CMD_SET_TRACK_FX_FLAGS = 40;
export const CMD_SET_TRACK_FILTER = 41;
export const CMD_TRACK_NOTE_ON = 42;
export const CMD_TRACK_NOTE_OFF = 43;
export const CMD_TRACK_INST_PRESET = 44;
export const CMD_TRACK_INST_PARAM = 45;
export const CMD_TRACK_LIVE_EXPR = 46;
export const CMD_MIDI_CLIP_SET_META = 47;
export const CMD_MIDI_CLIP_DELETE = 48;
export const CMD_AUDIO_CLIP_DELETE = 49;

export const FLAG_EQ = 1;
export const FLAG_COMP = 2;
export const FLAG_REVERB = 4;
export const FLAG_LIMITER = 8;
export const FLAG_ALL = 15;
export const FLAG_CONVOLVER = 16;

export const FX_EQ = 1;
export const FX_COMP = 2;
export const FX_FILTERS = 4;
export const FX_DRIVE = 8;
export const FX_DEFAULT = 7;

export const SRC_POLYBLEP = 0;
export const SRC_VA_SYNTH = 1;
export const SRC_FM_SYNTH = 2;
export const SRC_SAMPLER = 3;
export const SRC_AUDIO_CLIP = 4;

export const MAX_AUDIO_POOLS = 8;
export const INST_TRACKS = 16;

export const BUS_MASTER = 8;
export const BUS_RETURN_REVERB = 4;
export const BUS_RETURN_PARALLEL = 5;
export const BUS_RETURN_CONVOLVER = 6;
export const NO_SIDECHAIN = 0xFFFFFFFF;

// Telemetry f32 block starting at byte 33792 (f32 index 8448), total 832 floats:
// Header stats (32 floats):
//   0: lastUs       1: avgUs         2: p99Us          3: maxUs
//   4: budgetPct    5: xruns         6: blocks         7: wasmHeapBytes
//   8: wasmHeapDelta 9: sampleRate  10: activeTracks  11: flags
//  12: playing     13: masterPeakL  14: masterPeakR   15: masterTruePeak
//  16: momentaryLufs 17: limiterGrDb 18: samplePos    19: workletReady
//  20: bpm         21: currentBeats 22: totalPdcSmpl  23: loopEnabled
//  24: metroEnabled 25: soloActive  26: autoEnabled   27: busCount
// Track telemetry (64 * 3 = 192 floats) starting at TEL_F32_BASE + 32
// Bus telemetry (8 * 4 = 32 floats) starting at TEL_F32_BASE + 224
// Stereo oscilloscope (256 L + 256 R = 512 floats) starting at TEL_F32_BASE + 256
// 64-bin master FFT spectrum (64 floats dBFS) starting at TEL_F32_BASE + 768
export const TEL_F32_BASE = 8448;
export const TEL_TRACKS_OFFSET = 32;
export const TEL_BUSES_OFFSET = 224;
export const TEL_SCOPE_L_OFFSET = 256;
export const TEL_SCOPE_R_OFFSET = 512;
export const TEL_SPECTRUM_OFFSET = 768;
export const SPECTRUM_BINS = 64;
export const TEL_TOTAL_FLOATS = 832;
export const SCOPE_SAMPLES = 256;
export const MAX_TRACKS = 64;
export const MAX_BUSES = 8;

const f32Conv = new Float32Array(1);
const i32Conv = new Int32Array(f32Conv.buffer);

export function floatToBits(v) {
  f32Conv[0] = v;
  return i32Conv[0];
}

export function bitsToFloat(b) {
  i32Conv[0] = b;
  return f32Conv[0];
}

export function createSharedMemory() {
  return new SharedArrayBuffer(SAB_BYTES);
}

/** UI-side lock-free SPSC 8-word command push (raw i32s). */
export function pushCommand8(i32, type, w1 = 0, w2 = 0, w3 = 0, w4 = 0, w5 = 0, w6 = 0, w7 = 0) {
  const head = Atomics.load(i32, I32_CMD_HEAD);
  const tail = Atomics.load(i32, I32_CMD_TAIL);
  if (((head + 1) & CMD_RING_MASK) === tail) {
    return false;
  }
  const slot = CMD_RING_I32_BASE + head * CMD_SLOT_WORDS;
  i32[slot] = type | 0;
  i32[slot + 1] = w1 | 0;
  i32[slot + 2] = w2 | 0;
  i32[slot + 3] = w3 | 0;
  i32[slot + 4] = w4 | 0;
  i32[slot + 5] = w5 | 0;
  i32[slot + 6] = w6 | 0;
  i32[slot + 7] = w7 | 0;
  Atomics.store(i32, I32_CMD_HEAD, (head + 1) & CMD_RING_MASK);
  return true;
}

/** Backwards-compatible float-encoded command push. */
export function pushCommand(i32, type, arg0 = 0, arg1Float = 0, arg2Float = 0) {
  return pushCommand8(i32, type, arg0 | 0, floatToBits(arg1Float), floatToBits(arg2Float));
}

/** Backwards-compatible raw integer command push. */
export function pushCommandRaw(i32, type, arg0 = 0, arg1Int = 0, arg2Int = 0) {
  return pushCommand8(i32, type, arg0 | 0, arg1Int | 0, arg2Int | 0);
}

/** Worklet-side lock-free SPSC 8-word command pop into caller scratch array `out` (length >= 8). */
export function popCommand8(i32, out) {
  const tail = Atomics.load(i32, I32_CMD_TAIL);
  const head = Atomics.load(i32, I32_CMD_HEAD);
  if (tail === head) {
    return false;
  }
  const slot = CMD_RING_I32_BASE + tail * CMD_SLOT_WORDS;
  for (let k = 0; k < CMD_SLOT_WORDS; k++) {
    out[k] = i32[slot + k];
  }
  Atomics.store(i32, I32_CMD_TAIL, (tail + 1) & CMD_RING_MASK);
  return true;
}

/** UI-side lock-free seq-lock snapshot into pre-allocated `dst` Float32Array (832 floats). */
export function readTelemetrySnapshot(i32, f32, dst) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const seq1 = Atomics.load(i32, I32_TEL_SEQ);
    if ((seq1 & 1) !== 0) continue;
    for (let i = 0; i < TEL_TOTAL_FLOATS; i++) {
      dst[i] = f32[TEL_F32_BASE + i];
    }
    const seq2 = Atomics.load(i32, I32_TEL_SEQ);
    if (seq1 === seq2) {
      return true;
    }
  }
  return false;
}
