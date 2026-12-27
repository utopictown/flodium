// Flodium Phase-4 Offline Faster-Than-Realtime Audio/Stem Bounce & Standard MIDI File Exporter.
// Pure ES module (works identically in Browser and Node V8).

const BLOCK_SIZE = 128;
const TELEMETRY_FLOATS = 304;
const SAMPLE_RATE = 48000;
const NO_SIDECHAIN = 0xFFFFFFFF;
const PPQ = 480;

function writeAscii(bytes, offset, str) {
  for (let i = 0; i < str.length; i++) {
    bytes[offset + i] = str.charCodeAt(i) & 0x7F;
  }
}

/** Encodes raw interleaved PCM or IEEE Float32 payload bytes into a complete RIFF/WAVE file. */
export function encodeWavBuffer(pcmBytesUint8, sampleRate, channels, bitDepth, isFloat = false) {
  const dataLen = pcmBytesUint8.byteLength;
  const out = new Uint8Array(44 + dataLen);
  const view = new DataView(out.buffer);
  const blockAlign = channels * (bitDepth >> 3);
  const byteRate = sampleRate * blockAlign;

  writeAscii(out, 0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeAscii(out, 8, 'WAVE');
  writeAscii(out, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, isFloat ? 3 : 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(out, 36, 'data');
  view.setUint32(40, dataLen, true);
  out.set(pcmBytesUint8, 44);
  return out;
}

function pushVlq(arr, val) {
  let v = Math.max(0, Math.floor(val));
  const buf = [v & 0x7F];
  v >>= 7;
  while (v > 0) {
    buf.push((v & 0x7F) | 0x80);
    v >>= 7;
  }
  for (let i = buf.length - 1; i >= 0; i--) {
    arr.push(buf[i]);
  }
}

function buildMidiTrackChunk(events) {
  const bytes = [];
  for (const ev of events) {
    pushVlq(bytes, ev.delta);
    for (let i = 0; i < ev.data.length; i++) bytes.push(ev.data[i] & 0xFF);
  }
  bytes.push(0x00, 0xFF, 0x2F, 0x00); // End of Track
  const out = new Uint8Array(8 + bytes.length);
  const view = new DataView(out.buffer);
  writeAscii(out, 0, 'MTrk');
  view.setUint32(4, bytes.length, false);
  out.set(bytes, 8);
  return out;
}

/** Encodes active MIDI clips in a Flodium project snapshot to a spec-compliant SMF Format 1 (.mid) file. */
export function encodeMidiFile(projectSnapshot) {
  const bpm = Math.max(20, Math.min(300, projectSnapshot?.transport?.bpm || 124));
  const usPerQuarter = Math.round(60_000_000 / bpm);
  const midiClips = (projectSnapshot?.arrangement?.clips || []).filter((c) => c.kind === 'midi' && !c.muted);

  // Track 0: tempo + time signature + project name
  const title = String(projectSnapshot?.name || 'Flodium Project').slice(0, 32);
  const titleBytes = Array.from(title, (ch) => ch.charCodeAt(0) & 0x7F);
  const tempoTrack = buildMidiTrackChunk([
    { delta: 0, data: [0xFF, 0x03, titleBytes.length, ...titleBytes] },
    { delta: 0, data: [0xFF, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08] },
    { delta: 0, data: [0xFF, 0x51, 0x03, (usPerQuarter >> 16) & 0xFF, (usPerQuarter >> 8) & 0xFF, usPerQuarter & 0xFF] },
  ]);

  const chunks = [tempoTrack];
  for (let ci = 0; ci < midiClips.length; ci++) {
    const clip = midiClips[ci];
    const ch = (clip.track || 0) & 0x0F;
    const off = clip.offsetBeats || 0;
    const cStart = clip.startBeat || 0;
    const cEnd = cStart + (clip.lenBeats || 4);
    const evs = [];

    const nameStr = String(clip.name || `Clip ${ci + 1}`).slice(0, 32);
    const nameBytes = Array.from(nameStr, (c) => c.charCodeAt(0) & 0x7F);
    evs.push({ tick: 0, order: 0, data: [0xFF, 0x03, nameBytes.length, ...nameBytes] });

    for (const n of clip.notes || []) {
      const onBeat = cStart + (n.startBeat - off);
      const offBeat = Math.min(cEnd, onBeat + Math.max(0.03125, n.durBeat));
      if (onBeat < cStart - 1e-6 || onBeat >= cEnd - 1e-6) continue;
      const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
      const vel = Math.max(1, Math.min(127, Math.round((n.vel || 0.8) * 127)));
      evs.push({ tick: Math.max(0, Math.round(onBeat * PPQ)), order: 2, data: [0x90 | ch, pitch, vel] });
      evs.push({ tick: Math.max(0, Math.round(offBeat * PPQ)), order: 1, data: [0x80 | ch, pitch, 0] });
    }

    for (const pt of clip.ccs || []) {
      const b = cStart + (pt.beat - off);
      if (b < cStart - 1e-6 || b >= cEnd + 1e-6) continue;
      const tick = Math.max(0, Math.round(b * PPQ));
      if (pt.kind === 0) {
        const v7 = Math.max(0, Math.min(127, Math.round((pt.value || 0) * 127)));
        evs.push({ tick, order: 1, data: [0xB0 | ch, 0x01, v7] });
      } else if (pt.kind === 1) {
        const pb14 = Math.max(0, Math.min(16383, Math.round(8192 + ((pt.value || 0) / 12.0) * 8191)));
        evs.push({ tick, order: 1, data: [0xE0 | ch, pb14 & 0x7F, (pb14 >> 7) & 0x7F] });
      }
    }

    evs.sort((a, b) => (a.tick - b.tick) || (a.order - b.order));
    let prevTick = 0;
    const withDeltas = evs.map((e) => {
      const delta = e.tick - prevTick;
      prevTick = e.tick;
      return { delta, data: e.data };
    });
    chunks.push(buildMidiTrackChunk(withDeltas));
  }

  const totalBody = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(14 + totalBody);
  const view = new DataView(out.buffer);
  writeAscii(out, 0, 'MThd');
  view.setUint32(4, 6, false);
  view.setUint16(8, 1, false); // Format 1
  view.setUint16(10, chunks.length, false);
  view.setUint16(12, PPQ, false);

  let pos = 14;
  for (const ch of chunks) {
    out.set(ch, pos);
    pos += ch.byteLength;
  }
  return out;
}

/** Hydrates an isolated WASM DawEngine instance with a full Flodium project snapshot. */
function hydrateEngine(ex, h, project, customPools, scope) {
  const tr = project.transport || {};
  const bpm = Math.max(20, Math.min(300, tr.bpm || 124));
  const activeTracks = Math.max(1, Math.min(64, tr.activeTracks || 64));
  const dspFlags = tr.dspFlags !== undefined ? tr.dspFlags : 15;
  const masterGain = tr.masterGain !== undefined ? tr.masterGain : 0.72;

  ex.flodium_engine_clear_clips(h);
  ex.flodium_engine_set_bpm(h, bpm);
  ex.flodium_engine_set_loop(h, 0, 0.0, Math.max(4.0, tr.loopEnd || 16.0));
  ex.flodium_engine_set_metronome(h, 0);
  ex.flodium_engine_set_auto_enabled(h, tr.autoEnabled ? 1 : 0);
  ex.flodium_engine_set_active_tracks(h, activeTracks);
  ex.flodium_engine_set_flags(h, dspFlags >>> 0);
  ex.flodium_engine_set_master_gain(h, masterGain);
  ex.flodium_engine_set_seq_enabled(h, tr.seqEnabled ? 1 : 0);

  for (const st of project.tracks || []) {
    ex.flodium_engine_set_track_gain(h, st.idx >>> 0, st.gain ?? 0.085);
    ex.flodium_engine_set_track_pan(h, st.idx >>> 0, st.pan ?? 0.0);
    ex.flodium_engine_set_track_width(h, st.idx >>> 0, st.width ?? 1.0);
    const bits = (st.mute ? 1 : 0) | (st.solo ? 2 : 0) | (st.pol ? 4 : 0);
    ex.flodium_engine_set_track_mute_solo(h, st.idx >>> 0, bits);
    const sc = st.scSrc === 255 || st.scSrc === undefined ? NO_SIDECHAIN : (st.scSrc >>> 0);
    ex.flodium_engine_set_track_routing(h, st.idx >>> 0, (st.outBus ?? 8) >>> 0, sc, (st.latency || 0) >>> 0);
    ex.flodium_engine_set_track_send(h, st.idx >>> 0, 0, 4, st.sendRev ?? 0.0, 0);
    ex.flodium_engine_set_track_send(h, st.idx >>> 0, 1, 5, st.sendPar ?? 0.0, 0);
    if (st.sendConv !== undefined) {
      ex.flodium_engine_set_track_send(h, st.idx >>> 0, 2, 6, st.sendConv ?? 0.0, 0);
    }
  }

  for (const bs of project.buses || []) {
    ex.flodium_engine_set_bus_params(
      h, bs.idx >>> 0, (bs.outBus ?? 8) >>> 0, bs.gain ?? 1.0, bs.mute ? 1 : 0, (bs.latency || 0) >>> 0,
    );
  }

  const dev = project.devices;
  if (dev) {
    const srcKinds = dev.sourceKinds || [];
    const presets = dev.presets || [];
    const macrosAll = dev.macros || [];
    const fxFlagsAll = dev.fxFlags || [];
    const driveAll = dev.driveAmt || [];
    const filtersAll = dev.filters || [];
    const convSendsAll = dev.convSends || [];
    const hasTrackInst = typeof ex.flodium_engine_track_inst_preset === 'function';
    const hasTrackFx = typeof ex.flodium_engine_set_track_fx_flags === 'function';
    const hasTrackFilter = typeof ex.flodium_engine_set_track_filter === 'function';

    for (let t = 0; t < srcKinds.length; t++) {
      const sk = srcKinds[t] | 0;
      ex.flodium_engine_set_track_source(h, t >>> 0, sk >>> 0);
      if (sk >= 1 && sk <= 3) {
        if (hasTrackInst) {
          ex.flodium_engine_track_inst_preset(h, t >>> 0, (presets[t] || 0) >>> 0);
        } else {
          ex.flodium_engine_set_instrument_preset(h, sk >>> 0, (presets[t] || 0) >>> 0);
        }
        const mMap = macrosAll[t];
        const mVals = mMap && mMap[sk];
        if (Array.isArray(mVals)) {
          for (let id = 0; id < mVals.length; id++) {
            if (typeof mVals[id] === 'number') {
              if (hasTrackInst) {
                ex.flodium_engine_track_inst_param(h, t >>> 0, id >>> 0, mVals[id]);
              } else {
                ex.flodium_engine_set_instrument_param(h, sk >>> 0, id >>> 0, mVals[id]);
              }
            }
          }
        }
      }
      const bands = dev.eqBands?.[t] || [];
      for (let b = 0; b < bands.length; b++) {
        const bd = bands[b];
        ex.flodium_engine_set_track_eq_band(h, t >>> 0, b >>> 0, bd.mode >>> 0, bd.freq, bd.q, bd.gain);
      }
      const c = dev.comps?.[t];
      if (c) {
        ex.flodium_engine_set_track_comp(h, t >>> 0, c.thresh, c.ratio, c.knee, c.attack, c.release, c.makeup);
      }
      if (hasTrackFx && fxFlagsAll[t] !== undefined) {
        ex.flodium_engine_set_track_fx_flags(h, t >>> 0, fxFlagsAll[t] >>> 0, driveAll[t] ?? 1.0);
      }
      if (hasTrackFilter) {
        for (let slot = 0; slot < 4; slot++) {
          ex.flodium_engine_set_track_filter(h, t >>> 0, slot >>> 0, 0, 1000.0, 0.707, 0.0);
        }
        const fltList = filtersAll[t] || [];
        for (const flt of fltList) {
          const mode = flt.enabled === false ? 0 : (flt.mode >>> 0);
          ex.flodium_engine_set_track_filter(h, t >>> 0, flt.slot >>> 0, mode, flt.freq, flt.q, flt.gain ?? 0);
        }
      }
      if (typeof convSendsAll[t] === 'number' && convSendsAll[t] > 0) {
        ex.flodium_engine_set_track_send(h, t >>> 0, 2, 6, convSendsAll[t], 0);
      }
    }
    ex.flodium_engine_set_convolver_preset(h, (dev.convPreset || 0) >>> 0, dev.convWet ?? 0.45);
  }

  if (customPools) {
    const entries = customPools instanceof Map ? customPools.entries() : Object.entries(customPools);
    for (const [poolIdRaw, pool] of entries) {
      if (!pool || !pool.left || pool.left.length < 4) continue;
      const len = Math.min(48000, pool.left.length);
      const bytes = len * 4;
      const pL = ex.blood_alloc(bytes, 16) >>> 0;
      const pR = ex.blood_alloc(bytes, 16) >>> 0;
      if (pL && pR) {
        const rArr = pool.right && pool.right.length >= len ? pool.right : pool.left;
        new Float32Array(ex.memory.buffer, pL, len).set(pool.left.subarray(0, len));
        new Float32Array(ex.memory.buffer, pR, len).set(rArr.subarray(0, len));
        ex.flodium_engine_load_audio_pool(h, Number(poolIdRaw) >>> 0, pL, len, pR, len);
      }
      if (pL) ex.blood_free(pL, bytes);
      if (pR) ex.blood_free(pR, bytes);
    }
  }

  for (const c of project.arrangement?.clips || []) {
    if (c.kind === 'midi') {
      ex.flodium_engine_midi_clip_upsert(
        h, c.engineId >>> 0, (c.track || 0) >>> 0, (c.instKind || 1) >>> 0, c.startBeat || 0, c.lenBeats || 4,
      );
      if (typeof ex.flodium_engine_midi_clip_set_meta === 'function') {
        ex.flodium_engine_midi_clip_set_meta(h, c.engineId >>> 0, c.offsetBeats || 0, c.muted ? 1 : 0);
      }
      for (const n of c.notes || []) {
        ex.flodium_engine_midi_note_upsert(
          h, c.engineId >>> 0, (n.idx || 0) >>> 0, n.pitch >>> 0, n.vel ?? 0.8, n.startBeat || 0, n.durBeat || 0.25,
        );
      }
      for (const pt of c.ccs || []) {
        ex.flodium_engine_midi_cc_upsert(
          h, c.engineId >>> 0, (pt.idx || 0) >>> 0, (pt.kind || 0) >>> 0, pt.beat || 0, pt.value || 0,
        );
      }
    } else if (c.kind === 'audio') {
      const curveWarp = ((c.fadeCurve ?? 1) & 3) | (c.warpEnabled ? 4 : 0) | (c.muted ? 8 : 0);
      ex.flodium_engine_audio_clip_upsert(
        h, c.engineId >>> 0, (c.track ?? 3) >>> 0, (c.poolId || 0) >>> 0,
        c.startBeat || 0, c.lenBeats || 4, c.srcOffsetSec || 0,
        c.fadeInBeats || 0, c.fadeOutBeats || 0, curveWarp >>> 0,
        c.gain ?? 0.85, c.warpRatio ?? 1.0, c.pitchSemi ?? 0.0,
      );
    }
  }

  if (typeof scope === 'string' && scope.startsWith('stem:')) {
    const stemTrack = Number(scope.slice(5));
    if (Number.isInteger(stemTrack) && stemTrack >= 0 && stemTrack < 64) {
      for (let t = 0; t < 64; t++) {
        ex.flodium_engine_set_track_mute_solo(h, t, t === stemTrack ? 2 : 0);
      }
    }
  }

  ex.flodium_engine_reset_dsp(h);
  ex.flodium_engine_set_playing(h, 1);
  return bpm;
}

/** Renders an isolated faster-than-realtime WAV bounce via Blood WASM SIMD128 + TPDF dithering. */
export async function renderOfflineBounce({
  wasmBytes,
  project,
  scope = 'master',
  lengthBeats = 16,
  format = 'pcm24',
  customPools = null,
  onProgress = null,
}) {
  const tStart = performance.now();
  const mod = await WebAssembly.compile(wasmBytes);
  const instance = await WebAssembly.instantiate(mod, {});
  const ex = instance.exports;
  if (typeof ex.__wasm_call_ctors === 'function') ex.__wasm_call_ctors();

  const outLOff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
  const outROff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
  const telOff = ex.blood_alloc(TELEMETRY_FLOATS * 4, 16) >>> 0;
  const pcmCap = BLOCK_SIZE * 6;
  const pcmOff = ex.blood_alloc(pcmCap, 16) >>> 0;
  const h = ex.flodium_engine_create(SAMPLE_RATE);

  try {
    const bpm = hydrateEngine(ex, h, project, customPools, scope);
    const totalFramesTarget = Math.max(BLOCK_SIZE, Math.ceil((lengthBeats * (60.0 / bpm)) * SAMPLE_RATE));
    const totalBlocks = Math.ceil(totalFramesTarget / BLOCK_SIZE);
    const frames = totalBlocks * BLOCK_SIZE;

    const bytesPerFrame = format === 'pcm16' ? 4 : format === 'pcm24' ? 6 : 8;
    const bitDepth = format === 'pcm16' ? 16 : format === 'pcm24' ? 24 : 32;
    const isFloat = format === 'f32';
    const payload = new Uint8Array(frames * bytesPerFrame);
    const payloadF32 = isFloat ? new Float32Array(payload.buffer) : null;

    const memBefore = ex.memory.buffer.byteLength;
    let maxPeak = 0;
    let lastLufs = -70;
    let viewL = new Float32Array(ex.memory.buffer, outLOff, BLOCK_SIZE);
    let viewR = new Float32Array(ex.memory.buffer, outROff, BLOCK_SIZE);
    let viewTel = new Float32Array(ex.memory.buffer, telOff, TELEMETRY_FLOATS);
    let viewPcm = new Uint8Array(ex.memory.buffer, pcmOff, pcmCap);

    for (let blk = 0; blk < totalBlocks; blk++) {
      ex.flodium_engine_process(h, outLOff, BLOCK_SIZE, outROff, BLOCK_SIZE);
      ex.flodium_engine_read_telemetry(h, telOff, TELEMETRY_FLOATS);

      if (viewL.buffer !== ex.memory.buffer) {
        viewL = new Float32Array(ex.memory.buffer, outLOff, BLOCK_SIZE);
        viewR = new Float32Array(ex.memory.buffer, outROff, BLOCK_SIZE);
        viewTel = new Float32Array(ex.memory.buffer, telOff, TELEMETRY_FLOATS);
        viewPcm = new Uint8Array(ex.memory.buffer, pcmOff, pcmCap);
      }

      if (viewTel[2] > maxPeak) maxPeak = viewTel[2];
      lastLufs = viewTel[3];
      for (let i = 0; i < BLOCK_SIZE; i++) {
        const a = Math.max(Math.abs(viewL[i]), Math.abs(viewR[i]));
        if (a > maxPeak) maxPeak = a;
      }

      if (format === 'pcm16') {
        const written = ex.flodium_engine_quantize_pcm16(h, 2, outLOff, BLOCK_SIZE, outROff, BLOCK_SIZE, pcmOff, BLOCK_SIZE * 4);
        payload.set(viewPcm.subarray(0, written), blk * BLOCK_SIZE * 4);
      } else if (format === 'pcm24') {
        const written = ex.flodium_engine_quantize_pcm24(h, 1, outLOff, BLOCK_SIZE, outROff, BLOCK_SIZE, pcmOff, BLOCK_SIZE * 6);
        payload.set(viewPcm.subarray(0, written), blk * BLOCK_SIZE * 6);
      } else {
        const dstBase = blk * BLOCK_SIZE * 2;
        for (let i = 0; i < BLOCK_SIZE; i++) {
          payloadF32[dstBase + i * 2] = viewL[i];
          payloadF32[dstBase + i * 2 + 1] = viewR[i];
        }
      }

      if (onProgress && ((blk & 31) === 0 || blk === totalBlocks - 1)) {
        onProgress((blk + 1) / totalBlocks);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    const heapDelta = ex.memory.buffer.byteLength - memBefore;
    const elapsedMs = Math.max(0.01, performance.now() - tStart);
    const durationSec = frames / SAMPLE_RATE;
    const rtSpeed = (durationSec * 1000) / elapsedMs;
    const wavBytes = encodeWavBuffer(payload, SAMPLE_RATE, 2, bitDepth, isFloat);
    const safeName = String(project?.name || 'flodium').toLowerCase().replace(/[^a-z0-9_-]+/g, '_');
    const tag = scope === 'master' ? 'master' : scope.replace(':', '');
    const filename = `${safeName}_${tag}_${format}.wav`;
    const truePeakDb = maxPeak > 1e-6 ? 20 * Math.log10(maxPeak) : -Infinity;

    return {
      wavBytes,
      filename,
      frames,
      sampleRate: SAMPLE_RATE,
      durationSec,
      elapsedMs,
      rtSpeed,
      peak: maxPeak,
      truePeakDb,
      lufs: lastLufs,
      heapDelta,
    };
  } finally {
    ex.flodium_engine_destroy(h);
    ex.blood_free(outLOff, BLOCK_SIZE * 4);
    ex.blood_free(outROff, BLOCK_SIZE * 4);
    ex.blood_free(telOff, TELEMETRY_FLOATS * 4);
    ex.blood_free(pcmOff, pcmCap);
  }
}

/**
 * Renders 2+ audio clips on the same track into one stereo Float32Array pair (up to 48,000 frames)
 * using an isolated Blood WASM engine instance so heterogeneous clips can merge cleanly.
 */
export async function consolidateAudioClipsPcm({ wasmBytes, clips, bpm = 124, customPools = null }) {
  if (!clips || clips.length === 0) throw new Error('No audio clips to consolidate');
  const minStart = Math.min(...clips.map((c) => c.startBeat));
  const maxEnd = Math.max(...clips.map((c) => c.startBeat + c.lenBeats));
  const totalBeats = Math.max(0.5, maxEnd - minStart);
  const secPerBeat = 60.0 / Math.max(20, bpm);
  const rawFrames = Math.ceil(totalBeats * secPerBeat * SAMPLE_RATE);
  const maxOutFrames = Math.min(48000, Math.max(BLOCK_SIZE, rawFrames));
  const totalBlocks = Math.ceil(maxOutFrames / BLOCK_SIZE);

  const mod = await WebAssembly.compile(wasmBytes);
  const instance = await WebAssembly.instantiate(mod, {});
  const ex = instance.exports;
  if (typeof ex.__wasm_call_ctors === 'function') ex.__wasm_call_ctors();

  const outLOff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
  const outROff = ex.blood_alloc(BLOCK_SIZE * 4, 16) >>> 0;
  const h = ex.flodium_engine_create(SAMPLE_RATE);

  try {
    ex.flodium_engine_clear_clips(h);
    ex.flodium_engine_set_bpm(h, bpm);
    ex.flodium_engine_set_loop(h, 0, 0.0, totalBeats + 8.0);
    ex.flodium_engine_set_metronome(h, 0);
    ex.flodium_engine_set_active_tracks(h, 1);
    ex.flodium_engine_set_flags(h, 0);
    ex.flodium_engine_set_master_gain(h, 1.0);
    ex.flodium_engine_set_track_source(h, 0, 4); // SRC_AUDIO_CLIP
    ex.flodium_engine_set_track_gain(h, 0, 1.0);
    ex.flodium_engine_set_track_pan(h, 0, 0.0);
    ex.flodium_engine_set_track_width(h, 0, 1.0);
    ex.flodium_engine_set_track_send(h, 0, 0, 4, 0.0, 0);
    ex.flodium_engine_set_track_send(h, 0, 1, 5, 0.0, 0);
    ex.flodium_engine_set_track_send(h, 0, 2, 6, 0.0, 0);

    if (customPools) {
      const entries = customPools instanceof Map ? customPools.entries() : Object.entries(customPools);
      for (const [poolIdRaw, pool] of entries) {
        if (!pool || !pool.left || pool.left.length < 4) continue;
        const len = Math.min(48000, pool.left.length);
        const bytes = len * 4;
        const pL = ex.blood_alloc(bytes, 16) >>> 0;
        const pR = ex.blood_alloc(bytes, 16) >>> 0;
        if (pL && pR) {
          const rArr = pool.right && pool.right.length >= len ? pool.right : pool.left;
          new Float32Array(ex.memory.buffer, pL, len).set(pool.left.subarray(0, len));
          new Float32Array(ex.memory.buffer, pR, len).set(rArr.subarray(0, len));
          ex.flodium_engine_load_audio_pool(h, Number(poolIdRaw) >>> 0, pL, len, pR, len);
        }
        if (pL) ex.blood_free(pL, bytes);
        if (pR) ex.blood_free(pR, bytes);
      }
    }

    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      if (c.muted) continue;
      const curveWarp = ((c.fadeCurve ?? 1) & 3) | (c.warpEnabled ? 4 : 0);
      ex.flodium_engine_audio_clip_upsert(
        h, i >>> 0, 0, (c.poolId || 0) >>> 0,
        Math.max(0, c.startBeat - minStart), c.lenBeats, c.srcOffsetSec || 0,
        c.fadeInBeats || 0, c.fadeOutBeats || 0, curveWarp >>> 0,
        c.gain ?? 0.85, c.warpRatio ?? 1.0, c.pitchSemi ?? 0.0,
      );
    }

    ex.flodium_engine_reset_dsp(h);
    ex.flodium_engine_set_playing(h, 1);

    const left = new Float32Array(maxOutFrames);
    const right = new Float32Array(maxOutFrames);
    let viewL = new Float32Array(ex.memory.buffer, outLOff, BLOCK_SIZE);
    let viewR = new Float32Array(ex.memory.buffer, outROff, BLOCK_SIZE);

    for (let blk = 0; blk < totalBlocks; blk++) {
      ex.flodium_engine_process(h, outLOff, BLOCK_SIZE, outROff, BLOCK_SIZE);
      if (viewL.buffer !== ex.memory.buffer) {
        viewL = new Float32Array(ex.memory.buffer, outLOff, BLOCK_SIZE);
        viewR = new Float32Array(ex.memory.buffer, outROff, BLOCK_SIZE);
      }
      const dstBase = blk * BLOCK_SIZE;
      const count = Math.min(BLOCK_SIZE, maxOutFrames - dstBase);
      for (let i = 0; i < count; i++) {
        left[dstBase + i] = viewL[i];
        right[dstBase + i] = viewR[i];
      }
    }

    return { left, right, frames: maxOutFrames, startBeat: minStart, lenBeats: totalBeats };
  } finally {
    ex.flodium_engine_destroy(h);
    ex.blood_free(outLOff, BLOCK_SIZE * 4);
    ex.blood_free(outROff, BLOCK_SIZE * 4);
  }
}

export function triggerBrowserDownload(bytes, filename, mime = 'application/octet-stream') {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = bytes instanceof Blob ? bytes : new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
