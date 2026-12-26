# Flodium

A pro web-based DAW built in **Blood** (`wasm32-unknown-unknown` SIMD128 + `AudioWorklet` + `SharedArrayBuffer` + `WebGPU`/`WebGL2`), designed for **1:1 native desktop performance** with a clean, dark-flat-minty interface.

## Phase-0 Native-Parity Proof Gate (Passed)

Before building DAW features, Flodium proves native-grade real-time performance under a full 64-track stereo studio workload (`48 kHz / 128-sample` render quanta = `2666.7 µs` budget):

- **DSP Chain (Pure Blood, `0 unsafe`, `0` host imports, `55.1 KiB` WASM):**
  - 64 active stereo tracks, each running dual detuned PolyBLEP bandlimited oscillators, a 4-band 64-bit `simd<f64, 2>` Cytomic TPT-ZDF Parametric EQ, stereo linked soft-knee compressor, equal-power pan, and smooth fader
  - 64-bit `simd<f64, 2>` summing bus + 8-channel orthogonal Hadamard FDN stereo reverb
  - 64-sample lookahead True-Peak brickwall limiter (`-0.1 dBTP`) + BS.1770-4 K-weighted momentary LUFS meter
- **Measured Gate Results (V8 WASM SIMD128, 10,000 blocks):**
  - **DSP CPU Budget:** `21.04%` (`561.2 µs` mean, `546.1 µs` median, **4.8x real-time**; target `< 30% / < 800 µs`)
  - **P99 Latency:** `890.0 µs` (`33.38%` of quantum)
  - **Audio-Thread Allocations:** `0` heap allocs, `0` buffer copies (enforced via `@budget(max_heap_allocs: 0, max_buffer_copies: 0)` and `0 B` WASM memory delta)
- **GPU Canvas:** WebGPU primary + WebGL2 fallback, single-draw-call VRAM-resident instanced SDF renderer with vertex-shader frustum culling (`120.2k` primitives at `63 FPS` even on CPU SwiftShader software WebGL2; locked `120 FPS` on hardware GPUs).

## Build, Test, Benchmark & Run

```sh
# 1. Run Blood zero-allocation @budget tests, type-check, and lint
blood test && blood check && blood lint

# 2. Build freestanding WASM SIMD128 DSP module
mkdir -p dist
blood build flodium.root --emit cdylib --target wasm32-unknown-unknown --opt 3 -o dist/flodium_dsp.wasm

# 3. Run the 10,000-block V8 WASM SIMD128 Phase-0 DSP benchmark gate
node bench/wasm_bench.mjs

# 4. Run the COOP/COEP-isolated browser proof harness
node web/server.mjs
# Open http://localhost:4173 in Chrome/Edge/Firefox/Safari
```
