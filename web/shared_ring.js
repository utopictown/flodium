// Lock-free SharedArrayBuffer ABI between Main Thread (UI/GPU) and AudioWorklet (Blood WASM DSP).
// Zero allocations, zero locks, cache-line-aligned Atomics head/tail pointers & seq-locked telemetry.

export const SAB_BYTES = 16384;

// Cache-line aligned Int32 indices (each 64 bytes = 16 i32 slots)
export const I32_CMD_HEAD = 0;   // byte 0   (written by UI, read by Worklet)
export const I32_CMD_TAIL = 16;  // byte 64  (written by Worklet, read by UI)
export const I32_TEL_SEQ = 32;   // byte 128 (odd = writer active, even = consistent snapshot)

// Command ring: 256 slots * 4 i32s = 1024 i32s = 4096 bytes starting at i32 index 64 (byte 256)
export const CMD_RING_CAP = 256;
export const CMD_RING_MASK = 255;
export const CMD_RING_I32_BASE = 64;

export const CMD_SET_PLAYING = 1;
export const CMD_SET_TRACKS = 2;
export const CMD_SET_MASTER_GAIN = 3;
export const CMD_SET_FLAGS = 4;
export const CMD_SET_TRACK_GAIN = 5;
export const CMD_SET_TRACK_PAN = 6;
export const CMD_RESET_STATS = 7;

export const FLAG_EQ = 1;
export const FLAG_COMP = 2;
export const FLAG_REVERB = 4;
export const FLAG_LIMITER = 8;
export const FLAG_ALL = 15;

// Telemetry f32 block starting at byte 4608 (f32 index 1152)
// Header stats (32 floats):
//   0: lastUs       1: avgUs        2: p99Us        3: maxUs
//   4: budgetPct    5: xruns        6: blocks       7: wasmHeapBytes
//   8: wasmHeapDelta 9: sampleRate  10: activeTracks 11: flags
//  12: playing     13: masterPeakL 14: masterPeakR 15: masterTruePeak
//  16: momentaryLufs 17: limiterGrDb 18: samplePos 19: workletReady
// Track telemetry (64 * 3 = 192 floats) starting at TEL_F32_BASE + 32:
//   [peakL, peakR, compGrDb] per track
// Stereo oscilloscope (256 L + 256 R = 512 floats) starting at TEL_F32_BASE + 256
export const TEL_F32_BASE = 1152;
export const TEL_TRACKS_OFFSET = 32;
export const TEL_SCOPE_L_OFFSET = 256;
export const TEL_SCOPE_R_OFFSET = 512;
export const SCOPE_SAMPLES = 256;
export const MAX_TRACKS = 64;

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

/** UI-side lock-free SPSC command push (returns false only if ring is full). */
export function pushCommand(i32, type, arg0 = 0, arg1Float = 0, arg2Float = 0) {
  const head = Atomics.load(i32, I32_CMD_HEAD);
  const tail = Atomics.load(i32, I32_CMD_TAIL);
  if (((head + 1) & CMD_RING_MASK) === tail) {
    return false;
  }
  const slot = CMD_RING_I32_BASE + head * 4;
  i32[slot] = type | 0;
  i32[slot + 1] = arg0 | 0;
  i32[slot + 2] = floatToBits(arg1Float);
  i32[slot + 3] = floatToBits(arg2Float);
  Atomics.store(i32, I32_CMD_HEAD, (head + 1) & CMD_RING_MASK);
  return true;
}

/** Worklet-side lock-free SPSC command pop into caller scratch array `[type, arg0, f1, f2]`. */
export function popCommand(i32, out) {
  const tail = Atomics.load(i32, I32_CMD_TAIL);
  const head = Atomics.load(i32, I32_CMD_HEAD);
  if (tail === head) {
    return false;
  }
  const slot = CMD_RING_I32_BASE + tail * 4;
  out[0] = i32[slot];
  out[1] = i32[slot + 1];
  out[2] = bitsToFloat(i32[slot + 2]);
  out[3] = bitsToFloat(i32[slot + 3]);
  Atomics.store(i32, I32_CMD_TAIL, (tail + 1) & CMD_RING_MASK);
  return true;
}

/** UI-side lock-free seq-lock snapshot into pre-allocated `dst` Float32Array (768 floats). */
export function readTelemetrySnapshot(i32, f32, dst) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const seq1 = Atomics.load(i32, I32_TEL_SEQ);
    if ((seq1 & 1) !== 0) continue;
    for (let i = 0; i < 768; i++) {
      dst[i] = f32[TEL_F32_BASE + i];
    }
    const seq2 = Atomics.load(i32, I32_TEL_SEQ);
    if (seq1 === seq2) {
      return true;
    }
  }
  return false;
}
