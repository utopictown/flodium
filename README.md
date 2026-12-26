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

### Phase 3 — Ableton/Bitwig Arrangement Timeline, Non-Destructive Audio/MIDI Clips, Warp & Pro Piano Roll (Passed)
- **Sample-Accurate MIDI Sequencer ([src/daw/midi_seq.blood](src/daw/midi_seq.blood)):** 32 pre-allocated clips × 128 notes × 64 CC/pitch-bend points, zero audio-thread heap allocations, built-in scale lock (`Chromatic`, `Major`, `Natural Minor`, `Dorian`, `Minor Pentatonic`, `Harmonic Minor`), quantize + odd-step swing, non-destructive clip splitting (`offset_beats` preserving note-offs across split edges), punch-in/out live recording, and 3 seeded musical clips (`VA Bass · Dm`, `FM Chords · Dm9`, `Sampler · Motif`).
- **Non-Destructive Audio Clips, Crossfade Splits & Dual-Grain Warp ([src/daw/audio_clips.blood](src/daw/audio_clips.blood)):** 4 procedural 48k-frame studio stem pools (`Studio Drum Groove`, `Analog Bass Riff`, `Mint Pad Texture`, `Percussion Top Loop`) + WAV stem loader, 32 clip slots, `Linear`/`EqualPower`/`SCurve` fade envelopes, non-destructive equal-power crossfade splits, 4-point Catmull-Rom interpolation, and zero-alloc dual-grain constant-power Hann OLA tempo warp (`0.5x–2.0x`) + independent pitch shift (`-12..+12 st`).
- **Instrument Pitch Bend ([src/dsp/va_synth.blood](src/dsp/va_synth.blood), [src/dsp/fm_synth.blood](src/dsp/fm_synth.blood), [src/dsp/sampler.blood](src/dsp/sampler.blood)):** Live `pitch_bend_semi` multiplier driven by sequencer `EV_PITCH_BEND` events alongside `EV_CC_MOD` modulation of VA cutoff / FM mod index / Sampler cutoff.
- **Hybrid Arrangement & Pro Piano Roll UI ([web/arrangement.js](web/arrangement.js), [web/piano_roll.js](web/piano_roll.js), [web/gpu_renderer.js](web/gpu_renderer.js)):** Interactive clip overlays with fade slopes, amber crossfade overlaps, loop/punch braces, selected mint outline, horizontal drag/resize (0.25-beat snap), `Shift+S` / `Split` button, floating Clip Inspector bar, C2–C6 Piano Roll with clickable audition gutter, scale-row tinting, quantize + swing, and interactive Velocity / CC1 Mod / Pitch Bend expression lane.
- **Measured Phase-3 Gate (V8 WASM SIMD128, `211.0 KiB` binary, `0` host imports, `15/15` Blood tests, `0` lint findings):**
  - **64ch FULL GATE:** `23.46%` CPU (`625.6 µs` CPU, `635.3 µs` wall, `945.4 µs` P99, **4.3x real-time**, `0 B` heap growth)
  - **64ch + True-Stereo Convolver IR + FFT:** `28.96%` CPU (`772.1 µs` mean, **3.5x real-time**, `0 B` heap growth)
  - **24-Voice VA + FM + Sampler + Convolver + FFT:** `20.45%` CPU (`545.4 µs` mean, **4.9x real-time**, `0 B` heap growth)
  - **Phase 3 Arrange + Warp + FX (VA/FM/Sampler/Warped AudioClip + Convolver + FFT):** `21.35%` CPU (`569.4 µs` mean, `939.9 µs` P99, `0/1500` xruns, **4.7x real-time**, `0 B` heap growth)

### Phase 4 — OPFS Persistence, Offline Bounce (WAV/Stems/MIDI), Undo/Redo & WebMIDI Polish (Passed)
- **Mastering TPDF Dither & Noise Shaper ([src/dsp/dither.blood](src/dsp/dither.blood)):** Zero-allocation, deterministic 2-sample triangular PDF dither with optional 2nd-order high-pass error-feedback noise shaping for stereo 16-bit (`DITHER_SHAPED`) and 24-bit (`DITHER_TPDF`) little-endian PCM export (`flodium_engine_quantize_pcm16`, `flodium_engine_quantize_pcm24`).
- **Engine Reset, Clear & Live Expression ([src/dsp/engine.blood](src/dsp/engine.blood), [src/lib.blood](src/lib.blood)):** Added `all_notes_off` on VA/FM/Sampler, `clear_all` on MIDI/Audio clip banks, `flodium_engine_clear_clips`, `flodium_engine_reset_dsp`, and `flodium_engine_set_live_expression` (real-time WebMIDI CC1 Mod & 14-bit Pitch Bend).
- **Command-Pattern Undo/Redo ([web/history.js](web/history.js)):** Bounded 100-step deep-cloned snapshot history with `350 ms` rapid-edit coalescing (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`/`Y`, topbar `Undo`/`Redo`, and live History log card).
- **OPFS Persistence & Pure-JS WAV Import ([web/project_store.js](web/project_store.js)):** Saves/loads `version: 1` project JSON and stereo `Float32` audio pools under OPFS `/flodium/{projects,audio}` with graceful `localStorage` fallback, JSON export/import, drag-and-drop audio import onto the timeline, and built-in PCM16/PCM24/Float32 RIFF WAV decoding.
- **Faster-Than-Realtime Offline Bounce & MIDI Export ([web/exporter.js](web/exporter.js)):** Isolated headless WASM bounce engine supporting Master Mix and per-track Stems (`CH 01–04`) in 24-bit TPDF WAV, 16-bit Shaped WAV, or 32-bit Float WAV, plus spec-compliant SMF Format 1 `.mid` export (`480 PPQ`).
- **Verified Phase-4 Gates (`226.4 KiB` WASM, `0` host imports, `18/18` Blood tests, `0` lint findings):**
  - **64ch FULL GATE:** `23.79%` CPU (`634.4 µs`, `1012.4 µs` P99, `0/10000` xruns, **4.2x real-time**, `0 B` heap growth)
  - **64ch + True-Stereo Convolver IR + FFT:** `28.54%` CPU (`761.0 µs`, `0/2000` xruns, **3.5x real-time**, `0 B` heap growth)
  - **Phase 3 Arrange + Warp + FX:** `21.14%` CPU (`563.9 µs`, `0/1500` xruns, **4.7x real-time**, `0 B` heap growth)
  - **Offline Master Bounce (`bench/phase4_verify.mjs`):** 24-bit TPDF **`6.0x` RT**, 16-bit Shaped **`6.6x` RT**, 32-bit Float **`6.4x` RT** (`0 B` heap growth, `peak=0.3728`, `lufs=-34.4`)
  - **Offline Stems (`CH 01–04`):** VA **`8.8x` RT**, FM **`6.9x` RT**, Sampler **`8.0x` RT**, Audio Warp **`8.2x` RT** (`0 B` heap growth)
  - **SMF Format 1 MIDI Export:** Valid `MThd` header, 4 tracks (`tempo` + 3 MIDI clips), `480 PPQ` (`309 bytes`)

## Build, Test, Benchmark & Run

```sh
# 1. Run Blood zero-allocation @budget, PDC, DAG, FFT, Convolver, VA/FM/Sampler, MIDI/Warp, Dither & Determinism tests
blood test && blood check && blood lint

# 2. Build freestanding WASM SIMD128 DSP module
mkdir -p dist
blood build flodium.root --emit cdylib --target wasm32-unknown-unknown --opt 3 -o dist/flodium_dsp.wasm

# 3. Run the V8 WASM SIMD128 benchmark gate & Phase-4 offline bounce/MIDI/history verifier
node bench/wasm_bench.mjs && node bench/phase4_verify.mjs

# 4. Run the COOP/COEP-isolated browser app
node web/server.mjs
# Open http://localhost:4173 in Chrome/Edge/Firefox/Safari
```
