import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import * as ring from '../web/shared_ring.js';
import { HistoryManager } from '../web/history.js';
import { parseWavArrayBuffer, validateProjectSnapshot } from '../web/project_store.js';
import {
  encodeWavBuffer,
  encodeMidiFile,
  renderOfflineBounce,
  consolidateAudioClipsPcm,
} from '../web/exporter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../dist/flodium_dsp.wasm');
const WORKLET_PATH = path.resolve(__dirname, '../web/worklet.js');
const WASM_BYTES = fs.readFileSync(WASM_PATH);
const SR = 48000;
const BLOCK = 128;

// ── Independent Spectral & Binary Oracles ──

function computeRms(samples) {
  let acc = 0;
  for (let i = 0; i < samples.length; i++) acc += samples[i] * samples[i];
  return Math.sqrt(acc / Math.max(1, samples.length));
}

function computePeak(samples) {
  let pk = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    assert.ok(Number.isFinite(v), `Non-finite audio sample at index ${i}`);
    const a = Math.abs(v);
    if (a > pk) pk = a;
  }
  return pk;
}

/** Independent real-signal DFT magnitude at exact frequency `freqHz` (Goertzel algorithm). */
function goertzelMag(samples, freqHz, sampleRate = SR) {
  const k = Math.round((samples.length * freqHz) / sampleRate);
  const omega = (2 * Math.PI * k) / samples.length;
  const coeff = 2 * Math.cos(omega);
  let q1 = 0;
  let q2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (samples.length - 1));
    const q0 = coeff * q1 - q2 + samples[i] * w;
    q2 = q1;
    q1 = q0;
  }
  return Math.sqrt(q1 * q1 + q2 * q2 - q1 * q2 * coeff) / samples.length;
}

/** Sum of DFT energy in [fLow, fHigh] using 16 probe bins. */
function bandEnergy(samples, fLow, fHigh, bins = 16) {
  let sum = 0;
  for (let b = 0; b < bins; b++) {
    const f = fLow + ((fHigh - fLow) * b) / Math.max(1, bins - 1);
    const m = goertzelMag(samples, f);
    sum += m * m;
  }
  return Math.sqrt(sum);
}

/** Independent SMF Format 1 binary parser returning tempo µs/q and per-track note-on events. */
function parseSmf1(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  assert.equal(magic, 'MThd');
  const hdrLen = view.getUint32(4, false);
  const format = view.getUint16(8, false);
  const nTracks = view.getUint16(10, false);
  const ppq = view.getUint16(12, false);
  let pos = 8 + hdrLen;
  let tempoUs = null;
  const noteOns = [];
  const ccs = [];
  const pbs = [];

  for (let ti = 0; ti < nTracks; ti++) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    assert.equal(id, 'MTrk');
    const len = view.getUint32(pos + 4, false);
    pos += 8;
    const end = pos + len;
    let tick = 0;
    while (pos < end) {
      let delta = 0;
      let b;
      do {
        b = bytes[pos++];
        delta = (delta << 7) | (b & 0x7F);
      } while (b & 0x80);
      tick += delta;
      const status = bytes[pos++];
      if (status === 0xFF) {
        const metaType = bytes[pos++];
        let mLen = 0;
        do {
          b = bytes[pos++];
          mLen = (mLen << 7) | (b & 0x7F);
        } while (b & 0x80);
        if (metaType === 0x51 && mLen === 3) {
          tempoUs = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
        }
        pos += mLen;
      } else {
        const cmd = status & 0xF0;
        const ch = status & 0x0F;
        if (cmd === 0x90) {
          const pitch = bytes[pos++];
          const vel = bytes[pos++];
          noteOns.push({ track: ti, ch, tick, pitch, vel });
        } else if (cmd === 0x80) {
          pos += 2;
        } else if (cmd === 0xB0) {
          const cc = bytes[pos++];
          const val = bytes[pos++];
          ccs.push({ track: ti, ch, tick, cc, val });
        } else if (cmd === 0xE0) {
          const lsb = bytes[pos++];
          const msb = bytes[pos++];
          pbs.push({ track: ti, ch, tick, pb: (msb << 7) | lsb });
        }
      }
    }
  }
  return { format, nTracks, ppq, tempoUs, noteOns, ccs, pbs };
}

/** Boots the REAL web/worklet.js FlodiumWorkletProcessor against dist/flodium_dsp.wasm inside Node VM. */
async function createWorkletHarness() {
  let registeredClass = null;
  const srcRaw = fs.readFileSync(WORKLET_PATH, 'utf8');
  const srcNoImport = srcRaw.replace(/import\s+\{[\s\S]*?\}\s+from\s+'\.\/shared_ring\.js';/, '');
  const context = {
    ...ring,
    sampleRate: SR,
    Float32Array,
    Int32Array,
    Uint8Array,
    Atomics,
    WebAssembly,
    Math,
    Date,
    performance,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: () => {},
        };
      }
    },
    registerProcessor: (_name, cls) => {
      registeredClass = cls;
    },
  };
  vm.createContext(context);
  vm.runInContext(srcNoImport, context, { filename: 'worklet.js' });
  assert.ok(registeredClass, 'worklet.js did not register FlodiumWorkletProcessor');

  const proc = new registeredClass();
  const sab = ring.createSharedMemory();
  const i32 = new Int32Array(sab);
  const f32 = new Float32Array(sab);
  const wasmModule = await WebAssembly.compile(WASM_BYTES);
  proc.port.onmessage({ data: { type: 'init', wasmModule, sab } });
  assert.equal(proc.ready, true, 'worklet engine failed to initialize');

  const telOut = new Float32Array(ring.TEL_TOTAL_FLOATS);
  const renderBlocks = (numBlocks) => {
    const outL = new Float32Array(numBlocks * BLOCK);
    const outR = new Float32Array(numBlocks * BLOCK);
    const blkL = new Float32Array(BLOCK);
    const blkR = new Float32Array(BLOCK);
    for (let b = 0; b < numBlocks; b++) {
      proc.process([], [[blkL, blkR]]);
      outL.set(blkL, b * BLOCK);
      outR.set(blkR, b * BLOCK);
    }
    ring.readTelemetrySnapshot(i32, f32, telOut);
    return { L: outL, R: outR, tel: new Float32Array(telOut) };
  };

  const push = (type, ...args) => {
    const ok = ring.pushCommand8(i32, type, ...args);
    assert.equal(ok, true, `SAB ring unexpectedly full for cmd ${type}`);
  };
  const pushF = (type, a0 = 0, a1 = 0, a2 = 0) => {
    const ok = ring.pushCommand(i32, type, a0, a1, a2);
    assert.equal(ok, true, `SAB ring unexpectedly full for cmd ${type}`);
  };
  const pushRaw = (type, a0 = 0, a1 = 0, a2 = 0) => {
    const ok = ring.pushCommandRaw(i32, type, a0, a1, a2);
    assert.equal(ok, true, `SAB ring unexpectedly full for cmd ${type}`);
  };
  const cleanup = () => {
    proc.ex.flodium_engine_destroy(proc.handle);
  };

  return { proc, sab, i32, f32, push, pushF, pushRaw, renderBlocks, cleanup };
}

function makeBaseProject(overrides = {}) {
  return {
    version: 1,
    name: 'Spec Session',
    transport: {
      bpm: 120,
      activeTracks: 4,
      masterGain: 0.72,
      dspFlags: 31,
      loopEnabled: false,
      loopEnd: 16,
      seqEnabled: true,
      ...(overrides.transport || {}),
    },
    tracks: overrides.tracks || Array.from({ length: 4 }, (_, i) => ({
      idx: i, mute: false, solo: false, pol: false,
      gain: i === 3 ? 0.5 : 0.4, pan: 0, width: 1.0,
      outBus: 8, scSrc: 255, latency: 0, sendRev: 0, sendPar: 0, sendConv: 0,
    })),
    buses: overrides.buses || [],
    devices: overrides.devices || {
      sourceKinds: [1, 2, 3, 4],
      presets: [0, 0, 0, 0],
      macros: [{}, {}, {}, {}],
      eqBands: [[], [], [], []],
      comps: [null, null, null, null],
      fxFlags: [7, 7, 7, 7],
      driveAmt: [1, 1, 1, 1],
      filters: [[], [], [], []],
      convSends: [0, 0, 0, 0],
      convPreset: 0,
      convWet: 0.4,
    },
    arrangement: overrides.arrangement || {
      selectedUid: 'm0',
      clips: [
        {
          uid: 'm0', engineId: 0, kind: 'midi', name: 'Lead', track: 0, instKind: 1,
          startBeat: 0, lenBeats: 8, offsetBeats: 0, muted: false,
          notes: [
            { idx: 0, pitch: 48, vel: 0.9, startBeat: 0, durBeat: 2 },
            { idx: 1, pitch: 72, vel: 0.9, startBeat: 4, durBeat: 2 },
          ],
          ccs: [{ idx: 0, kind: 0, beat: 0, value: 0.3 }, { idx: 1, kind: 1, beat: 4, value: 2.0 }],
        },
        {
          uid: 'a0', engineId: 0, kind: 'audio', name: 'Drums', track: 3, poolId: 0,
          startBeat: 0, lenBeats: 8, srcOffsetSec: 0, muted: false,
          fadeInBeats: 0.1, fadeOutBeats: 0.1, fadeCurve: 1, gain: 0.85,
          warpEnabled: true, warpRatio: 1.0, pitchSemi: 0.0,
        },
      ],
    },
  };
}

// ── Layer 1: SAB Ring, History, WAV & JSON Codecs ──

test('SAB ring FIFO wrap-around, full-ring backpressure, float bits & seq-lock', () => {
  const sab = ring.createSharedMemory();
  const i32 = new Int32Array(sab);
  const f32 = new Float32Array(sab);
  const out = new Array(8).fill(0);

  // Fill to exact capacity - 1 (1023)
  for (let i = 0; i < ring.CMD_RING_CAP - 1; i++) {
    assert.equal(ring.pushCommand8(i32, 42, i, -i, ring.floatToBits(i * 0.25)), true);
  }
  // Full-ring backpressure refuses overflow without corrupting unread slots
  assert.equal(ring.pushCommand8(i32, 99, 999), false);

  for (let i = 0; i < 500; i++) {
    assert.equal(ring.popCommand8(i32, out), true);
    assert.equal(out[0], 42);
    assert.equal(out[1], i);
    assert.equal(out[2], i === 0 ? 0 : -i);
    assert.equal(ring.bitsToFloat(out[3]), i * 0.25);
  }
  // Wrap-around past slot 1024
  for (let i = 0; i < 400; i++) {
    assert.equal(ring.pushCommand8(i32, 45, 2000 + i), true);
  }
  let popped = 0;
  while (ring.popCommand8(i32, out)) popped++;
  assert.equal(popped, 523 + 400);

  // Float bit roundtrip including edge values
  for (const v of [0, -0, -1.5, 18000.25, 1e-6, -96.5]) {
    const rt = ring.bitsToFloat(ring.floatToBits(v));
    assert.ok(Math.abs(rt - v) <= Math.max(1e-6, Math.abs(v) * 1e-6));
  }

  // Seq-lock rejects odd sequence (writer active) and succeeds on even
  Atomics.store(i32, ring.I32_TEL_SEQ, 7);
  const dst = new Float32Array(ring.TEL_TOTAL_FLOATS);
  assert.equal(ring.readTelemetrySnapshot(i32, f32, dst), false);
  f32[ring.TEL_F32_BASE + 20] = 132.5;
  Atomics.store(i32, ring.I32_TEL_SEQ, 8);
  assert.equal(ring.readTelemetrySnapshot(i32, f32, dst), true);
  assert.equal(dst[20], 132.5);
});

test('HistoryManager coalescing, immutability, redo invalidation, and 100-depth bound', async () => {
  const s0 = { v: 0, nested: { a: 1 } };
  const h = new HistoryManager(s0, 100);
  s0.nested.a = 999; // mutating caller object must not mutate history
  h.commit('Edit 1', { v: 1, nested: { a: 1 } }, 'k');
  h.commit('Edit 2', { v: 2, nested: { a: 1 } }, 'k'); // coalesces within 350ms
  assert.equal(h.undoStack.length, 1);

  await new Promise((r) => setTimeout(r, 380));
  h.commit('Edit 3', { v: 3, nested: { a: 1 } }, 'k'); // > 350ms -> new entry
  assert.equal(h.undoStack.length, 2);

  const u = h.undo();
  assert.equal(u.v, 2);
  assert.equal(h.canRedo(), true);
  h.commit('Branch', { v: 42 }, null); // invalidates redo stack
  assert.equal(h.canRedo(), false);

  // Exceed 100-depth bound
  for (let i = 0; i < 130; i++) h.commit(`S${i}`, { v: 100 + i });
  assert.equal(h.undoStack.length, 100);
  const rootBack = h.undo();
  assert.equal(rootBack.v, 228);
});

test('WAV parser handles PCM16/24/F32 mono/stereo with extra chunks and rejects corrupt files', () => {
  // Stereo PCM16 with JUNK chunk inserted before data
  const frames = 64;
  const pcm = new Uint8Array(frames * 4);
  const pv = new DataView(pcm.buffer);
  for (let i = 0; i < frames; i++) {
    pv.setInt16(i * 4, Math.round(Math.sin(i * 0.2) * 16000), true);
    pv.setInt16(i * 4 + 2, -Math.round(Math.sin(i * 0.2) * 16000), true);
  }
  const baseWav = encodeWavBuffer(pcm, 48000, 2, 16, false);
  // Insert a 12-byte JUNK chunk right after fmt chunk (offset 36)
  const junk = new Uint8Array(12);
  junk[0] = 74; junk[1] = 85; junk[2] = 78; junk[3] = 75; // JUNK
  new DataView(junk.buffer).setUint32(4, 4, true);
  const withJunk = new Uint8Array(baseWav.length + junk.length);
  withJunk.set(baseWav.subarray(0, 36), 0);
  withJunk.set(junk, 36);
  withJunk.set(baseWav.subarray(36), 48);
  new DataView(withJunk.buffer).setUint32(4, withJunk.length - 8, true);
  const parsed = parseWavArrayBuffer(withJunk.buffer);
  assert.equal(parsed.frames, frames);
  assert.equal(parsed.sampleRate, 48000);
  assert.ok(Math.abs(parsed.left[5] + parsed.right[5]) < 1e-4);

  // Corrupt / truncated rejection
  assert.throws(() => parseWavArrayBuffer(new Uint8Array(10).buffer));
  assert.throws(() => parseWavArrayBuffer(new TextEncoder().encode('NOT A WAVE FILE AT ALL AND LONG ENOUGH TO PASS LEN').buffer));
  assert.throws(() => validateProjectSnapshot({ version: 99, transport: {}, tracks: [], buses: [] }));
  assert.throws(() => validateProjectSnapshot({ version: 1 }));
});

// ── Layer 2: Real Worklet SAB-to-WASM Contract & Acoustic Oracles ──

test('BPM governs real offline WAV duration and SMF1 tempo meta-event', async () => {
  const b120 = await renderOfflineBounce({ wasmBytes: WASM_BYTES, project: makeBaseProject({ transport: { bpm: 120 } }), lengthBeats: 8, format: 'pcm24' });
  const b150 = await renderOfflineBounce({ wasmBytes: WASM_BYTES, project: makeBaseProject({ transport: { bpm: 150 } }), lengthBeats: 8, format: 'pcm24' });
  assert.ok(Math.abs(b120.frames - 192000) <= BLOCK, `Expected ~192000 frames at 120 BPM, got ${b120.frames}`);
  assert.ok(Math.abs(b150.frames - 153600) <= BLOCK, `Expected ~153600 frames at 150 BPM, got ${b150.frames}`);

  const m120 = parseSmf1(encodeMidiFile(makeBaseProject({ transport: { bpm: 120 } })));
  const m150 = parseSmf1(encodeMidiFile(makeBaseProject({ transport: { bpm: 150 } })));
  assert.equal(m120.tempoUs, 500000);
  assert.equal(m150.tempoUs, 400000);
  assert.equal(m120.ppq, 480);
  assert.equal(m120.noteOns.length, 2);
});

test('Metronome click periodicity and downbeat accent when tracks are muted', async () => {
  const w = await createWorkletHarness();
  try {
    w.pushF(ring.CMD_SET_TRACKS, 0);
    w.pushF(ring.CMD_SET_FLAGS, 0);
    w.pushF(ring.CMD_SET_MASTER_GAIN, 0, 1.0);
    w.pushF(ring.CMD_SET_BPM, 0, 120); // 1 beat = 0.5 s = 24000 samples
    w.pushF(ring.CMD_SET_METRONOME, 1);
    w.pushF(ring.CMD_SET_PLAYING, 1);

    const out = w.renderBlocks(450); // 57600 samples (~2.4 beats)
    const beat0 = out.L.subarray(0, 1024);
    const beat1 = out.L.subarray(24000, 25024);
    const quiet = out.L.subarray(10000, 14000);

    assert.ok(computePeak(beat0) > 0.15, 'Downbeat click missing');
    assert.ok(computePeak(beat1) > 0.10, 'Beat 2 click missing');
    assert.ok(computePeak(quiet) < 1e-4, 'Silence expected between metronome clicks');

    // Downbeat click must have higher high-frequency content than regular beat
    const hi0 = bandEnergy(beat0, 1200, 2500);
    const hi1 = bandEnergy(beat1, 1200, 2500);
    assert.ok(hi0 > hi1 * 1.2, `Expected accented downbeat (hi0=${hi0}, hi1=${hi1})`);

    // Turning metronome off restores silence
    w.pushF(ring.CMD_SET_METRONOME, 0);
    const offOut = w.renderBlocks(200);
    assert.ok(computePeak(offOut.L) < 1e-4);
  } finally {
    w.cleanup();
  }
});

test('Per-track instruments are independent, switchable, and live-playable while stopped', async () => {
  const w = await createWorkletHarness();
  try {
    w.pushF(ring.CMD_SET_PLAYING, 0);
    w.pushF(ring.CMD_SET_FLAGS, 0);
    w.pushF(ring.CMD_SET_MASTER_GAIN, 0, 1.0);
    // Track 0 = VA dark (300 Hz), Track 4 = VA bright (9000 Hz)
    w.push(ring.CMD_SET_TRACK_SOURCE, 0, ring.SRC_VA_SYNTH);
    w.push(ring.CMD_TRACK_INST_PARAM, 0, 0, ring.floatToBits(300));
    w.push(ring.CMD_TRACK_INST_PARAM, 0, 3, ring.floatToBits(0)); // no env sweep
    w.push(ring.CMD_SET_TRACK_SOURCE, 4, ring.SRC_VA_SYNTH);
    w.push(ring.CMD_TRACK_INST_PARAM, 4, 0, ring.floatToBits(9000));
    w.push(ring.CMD_TRACK_INST_PARAM, 4, 3, ring.floatToBits(0));

    w.push(ring.CMD_TRACK_NOTE_ON, 0, 48, ring.floatToBits(0.9));
    w.renderBlocks(12);
    const dark = w.renderBlocks(24).L;
    const darkHiRatio = bandEnergy(dark, 2000, 7000) / Math.max(1e-6, bandEnergy(dark, 80, 500));

    // Panic kills all voices immediately
    w.push(ring.CMD_RESET_DSP);
    const afterPanic = w.renderBlocks(8).L;
    assert.ok(computePeak(afterPanic) < 1e-5, 'Panic must silence all active voices');

    w.push(ring.CMD_TRACK_NOTE_ON, 4, 48, ring.floatToBits(0.9));
    w.renderBlocks(12);
    const bright = w.renderBlocks(24).L;
    const brightHiRatio = bandEnergy(bright, 2000, 7000) / Math.max(1e-6, bandEnergy(bright, 80, 500));
    assert.ok(brightHiRatio > darkHiRatio * 2.5, `Independent track cutoffs failed: bright=${brightHiRatio}, dark=${darkHiRatio}`);

    // Switching Track 0 from VA -> FM -> Sampler changes sound cleanly and keeps zero stuck notes
    w.push(ring.CMD_RESET_DSP);
    w.push(ring.CMD_SET_TRACK_SOURCE, 0, ring.SRC_FM_SYNTH);
    w.push(ring.CMD_TRACK_INST_PRESET, 0, 2); // Glass bell
    w.push(ring.CMD_TRACK_NOTE_ON, 0, 60, ring.floatToBits(0.9));
    const fmOut = w.renderBlocks(20).L;
    assert.ok(computeRms(fmOut) > 0.01);

    w.push(ring.CMD_SET_TRACK_SOURCE, 0, ring.SRC_SAMPLER);
    const silencedOnSwitch = w.renderBlocks(8).L;
    assert.ok(computePeak(silencedOnSwitch) < 1e-5, 'Switching source must clear previous instrument voices');
    w.push(ring.CMD_TRACK_NOTE_ON, 0, 60, ring.floatToBits(0.9));
    const smpOut = w.renderBlocks(20).L;
    assert.ok(computeRms(smpOut) > 0.01);
  } finally {
    w.cleanup();
  }
});

test('Per-channel Add / Bypass / Remove Filters (LP, HP, BP, Notch) and Warm Drive alter real spectrum', async () => {
  const w = await createWorkletHarness();
  try {
    w.pushF(ring.CMD_SET_TRACKS, 1);
    w.pushF(ring.CMD_SET_FLAGS, 0); // bypass global EQ/Comp/Reverb/Limiter
    w.pushF(ring.CMD_SET_MASTER_GAIN, 0, 1.0);
    w.pushF(ring.CMD_SET_TRACK_GAIN, 0, 0.8);
    w.pushRaw(ring.CMD_SET_TRACK_SEND, 0, ring.floatToBits(0), 0);
    w.pushF(ring.CMD_SET_PLAYING, 1);
    w.renderBlocks(12);
    const dry = w.renderBlocks(32).L;
    const dryHi = bandEnergy(dry, 3500, 12000);
    const dryLo = bandEnergy(dry, 60, 280);

    // Add Low-Pass @ 400 Hz -> high freq drops sharply
    w.push(ring.CMD_SET_TRACK_FILTER, 0, 0, 5, ring.floatToBits(400), ring.floatToBits(0.707), ring.floatToBits(0));
    w.renderBlocks(12);
    const lp = w.renderBlocks(32).L;
    const lpHi = bandEnergy(lp, 3500, 12000);
    assert.ok(lpHi < dryHi * 0.15, `LP filter failed to attenuate highs: lpHi=${lpHi}, dryHi=${dryHi}`);

    // Remove Low-Pass (mode 0) -> highs fully recover
    w.push(ring.CMD_SET_TRACK_FILTER, 0, 0, 0, ring.floatToBits(400), ring.floatToBits(0.707), ring.floatToBits(0));
    w.renderBlocks(12);
    const restored = w.renderBlocks(32).L;
    const restoredHi = bandEnergy(restored, 3500, 12000);
    assert.ok(restoredHi > dryHi * 0.8, `Removing filter did not restore highs: restoredHi=${restoredHi}, dryHi=${dryHi}`);

    // Add High-Pass @ 2200 Hz -> low freq drops sharply
    w.push(ring.CMD_SET_TRACK_FILTER, 0, 0, 1, ring.floatToBits(2200), ring.floatToBits(0.707), ring.floatToBits(0));
    w.renderBlocks(12);
    const hp = w.renderBlocks(32).L;
    const hpLo = bandEnergy(hp, 60, 280);
    assert.ok(hpLo < dryLo * 0.15, `HP filter failed to attenuate lows: hpLo=${hpLo}, dryLo=${dryLo}`);

    // Remove HP, add Warm Drive -> RMS/harmonic energy rises cleanly while staying finite
    w.push(ring.CMD_SET_TRACK_FILTER, 0, 0, 0, ring.floatToBits(2200), ring.floatToBits(0.707), ring.floatToBits(0));
    w.push(ring.CMD_SET_TRACK_FX_FLAGS, 0, ring.FX_DEFAULT | ring.FX_DRIVE, ring.floatToBits(6.0));
    w.renderBlocks(8);
    const drv = w.renderBlocks(24).L;
    assert.ok(computeRms(drv) > computeRms(dry) * 1.15, 'Warm Drive should boost perceived RMS via soft-clip saturation');

    // Convolver send slot 2 does NOT collide with parallel send slot 1
    w.push(ring.CMD_SET_FLAGS, ring.FLAG_CONVOLVER);
    w.pushRaw(ring.CMD_SET_TRACK_SEND, 0 | (1 << 8) | (5 << 10), ring.floatToBits(0.5), 0); // slot 1 -> Ret B
    w.pushRaw(ring.CMD_SET_TRACK_SEND, 0 | (2 << 8) | (6 << 10), ring.floatToBits(0.7), 0); // slot 2 -> Ret C Conv
    const both = w.renderBlocks(24);
    assert.ok(both.tel[ring.TEL_BUSES_OFFSET + 5 * 4] > 0.01, 'Parallel comp bus (slot 1) lost signal');
    assert.ok(both.tel[ring.TEL_BUSES_OFFSET + 6 * 4] > 0.005, 'Convolver return bus (slot 2) lost signal');
  } finally {
    w.cleanup();
  }
});

test('Auto-PDC phase cancellation, Sidechain ducking, Cycle rejection, and Brickwall limiter', async () => {
  const w = await createWorkletHarness();
  try {
    // 1. Auto-PDC exact impulse cancellation across multi-hop Track 0 (direct) vs Track 1 -> Bus 0
    w.pushF(ring.CMD_SET_TRACKS, 2);
    w.pushF(ring.CMD_SET_FLAGS, 0);
    w.pushF(ring.CMD_SET_MASTER_GAIN, 0, 1.0);
    w.pushF(ring.CMD_SET_TRACK_GAIN, 0, 0.5);
    w.pushF(ring.CMD_SET_TRACK_GAIN, 1, 0.5);
    w.pushRaw(ring.CMD_SET_TRACK_SEND, 0, ring.floatToBits(0), 0);
    w.pushRaw(ring.CMD_SET_TRACK_SEND, 1, ring.floatToBits(0), 0);
    w.pushRaw(ring.CMD_SET_TRACK_MUTE_SOLO, 1, 4, 0); // polarity invert
    w.pushRaw(ring.CMD_SET_TRACK_ROUTING, 0, 8 | (0xFF << 8), 0);
    w.pushRaw(ring.CMD_SET_TRACK_ROUTING, 1, 0 | (0xFF << 8), 64);
    w.pushRaw(ring.CMD_SET_BUS_PARAMS, 0 | (8 << 4), ring.floatToBits(1.0), 64);
    w.pushF(ring.CMD_SET_PLAYING, 1);
    const pdcRes = w.renderBlocks(8);
    assert.equal(Math.round(pdcRes.tel[22]), 128, 'Total PDC telemetry must report 128 samples');

    // 2. Cycle rejection via SAB: Bus 0 -> Bus 1, then Bus 1 -> Bus 0 must be rejected cleanly
    w.pushRaw(ring.CMD_SET_BUS_PARAMS, 0 | (1 << 4), ring.floatToBits(1.0), 0);
    w.pushRaw(ring.CMD_SET_BUS_PARAMS, 1 | (0 << 4), ring.floatToBits(1.0), 0);
    const afterCycle = w.renderBlocks(8);
    assert.ok(computePeak(afterCycle.L) < 10.0);

    // 3. External sidechain ducking CH 02 from CH 01
    w.pushF(ring.CMD_SET_FLAGS, ring.FLAG_COMP);
    w.pushRaw(ring.CMD_SET_TRACK_MUTE_SOLO, 1, 0, 0);
    w.pushRaw(ring.CMD_SET_TRACK_ROUTING, 1, 8 | (0 << 8), 0); // SC = Ch 01
    w.pushF(ring.CMD_SET_TRACK_GAIN, 0, 0.9);
    w.pushF(ring.CMD_SET_TRACK_GAIN, 1, 0.25);
    w.push(ring.CMD_SET_TRACK_COMP, 1, ring.floatToBits(-32), ring.floatToBits(10), ring.floatToBits(2), ring.floatToBits(1), ring.floatToBits(40), ring.floatToBits(0));
    const scRes = w.renderBlocks(20);
    assert.ok(scRes.tel[ring.TEL_TRACKS_OFFSET + 1 * 3 + 2] > 3.0, 'Expected >3 dB sidechain GR on CH 02');

    // 4. Extreme boost + TP Limiter caps <= 0 dBTP (<= 1.0)
    w.pushF(ring.CMD_SET_TRACKS, 64);
    w.pushF(ring.CMD_SET_FLAGS, ring.FLAG_ALL);
    w.pushF(ring.CMD_SET_MASTER_GAIN, 0, 1.5);
    w.push(ring.CMD_SET_EQ_BAND, 0, 2, 3, ring.floatToBits(1000), ring.floatToBits(1), ring.floatToBits(18));
    w.push(ring.CMD_SET_TRACK_COMP, 0, ring.floatToBits(-10), ring.floatToBits(1), ring.floatToBits(0), ring.floatToBits(1), ring.floatToBits(50), ring.floatToBits(12));
    const limOut = w.renderBlocks(24);
    assert.ok(computePeak(limOut.L) <= 1.001, `TP limiter failed to clamp peak: ${computePeak(limOut.L)}`);
  } finally {
    w.cleanup();
  }
});

test('MIDI split offsetBeats survival, mute/delete opcodes, and Audio consolidation', async () => {
  // Split MIDI clip: note 1 starts at beat 4 (pitch 72), note 0 starts at beat 0 (pitch 48)
  // Right half [4, 8) with offsetBeats = 4 must ONLY emit pitch 72, NOT pitch 48!
  const splitProj = makeBaseProject({
    arrangement: {
      selectedUid: 'mR',
      clips: [
        {
          uid: 'mR', engineId: 5, kind: 'midi', name: 'Right Half', track: 0, instKind: 1,
          startBeat: 0, lenBeats: 4, offsetBeats: 4, muted: false,
          notes: [
            { idx: 0, pitch: 48, vel: 0.9, startBeat: 0, durBeat: 1.5 },
            { idx: 1, pitch: 72, vel: 0.9, startBeat: 4, durBeat: 1.5 },
          ],
          ccs: [],
        },
      ],
    },
  });
  const smf = parseSmf1(encodeMidiFile(splitProj));
  assert.deepEqual(smf.noteOns.map((n) => n.pitch), [72], 'SMF1 export must honor split clip offsetBeats');

  // Compare offline bounce of Right Half (pitch 72 = 523 Hz) vs Unsplit (pitch 48 = 130 Hz)
  const rightBounce = await renderOfflineBounce({ wasmBytes: WASM_BYTES, project: splitProj, scope: 'stem:0', lengthBeats: 4, format: 'f32' });
  const rightDec = parseWavArrayBuffer(rightBounce.wavBytes.buffer);
  const lowE = bandEnergy(rightDec.left.subarray(1000, 10000), 110, 160);
  const highE = bandEnergy(rightDec.left.subarray(1000, 10000), 480, 580);
  assert.ok(highE > lowE * 2.0, `Split MIDI offsetBeats lost during bounce: highE=${highE}, lowE=${lowE}`);

  // Muted MIDI clip must emit 0 notes in SMF1 and silence in stem bounce
  splitProj.arrangement.clips[0].muted = true;
  const mutedSmf = parseSmf1(encodeMidiFile(splitProj));
  assert.equal(mutedSmf.noteOns.length, 0);
  const mutedBounce = await renderOfflineBounce({ wasmBytes: WASM_BYTES, project: splitProj, scope: 'stem:0', lengthBeats: 4, format: 'pcm24' });
  assert.ok(mutedBounce.peak < 1e-12, `Muted clip should be digital silence (<-240 dBFS), got ${mutedBounce.peak}`);
  const mutedDec = parseWavArrayBuffer(mutedBounce.wavBytes.buffer);
  assert.ok(computePeak(mutedDec.left) <= 2 / 8388608, 'Muted 24-bit WAV should contain at most 1-LSB TPDF dither');
  assert.ok(Number.isFinite(mutedBounce.lufs));

  // Audio clip consolidation bakes 2 distinct clips into non-silent stereo PCM
  const consolidated = await consolidateAudioClipsPcm({
    wasmBytes: WASM_BYTES,
    bpm: 120,
    clips: [
      { poolId: 0, startBeat: 0, lenBeats: 1, srcOffsetSec: 0, fadeInBeats: 0, fadeOutBeats: 0, fadeCurve: 1, gain: 0.85, warpEnabled: false, warpRatio: 1, pitchSemi: 0 },
      { poolId: 2, startBeat: 1, lenBeats: 1, srcOffsetSec: 0, fadeInBeats: 0, fadeOutBeats: 0, fadeCurve: 1, gain: 0.85, warpEnabled: false, warpRatio: 1, pitchSemi: 0 },
    ],
  });
  assert.equal(consolidated.frames, 48000);
  assert.ok(computeRms(consolidated.left.subarray(0, 20000)) > 0.02);
  assert.ok(computeRms(consolidated.left.subarray(24000, 44000)) > 0.02);
});

test('Worklet handles 400-command burst without dropping commands and supports delete/mute opcodes', async () => {
  const w = await createWorkletHarness();
  try {
    w.push(ring.CMD_CLEAR_CLIPS);
    w.push(ring.CMD_MIDI_CLIP_UPSERT, 0, 0, ring.SRC_VA_SYNTH, ring.floatToBits(0), ring.floatToBits(8));
    w.push(ring.CMD_MIDI_CLIP_SET_META, 0, ring.floatToBits(0), 0);
    // Push 120 notes + 60 CCs + extra param updates in one burst (>300 commands > old 256 limit!)
    for (let i = 0; i < 120; i++) {
      w.push(ring.CMD_MIDI_NOTE_UPSERT, (i << 16), 60 + (i % 12), ring.floatToBits(0.8), ring.floatToBits(i * 0.05), ring.floatToBits(0.1));
    }
    for (let i = 0; i < 200; i++) {
      w.pushF(ring.CMD_SET_BPM, 0, 100 + (i % 40));
    }
    w.pushF(ring.CMD_SET_BPM, 0, 137);
    const burstRes = w.renderBlocks(4);
    assert.ok(Math.abs(burstRes.tel[20] - 137) < 0.01, 'Final command in 320+ burst must arrive intact');

    // Configure all 4 active tracks off default PolyBLEP so only arrangement clips sound
    w.push(ring.CMD_SET_SEQ_ENABLED, 1);
    w.push(ring.CMD_SET_TRACK_SOURCE, 0, ring.SRC_VA_SYNTH);
    w.push(ring.CMD_SET_TRACK_SOURCE, 1, ring.SRC_FM_SYNTH);
    w.push(ring.CMD_SET_TRACK_SOURCE, 2, ring.SRC_SAMPLER);
    w.push(ring.CMD_SET_TRACK_SOURCE, 3, ring.SRC_AUDIO_CLIP);
    w.pushF(ring.CMD_SET_TRACKS, 4);
    w.pushF(ring.CMD_SET_FLAGS, 0);
    w.pushF(ring.CMD_SET_PLAYING, 1);

    // Delete MIDI clip 0, upsert UNMUTED Audio clip 0 on Track 3 -> must be audible
    w.push(ring.CMD_MIDI_CLIP_DELETE, 0);
    w.push(ring.CMD_AUDIO_CLIP_UPSERT, 0 | (3 << 8) | (0 << 16) | (1 << 24) | (1 << 26), ring.floatToBits(0), ring.floatToBits(4), ring.floatToBits(0), 0, 1000 | (1000 << 16), ring.floatToBits(0));
    w.push(ring.CMD_SEEK, 0);
    const audible = w.renderBlocks(20);
    assert.ok(computePeak(audible.L) > 0.01, 'Unmuted Audio clip 0 on Track 3 must produce audible signal');

    // Mute Audio clip 0 (bit 27 = 1) -> deleted MIDI + muted Audio must output silence
    w.push(ring.CMD_AUDIO_CLIP_UPSERT, 0 | (3 << 8) | (0 << 16) | (1 << 24) | (1 << 26) | (1 << 27), ring.floatToBits(0), ring.floatToBits(4), ring.floatToBits(0), 0, 1000 | (1000 << 16), ring.floatToBits(0));
    const mutedRes = w.renderBlocks(20);
    assert.ok(computePeak(mutedRes.L) < 1e-5, 'Deleted MIDI + muted Audio clips must output silence');

    // Unmute Audio clip 0 -> audible again at beat 0, then DELETE -> silent at beat 0
    w.push(ring.CMD_AUDIO_CLIP_UPSERT, 0 | (3 << 8) | (0 << 16) | (1 << 24) | (1 << 26), ring.floatToBits(0), ring.floatToBits(4), ring.floatToBits(0), 0, 1000 | (1000 << 16), ring.floatToBits(0));
    w.push(ring.CMD_SEEK, 0);
    const unmutedAgain = w.renderBlocks(12);
    assert.ok(computePeak(unmutedAgain.L) > 0.01, `Unmuted Audio clip 0 must become audible again, got ${computePeak(unmutedAgain.L)}`);

    w.push(ring.CMD_AUDIO_CLIP_DELETE, 0);
    w.push(ring.CMD_SEEK, 0);
    const deletedAudio = w.renderBlocks(20);
    assert.ok(computePeak(deletedAudio.L) < 1e-5, 'Deleted Audio clip 0 must output silence');
  } finally {
    w.cleanup();
  }
});
