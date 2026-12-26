import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, '../dist/flodium_dsp.wasm');

const SAMPLE_RATE = 48000;
const BLOCK_SIZE = 128;
const QUANTUM_US = (BLOCK_SIZE / SAMPLE_RATE) * 1_000_000; // 2666.6667 us
const BUDGET_GATE_PCT = 30.0;
const TELEMETRY_FLOATS = 304;

const FLAG_EQ = 1;
const FLAG_COMP = 2;
const FLAG_REVERB = 4;
const FLAG_LIMITER = 8;
const FLAG_ALL = 15;
const FLAG_CONVOLVER = 16;

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runBenchmark() {
  if (!fs.existsSync(wasmPath)) {
    console.error(`WASM binary not found: ${wasmPath}`);
    process.exit(1);
  }

  const wasmBytes = fs.readFileSync(wasmPath);
  const mod = await WebAssembly.compile(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  const exportsList = WebAssembly.Module.exports(mod).map((e) => e.name);

  console.log('=== Flodium Phase-3 Blood WASM SIMD128 Benchmark ===');
  console.log(`Binary      : ${path.relative(process.cwd(), wasmPath)} (${(wasmBytes.length / 1024).toFixed(1)} KiB)`);
  console.log(`Host imports: ${imports.length} (freestanding zero-import required)`);
  console.log(`Exports     : ${exportsList.filter((n) => n.startsWith('flodium_') || n.startsWith('blood_') || n === 'memory').join(', ')}`);

  if (imports.length !== 0) {
    console.error('FAIL: WASM module has unexpected host imports:', imports);
    process.exit(1);
  }

  const instance = await WebAssembly.instantiate(mod, {});
  const ex = instance.exports;
  if (typeof ex.__wasm_call_ctors === 'function') {
    ex.__wasm_call_ctors();
  }

  const outLOff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
  const outROff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
  const telOff = ex.blood_alloc(TELEMETRY_FLOATS * 4, 16) >>> 0;

  if (!outLOff || !outROff || !telOff) {
    console.error('FAIL: blood_alloc returned NULL');
    process.exit(1);
  }

  const handle = ex.flodium_engine_create(SAMPLE_RATE);
  if (handle === 0n) {
    console.error('FAIL: flodium_engine_create returned 0');
    process.exit(1);
  }

  function measureScenario(label, tracks, flags, warmupBlocks, benchBlocks, setupFn = null) {
    ex.flodium_engine_set_playing(handle, 1);
    ex.flodium_engine_set_active_tracks(handle, tracks);
    ex.flodium_engine_set_flags(handle, flags);
    if (setupFn) setupFn();

    for (let i = 0; i < warmupBlocks; i++) {
      ex.flodium_engine_process(handle, outLOff, BLOCK_SIZE, outROff, BLOCK_SIZE);
    }

    const memBefore = ex.memory.buffer.byteLength;
    const viewL = new Float32Array(ex.memory.buffer, outLOff, BLOCK_SIZE);
    const viewR = new Float32Array(ex.memory.buffer, outROff, BLOCK_SIZE);
    const timesUs = new Float64Array(benchBlocks);
    let xruns = 0;
    let maxAbs = 0;
    let nonFinite = 0;
    let energy = 0;

    const cpuBefore = process.cpuUsage();
    for (let i = 0; i < benchBlocks; i++) {
      const t0 = process.hrtime.bigint();
      const n = ex.flodium_engine_process(handle, outLOff, BLOCK_SIZE, outROff, BLOCK_SIZE);
      ex.flodium_engine_read_telemetry(handle, telOff, TELEMETRY_FLOATS);
      const t1 = process.hrtime.bigint();
      const us = Number(t1 - t0) / 1000.0;
      timesUs[i] = us;
      if (us > QUANTUM_US) xruns++;
      if (n !== BLOCK_SIZE) throw new Error(`unexpected frames rendered: ${n}`);

      if (i % 50 === 0) {
        for (let s = 0; s < BLOCK_SIZE; s++) {
          const l = viewL[s];
          const r = viewR[s];
          if (!Number.isFinite(l) || !Number.isFinite(r)) nonFinite++;
          const a = Math.max(Math.abs(l), Math.abs(r));
          if (a > maxAbs) maxAbs = a;
          energy += l * l + r * r;
        }
      }
    }
    const cpuDelta = process.cpuUsage(cpuBefore);
    const cpuMeanUs = (cpuDelta.user + cpuDelta.system) / benchBlocks;

    const memAfter = ex.memory.buffer.byteLength;
    const heapDelta = memAfter - memBefore;
    const tel = new Float32Array(ex.memory.buffer, telOff, TELEMETRY_FLOATS);
    const lufs = tel[3];

    const sorted = Array.from(timesUs).sort((a, b) => a - b);
    let sum = 0;
    for (let i = 0; i < benchBlocks; i++) sum += timesUs[i];
    const meanUs = sum / benchBlocks;
    const medUs = percentile(sorted, 50);
    const p95Us = percentile(sorted, 95);
    const p99Us = percentile(sorted, 99);
    const maxUs = sorted[sorted.length - 1];
    const budgetPct = (cpuMeanUs / QUANTUM_US) * 100.0;
    const wallBudgetPct = (meanUs / QUANTUM_US) * 100.0;
    const p99Pct = (p99Us / QUANTUM_US) * 100.0;
    const rtFactor = QUANTUM_US / cpuMeanUs;

    return {
      label,
      tracks,
      flags,
      cpuMeanUs,
      meanUs,
      medUs,
      p95Us,
      p99Us,
      maxUs,
      budgetPct,
      wallBudgetPct,
      p99Pct,
      rtFactor,
      xruns,
      heapDelta,
      maxAbs,
      nonFinite,
      energy,
      lufs,
      memAfter,
    };
  }

  console.log('\nRunning scenarios (48 kHz / 128-sample quantum = 2666.7 us)...\n');
  const scenarios = [
    measureScenario('16 tracks (Full DSP)', 16, FLAG_ALL, 300, 3000),
    measureScenario('32 tracks (Full DSP)', 32, FLAG_ALL, 300, 3000),
    measureScenario('64 tracks (Osc only)', 64, 0, 300, 3000),
    measureScenario('64 tracks (+ZDF EQ4)', 64, FLAG_EQ, 300, 3000),
    measureScenario('64 tracks (+EQ+Comp)', 64, FLAG_EQ | FLAG_COMP, 300, 3000),
    measureScenario('64 tracks (FULL GATE)', 64, FLAG_ALL, 600, 10000),
    measureScenario('64 trk (+Conv IR+FFT)', 64, FLAG_ALL | FLAG_CONVOLVER, 200, 2000, () => {
      ex.flodium_engine_set_track_send(handle, 0, 1, 6, 0.35, 0);
    }),
    measureScenario('VA+FM+Smp 24v+Conv+FFT', 3, FLAG_ALL | FLAG_CONVOLVER, 100, 1000, () => {
      ex.flodium_engine_set_track_source(handle, 0, 1);
      ex.flodium_engine_set_track_source(handle, 1, 2);
      ex.flodium_engine_set_track_source(handle, 2, 3);
      ex.flodium_engine_set_track_send(handle, 0, 1, 6, 0.35, 0);
      ex.flodium_engine_set_instrument_param(handle, 1, 5, 10.0);
      ex.flodium_engine_set_instrument_param(handle, 2, 5, 10.0);
      ex.flodium_engine_set_instrument_param(handle, 3, 4, 10.0);
      for (const n of [48, 52, 55, 60, 64, 67, 71, 72]) {
        ex.flodium_engine_note_on(handle, 1, n, 0.8);
        ex.flodium_engine_note_on(handle, 2, n, 0.8);
        ex.flodium_engine_note_on(handle, 3, n, 0.8);
      }
    }),
    measureScenario('Phase3 Arrange+Warp+FX', 4, FLAG_ALL | FLAG_CONVOLVER, 150, 1500, () => {
      ex.flodium_engine_seek(handle, 0);
      ex.flodium_engine_set_seq_enabled(handle, 1);
      ex.flodium_engine_set_track_source(handle, 0, 1);
      ex.flodium_engine_set_track_source(handle, 1, 2);
      ex.flodium_engine_set_track_source(handle, 2, 3);
      ex.flodium_engine_set_track_source(handle, 3, 4);
      ex.flodium_engine_set_track_gain(handle, 0, 0.35);
      ex.flodium_engine_set_track_gain(handle, 1, 0.35);
      ex.flodium_engine_set_track_gain(handle, 2, 0.35);
      ex.flodium_engine_set_track_gain(handle, 3, 0.45);
      ex.flodium_engine_audio_clip_upsert(handle, 0, 3, 0, 0.0, 8.0, 0.0, 0.25, 0.25, 5, 0.85, 1.15, 2.0);
      ex.flodium_engine_audio_clip_split(handle, 0, 4.0, 0.25);
    }),
  ];

  console.log(
    'Scenario                | CPU us  | Wall us | Med us  | P99 us  | CPU %   | RT Speed | Wall>Q | Heap dB | Peak   | LUFS',
  );
  console.log('-'.repeat(118));
  for (const r of scenarios) {
    console.log(
      `${r.label.padEnd(23)} | ${r.cpuMeanUs.toFixed(1).padStart(7)} | ${r.meanUs.toFixed(1).padStart(7)} | ${r.medUs.toFixed(1).padStart(7)} | ${r.p99Us.toFixed(1).padStart(7)} | ${r.budgetPct.toFixed(2).padStart(6)}% | ${r.rtFactor.toFixed(1).padStart(7)}x | ${String(r.xruns).padStart(6)} | ${String(r.heapDelta).padStart(7)} | ${r.maxAbs.toFixed(4)} | ${r.lufs.toFixed(1).padStart(5)}`,
    );
  }

  const gate = scenarios[5]; // 64 tracks (FULL GATE)
  const p2 = scenarios[7];   // VA+FM+Smp 24v+Conv+FFT
  const p3 = scenarios[8];   // Phase3 Arrange+Warp+FX
  const passBudget = gate.budgetPct < BUDGET_GATE_PCT && gate.wallBudgetPct < BUDGET_GATE_PCT && p3.budgetPct < BUDGET_GATE_PCT;
  const passP99 = gate.p99Us < QUANTUM_US * 0.5;
  const passHeap = gate.heapDelta === 0 && p2.heapDelta === 0 && p3.heapDelta === 0;
  const passAudio = gate.nonFinite === 0 && gate.energy > 1.0 && gate.maxAbs <= 0.995 && p2.nonFinite === 0 && p3.nonFinite === 0 && p3.energy > 0.01;

  console.log('\n=== PHASE-3 DSP GATE VERDICT (64ch + 8-Bus DAG + Instruments + Convolver + Arrange/Warp) ===');
  console.log(`  64ch DSP Budget < 30% (<800 us) : ${passBudget ? 'PASS' : 'FAIL'} (CPU ${gate.budgetPct.toFixed(2)}% = ${gate.cpuMeanUs.toFixed(1)} us | Wall ${gate.wallBudgetPct.toFixed(2)}% = ${gate.meanUs.toFixed(1)} us, ${gate.rtFactor.toFixed(1)}x realtime)`);
  console.log(`  64ch P99 < 50% (<1333 us)       : ${passP99 ? 'PASS' : 'FAIL'} (${gate.p99Us.toFixed(1)} us = ${gate.p99Pct.toFixed(2)}%, VM wall>Q=${gate.xruns}/10000)`);
  console.log(`  24v VA+FM+Smp+Conv+FFT          : ${p2.budgetPct.toFixed(2)}% (${p2.cpuMeanUs.toFixed(1)} us mean, ${p2.rtFactor.toFixed(1)}x realtime)`);
  console.log(`  Phase3 Arrange+Warp+FX < 30%    : ${p3.budgetPct < BUDGET_GATE_PCT ? 'PASS' : 'FAIL'} (${p3.budgetPct.toFixed(2)}% = ${p3.cpuMeanUs.toFixed(1)} us mean, ${p3.rtFactor.toFixed(1)}x realtime)`);
  console.log(`  WASM Heap Growth (== 0 B)       : ${passHeap ? 'PASS' : 'FAIL'} (delta=${gate.heapDelta}/${p2.heapDelta}/${p3.heapDelta} B; total ${(p3.memAfter / 1024).toFixed(0)} KiB)`);
  console.log(`  Audio Integrity (finite/limited): ${passAudio ? 'PASS' : 'FAIL'} (peak=${gate.maxAbs.toFixed(4)}, lufs=${gate.lufs.toFixed(1)}, nonFinite=${gate.nonFinite}/${p3.nonFinite})`);

  ex.flodium_engine_destroy(handle);
  ex.blood_free(outLOff, BLOCK_SIZE * 4);
  ex.blood_free(outROff, BLOCK_SIZE * 4);
  ex.blood_free(telOff, TELEMETRY_FLOATS * 4);

  if (!(passBudget && passP99 && passHeap && passAudio)) {
    process.exit(2);
  }
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
