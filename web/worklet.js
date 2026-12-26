import {
  I32_TEL_SEQ,
  TEL_F32_BASE,
  TEL_TRACKS_OFFSET,
  TEL_BUSES_OFFSET,
  TEL_SCOPE_L_OFFSET,
  TEL_SCOPE_R_OFFSET,
  SCOPE_SAMPLES,
  CMD_SET_PLAYING,
  CMD_SET_TRACKS,
  CMD_SET_MASTER_GAIN,
  CMD_SET_FLAGS,
  CMD_SET_TRACK_GAIN,
  CMD_SET_TRACK_PAN,
  CMD_RESET_STATS,
  CMD_SEEK,
  CMD_SET_BPM,
  CMD_SET_LOOP,
  CMD_SET_METRONOME,
  CMD_SET_AUTO_ENABLED,
  CMD_SET_TRACK_WIDTH,
  CMD_SET_TRACK_MUTE_SOLO,
  CMD_SET_TRACK_ROUTING,
  CMD_SET_TRACK_SEND,
  CMD_SET_BUS_PARAMS,
  FLAG_ALL,
  NO_SIDECHAIN,
  bitsToFloat,
  popCommandRaw,
} from './shared_ring.js';

const BLOCK_SIZE = 128;
const TELEMETRY_FLOATS = 240;
const TIMING_RING = 256;

const nowMs =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();

class FlodiumWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.ex = null;
    this.handle = 0n;
    this.outLOff = 0;
    this.outROff = 0;
    this.telOff = 0;
    this.memBuffer = null;
    this.viewL = null;
    this.viewR = null;
    this.viewTel = null;

    this.sabI32 = null;
    this.sabF32 = null;
    this.cmdScratch = [0, 0, 0, 0];

    this.playing = 0;
    this.activeTracks = 64;
    this.flags = FLAG_ALL;
    this.initialHeapBytes = 0;

    this.timesUs = new Float32Array(TIMING_RING);
    this.sortBuf = new Float32Array(TIMING_RING);
    this.timePos = 0;
    this.timeCount = 0;
    this.timeSum = 0;
    this.maxUs = 0;
    this.p99Us = 0;
    this.xruns = 0;
    this.blocks = 0;

    this.scopeL = new Float32Array(SCOPE_SAMPLES);
    this.scopeR = new Float32Array(SCOPE_SAMPLES);
    this.scopePos = 0;

    this.quantumUs = (BLOCK_SIZE / sampleRate) * 1_000_000;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (msg && msg.type === 'init') {
        this.initEngine(msg.wasmModule, msg.sab);
      }
    };
  }

  initEngine(wasmModule, sab) {
    try {
      this.sabI32 = new Int32Array(sab);
      this.sabF32 = new Float32Array(sab);

      const instance = new WebAssembly.Instance(wasmModule, {});
      const ex = instance.exports;
      if (typeof ex.__wasm_call_ctors === 'function') {
        ex.__wasm_call_ctors();
      }
      this.ex = ex;
      this.outLOff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
      this.outROff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
      this.telOff = ex.blood_alloc(TELEMETRY_FLOATS * 4, 16) >>> 0;

      this.handle = ex.flodium_engine_create(sampleRate);
      ex.flodium_engine_set_playing(this.handle, 0);
      ex.flodium_engine_set_active_tracks(this.handle, 64);
      ex.flodium_engine_set_flags(this.handle, FLAG_ALL);

      this.refreshViews();
      this.initialHeapBytes = ex.memory.buffer.byteLength;
      this.ready = true;
      this.writeTelemetry(0, 0);
      this.port.postMessage({ type: 'ready', sampleRate, heapBytes: this.initialHeapBytes });
    } catch (err) {
      this.port.postMessage({ type: 'error', message: String(err) });
    }
  }

  refreshViews() {
    const buf = this.ex.memory.buffer;
    if (buf !== this.memBuffer) {
      this.memBuffer = buf;
      this.viewL = new Float32Array(buf, this.outLOff, BLOCK_SIZE);
      this.viewR = new Float32Array(buf, this.outROff, BLOCK_SIZE);
      this.viewTel = new Float32Array(buf, this.telOff, TELEMETRY_FLOATS);
    }
  }

  resetStats() {
    this.timesUs.fill(0);
    this.timePos = 0;
    this.timeCount = 0;
    this.timeSum = 0;
    this.maxUs = 0;
    this.p99Us = 0;
    this.xruns = 0;
    this.blocks = 0;
    this.initialHeapBytes = this.ex ? this.ex.memory.buffer.byteLength : 0;
  }

  drainCommands() {
    const i32 = this.sabI32;
    const cmd = this.cmdScratch;
    const ex = this.ex;
    const h = this.handle;
    while (popCommandRaw(i32, cmd)) {
      const type = cmd[0];
      const a0 = cmd[1];
      const i1 = cmd[2];
      const i2 = cmd[3];

      if (type === CMD_SET_PLAYING) {
        this.playing = a0 ? 1 : 0;
        ex.flodium_engine_set_playing(h, this.playing);
        if (this.playing) this.resetStats();
      } else if (type === CMD_SET_TRACKS) {
        this.activeTracks = Math.max(0, Math.min(64, a0));
        ex.flodium_engine_set_active_tracks(h, this.activeTracks);
      } else if (type === CMD_SET_MASTER_GAIN) {
        ex.flodium_engine_set_master_gain(h, bitsToFloat(i1));
      } else if (type === CMD_SET_FLAGS) {
        this.flags = a0 >>> 0;
        ex.flodium_engine_set_flags(h, this.flags);
      } else if (type === CMD_SET_TRACK_GAIN) {
        ex.flodium_engine_set_track_gain(h, a0 >>> 0, bitsToFloat(i1));
      } else if (type === CMD_SET_TRACK_PAN) {
        ex.flodium_engine_set_track_pan(h, a0 >>> 0, bitsToFloat(i1));
      } else if (type === CMD_RESET_STATS) {
        this.resetStats();
      } else if (type === CMD_SEEK) {
        ex.flodium_engine_seek(h, a0 >>> 0);
      } else if (type === CMD_SET_BPM) {
        ex.flodium_engine_set_bpm(h, bitsToFloat(i1));
      } else if (type === CMD_SET_LOOP) {
        ex.flodium_engine_set_loop(h, a0 ? 1 : 0, bitsToFloat(i1), bitsToFloat(i2));
      } else if (type === CMD_SET_METRONOME) {
        ex.flodium_engine_set_metronome(h, a0 ? 1 : 0);
      } else if (type === CMD_SET_AUTO_ENABLED) {
        ex.flodium_engine_set_auto_enabled(h, a0 ? 1 : 0);
      } else if (type === CMD_SET_TRACK_WIDTH) {
        ex.flodium_engine_set_track_width(h, a0 >>> 0, bitsToFloat(i1));
      } else if (type === CMD_SET_TRACK_MUTE_SOLO) {
        ex.flodium_engine_set_track_mute_solo(h, a0 >>> 0, i1 >>> 0);
      } else if (type === CMD_SET_TRACK_ROUTING) {
        // arg0 = track, i1 = (outBus & 0xFF) | ((scSrc & 0xFF) << 8), i2 = latencySamples
        const outBus = i1 & 0xFF;
        const scRaw = (i1 >>> 8) & 0xFF;
        const scSrc = scRaw === 0xFF ? NO_SIDECHAIN : scRaw;
        ex.flodium_engine_set_track_routing(h, a0 >>> 0, outBus >>> 0, scSrc >>> 0, i2 >>> 0);
      } else if (type === CMD_SET_TRACK_SEND) {
        // arg0 = (track & 0xFF) | ((slot & 3) << 8) | ((bus & 0xF) << 10) | ((pre & 1) << 14), i1 = float level
        const track = a0 & 0xFF;
        const slot = (a0 >>> 8) & 3;
        const bus = (a0 >>> 10) & 0xF;
        const pre = (a0 >>> 14) & 1;
        ex.flodium_engine_set_track_send(h, track >>> 0, slot >>> 0, bus >>> 0, bitsToFloat(i1), pre >>> 0);
      } else if (type === CMD_SET_BUS_PARAMS) {
        // arg0 = (bus & 0xF) | ((outBus & 0xF) << 4) | ((mute & 1) << 8), i1 = float gain, i2 = latencySamples
        const bus = a0 & 0xF;
        const outBus = (a0 >>> 4) & 0xF;
        const mute = (a0 >>> 8) & 1;
        ex.flodium_engine_set_bus_params(h, bus >>> 0, outBus >>> 0, bitsToFloat(i1), mute >>> 0, i2 >>> 0);
      }
    }
  }

  writeTelemetry(lastUs, avgUs) {
    const i32 = this.sabI32;
    const f32 = this.sabF32;
    const seq = Atomics.load(i32, I32_TEL_SEQ);
    Atomics.store(i32, I32_TEL_SEQ, (seq + 1) | 0);

    const b = TEL_F32_BASE;
    const heapBytes = this.ex.memory.buffer.byteLength;
    f32[b + 0] = lastUs;
    f32[b + 1] = avgUs;
    f32[b + 2] = this.p99Us;
    f32[b + 3] = this.maxUs;
    f32[b + 4] = (avgUs / this.quantumUs) * 100.0;
    f32[b + 5] = this.xruns;
    f32[b + 6] = this.blocks;
    f32[b + 7] = heapBytes;
    f32[b + 8] = heapBytes - this.initialHeapBytes;
    f32[b + 9] = sampleRate;
    f32[b + 10] = this.activeTracks;
    f32[b + 11] = this.flags;
    f32[b + 12] = this.playing;

    const tel = this.viewTel;
    f32[b + 13] = tel[0];  // master peak L
    f32[b + 14] = tel[1];  // master peak R
    f32[b + 15] = tel[2];  // master true peak
    f32[b + 16] = tel[3];  // momentary LUFS
    f32[b + 17] = tel[4];  // limiter GR dB
    f32[b + 18] = tel[7];  // samplePos mod 2^24
    f32[b + 19] = 1;       // worklet ready
    f32[b + 20] = tel[8];  // bpm
    f32[b + 21] = tel[9];  // currentBeats
    f32[b + 22] = tel[10]; // totalPdcSamples
    f32[b + 23] = tel[11]; // loopEnabled
    f32[b + 24] = tel[12]; // metronomeEnabled
    f32[b + 25] = tel[13]; // soloActive
    f32[b + 26] = tel[14]; // autoEnabled
    f32[b + 27] = tel[15]; // busCount

    const tBase = b + TEL_TRACKS_OFFSET;
    for (let i = 0; i < 192; i++) {
      f32[tBase + i] = tel[16 + i];
    }

    const bBase = b + TEL_BUSES_OFFSET;
    for (let i = 0; i < 32; i++) {
      f32[bBase + i] = tel[208 + i];
    }

    const sLBase = b + TEL_SCOPE_L_OFFSET;
    const sRBase = b + TEL_SCOPE_R_OFFSET;
    const sp = this.scopePos;
    for (let i = 0; i < SCOPE_SAMPLES; i++) {
      const idx = (sp + i) & (SCOPE_SAMPLES - 1);
      f32[sLBase + i] = this.scopeL[idx];
      f32[sRBase + i] = this.scopeR[idx];
    }

    Atomics.store(i32, I32_TEL_SEQ, (seq + 2) | 0);
  }

  process(_inputs, outputs) {
    if (!this.ready) return true;
    this.drainCommands();

    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const chL = out[0];
    const chR = out.length > 1 ? out[1] : null;
    const frames = chL.length <= BLOCK_SIZE ? chL.length : BLOCK_SIZE;

    const t0 = nowMs();
    this.ex.flodium_engine_process(this.handle, this.outLOff, frames, this.outROff, frames);
    this.ex.flodium_engine_read_telemetry(this.handle, this.telOff, TELEMETRY_FLOATS);
    const t1 = nowMs();

    this.refreshViews();

    if (frames === BLOCK_SIZE) {
      chL.set(this.viewL);
      if (chR) chR.set(this.viewR);
    } else {
      for (let i = 0; i < frames; i++) {
        chL[i] = this.viewL[i];
        if (chR) chR[i] = this.viewR[i];
      }
    }

    let sp = this.scopePos;
    for (let i = 0; i < frames; i++) {
      this.scopeL[sp] = this.viewL[i];
      this.scopeR[sp] = this.viewR[i];
      sp = (sp + 1) & (SCOPE_SAMPLES - 1);
    }
    this.scopePos = sp;

    const elapsedUs = Math.max(0, (t1 - t0) * 1000.0);
    if (this.playing) {
      this.blocks++;
      if (elapsedUs > this.quantumUs) {
        this.xruns++;
      }
      if (elapsedUs > this.maxUs) {
        this.maxUs = elapsedUs;
      }
      const old = this.timesUs[this.timePos];
      this.timesUs[this.timePos] = elapsedUs;
      this.timeSum = this.timeSum - old + elapsedUs;
      this.timePos = (this.timePos + 1) & (TIMING_RING - 1);
      if (this.timeCount < TIMING_RING) this.timeCount++;

      if ((this.blocks & 15) === 0 && this.timeCount > 0) {
        const n = this.timeCount;
        for (let i = 0; i < n; i++) this.sortBuf[i] = this.timesUs[i];
        this.sortBuf.subarray(0, n).sort();
        const p99Idx = Math.min(n - 1, Math.floor(n * 0.99));
        this.p99Us = this.sortBuf[p99Idx];
      }
    }

    const avgUs = this.timeCount > 0 ? this.timeSum / this.timeCount : elapsedUs;
    this.writeTelemetry(elapsedUs, avgUs);
    return true;
  }
}

registerProcessor('flodium-dsp-processor', FlodiumWorkletProcessor);
