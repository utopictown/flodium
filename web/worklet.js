import {
  I32_TEL_SEQ,
  TEL_F32_BASE,
  TEL_TRACKS_OFFSET,
  TEL_BUSES_OFFSET,
  TEL_SCOPE_L_OFFSET,
  TEL_SCOPE_R_OFFSET,
  TEL_SPECTRUM_OFFSET,
  SPECTRUM_BINS,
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
  CMD_NOTE_ON,
  CMD_NOTE_OFF,
  CMD_SET_TRACK_SOURCE,
  CMD_SET_EQ_BAND,
  CMD_SET_TRACK_COMP,
  CMD_SET_INST_PRESET,
  CMD_SET_INST_PARAM,
  CMD_SET_CONV_PRESET,
  CMD_SET_SEQ_ENABLED,
  CMD_SET_RECORD_PUNCH,
  CMD_MIDI_CLIP_UPSERT,
  CMD_MIDI_CLIP_SPLIT,
  CMD_MIDI_NOTE_UPSERT,
  CMD_MIDI_NOTE_DELETE,
  CMD_MIDI_CC_UPSERT,
  CMD_MIDI_CLIP_QUANTIZE,
  CMD_MIDI_CLIP_SCALE_LOCK,
  CMD_AUDIO_CLIP_UPSERT,
  CMD_AUDIO_CLIP_SPLIT,
  CMD_SET_LIVE_EXPR,
  CMD_CLEAR_CLIPS,
  CMD_RESET_DSP,
  CMD_SET_TRACK_FX_FLAGS,
  CMD_SET_TRACK_FILTER,
  CMD_TRACK_NOTE_ON,
  CMD_TRACK_NOTE_OFF,
  CMD_TRACK_INST_PRESET,
  CMD_TRACK_INST_PARAM,
  CMD_TRACK_LIVE_EXPR,
  CMD_MIDI_CLIP_SET_META,
  CMD_MIDI_CLIP_DELETE,
  CMD_AUDIO_CLIP_DELETE,
  FLAG_ALL,
  NO_SIDECHAIN,
  bitsToFloat,
  popCommand8,
} from './shared_ring.js';

const BLOCK_SIZE = 128;
const TELEMETRY_FLOATS = 304;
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
    this.cmdScratch = [0, 0, 0, 0, 0, 0, 0, 0];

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
      if (!msg) return;
      if (msg.type === 'init') {
        this.initEngine(msg.wasmModule, msg.sab);
      } else if (msg.type === 'load_sampler_pcm' && this.ready) {
        this.loadSamplerPcm(msg.rootNote || 60, msg.loopStart || 0, msg.loopEnd || 0, msg.left, msg.right, msg.track);
      } else if (msg.type === 'load_convolver_ir' && this.ready) {
        this.loadConvolverIr(msg.left, msg.right);
      } else if (msg.type === 'load_audio_pool' && this.ready) {
        this.loadAudioPool(msg.poolId || 0, msg.left, msg.right);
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

  loadSamplerPcm(rootNote, loopStart, loopEnd, left, right, track = undefined) {
    if (!left || left.length === 0) return;
    const len = Math.min(48000, left.length);
    const bytes = len * 4;
    const pL = this.ex.blood_alloc(bytes, 16) >>> 0;
    const pR = this.ex.blood_alloc(bytes, 16) >>> 0;
    if (!pL || !pR) {
      if (pL) this.ex.blood_free(pL, bytes);
      if (pR) this.ex.blood_free(pR, bytes);
      return;
    }
    const rArr = right && right.length >= len ? right : left;
    new Float32Array(this.ex.memory.buffer, pL, len).set(left.subarray(0, len));
    new Float32Array(this.ex.memory.buffer, pR, len).set(rArr.subarray(0, len));
    if (track !== undefined && typeof this.ex.flodium_engine_track_load_sampler_pcm === 'function') {
      this.ex.flodium_engine_track_load_sampler_pcm(this.handle, track >>> 0, rootNote >>> 0, loopStart >>> 0, loopEnd >>> 0, pL, len, pR, len);
    } else {
      this.ex.flodium_engine_load_sampler_pcm(this.handle, rootNote >>> 0, loopStart >>> 0, loopEnd >>> 0, pL, len, pR, len);
    }
    this.ex.blood_free(pL, bytes);
    this.ex.blood_free(pR, bytes);
    this.refreshViews();
  }

  loadConvolverIr(left, right) {
    if (!left || left.length === 0) return;
    const len = Math.min(4096, left.length);
    const bytes = len * 4;
    const pL = this.ex.blood_alloc(bytes, 16) >>> 0;
    const pR = this.ex.blood_alloc(bytes, 16) >>> 0;
    if (!pL || !pR) {
      if (pL) this.ex.blood_free(pL, bytes);
      if (pR) this.ex.blood_free(pR, bytes);
      return;
    }
    const rArr = right && right.length >= len ? right : left;
    new Float32Array(this.ex.memory.buffer, pL, len).set(left.subarray(0, len));
    new Float32Array(this.ex.memory.buffer, pR, len).set(rArr.subarray(0, len));
    this.ex.flodium_engine_load_convolver_ir(this.handle, pL, len, pR, len);
    this.ex.blood_free(pL, bytes);
    this.ex.blood_free(pR, bytes);
    this.refreshViews();
  }

  loadAudioPool(poolId, left, right) {
    if (!left || left.length < 4) return;
    const len = Math.min(48000, left.length);
    const bytes = len * 4;
    const pL = this.ex.blood_alloc(bytes, 16) >>> 0;
    const pR = this.ex.blood_alloc(bytes, 16) >>> 0;
    if (!pL || !pR) {
      if (pL) this.ex.blood_free(pL, bytes);
      if (pR) this.ex.blood_free(pR, bytes);
      return;
    }
    const rArr = right && right.length >= len ? right : left;
    new Float32Array(this.ex.memory.buffer, pL, len).set(left.subarray(0, len));
    new Float32Array(this.ex.memory.buffer, pR, len).set(rArr.subarray(0, len));
    this.ex.flodium_engine_load_audio_pool(this.handle, poolId >>> 0, pL, len, pR, len);
    this.ex.blood_free(pL, bytes);
    this.ex.blood_free(pR, bytes);
    this.refreshViews();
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
    while (popCommand8(i32, cmd)) {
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
        const outBus = i1 & 0xFF;
        const scRaw = (i1 >>> 8) & 0xFF;
        const scSrc = scRaw === 0xFF ? NO_SIDECHAIN : scRaw;
        ex.flodium_engine_set_track_routing(h, a0 >>> 0, outBus >>> 0, scSrc >>> 0, i2 >>> 0);
      } else if (type === CMD_SET_TRACK_SEND) {
        const track = a0 & 0xFF;
        const slot = (a0 >>> 8) & 3;
        const bus = (a0 >>> 10) & 0xF;
        const pre = (a0 >>> 14) & 1;
        ex.flodium_engine_set_track_send(h, track >>> 0, slot >>> 0, bus >>> 0, bitsToFloat(i1), pre >>> 0);
      } else if (type === CMD_SET_BUS_PARAMS) {
        const bus = a0 & 0xF;
        const outBus = (a0 >>> 4) & 0xF;
        const mute = (a0 >>> 8) & 1;
        ex.flodium_engine_set_bus_params(h, bus >>> 0, outBus >>> 0, bitsToFloat(i1), mute >>> 0, i2 >>> 0);
      } else if (type === CMD_NOTE_ON) {
        ex.flodium_engine_note_on(h, a0 >>> 0, i1 >>> 0, bitsToFloat(i2));
      } else if (type === CMD_NOTE_OFF) {
        ex.flodium_engine_note_off(h, a0 >>> 0, i1 >>> 0);
      } else if (type === CMD_SET_TRACK_SOURCE) {
        ex.flodium_engine_set_track_source(h, a0 >>> 0, i1 >>> 0);
      } else if (type === CMD_SET_EQ_BAND) {
        // [track, band, mode, freqBits, qBits, gainBits]
        ex.flodium_engine_set_track_eq_band(
          h, a0 >>> 0, i1 >>> 0, i2 >>> 0,
          bitsToFloat(cmd[4]), bitsToFloat(cmd[5]), bitsToFloat(cmd[6]),
        );
      } else if (type === CMD_SET_TRACK_COMP) {
        // [track, threshBits, ratioBits, kneeBits, attBits, relBits, makeupBits]
        ex.flodium_engine_set_track_comp(
          h, a0 >>> 0,
          bitsToFloat(i1), bitsToFloat(i2), bitsToFloat(cmd[4]),
          bitsToFloat(cmd[5]), bitsToFloat(cmd[6]), bitsToFloat(cmd[7]),
        );
      } else if (type === CMD_SET_INST_PRESET) {
        ex.flodium_engine_set_instrument_preset(h, a0 >>> 0, i1 >>> 0);
      } else if (type === CMD_SET_INST_PARAM) {
        ex.flodium_engine_set_instrument_param(h, a0 >>> 0, i1 >>> 0, bitsToFloat(i2));
      } else if (type === CMD_SET_CONV_PRESET) {
        ex.flodium_engine_set_convolver_preset(h, a0 >>> 0, bitsToFloat(i1));
      } else if (type === CMD_SET_SEQ_ENABLED) {
        ex.flodium_engine_set_seq_enabled(h, a0 ? 1 : 0);
      } else if (type === CMD_SET_RECORD_PUNCH) {
        ex.flodium_engine_set_record_punch(h, a0 >>> 0, bitsToFloat(i1), bitsToFloat(i2), cmd[4] >>> 0);
      } else if (type === CMD_MIDI_CLIP_UPSERT) {
        ex.flodium_engine_midi_clip_upsert(
          h, a0 >>> 0, i1 >>> 0, i2 >>> 0,
          bitsToFloat(cmd[4]), bitsToFloat(cmd[5]),
        );
      } else if (type === CMD_MIDI_CLIP_SPLIT) {
        ex.flodium_engine_midi_clip_split(h, a0 >>> 0, bitsToFloat(i1));
      } else if (type === CMD_MIDI_NOTE_UPSERT) {
        const clipId = a0 & 0xFFFF;
        const noteIdx = (a0 >>> 16) & 0xFFFF;
        ex.flodium_engine_midi_note_upsert(
          h, clipId >>> 0, noteIdx >>> 0, i1 >>> 0,
          bitsToFloat(i2), bitsToFloat(cmd[4]), bitsToFloat(cmd[5]),
        );
      } else if (type === CMD_MIDI_NOTE_DELETE) {
        ex.flodium_engine_midi_note_delete(h, a0 >>> 0, i1 >>> 0);
      } else if (type === CMD_MIDI_CC_UPSERT) {
        const clipId = a0 & 0xFFFF;
        const ccIdx = (a0 >>> 16) & 0xFFFF;
        ex.flodium_engine_midi_cc_upsert(
          h, clipId >>> 0, ccIdx >>> 0, i1 >>> 0,
          bitsToFloat(i2), bitsToFloat(cmd[4]),
        );
      } else if (type === CMD_MIDI_CLIP_QUANTIZE) {
        ex.flodium_engine_midi_clip_quantize(
          h, a0 >>> 0, bitsToFloat(i1), bitsToFloat(i2), bitsToFloat(cmd[4]),
        );
      } else if (type === CMD_MIDI_CLIP_SCALE_LOCK) {
        ex.flodium_engine_midi_clip_scale_lock(h, a0 >>> 0, i1 >>> 0, i2 >>> 0);
      } else if (type === CMD_AUDIO_CLIP_UPSERT) {
        const clipId = a0 & 0xFF;
        const trackIdx = (a0 >>> 8) & 0xFF;
        const poolId = (a0 >>> 16) & 0xFF;
        const curve = (a0 >>> 24) & 3;
        const warp = (a0 >>> 26) & 1;
        const muted = (a0 >>> 27) & 1;
        const curveWarp = curve | (warp << 2) | (muted << 3);
        const fadeIn = (cmd[5] & 0xFFFF) / 1000.0;
        const fadeOut = ((cmd[5] >>> 16) & 0xFFFF) / 1000.0;
        const gain = (cmd[6] & 0xFFFF) / 1000.0;
        const warpRatio = ((cmd[6] >>> 16) & 0xFFFF) / 1000.0;
        ex.flodium_engine_audio_clip_upsert(
          h, clipId >>> 0, trackIdx >>> 0, poolId >>> 0,
          bitsToFloat(i1), bitsToFloat(i2), bitsToFloat(cmd[4]),
          fadeIn, fadeOut, curveWarp >>> 0, gain, warpRatio, bitsToFloat(cmd[7]),
        );
      } else if (type === CMD_AUDIO_CLIP_SPLIT) {
        ex.flodium_engine_audio_clip_split(h, a0 >>> 0, bitsToFloat(i1), bitsToFloat(i2));
      } else if (type === CMD_SET_LIVE_EXPR) {
        ex.flodium_engine_set_live_expression(h, a0 >>> 0, i1 >>> 0, bitsToFloat(i2));
      } else if (type === CMD_CLEAR_CLIPS) {
        ex.flodium_engine_clear_clips(h);
      } else if (type === CMD_RESET_DSP) {
        ex.flodium_engine_reset_dsp(h);
      } else if (type === CMD_SET_TRACK_FX_FLAGS) {
        ex.flodium_engine_set_track_fx_flags(h, a0 >>> 0, i1 >>> 0, bitsToFloat(i2));
      } else if (type === CMD_SET_TRACK_FILTER) {
        ex.flodium_engine_set_track_filter(
          h, a0 >>> 0, i1 >>> 0, i2 >>> 0,
          bitsToFloat(cmd[4]), bitsToFloat(cmd[5]), bitsToFloat(cmd[6]),
        );
      } else if (type === CMD_TRACK_NOTE_ON) {
        ex.flodium_engine_track_note_on(h, a0 >>> 0, i1 >>> 0, bitsToFloat(i2));
      } else if (type === CMD_TRACK_NOTE_OFF) {
        ex.flodium_engine_track_note_off(h, a0 >>> 0, i1 >>> 0);
      } else if (type === CMD_TRACK_INST_PRESET) {
        ex.flodium_engine_track_inst_preset(h, a0 >>> 0, i1 >>> 0);
      } else if (type === CMD_TRACK_INST_PARAM) {
        ex.flodium_engine_track_inst_param(h, a0 >>> 0, i1 >>> 0, bitsToFloat(i2));
      } else if (type === CMD_TRACK_LIVE_EXPR) {
        ex.flodium_engine_track_live_expr(h, a0 >>> 0, i1 >>> 0, bitsToFloat(i2));
      } else if (type === CMD_MIDI_CLIP_SET_META) {
        ex.flodium_engine_midi_clip_set_meta(h, a0 >>> 0, bitsToFloat(i1), i2 >>> 0);
      } else if (type === CMD_MIDI_CLIP_DELETE) {
        ex.flodium_engine_midi_clip_delete(h, a0 >>> 0);
      } else if (type === CMD_AUDIO_CLIP_DELETE) {
        ex.flodium_engine_audio_clip_delete(h, a0 >>> 0);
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

    const specBase = b + TEL_SPECTRUM_OFFSET;
    for (let i = 0; i < SPECTRUM_BINS; i++) {
      f32[specBase + i] = tel[240 + i];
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
