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
- **DAG Router & Automatic PDC ([src/daw/graph.blood](src/daw/graph.blood), [src/dsp/delay.blood](src/dsp/delay.blood)):** 64 stereo tracks + 8 Group/Return buses (`Drums`, `Bass`, `Synths`, `FX`, `Ret A FDN Hall`, `Ret B Glue Comp`, `Ret C Conv IR`, `Sub 1`) + Master bus, Kahn's topological sort with hard cycle rejection, and exact automatic Plugin Delay Compensation (proven in unit tests to `< 1e-6` impulse phase cancellation across multi-hop track+bus chains).
- **Pro Console Strips & Sidechain ([src/dsp/engine.blood](src/dsp/engine.blood), [src/dsp/dynamics.blood](src/dsp/dynamics.blood)):** Mute, Solo-In-Place (with solo-safe returns), Polarity Invert (`Ø`), Mid/Side Stereo Width, Pre/Post-fader Aux Sends, External Stereo Sidechain Compression, 64-bit `simd<f64, 2>` summing, 4-band Cytomic TPT-ZDF EQ, 8-line Hadamard FDN Reverb, 64-sample Lookahead True-Peak Limiter (`-0.1 dBTP`), and BS.1770-4 LUFS metering.

### Phase 2 — SOTA Built-In Instruments & FX + Device Chain Dock (Passed)
- **Radix-2 FFT & Live Spectrum Analyzer ([src/dsp/fft.blood](src/dsp/fft.blood)):** Zero-allocation iterative in-place Cooley-Tukey FFT (`> 80 dB` sine SNR verified) + 64-bin logarithmic master spectrum analyzer (`1024`-pt Hann window, `512`-sample hop).
- **Zero-Latency True-Stereo Partitioned-FFT Convolver ([src/dsp/convolver.blood](src/dsp/convolver.blood)):** 128-sample overlap-save quantum (`0` added algorithmic latency), 32 partitions, full 4-path `LL/LR/RL/RR` true-stereo matrix, 4 procedural studio IR presets (`Studio Room`, `EMT Plate`, `Concert Chamber`, `Guitar Cab 4x12`), and custom WAV IR loading. Proven to `< 1e-6` impulse alignment error.
- **Built-In Polyphonic Instruments (`0` audio-thread heap allocs):**
  - **2x Oversampled ZDF Ladder VA Synth ([src/dsp/va_synth.blood](src/dsp/va_synth.blood)):** 8 voices, dual PolyBLEP oscillators + sub, nonlinear 4-pole Huovilainen/Zavalishin TPT-ZDF ladder filter, Amp/Filter ADSR, LFO, 4 presets.
  - **4-Operator DX-Style FM Synth ([src/dsp/fm_synth.blood](src/dsp/fm_synth.blood)):** 8 voices, 4 algorithms, 2-sample averaged Op3 feedback damping, libc-free `fast_sin_turns` (`< 1e-7` error), 4 presets.
  - **Stereo Sampler ([src/dsp/sampler.blood](src/dsp/sampler.blood)):** 8 voices, 4-point Catmull-Rom cubic interpolation, loop wrap, per-voice stereo ZDF low-pass filter, 4 synthesized presets + WAV file loader.
- **Live Audition & Device Chain UI ([web/device_rack.js](web/device_rack.js)):** Playable even while transport is stopped; horizontal dark-flat-minty rack with 2-octave keyboard + QWERTY + WebMIDI I/O, draggable 4-band ZDF EQ over the live 64-bin FFT spectrum, live Compressor + GR bar, and Convolver preset/IR loader.
- **Measured Phase-2 Gate (V8 WASM SIMD128, `190.1 KiB` binary, `0` host imports):**
  - **64ch FULL GATE (EQ4 + Comp + FDN Rev + Limiter + LUFS + 8-Bus DAG + PDC + FFT):** `23.84%` CPU (`635.7 µs` mean, `1020.1 µs` P99, **4.2x real-time**, `0 B` heap growth)
  - **64ch + True-Stereo Convolver IR + FFT:** `29.53%` CPU (`787.4 µs` mean, `0` xruns, `0 B` heap growth)
  - **24-Voice VA + FM + Sampler + Convolver + FFT:** `20.39%` CPU (`543.6 µs` mean, **4.9x real-time**, `0 B` heap growth)

## Build, Test, Benchmark & Run

```sh
# 1. Run Blood zero-allocation @budget, PDC, DAG, FFT, Convolver, VA/FM/Sampler, and audition tests
blood test && blood check && blood lint

# 2. Build freestanding WASM SIMD128 DSP module
mkdir -p dist
blood build flodium.root --emit cdylib --target wasm32-unknown-unknown --opt 3 -o dist/flodium_dsp.wasm

# 3. Run the V8 WASM SIMD128 benchmark gate
node bench/wasm_bench.mjs

# 4. Run the COOP/COEP-isolated browser app
node web/server.mjs
# Open http://localhost:4173 in Chrome/Edge/Firefox/Safari
```
