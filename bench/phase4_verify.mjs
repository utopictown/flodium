import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { HistoryManager } from '../web/history.js';
import { parseWavArrayBuffer } from '../web/project_store.js';
import { encodeMidiFile, renderOfflineBounce } from '../web/exporter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, '../dist/flodium_dsp.wasm');

function makeSampleProject() {
  return {
    version: 1,
    name: 'Phase4 Bounce Check',
    transport: {
      bpm: 124,
      activeTracks: 4,
      masterGain: 0.72,
      dspFlags: 31,
      loopEnabled: false,
      loopEnd: 16,
      seqEnabled: true,
    },
    tracks: Array.from({ length: 4 }, (_, i) => ({
      idx: i,
      mute: false,
      solo: false,
      pol: false,
      gain: i === 3 ? 0.45 : 0.35,
      pan: -0.3 + i * 0.2,
      width: 1.0,
      outBus: 8,
      scSrc: 255,
      latency: 0,
      sendRev: 0.2,
      sendPar: 0.0,
    })),
    buses: [],
    devices: {
      sourceKinds: [1, 2, 3, 4],
      presets: [0, 0, 0, 0],
      eqBands: [[], [], [], []],
      comps: [null, null, null, null],
      convPreset: 0,
      convWet: 0.35,
      convSend: 0.2,
    },
    arrangement: {
      selectedUid: 'm0',
      clips: [
        {
          uid: 'm0', engineId: 0, kind: 'midi', name: 'VA Bass',
          track: 0, instKind: 1, startBeat: 0, lenBeats: 16, offsetBeats: 0,
          notes: [38, 38, 41, 43, 45, 43, 41, 40].map((pitch, i) => ({
            idx: i, pitch, vel: 0.85, startBeat: i * 2.0, durBeat: 1.5,
          })),
          ccs: [{ idx: 0, kind: 0, beat: 0, value: 0.3 }, { idx: 1, kind: 1, beat: 4, value: 1.5 }],
        },
        {
          uid: 'm1', engineId: 1, kind: 'midi', name: 'FM Chords',
          track: 1, instKind: 2, startBeat: 0, lenBeats: 16, offsetBeats: 0,
          notes: [62, 65, 69, 72].map((pitch, i) => ({
            idx: i, pitch, vel: 0.7, startBeat: 0, durBeat: 7.5,
          })),
          ccs: [{ idx: 0, kind: 0, beat: 0, value: 0.25 }, { idx: 1, kind: 0, beat: 8, value: 0.85 }],
        },
        {
          uid: 'm2', engineId: 2, kind: 'midi', name: 'Sampler Motif',
          track: 2, instKind: 3, startBeat: 0, lenBeats: 8, offsetBeats: 0,
          notes: [74, 77, 81, 79].map((pitch, i) => ({
            idx: i, pitch, vel: 0.75, startBeat: i * 1.5, durBeat: 0.8,
          })),
          ccs: [],
        },
        {
          uid: 'a0', engineId: 0, kind: 'audio', name: 'Drum Groove',
          track: 3, poolId: 0, startBeat: 0, lenBeats: 16, srcOffsetSec: 0,
          fadeInBeats: 0.25, fadeOutBeats: 0.25, fadeCurve: 1, gain: 0.85,
          warpEnabled: true, warpRatio: 1.15, pitchSemi: 1.0,
        },
      ],
    },
  };
}

function assertWavHeader(bytes, expectedBits, expectedFmtTag) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  assert.equal(riff, 'RIFF');
  assert.equal(wave, 'WAVE');
  assert.equal(view.getUint16(20, true), expectedFmtTag);
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint16(34, true), expectedBits);
  assert.equal(view.getUint32(40, true), bytes.byteLength - 44);
}

async function main() {
  console.log('=== Flodium Phase-4 Persistence, MIDI & Offline Bounce Verifier ===');
  const wasmBytes = fs.readFileSync(wasmPath);
  const project = makeSampleProject();

  // 1. HistoryManager undo/redo/coalesce test
  const hist = new HistoryManager(project, 100);
  const p2 = structuredClone(project); p2.transport.bpm = 130;
  hist.commit('BPM 130', p2, 'bpm');
  const p3 = structuredClone(project); p3.transport.bpm = 132;
  hist.commit('BPM 132', p3, 'bpm'); // coalesces into previous entry
  assert.equal(hist.undoStack.length, 1);
  const p4 = structuredClone(p3); p4.arrangement.clips.push({ ...p3.arrangement.clips[0], uid: 'm9', engineId: 9 });
  hist.commit('Split clip', p4);
  assert.equal(hist.undoStack.length, 2);
  const u1 = hist.undo(); assert.equal(u1.arrangement.clips.length, 4); assert.equal(u1.transport.bpm, 132);
  const u2 = hist.undo(); assert.equal(u2.transport.bpm, 124);
  assert.equal(hist.canUndo(), false);
  const r1 = hist.redo(); assert.equal(r1.transport.bpm, 132);
  console.log('  HistoryManager (coalesce/undo/redo) : PASS');

  // 2. SMF Format 1 MIDI export check
  const midiBytes = encodeMidiFile(project);
  const mthd = String.fromCharCode(midiBytes[0], midiBytes[1], midiBytes[2], midiBytes[3]);
  const mv = new DataView(midiBytes.buffer, midiBytes.byteOffset, midiBytes.byteLength);
  assert.equal(mthd, 'MThd');
  assert.equal(mv.getUint16(8, false), 1);  // Format 1
  assert.equal(mv.getUint16(10, false), 4); // tempo + 3 MIDI clips
  assert.equal(mv.getUint16(12, false), 480);
  console.log(`  SMF1 MIDI Export (4 tracks, 480 PPQ): PASS (${midiBytes.byteLength} bytes)`);

  // 3. Offline bounces: Master PCM24/PCM16/Float32 + Stems 0..3
  const cases = [
    { label: 'Master 24-bit TPDF', scope: 'master', fmt: 'pcm24', bits: 24, tag: 1 },
    { label: 'Master 16-bit Shaped', scope: 'master', fmt: 'pcm16', bits: 16, tag: 1 },
    { label: 'Master 32-bit Float', scope: 'master', fmt: 'f32', bits: 32, tag: 3 },
    { label: 'Stem 0 (VA Synth)', scope: 'stem:0', fmt: 'pcm24', bits: 24, tag: 1 },
    { label: 'Stem 1 (FM Synth)', scope: 'stem:1', fmt: 'pcm24', bits: 24, tag: 1 },
    { label: 'Stem 2 (Sampler)', scope: 'stem:2', fmt: 'pcm24', bits: 24, tag: 1 },
    { label: 'Stem 3 (Audio Warp)', scope: 'stem:3', fmt: 'pcm24', bits: 24, tag: 1 },
  ];

  let minRtSpeed = Infinity;
  for (const c of cases) {
    const res = await renderOfflineBounce({
      wasmBytes,
      project,
      scope: c.scope,
      lengthBeats: 8,
      format: c.fmt,
    });
    assertWavHeader(res.wavBytes, c.bits, c.tag);
    assert.equal(res.heapDelta, 0, `${c.label} leaked WASM heap: ${res.heapDelta}`);
    assert.ok(res.peak > 0.001 && res.peak <= 0.995, `${c.label} peak out of range: ${res.peak}`);
    assert.ok(Number.isFinite(res.lufs), `${c.label} non-finite LUFS`);
    if (res.rtSpeed < minRtSpeed) minRtSpeed = res.rtSpeed;

    // Roundtrip check with our pure-JS WAV decoder on all 3 formats
    const decoded = parseWavArrayBuffer(res.wavBytes.buffer.slice(res.wavBytes.byteOffset, res.wavBytes.byteOffset + res.wavBytes.byteLength));
    assert.equal(decoded.sampleRate, 48000);
    assert.ok(decoded.frames > 4000);

    console.log(
      `  ${c.label.padEnd(22)} : PASS (${(res.wavBytes.byteLength / 1024).toFixed(1)} KiB, ${res.rtSpeed.toFixed(1)}x RT, peak=${res.peak.toFixed(4)}, lufs=${res.lufs.toFixed(1)}, heap=${res.heapDelta} B)`,
    );
  }

  assert.ok(minRtSpeed > 4.0, `Expected offline bounce > 4.0x realtime, got ${minRtSpeed.toFixed(2)}x`);
  console.log(`\nPHASE-4 OFFLINE BOUNCE GATE: PASS (min speed ${minRtSpeed.toFixed(1)}x realtime, 0 B WASM heap delta)`);
}

main().catch((err) => {
  console.error('PHASE-4 VERIFY FAIL:', err);
  process.exit(1);
});
