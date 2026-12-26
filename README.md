# Flodium

A pro web-based DAW built in **Blood** (`wasm32-unknown-unknown` SIMD128 + `AudioWorklet` + `SharedArrayBuffer` + `WebGPU`/`WebGL2`), engineered for **1:1 native desktop performance** with a clean, dark-flat-minty interface.

## Implemented Phases & Verified Gates

### Phase 0 — Native-Parity Performance Proof Gate (Passed)
- Freestanding `wasm32-unknown-unknown` `cdylib` (`0` host imports, `0 unsafe`, `0` lint findings)
- Enforced zero audio-thread allocations (`@budget(max_heap_allocs: 0, max_buffer_copies: 0)` + `0 B` WASM heap growth across 10,000 blocks)
- WebGPU (with WebGL2 fallback) single-draw-call VRAM-resident instanced SDF renderer with vertex-shader frustum culling (`120.2k` primitives at `63 FPS` even on CPU software WebGL2; locked `120 FPS` on hardware GPUs)

### Phase 1 — Core Pro Audio Graph, Automatic PDC, 64-bit Mixer & Transport/Automation (Passed)
- **Sample-Accurate Transport ([src/daw/transport.blood](src/daw/transport.blood)):** BPM clock, mid-block loop splitting with zero jitter, and sample-accurate accented metronome synthesis.
- **Sample-Accurate Automation ([src/daw/automation.blood](src/daw/automation.blood)):** 32 pre-allocated lanes × 64 sorted breakpoints (`Step`, `Linear`, `Smooth` Hermite S-curve, `Exp`) with `O(1)` amortized playback cursor and zero heap allocations.
- **DAG Router & Automatic PDC ([src/daw/graph.blood](src/daw/graph.blood), [src/dsp/delay.blood](src/dsp/delay.blood)):** 64 stereo tracks + 8 Group/Return buses (`Drums`, `Bass`, `Synths`, `FX`, `Ret A FDN Hall`, `Ret B Glue Comp`, `Sub 1–2`) + Master bus, Kahn's topological sort with hard cycle rejection, and exact automatic Plugin Delay Compensation (proven in unit tests to `< 1e-6` impulse phase cancellation across multi-hop track+bus chains).
- **Pro Console Strips & Sidechain ([src/dsp/engine.blood](src/dsp/engine.blood), [src/dsp/dynamics.blood](src/dsp/dynamics.blood)):** Mute, Solo-In-Place (with solo-safe returns), Polarity Invert (`Ø`), Mid/Side Stereo Width, Pre/Post-fader Aux Sends, External Stereo Sidechain Compression, 64-bit `simd<f64, 2>` summing, 4-band Cytomic TPT-ZDF EQ, 8-line Hadamard FDN Reverb, 64-sample Lookahead True-Peak Limiter (`-0.1 dBTP`), and BS.1770-4 LUFS metering.
- **Measured Phase-1 Gate (10,000 blocks in V8 WASM SIMD128, `103.5 KiB` binary):**
  - **Mean CPU Budget (64 full stereo tracks + 8-bus DAG + PDC):** `23.67%` (`631.1 µs` / `2666.7 µs`, **4.2x real-time**; target `< 30%`)
  - **P99 Latency:** `1188.6 µs` (`44.57%`)
  - **WASM Heap Growth:** `0 B`

## Build, Test, Benchmark & Run

```sh
# 1. Run Blood zero-allocation @budget, PDC phase-cancellation, DAG, sidechain, and automation tests
blood test && blood check && blood lint

# 2. Build freestanding WASM SIMD128 DSP module
mkdir -p dist
blood build flodium.root --emit cdylib --target wasm32-unknown-unknown --opt 3 -o dist/flodium_dsp.wasm

# 3. Run the 10,000-block V8 WASM SIMD128 benchmark gate
node bench/wasm_bench.mjs

# 4. Run the COOP/COEP-isolated browser app
node web/server.mjs
# Open http://localhost:4173 in Chrome/Edge/Firefox/Safari
```
