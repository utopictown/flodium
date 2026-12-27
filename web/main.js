import {
  createSharedMemory,
  pushCommand,
  pushCommandRaw,
  pushCommand8,
  readTelemetrySnapshot,
  floatToBits,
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
  CMD_SET_SEQ_ENABLED,
  CMD_SET_RECORD_PUNCH,
  CMD_SET_TRACK_SOURCE,
  CMD_RESET_DSP,
  FLAG_EQ,
  FLAG_COMP,
  FLAG_REVERB,
  FLAG_LIMITER,
  FLAG_ALL,
  FLAG_CONVOLVER,
  SRC_POLYBLEP,
  SRC_VA_SYNTH,
  SRC_FM_SYNTH,
  SRC_SAMPLER,
  SRC_AUDIO_CLIP,
  INST_TRACKS,
  BUS_MASTER,
  BUS_RETURN_REVERB,
  BUS_RETURN_PARALLEL,
  TEL_TRACKS_OFFSET,
  TEL_BUSES_OFFSET,
  TEL_TOTAL_FLOATS,
} from './shared_ring.js';
import { FlodiumGpuRenderer } from './gpu_renderer.js';
import { DeviceRackController } from './device_rack.js';
import { ArrangementController, makeDemoClips } from './arrangement.js';
import { PianoRollController } from './piano_roll.js';
import { HistoryManager } from './history.js';
import { ProjectStore, parseWavArrayBuffer } from './project_store.js';
import {
  renderOfflineBounce,
  consolidateAudioClipsPcm,
  encodeMidiFile,
  triggerBrowserDownload,
} from './exporter.js';

const $ = (id) => document.getElementById(id);

const canvas = $('gpu-canvas');
const renderer = new FlodiumGpuRenderer(canvas);

const telSnap = new Float32Array(TEL_TOTAL_FLOATS);
let sab = null;
let sabI32 = null;
let sabF32 = null;
let audioCtx = null;
let workletNode = null;
let audioInitialized = false;
let audioInitPromise = null;
let isPlaying = false;
let activeTracks = 4;
let masterGain = 0.72;
let dspFlags = FLAG_ALL;
let bpm = 124;
let loopEnabled = true;
let metroEnabled = false;
let autoEnabled = false;
let seqEnabled = true;
let benchmarkMode = false;
let preBenchSnapshot = null;
let recEnabled = false;
let punchEnabled = false;
const punchInBeat = 4.0;
const punchOutBeat = 12.0;
let selectedTrack = 0;
let lastFocusArea = 'arrangement'; // 'arrangement' | 'pianoroll'
let deviceRack = null;
let arrangement = null;
let pianoRoll = null;
let history = null;
const projectStore = new ProjectStore();
let defaultSnapshot = null;
let isApplyingSnapshot = false;
let cachedWasmBytes = null;
let bounceBusy = false;
let lastCamY = -1;
let lastZoomY = -1;
let lastSwRender = 0;
let lastSwCamX = -1;
let lastSwCamY = -1;
let lastSwZoomX = -1;
let lastSwZoomY = -1;

const BUS_NAMES = [
  'Bus 1 · Drums',
  'Bus 2 · Bass',
  'Bus 3 · Synths',
  'Bus 4 · FX',
  'Ret A · FDN Hall',
  'Ret B · Glue Comp',
  'Ret C · Conv IR',
];

const INITIAL_TRACK_DEFS = [
  { name: '1 MIDI', type: 'midi', defaultSrc: SRC_VA_SYNTH },
  { name: '2 MIDI', type: 'midi', defaultSrc: SRC_FM_SYNTH },
  { name: '3 Audio', type: 'audio', defaultSrc: SRC_AUDIO_CLIP },
  { name: '4 Audio', type: 'audio', defaultSrc: SRC_AUDIO_CLIP },
];

const DEMO_TRACK_DEFS = [
  { name: 'VA Bass', type: 'midi', defaultSrc: SRC_VA_SYNTH },
  { name: 'FM Chords', type: 'midi', defaultSrc: SRC_FM_SYNTH },
  { name: 'Sampler', type: 'midi', defaultSrc: SRC_SAMPLER },
  { name: 'Audio Stems', type: 'audio', defaultSrc: SRC_AUDIO_CLIP },
];

function makeTrackState(i, name, type) {
  return {
    idx: i,
    name,
    type,
    mute: false,
    solo: false,
    pol: false,
    gain: 0.45,
    pan: 0.0,
    width: 1.0,
    outBus: BUS_MASTER,
    scSrc: 0xFF,
    latency: 0,
    sendRev: 0.12,
    sendPar: 0.0,
    meterEl: null,
  };
}

let trackStates = INITIAL_TRACK_DEFS.map((d, i) => makeTrackState(i, d.name, d.type));

const busStates = BUS_NAMES.map((name, idx) => ({
  idx,
  name,
  outBus: BUS_MASTER,
  gain: idx === BUS_RETURN_PARALLEL ? 0.35 : 1.0,
  mute: false,
  latency: 0,
  meterEl: null,
  pdcEl: null,
}));

const FRAME_RING = 120;
const frameDt = new Float32Array(FRAME_RING);
let framePos = 0;
let frameCount = 0;
let lastFrameTime = performance.now();
let lastHudTime = 0;
let simBeats = 0;

function setBadge(el, text, cls) {
  el.textContent = text;
  el.className = `badge ${cls}`;
}

function setStatus(msg) {
  if ($('bounce-status')) $('bounce-status').textContent = msg;
}

function linToDb(v) {
  if (v <= 1e-6) return '-inf';
  return (20 * Math.log10(v)).toFixed(1);
}

function formatBarBeatTick(beats) {
  const b = Math.max(0, beats);
  const bar = Math.floor(b / 4) + 1;
  const beat = Math.floor(b % 4) + 1;
  const tick = Math.floor((b - Math.floor(b)) * 100);
  return `${String(bar).padStart(3, '0')}.${beat}.${String(tick).padStart(2, '0')}`;
}

function wouldCreateBusCycle(busIdx, destBus) {
  if (destBus === BUS_MASTER) return false;
  if (destBus === busIdx) return true;
  let cur = destBus;
  const visited = new Set([busIdx]);
  for (let steps = 0; steps < busStates.length + 2; steps++) {
    if (cur === BUS_MASTER || cur >= busStates.length) return false;
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = busStates[cur].outBus;
  }
  return true;
}

function sendTrackRouting(st) {
  if (!sabI32) return;
  const packed = (st.outBus & 0xFF) | ((st.scSrc & 0xFF) << 8);
  pushCommandRaw(sabI32, CMD_SET_TRACK_ROUTING, st.idx, packed, st.latency | 0);
}

function sendTrackMuteSolo(st) {
  if (!sabI32) return;
  const bits = (st.mute ? 1 : 0) | (st.solo ? 2 : 0) | (st.pol ? 4 : 0);
  pushCommandRaw(sabI32, CMD_SET_TRACK_MUTE_SOLO, st.idx, bits, 0);
}

function sendTrackSend(trackIdx, slot, bus, level, preFader = 0) {
  if (!sabI32) return;
  const packed = (trackIdx & 0xFF) | ((slot & 3) << 8) | ((bus & 0xF) << 10) | ((preFader & 1) << 14);
  pushCommandRaw(sabI32, CMD_SET_TRACK_SEND, packed, floatToBits(level), 0);
}

function sendBusParams(bs) {
  if (!sabI32) return;
  const packed = (bs.idx & 0xF) | ((bs.outBus & 0xF) << 4) | ((bs.mute ? 1 : 0) << 8);
  pushCommandRaw(sabI32, CMD_SET_BUS_PARAMS, packed, floatToBits(bs.gain), bs.latency | 0);
}

function sendRecordPunch() {
  if (!sabI32) return;
  const bits = (recEnabled ? 1 : 0) | (punchEnabled ? 2 : 0);
  const sel = arrangement ? arrangement.getSelectedClip() : null;
  const clipId = sel && sel.kind === 'midi' ? sel.engineId : 0;
  pushCommand8(sabI32, CMD_SET_RECORD_PUNCH, bits, floatToBits(punchInBeat), floatToBits(punchOutBeat), clipId);
}

function syncAllStateToWorklet() {
  if (!sabI32) return;
  pushCommand(sabI32, CMD_SET_BPM, 0, bpm);
  pushCommand(sabI32, CMD_SET_LOOP, loopEnabled ? 1 : 0, 0, 16);
  pushCommand(sabI32, CMD_SET_METRONOME, metroEnabled ? 1 : 0);
  pushCommand(sabI32, CMD_SET_AUTO_ENABLED, autoEnabled ? 1 : 0);
  pushCommand(sabI32, CMD_SET_TRACKS, activeTracks);
  pushCommand(sabI32, CMD_SET_MASTER_GAIN, 0, masterGain);
  pushCommand(sabI32, CMD_SET_FLAGS, dspFlags);
  pushCommand(sabI32, CMD_SET_SEQ_ENABLED, seqEnabled ? 1 : 0);
  sendRecordPunch();
  for (const st of trackStates) {
    pushCommand(sabI32, CMD_SET_TRACK_GAIN, st.idx, st.gain);
    pushCommand(sabI32, CMD_SET_TRACK_PAN, st.idx, st.pan);
    pushCommand(sabI32, CMD_SET_TRACK_WIDTH, st.idx, st.width);
    sendTrackMuteSolo(st);
    sendTrackRouting(st);
    sendTrackSend(st.idx, 0, BUS_RETURN_REVERB, st.sendRev, 0);
    sendTrackSend(st.idx, 1, BUS_RETURN_PARALLEL, st.sendPar, 0);
  }
  for (const bs of busStates) {
    sendBusParams(bs);
  }
  if (deviceRack) deviceRack.syncAllToWorklet();
  if (arrangement) arrangement.syncAllToWorklet(true);
}

function getTrackInfo(idx) {
  const st = trackStates[idx];
  if (!st) return null;
  const sourceKind = deviceRack ? deviceRack.sourceKinds[idx] : SRC_POLYBLEP;
  return { ...st, sourceKind };
}

function selectTrack(idx, syncDeviceRack = true) {
  if (idx < 0 || idx >= trackStates.length) return;
  selectedTrack = idx;
  if (syncDeviceRack && deviceRack) deviceRack.setSelectedTrack(idx, true);
  renderTrackHeaders();
}

function syncBounceScopeOptions() {
  const sel = $('sel-bounce-scope');
  if (!sel) return;
  const prev = sel.value;
  const opts = [
    '<option value="master">Master Mix</option>',
    ...trackStates.map((st, i) => `<option value="stem:${i}">Stem CH ${String(i + 1).padStart(2, '0')} (${st.name})</option>`),
    '<option value="stems-all">All Stems</option>',
  ];
  sel.innerHTML = opts.join('');
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  else sel.value = 'master';
}

function addInteractiveTrack(type) {
  if (trackStates.length >= INST_TRACKS) {
    setStatus(`Max ${INST_TRACKS} interactive tracks reached`);
    return null;
  }
  const idx = trackStates.length;
  const label = type === 'audio' ? `Audio ${String(idx + 1).padStart(2, '0')}` : `MIDI ${String(idx + 1).padStart(2, '0')}`;
  const st = makeTrackState(idx, label, type);
  trackStates.push(st);
  if (!benchmarkMode) {
    activeTracks = trackStates.length;
    renderer.setTrackCount(trackStates.length);
    if ($('sl-tracks')) $('sl-tracks').value = String(activeTracks);
    if ($('lbl-tracks')) $('lbl-tracks').textContent = String(activeTracks);
    if (sabI32) pushCommand(sabI32, CMD_SET_TRACKS, activeTracks);
  }
  if (deviceRack) {
    deviceRack.sourceKinds[idx] = type === 'audio' ? SRC_AUDIO_CLIP : SRC_VA_SYNTH;
    deviceRack.setTrackCount(trackStates.length);
    deviceRack.syncTrackToWorklet(idx);
  }
  if (sabI32) {
    pushCommand(sabI32, CMD_SET_TRACK_GAIN, st.idx, st.gain);
    pushCommand(sabI32, CMD_SET_TRACK_PAN, st.idx, st.pan);
    pushCommand(sabI32, CMD_SET_TRACK_WIDTH, st.idx, st.width);
    sendTrackMuteSolo(st);
    sendTrackRouting(st);
  }
  selectTrack(idx, true);
  buildMixerConsole();
  renderTrackHeaders();
  syncBounceScopeOptions();
  commitHistory(`Add ${label}`);
  setStatus(`Added ${label} (${type.toUpperCase()} track)`);
  return st;
}

function removeInteractiveTrack(idx) {
  if (idx < 0 || idx >= trackStates.length || trackStates.length <= 1) return;
  if (arrangement) arrangement.removeClipsOnTrack(idx);
  const removedName = trackStates[idx].name;
  trackStates.splice(idx, 1);
  // Re-index remaining tracks and clips cleanly
  const remap = new Map();
  trackStates.forEach((st, newIdx) => {
    remap.set(st.idx, newIdx);
    st.idx = newIdx;
  });
  if (arrangement) {
    for (const c of arrangement.clips) {
      if (remap.has(c.track)) c.track = remap.get(c.track);
    }
    arrangement.syncOverlay();
    arrangement.renderInspector();
    arrangement.syncAllToWorklet(true);
  }
  if (deviceRack) {
    const devSt = deviceRack.getState();
    const fallbackMacros = devSt.macros[0] ? structuredClone(devSt.macros[0]) : { [SRC_VA_SYNTH]: [], [SRC_FM_SYNTH]: [], [SRC_SAMPLER]: [] };
    const fallbackEq = devSt.eqBands[0] ? structuredClone(devSt.eqBands[0]) : [];
    devSt.sourceKinds.splice(idx, 1); devSt.sourceKinds.push(SRC_VA_SYNTH);
    devSt.presets.splice(idx, 1); devSt.presets.push(0);
    devSt.macros.splice(idx, 1); devSt.macros.push(fallbackMacros);
    devSt.eqBands.splice(idx, 1); devSt.eqBands.push(fallbackEq);
    devSt.comps.splice(idx, 1); devSt.comps.push({ thresh: -18, ratio: 3, knee: 6, attack: 8, release: 120, makeup: 1.5 });
    devSt.fxFlags.splice(idx, 1); devSt.fxFlags.push(7);
    devSt.driveAmt.splice(idx, 1); devSt.driveAmt.push(1.0);
    devSt.hasEqCard.splice(idx, 1); devSt.hasEqCard.push(true);
    devSt.hasCompCard.splice(idx, 1); devSt.hasCompCard.push(true);
    devSt.hasDriveCard.splice(idx, 1); devSt.hasDriveCard.push(false);
    devSt.filters.splice(idx, 1); devSt.filters.push([]);
    devSt.convSends.splice(idx, 1); devSt.convSends.push(0);
    devSt.selectedTrack = Math.min(selectedTrack, trackStates.length - 1);
    deviceRack.trackCount = trackStates.length;
    deviceRack.setState(devSt, true);
  }
  selectedTrack = Math.min(selectedTrack, trackStates.length - 1);
  if (!benchmarkMode) {
    activeTracks = trackStates.length;
    renderer.setTrackCount(trackStates.length);
  }
  syncTransportControlsToDom();
  buildMixerConsole();
  renderTrackHeaders();
  syncBounceScopeOptions();
  syncAllStateToWorklet();
  commitHistory(`Remove ${removedName}`);
  setStatus(`Removed ${removedName}`);
}

function renderTrackHeaders() {
  const list = $('track-header-list');
  if (!list) return;
  const rowH = renderer.getTrackRowHeightPx();
  list.style.transform = `translateY(${(-renderer.camY * renderer.zoomY).toFixed(1)}px)`;
  const canRemove = trackStates.length > 1;
  list.innerHTML = trackStates.map((st, i) => `
    <div class="th-row ${i & 1 ? 'alt' : ''} ${i === selectedTrack ? 'selected' : ''}" data-th-idx="${i}" style="height:${rowH.toFixed(1)}px">
      <span class="th-badge ${st.type === 'audio' ? 'audio' : ''}">${st.type === 'audio' ? 'AUD' : 'MID'}</span>
      <span class="th-name" title="${st.name}">${String(i + 1).padStart(2, '0')} ${st.name}</span>
      <div class="th-btns">
        <button class="mute-btn ${st.mute ? 'active' : ''}" data-th-m="${i}" title="Mute">M</button>
        <button class="solo-btn ${st.solo ? 'active' : ''}" data-th-s="${i}" title="Solo">S</button>
        <button data-th-add="${i}" title="New clip on CH ${i + 1}">+</button>
        ${canRemove ? `<button data-th-rem="${i}" title="Remove track">×</button>` : ''}
      </div>
    </div>
  `).join('');

  lastCamY = renderer.camY;
  lastZoomY = renderer.zoomY;
}

function syncTrackHeaderTransform() {
  const list = $('track-header-list');
  if (!list) return;
  if (renderer.camY === lastCamY && renderer.zoomY === lastZoomY) return;
  lastCamY = renderer.camY;
  lastZoomY = renderer.zoomY;
  const rowH = renderer.getTrackRowHeightPx();
  list.style.transform = `translateY(${(-renderer.camY * renderer.zoomY).toFixed(1)}px)`;
  for (const row of list.querySelectorAll('.th-row')) {
    row.style.height = `${rowH.toFixed(1)}px`;
  }
}

function captureProjectSnapshot() {
  return {
    version: 1,
    name: ($('proj-name')?.value || 'Flodium Session').trim() || 'Flodium Session',
    savedAt: new Date().toISOString(),
    transport: {
      bpm,
      activeTracks,
      masterGain,
      dspFlags,
      loopEnabled,
      loopEnd: 16,
      metroEnabled,
      autoEnabled,
      seqEnabled,
      punchEnabled,
      punchInBeat,
      punchOutBeat,
    },
    tracks: trackStates.map((st) => ({
      idx: st.idx,
      name: st.name,
      type: st.type,
      mute: st.mute,
      solo: st.solo,
      pol: st.pol,
      gain: st.gain,
      pan: st.pan,
      width: st.width,
      outBus: st.outBus,
      scSrc: st.scSrc,
      latency: st.latency,
      sendRev: st.sendRev,
      sendPar: st.sendPar,
    })),
    buses: busStates.map((bs) => ({
      idx: bs.idx,
      name: bs.name,
      outBus: bs.outBus,
      gain: bs.gain,
      mute: bs.mute,
      latency: bs.latency,
    })),
    devices: deviceRack ? deviceRack.getState() : null,
    arrangement: arrangement ? arrangement.getState() : { selectedUid: null, clips: [] },
  };
}

function syncTransportControlsToDom() {
  if ($('sl-bpm')) $('sl-bpm').value = String(bpm);
  if ($('lbl-bpm')) $('lbl-bpm').textContent = String(bpm);
  if ($('sl-tracks')) $('sl-tracks').value = String(activeTracks);
  if ($('lbl-tracks')) $('lbl-tracks').textContent = String(activeTracks);
  if ($('sl-gain')) $('sl-gain').value = String(Math.round(masterGain * 100));
  if ($('lbl-gain')) $('lbl-gain').textContent = masterGain.toFixed(2);
  if ($('tog-loop')) $('tog-loop').classList.toggle('active', loopEnabled);
  if ($('tog-metro')) $('tog-metro').classList.toggle('active', metroEnabled);
  if ($('tog-auto')) $('tog-auto').classList.toggle('active', autoEnabled);
  if ($('tog-seq')) $('tog-seq').classList.toggle('active', seqEnabled);
  if ($('tog-punch')) $('tog-punch').classList.toggle('active', punchEnabled);
  if ($('tog-eq')) $('tog-eq').classList.toggle('active', (dspFlags & FLAG_EQ) !== 0);
  if ($('tog-comp')) $('tog-comp').classList.toggle('active', (dspFlags & FLAG_COMP) !== 0);
  if ($('tog-rev')) $('tog-rev').classList.toggle('active', (dspFlags & FLAG_REVERB) !== 0);
  if ($('tog-conv')) $('tog-conv').classList.toggle('active', (dspFlags & FLAG_CONVOLVER) !== 0);
  if ($('tog-lim')) $('tog-lim').classList.toggle('active', (dspFlags & FLAG_LIMITER) !== 0);
}

function applyProjectSnapshot(snap, syncWorklet = true) {
  if (!snap) return;
  isApplyingSnapshot = true;
  try {
    if (snap.name && $('proj-name')) $('proj-name').value = snap.name;
    const tr = snap.transport || {};
    if (typeof tr.bpm === 'number') bpm = tr.bpm;
    if (typeof tr.activeTracks === 'number') activeTracks = tr.activeTracks;
    if (typeof tr.masterGain === 'number') masterGain = tr.masterGain;
    if (typeof tr.dspFlags === 'number') dspFlags = tr.dspFlags;
    if (typeof tr.loopEnabled === 'boolean') loopEnabled = tr.loopEnabled;
    if (typeof tr.metroEnabled === 'boolean') metroEnabled = tr.metroEnabled;
    if (typeof tr.autoEnabled === 'boolean') autoEnabled = tr.autoEnabled;
    if (typeof tr.seqEnabled === 'boolean') seqEnabled = tr.seqEnabled;
    if (typeof tr.punchEnabled === 'boolean') punchEnabled = tr.punchEnabled;
    syncTransportControlsToDom();

    if (Array.isArray(snap.tracks) && snap.tracks.length > 0) {
      trackStates = snap.tracks.slice(0, INST_TRACKS).map((src, i) => ({
        idx: i,
        name: src.name || (INITIAL_TRACK_DEFS[i]?.name || `CH ${String(i + 1).padStart(2, '0')}`),
        type: src.type || (INITIAL_TRACK_DEFS[i]?.type || 'midi'),
        mute: !!src.mute,
        solo: !!src.solo,
        pol: !!src.pol,
        gain: src.gain ?? 0.085,
        pan: src.pan ?? 0,
        width: src.width ?? 1.0,
        outBus: src.outBus ?? BUS_MASTER,
        scSrc: src.scSrc ?? 0xFF,
        latency: src.latency ?? 0,
        sendRev: src.sendRev ?? 0.2,
        sendPar: src.sendPar ?? 0.0,
        meterEl: null,
      }));
      if (selectedTrack >= trackStates.length) selectedTrack = trackStates.length - 1;
    }
    if (Array.isArray(snap.buses)) {
      for (const src of snap.buses) {
        const dst = busStates[src.idx];
        if (!dst) continue;
        Object.assign(dst, {
          outBus: src.outBus ?? dst.outBus,
          gain: src.gain ?? dst.gain,
          mute: !!src.mute,
          latency: src.latency ?? dst.latency,
        });
      }
    }
    buildMixerConsole();
    if (deviceRack) {
      deviceRack.trackCount = trackStates.length;
      if (snap.devices) deviceRack.setState(snap.devices, syncWorklet);
      else deviceRack.render();
    }
    if (arrangement && snap.arrangement) arrangement.setState(snap.arrangement, syncWorklet);
    if (pianoRoll) {
      pianoRoll.refreshClipOptions();
      pianoRoll.draw(isPlaying && audioInitialized ? (telSnap[21] || 0) : simBeats);
    }
    if (!benchmarkMode) {
      activeTracks = trackStates.length;
      renderer.setTrackCount(trackStates.length);
      syncTransportControlsToDom();
    }
    renderTrackHeaders();
    syncBounceScopeOptions();
    if (syncWorklet) syncAllStateToWorklet();
  } finally {
    isApplyingSnapshot = false;
  }
}

function setBenchmarkMode(enabled) {
  const next = !!enabled;
  if (next === benchmarkMode) return;
  const btnBench = $('btn-bench-mode');
  const btnAudio = $('btn-audio');
  if (next) {
    preBenchSnapshot = captureProjectSnapshot();
    benchmarkMode = true;
    seqEnabled = false;
    activeTracks = 64;
    if (sabI32) {
      pushCommand(sabI32, CMD_SET_SEQ_ENABLED, 0);
      pushCommand(sabI32, CMD_SET_TRACKS, 64);
      for (let t = 0; t < 64; t++) {
        pushCommand8(sabI32, CMD_SET_TRACK_SOURCE, t, SRC_POLYBLEP);
        pushCommand(sabI32, CMD_SET_TRACK_GAIN, t, 0.085);
      }
    }
    const prims = (Number($('sl-prims')?.value) || 120) * 1000;
    renderer.setBenchmarkMode(true, prims);
    syncTransportControlsToDom();
    if (btnBench) btnBench.classList.add('active');
    if (btnAudio && !isPlaying) btnAudio.textContent = 'Play 64-Ch';
    setStatus(`Benchmark Mode ON: 64-Ch PolyBLEP + ${Math.round(prims / 1000)}k GPU primitives`);
  } else {
    benchmarkMode = false;
    renderer.setBenchmarkMode(false);
    if (btnBench) btnBench.classList.remove('active');
    if (preBenchSnapshot) {
      applyProjectSnapshot(preBenchSnapshot, true);
      preBenchSnapshot = null;
    } else {
      activeTracks = trackStates.length;
      renderer.setTrackCount(trackStates.length);
      syncTransportControlsToDom();
      syncAllStateToWorklet();
    }
    if (btnAudio && !isPlaying) btnAudio.textContent = 'Play';
    setStatus('Benchmark Mode OFF: DAW Arrangement restored');
  }
}

function loadDemoSession() {
  if (benchmarkMode) setBenchmarkMode(false);
  const demoTracks = DEMO_TRACK_DEFS.map((d, i) => ({
    ...makeTrackState(i, d.name, d.type),
    gain: i === 3 ? 0.45 : 0.35,
    pan: -0.3 + i * 0.2,
    sendRev: 0.18,
  }));
  const baseDev = deviceRack ? deviceRack.getState() : null;
  if (baseDev) {
    baseDev.selectedTrack = 0;
    for (let i = 0; i < DEMO_TRACK_DEFS.length; i++) {
      baseDev.sourceKinds[i] = DEMO_TRACK_DEFS[i].defaultSrc;
      baseDev.presets[i] = 0;
    }
  }
  const demoSnap = {
    version: 1,
    name: 'Flodium Demo (Dm)',
    transport: {
      bpm: 124,
      activeTracks: 4,
      masterGain: 0.72,
      dspFlags: FLAG_ALL,
      loopEnabled: true,
      loopEnd: 16,
      metroEnabled: false,
      autoEnabled: false,
      seqEnabled: true,
      punchEnabled: false,
      punchInBeat,
      punchOutBeat,
    },
    tracks: demoTracks,
    buses: busStates.map((bs) => ({
      idx: bs.idx,
      name: bs.name,
      outBus: BUS_MASTER,
      gain: bs.idx === BUS_RETURN_PARALLEL ? 0.35 : 1.0,
      mute: false,
      latency: 0,
    })),
    devices: baseDev,
    arrangement: {
      selectedUid: 'm0',
      clips: makeDemoClips(),
    },
  };
  applyProjectSnapshot(demoSnap, true);
  if (history) history.reset(captureProjectSnapshot(), 'Loaded Demo Session');
  updateHistoryUi();
  setStatus('Loaded Flodium Demo (Dm) — 4 tracks, 5 clips');
}

function updateHistoryUi() {
  if (!history) return;
  const btnU = $('btn-undo');
  const btnR = $('btn-redo');
  if (btnU) {
    btnU.disabled = !history.canUndo();
    btnU.title = history.canUndo() ? `Undo: ${history.getUndoLabel()} (Ctrl+Z)` : 'Undo (Ctrl+Z)';
  }
  if (btnR) {
    btnR.disabled = !history.canRedo();
    btnR.title = history.canRedo() ? `Redo: ${history.getRedoLabel()} (Ctrl+Shift+Z)` : 'Redo (Ctrl+Shift+Z)';
  }
  if ($('hist-count')) {
    $('hist-count').textContent = `${history.undoStack.length} undo · ${history.redoStack.length} redo`;
  }
  const ul = $('hist-list');
  if (ul) {
    ul.innerHTML = history.getRecentLog(6).map((item) =>
      `<li class="${item.isCurrent ? 'current' : ''}"><span>${item.label}</span><span>${item.isCurrent ? 'HEAD' : ''}</span></li>`
    ).join('');
  }
}

function commitHistory(label, coalesceKey = null) {
  if (!history || isApplyingSnapshot) return;
  history.commit(label, captureProjectSnapshot(), coalesceKey);
  updateHistoryUi();
}

function doUndo() {
  if (!history || !history.canUndo()) return;
  const snap = history.undo();
  if (snap) applyProjectSnapshot(snap, true);
  updateHistoryUi();
}

function doRedo() {
  if (!history || !history.canRedo()) return;
  const snap = history.redo();
  if (snap) applyProjectSnapshot(snap, true);
  updateHistoryUi();
}

async function refreshProjectList(selectedName = null) {
  const names = await projectStore.listProjects();
  const sel = $('sel-opfs-projects');
  if (!sel) return names;
  if (names.length === 0) {
    sel.innerHTML = '<option value="">(no saved projects)</option>';
    return names;
  }
  sel.innerHTML = names.map((n) =>
    `<option value="${n.replace(/"/g, '&quot;')}" ${n === selectedName ? 'selected' : ''}>${n}</option>`
  ).join('');
  return names;
}

async function saveCurrentProject() {
  const name = ($('proj-name')?.value || 'Flodium Session').trim() || 'Flodium Session';
  const res = await projectStore.saveProject(name, captureProjectSnapshot());
  await refreshProjectList(res.name);
  setStatus(`Saved "${res.name}" to ${res.backend}`);
}

async function pushRestoredPoolsToWorklet() {
  const pools = await projectStore.loadAllAudioPools(8);
  if (workletNode) {
    for (const [poolId, entry] of pools.entries()) {
      const len = Math.min(48000, entry.left.length);
      const lCopy = new Float32Array(entry.left.subarray(0, len));
      const rCopy = new Float32Array((entry.right || entry.left).subarray(0, len));
      workletNode.port.postMessage({ type: 'load_audio_pool', poolId, left: lCopy, right: rCopy }, [lCopy.buffer, rCopy.buffer]);
    }
  }
  return pools;
}

async function loadProjectByName(name) {
  if (!name) return;
  const snap = await projectStore.loadProject(name);
  await pushRestoredPoolsToWorklet();
  applyProjectSnapshot(snap, true);
  if (history) history.reset(captureProjectSnapshot(), `Loaded ${snap.name || name}`);
  updateHistoryUi();
  setStatus(`Loaded "${snap.name || name}" from ${projectStore.backend}`);
}

async function importAudioFile(file, explicitPoolId = null) {
  if (!file) return;
  const raw = await file.arrayBuffer();
  let decoded = null;
  try {
    decoded = parseWavArrayBuffer(raw);
  } catch (wavErr) {
    if (audioCtx) {
      try {
        const ab = await audioCtx.decodeAudioData(raw.slice(0));
        decoded = {
          left: new Float32Array(ab.getChannelData(0)),
          right: new Float32Array(ab.numberOfChannels > 1 ? ab.getChannelData(1) : ab.getChannelData(0)),
          frames: ab.length,
          sampleRate: ab.sampleRate,
        };
      } catch {
        throw new Error(`Unsupported or corrupt audio file: ${file.name}`);
      }
    } else {
      throw new Error(`Invalid WAV (${wavErr.message}). Start Audio for MP3/FLAC.`);
    }
  }
  const selClip = arrangement ? arrangement.getSelectedClip() : null;
  const poolId = explicitPoolId !== null ? explicitPoolId : (selClip && selClip.kind === 'audio' ? selClip.poolId : 0);
  await projectStore.saveAudioPool(poolId, decoded.left, decoded.right, { name: file.name, sampleRate: decoded.sampleRate });
  if (workletNode) {
    const len = Math.min(48000, decoded.left.length);
    const lCopy = new Float32Array(decoded.left.subarray(0, len));
    const rCopy = new Float32Array(decoded.right.subarray(0, len));
    workletNode.port.postMessage({ type: 'load_audio_pool', poolId, left: lCopy, right: rCopy }, [lCopy.buffer, rCopy.buffer]);
  }
  if (arrangement) {
    arrangement.addOrUpdateAudioPoolClip(poolId, file.name.replace(/\.[^.]+$/, ''));
  }
  setStatus(`Imported ${file.name} (${decoded.frames} frames) → Pool ${poolId + 1}`);
}

async function fetchWasmBytes() {
  if (!cachedWasmBytes) {
    const resp = await fetch('/dist/flodium_dsp.wasm');
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching WASM`);
    cachedWasmBytes = await resp.arrayBuffer();
  }
  return cachedWasmBytes;
}

async function handleConsolidateAudio(targets) {
  try {
    const wasmBytes = await fetchWasmBytes();
    const res = await consolidateAudioClipsPcm({
      wasmBytes,
      clips: targets,
      bpm,
      customPools: projectStore.getLoadedPoolsMap(),
    });
    // Pick a user/merged pool slot (4..7) not currently used by any clip outside `targets`
    const targetUids = new Set(targets.map((c) => c.uid));
    const usedPools = new Set(
      (arrangement?.clips || [])
        .filter((c) => c.kind === 'audio' && !targetUids.has(c.uid))
        .map((c) => c.poolId),
    );
    let poolId = 4;
    for (let p = 4; p < 8; p++) {
      if (!usedPools.has(p)) { poolId = p; break; }
    }
    await projectStore.saveAudioPool(poolId, res.left, res.right, { name: `Merged ${targets.length}`, sampleRate: 48000 });
    if (workletNode) {
      const lCopy = new Float32Array(res.left);
      const rCopy = new Float32Array(res.right);
      workletNode.port.postMessage({ type: 'load_audio_pool', poolId, left: lCopy, right: rCopy }, [lCopy.buffer, rCopy.buffer]);
    }
    return { poolId, frames: res.frames };
  } catch (err) {
    setStatus(`Audio merge error: ${err.message || err}`);
    return null;
  }
}

async function runBounceExport() {
  if (bounceBusy) return;
  bounceBusy = true;
  const btn = $('btn-bounce-wav');
  const barEl = $('bounce-bar');
  try {
    btn.disabled = true;
    setStatus('Fetching WASM module…');
    const wasmBytes = await fetchWasmBytes();
    const scopeSel = $('sel-bounce-scope').value;
    const lenBeats = Number($('sel-bounce-len').value) || 16;
    const fmt = $('sel-bounce-fmt').value || 'pcm24';
    const proj = captureProjectSnapshot();
    const scopes = scopeSel === 'stems-all' ? trackStates.map((_, i) => `stem:${i}`) : [scopeSel];

    let lastRes = null;
    for (let si = 0; si < scopes.length; si++) {
      const sc = scopes[si];
      lastRes = await renderOfflineBounce({
        wasmBytes,
        project: proj,
        scope: sc,
        lengthBeats: lenBeats,
        format: fmt,
        customPools: projectStore.getLoadedPoolsMap(),
        onProgress: (p) => {
          const pct = ((si + p) / scopes.length) * 100;
          barEl.style.width = `${pct.toFixed(1)}%`;
          setStatus(`Rendering ${sc} (${fmt}) ${pct.toFixed(0)}%…`);
        },
      });
      triggerBrowserDownload(lastRes.wavBytes, lastRes.filename, 'audio/wav');
    }
    if (lastRes) {
      setStatus(`Done ${scopes.length > 1 ? '4 stems' : lastRes.filename} · ${lastRes.rtSpeed.toFixed(1)}x RT · ${lastRes.lufs.toFixed(1)} LUFS · ${lastRes.truePeakDb === -Infinity ? '-inf' : lastRes.truePeakDb.toFixed(1)} dBTP · ${lastRes.heapDelta} B`);
    }
  } catch (err) {
    setStatus(`Bounce error: ${err.message || err}`);
    console.error(err);
  } finally {
    btn.disabled = false;
    bounceBusy = false;
  }
}

async function initAudioGraph() {
  if (audioInitialized) return;
  if (audioInitPromise) return audioInitPromise;

  audioInitPromise = (async () => {
    if (typeof SharedArrayBuffer === 'undefined' || !window.crossOriginIsolated) {
      setBadge($('sab-badge'), 'NO COOP/COEP', 'fail');
      throw new Error('SharedArrayBuffer requires cross-origin isolation (COOP/COEP headers)');
    }

    sab = createSharedMemory();
    sabI32 = new Int32Array(sab);
    sabF32 = new Float32Array(sab);

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });

    const [wasmResp] = await Promise.all([
      fetch('/dist/flodium_dsp.wasm'),
      audioCtx.audioWorklet.addModule('/worklet.js'),
    ]);
    const wasmBytes = await wasmResp.arrayBuffer();
    cachedWasmBytes = wasmBytes;
    const wasmModule = await WebAssembly.compile(wasmBytes);

    workletNode = new AudioWorkletNode(audioCtx, 'flodium-dsp-processor', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });

    await new Promise((resolve, reject) => {
      workletNode.port.onmessage = (ev) => {
        const m = ev.data;
        if (m && m.type === 'ready') resolve(m);
        else if (m && m.type === 'error') reject(new Error(m.message));
      };
      workletNode.port.postMessage({ type: 'init', wasmModule, sab });
    });

    workletNode.connect(audioCtx.destination);
    audioInitialized = true;
    await pushRestoredPoolsToWorklet();
    syncAllStateToWorklet();
  })();

  try {
    await audioInitPromise;
  } catch (err) {
    audioInitPromise = null;
    throw err;
  }
}

async function ensureAudio() {
  if (!audioInitialized) {
    await initAudioGraph();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
}

function buildMixerConsole() {
  const root = $('mixer-strips');
  root.innerHTML = '';

  for (const st of trackStates) {
    const el = document.createElement('div');
    el.className = 'strip';
    el.dataset.trackIdx = String(st.idx);
    const outOpts = [
      [8, 'Master'],
      [0, 'Drums'],
      [1, 'Bass'],
      [2, 'Synths'],
      [3, 'FX'],
    ].map(([val, lbl]) => `<option value="${val}" ${st.outBus === val ? 'selected' : ''}>${lbl}</option>`).join('');

    const scOpts = [
      [255, 'Off'],
      ...(st.idx !== 0 ? [[0, 'Ch 01']] : []),
      ...(st.idx !== 1 ? [[1, 'Ch 02']] : []),
      ...(st.idx !== 2 ? [[2, 'Ch 03']] : []),
    ].map(([val, lbl]) => `<option value="${val}" ${st.scSrc === val ? 'selected' : ''}>${lbl}</option>`).join('');

    const latOpts = [0, 64, 256]
      .map((val) => `<option value="${val}" ${st.latency === val ? 'selected' : ''}>${val === 0 ? '0 smpl' : `+${val} smpl`}</option>`)
      .join('');

    el.innerHTML = `
      <div>
        <div class="strip-head">
          <span class="strip-name">CH ${String(st.idx + 1).padStart(2, '0')} · ${st.type === 'audio' ? 'A' : 'M'}</span>
          <span class="strip-pdc" data-pdc>${st.latency ? `+${st.latency} ins` : '0 smpl'}</span>
        </div>
        <div class="strip-btns">
          <button class="mute-btn ${st.mute ? 'active' : ''}" data-m>M</button>
          <button class="solo-btn ${st.solo ? 'active' : ''}" data-s>S</button>
          <button class="pol-btn ${st.pol ? 'active' : ''}" data-p title="Phase Invert">Ø</button>
        </div>
        <div class="strip-row"><span>Vol</span><input type="range" min="0" max="150" value="${Math.round(st.gain * 500)}" data-gain /></div>
        <div class="strip-row"><span>Pan</span><input type="range" min="-100" max="100" value="${Math.round(st.pan * 100)}" data-pan /></div>
        <div class="strip-row"><span>Wid</span><input type="range" min="0" max="200" value="${Math.round(st.width * 100)}" data-wid /></div>
        <div class="strip-row"><span>Rev</span><input type="range" min="0" max="100" value="${Math.round(st.sendRev * 100)}" data-rev /></div>
        <div class="strip-row"><span>Out</span><select data-out>${outOpts}</select></div>
        <div class="strip-row"><span>SC</span><select data-sc>${scOpts}</select></div>
        <div class="strip-row"><span>Lat</span><select data-lat>${latOpts}</select></div>
      </div>
      <div class="strip-meter"><div class="strip-meter-fill" data-meter></div></div>
    `;

    const btnM = el.querySelector('[data-m]');
    const btnS = el.querySelector('[data-s]');
    const btnP = el.querySelector('[data-p]');
    const pdcLbl = el.querySelector('[data-pdc]');
    st.meterEl = el.querySelector('[data-meter]');

    btnM.addEventListener('click', () => {
      st.mute = !st.mute;
      btnM.classList.toggle('active', st.mute);
      sendTrackMuteSolo(st);
      renderTrackHeaders();
      commitHistory(`CH ${st.idx + 1} ${st.mute ? 'Mute' : 'Unmute'}`);
    });
    btnS.addEventListener('click', () => {
      st.solo = !st.solo;
      btnS.classList.toggle('active', st.solo);
      sendTrackMuteSolo(st);
      renderTrackHeaders();
      commitHistory(`CH ${st.idx + 1} ${st.solo ? 'Solo' : 'Unsolo'}`);
    });
    btnP.addEventListener('click', () => {
      st.pol = !st.pol;
      btnP.classList.toggle('active', st.pol);
      sendTrackMuteSolo(st);
      commitHistory(`CH ${st.idx + 1} Polarity`);
    });
    el.querySelector('[data-gain]').addEventListener('input', (e) => {
      st.gain = Number(e.target.value) / 500.0;
      if (sabI32) pushCommand(sabI32, CMD_SET_TRACK_GAIN, st.idx, st.gain);
      commitHistory(`CH ${st.idx + 1} Vol`, `tr_gain_${st.idx}`);
    });
    el.querySelector('[data-pan]').addEventListener('input', (e) => {
      st.pan = Number(e.target.value) / 100.0;
      if (sabI32) pushCommand(sabI32, CMD_SET_TRACK_PAN, st.idx, st.pan);
      commitHistory(`CH ${st.idx + 1} Pan`, `tr_pan_${st.idx}`);
    });
    el.querySelector('[data-wid]').addEventListener('input', (e) => {
      st.width = Number(e.target.value) / 100.0;
      if (sabI32) pushCommand(sabI32, CMD_SET_TRACK_WIDTH, st.idx, st.width);
      commitHistory(`CH ${st.idx + 1} Width`, `tr_wid_${st.idx}`);
    });
    el.querySelector('[data-rev]').addEventListener('input', (e) => {
      st.sendRev = Number(e.target.value) / 100.0;
      sendTrackSend(st.idx, 0, BUS_RETURN_REVERB, st.sendRev, 0);
      commitHistory(`CH ${st.idx + 1} Rev Send`, `tr_rev_${st.idx}`);
    });
    el.querySelector('[data-out]').addEventListener('change', (e) => {
      st.outBus = Number(e.target.value);
      sendTrackRouting(st);
      commitHistory(`CH ${st.idx + 1} Out Bus`);
    });
    el.querySelector('[data-sc]').addEventListener('change', (e) => {
      st.scSrc = Number(e.target.value);
      sendTrackRouting(st);
      commitHistory(`CH ${st.idx + 1} Sidechain`);
    });
    el.querySelector('[data-lat]').addEventListener('change', (e) => {
      st.latency = Number(e.target.value);
      pdcLbl.textContent = st.latency ? `+${st.latency} ins` : '0 smpl';
      sendTrackRouting(st);
      commitHistory(`CH ${st.idx + 1} Latency`);
    });

    root.appendChild(el);
  }

  for (const bs of busStates) {
    const el = document.createElement('div');
    el.className = 'strip bus-strip';
    el.dataset.busIdx = String(bs.idx);
    const outOpts = [
      [8, 'Master'],
      ...(bs.idx !== 0 ? [[0, 'Drums']] : []),
      ...(bs.idx !== 1 ? [[1, 'Bass']] : []),
      ...(bs.idx !== 2 ? [[2, 'Synths']] : []),
    ].map(([val, lbl]) => `<option value="${val}" ${bs.outBus === val ? 'selected' : ''}>${lbl}</option>`).join('');

    const latOpts = [0, 64, 128]
      .map((val) => `<option value="${val}" ${bs.latency === val ? 'selected' : ''}>${val === 0 ? '0 smpl' : `+${val} smpl`}</option>`)
      .join('');

    el.innerHTML = `
      <div>
        <div class="strip-head"><span class="strip-name">${bs.name}</span></div>
        <div class="strip-row"><span>PDC</span><span class="strip-pdc" data-pdc>${bs.latency ? `+${bs.latency} smpl` : '0 smpl'}</span></div>
        <div class="strip-btns"><button class="mute-btn ${bs.mute ? 'active' : ''}" data-m>Mute</button></div>
        <div class="strip-row"><span>Gain</span><input type="range" min="0" max="150" value="${Math.round(bs.gain * 100)}" data-gain /></div>
        <div class="strip-row"><span>Out</span><select data-out>${outOpts}</select></div>
        <div class="strip-row"><span>Lat</span><select data-lat>${latOpts}</select></div>
      </div>
      <div class="strip-meter"><div class="strip-meter-fill" data-meter></div></div>
    `;
    bs.meterEl = el.querySelector('[data-meter]');
    bs.pdcEl = el.querySelector('[data-pdc]');

    const btnM = el.querySelector('[data-m]');
    btnM.addEventListener('click', () => {
      bs.mute = !bs.mute;
      btnM.classList.toggle('active', bs.mute);
      sendBusParams(bs);
      commitHistory(`${bs.name} ${bs.mute ? 'Mute' : 'Unmute'}`);
    });
    el.querySelector('[data-gain]').addEventListener('input', (e) => {
      bs.gain = Number(e.target.value) / 100.0;
      sendBusParams(bs);
      commitHistory(`${bs.name} Gain`, `bus_gain_${bs.idx}`);
    });
    el.querySelector('[data-out]').addEventListener('change', (e) => {
      const nextOut = Number(e.target.value);
      if (wouldCreateBusCycle(bs.idx, nextOut)) {
        e.target.value = String(bs.outBus);
        setStatus(`Routing cycle rejected: ${bs.name} cannot route into a downstream loop`);
        return;
      }
      bs.outBus = nextOut;
      sendBusParams(bs);
      commitHistory(`${bs.name} Out Bus`);
    });
    el.querySelector('[data-lat]').addEventListener('change', (e) => {
      bs.latency = Number(e.target.value);
      sendBusParams(bs);
      commitHistory(`${bs.name} Latency`);
    });

    root.appendChild(el);
  }
}

function setupPointerControls() {
  let dragging = false;
  let clipDragging = false;
  let lastX = 0;
  let lastY = 0;

  canvas.addEventListener('pointerdown', (e) => {
    lastFocusArea = 'arrangement';
    if (arrangement && arrangement.handlePointerDown(e)) {
      clipDragging = true;
      canvas.setPointerCapture(e.pointerId);
      return;
    }
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener('dblclick', (e) => {
    lastFocusArea = 'arrangement';
    if (arrangement) arrangement.handleDoubleClick(e);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (clipDragging && arrangement) {
      arrangement.handlePointerMove(e);
      return;
    }
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    renderer.camX = Math.max(0, Math.min(4400, renderer.camX - dx / renderer.zoomX));
    renderer.camY = Math.max(0, Math.min(900, renderer.camY - dy / renderer.zoomY));
    syncTrackHeaderTransform();
  });

  canvas.addEventListener('pointerup', (e) => {
    if (clipDragging && arrangement) {
      arrangement.handlePointerUp();
      clipDragging = false;
    }
    dragging = false;
    if (canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
  });

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0018);
      if (e.shiftKey) {
        renderer.zoomY = Math.max(0.8, Math.min(4.0, renderer.zoomY * factor));
      } else {
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const worldBefore = renderer.camX + mx / renderer.zoomX;
        renderer.zoomX = Math.max(0.2, Math.min(8.0, renderer.zoomX * factor));
        renderer.camX = Math.max(0, worldBefore - mx / renderer.zoomX);
      }
      syncTrackHeaderTransform();
    },
    { passive: false },
  );

  // Track Header sidebar events
  const thList = $('track-header-list');
  if (thList) {
    thList.addEventListener('click', (e) => {
      const mBtn = e.target.closest('[data-th-m]');
      if (mBtn) {
        const i = Number(mBtn.dataset.thM);
        const st = trackStates[i];
        if (!st) return;
        st.mute = !st.mute;
        sendTrackMuteSolo(st);
        buildMixerConsole();
        renderTrackHeaders();
        commitHistory(`CH ${i + 1} ${st.mute ? 'Mute' : 'Unmute'}`);
        return;
      }
      const sBtn = e.target.closest('[data-th-s]');
      if (sBtn) {
        const i = Number(sBtn.dataset.thS);
        const st = trackStates[i];
        if (!st) return;
        st.solo = !st.solo;
        sendTrackMuteSolo(st);
        buildMixerConsole();
        renderTrackHeaders();
        commitHistory(`CH ${i + 1} ${st.solo ? 'Solo' : 'Unsolo'}`);
        return;
      }
      const addBtn = e.target.closest('[data-th-add]');
      if (addBtn) {
        const i = Number(addBtn.dataset.thAdd);
        if (arrangement) arrangement.createClipOnTrack(i, null, 4.0);
        return;
      }
      const remBtn = e.target.closest('[data-th-rem]');
      if (remBtn) {
        removeInteractiveTrack(Number(remBtn.dataset.thRem));
        return;
      }
      const row = e.target.closest('[data-th-idx]');
      if (row) {
        selectTrack(Number(row.dataset.thIdx), true);
      }
    });
  }

  $('pane-pianoroll')?.addEventListener('pointerdown', () => {
    lastFocusArea = 'pianoroll';
  });
}

function setupUiControls() {
  const btnAudio = $('btn-audio');
  btnAudio.addEventListener('click', async () => {
    try {
      if (!audioInitialized) {
        btnAudio.textContent = 'Booting...';
        await ensureAudio();
      } else if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      isPlaying = !isPlaying;
      if (!isPlaying && audioInitialized) {
        simBeats = telSnap[21] || 0;
      }
      pushCommand(sabI32, CMD_SET_PLAYING, isPlaying ? 1 : 0);
      btnAudio.textContent = isPlaying ? 'Stop' : (benchmarkMode ? 'Play 64-Ch' : 'Play');
    } catch (err) {
      btnAudio.textContent = 'Audio Error';
      setStatus(`Audio error: ${err.message || err}`);
      console.error(err);
    }
  });

  $('btn-rewind').addEventListener('click', () => {
    simBeats = 0;
    telSnap[21] = 0;
    $('clock-readout').textContent = '001.1.00';
    if (sabI32) pushCommand(sabI32, CMD_SEEK, 0);
  });

  $('btn-add-midi-track')?.addEventListener('click', () => addInteractiveTrack('midi'));
  $('btn-add-audio-track')?.addEventListener('click', () => addInteractiveTrack('audio'));

  $('tog-seq').addEventListener('click', (e) => {
    seqEnabled = !seqEnabled;
    e.target.classList.toggle('active', seqEnabled);
    if (sabI32) pushCommand(sabI32, CMD_SET_SEQ_ENABLED, seqEnabled ? 1 : 0);
  });

  $('tog-rec').addEventListener('click', (e) => {
    recEnabled = !recEnabled;
    e.target.classList.toggle('active', recEnabled);
    sendRecordPunch();
    if (arrangement) arrangement.syncOverlay();
  });

  $('tog-punch').addEventListener('click', (e) => {
    punchEnabled = !punchEnabled;
    e.target.classList.toggle('active', punchEnabled);
    sendRecordPunch();
    if (arrangement) arrangement.syncOverlay();
  });

  const doSplit = () => {
    if (arrangement) {
      arrangement.splitSelectedClip();
      if (pianoRoll) pianoRoll.refreshClipOptions();
    }
  };
  $('btn-split').addEventListener('click', doSplit);

  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const tag = e.target.tagName;
    const inField = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';

    if (mod && e.code === 'KeyS') {
      e.preventDefault();
      saveCurrentProject().catch((err) => setStatus(`Save error: ${err.message || err}`));
      return;
    }
    if (inField) return;

    if (mod && e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); doUndo(); return; }
    if (mod && ((e.code === 'KeyZ' && e.shiftKey) || e.code === 'KeyY')) { e.preventDefault(); doRedo(); return; }
    if (mod && e.code === 'KeyE') { e.preventDefault(); doSplit(); return; }
    if (mod && e.code === 'KeyJ') { e.preventDefault(); if (arrangement) arrangement.mergeSelectedClips(); return; }
    if (mod && e.code === 'KeyD') {
      e.preventDefault();
      if (lastFocusArea === 'pianoroll' && $('pane-pianoroll').classList.contains('active') && pianoRoll) {
        pianoRoll.duplicateSelectedNotes();
      } else if (arrangement) {
        arrangement.duplicateSelectedClips();
      }
      return;
    }
    if (mod && e.code === 'KeyC' && arrangement) { e.preventDefault(); arrangement.copySelectedClips(); return; }
    if (mod && e.code === 'KeyX' && arrangement) { e.preventDefault(); arrangement.cutSelectedClips(); return; }
    if (mod && e.code === 'KeyV' && arrangement) { e.preventDefault(); arrangement.pasteClips(); return; }
    if (mod && e.code === 'KeyA' && lastFocusArea === 'pianoroll' && pianoRoll) {
      e.preventDefault();
      pianoRoll.selectAllNotes();
      return;
    }
    if (e.code === 'KeyS' && e.shiftKey && !mod) { e.preventDefault(); doSplit(); return; }
    if (e.code === 'Digit0' && !mod && arrangement) { e.preventDefault(); arrangement.toggleMuteSelectedClips(); return; }
    if ((e.code === 'Delete' || e.code === 'Backspace') && !mod) {
      e.preventDefault();
      if (lastFocusArea === 'pianoroll' && $('pane-pianoroll').classList.contains('active') && pianoRoll) {
        pianoRoll.deleteSelectedNotes();
      } else if (arrangement) {
        arrangement.deleteSelectedClips(true);
      }
      return;
    }
    if ((e.code === 'ArrowUp' || e.code === 'ArrowDown') && !mod && lastFocusArea === 'pianoroll' && pianoRoll) {
      e.preventDefault();
      const step = (e.code === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 12 : 1);
      pianoRoll.transposeSelectedNotes(step);
    }
  });

  $('btn-undo').addEventListener('click', doUndo);
  $('btn-redo').addEventListener('click', doRedo);
  $('btn-save').addEventListener('click', () => {
    saveCurrentProject().catch((err) => setStatus(`Save error: ${err.message || err}`));
  });
  $('btn-reset').addEventListener('click', () => {
    if (sabI32) pushCommand(sabI32, CMD_RESET_STATS);
  });

  $('sl-bpm').addEventListener('input', (e) => {
    bpm = Number(e.target.value);
    $('lbl-bpm').textContent = String(bpm);
    if (sabI32) pushCommand(sabI32, CMD_SET_BPM, 0, bpm);
    commitHistory(`BPM ${bpm}`, 'bpm');
  });

  $('tog-loop').addEventListener('click', (e) => {
    loopEnabled = !loopEnabled;
    e.target.classList.toggle('active', loopEnabled);
    if (sabI32) pushCommand(sabI32, CMD_SET_LOOP, loopEnabled ? 1 : 0, 0, 16);
    if (arrangement) arrangement.syncOverlay();
    commitHistory(loopEnabled ? 'Loop ON' : 'Loop OFF');
  });

  $('tog-metro').addEventListener('click', (e) => {
    metroEnabled = !metroEnabled;
    e.target.classList.toggle('active', metroEnabled);
    if (sabI32) pushCommand(sabI32, CMD_SET_METRONOME, metroEnabled ? 1 : 0);
  });

  $('tog-auto').addEventListener('click', (e) => {
    autoEnabled = !autoEnabled;
    e.target.classList.toggle('active', autoEnabled);
    if (sabI32) pushCommand(sabI32, CMD_SET_AUTO_ENABLED, autoEnabled ? 1 : 0);
  });

  $('sl-tracks').addEventListener('input', (e) => {
    activeTracks = Number(e.target.value);
    $('lbl-tracks').textContent = String(activeTracks);
    if (sabI32) pushCommand(sabI32, CMD_SET_TRACKS, activeTracks);
    commitHistory(`Tracks ${activeTracks}`, 'active_tracks');
  });

  $('sl-gain').addEventListener('input', (e) => {
    masterGain = Number(e.target.value) / 100.0;
    $('lbl-gain').textContent = masterGain.toFixed(2);
    if (sabI32) pushCommand(sabI32, CMD_SET_MASTER_GAIN, 0, masterGain);
    commitHistory(`Out ${masterGain.toFixed(2)}`, 'master_gain');
  });

  const bindFlag = (id, bit) => {
    const btn = $(id);
    btn.addEventListener('click', () => {
      dspFlags ^= bit;
      btn.classList.toggle('active', (dspFlags & bit) !== 0);
      if (bit === FLAG_CONVOLVER && deviceRack) {
        const devTog = deviceRack.root.querySelector('[data-conv-tog]');
        if (devTog) {
          const on = (dspFlags & bit) !== 0;
          devTog.classList.toggle('active', on);
          devTog.textContent = on ? 'ON' : 'OFF';
        }
      }
      if (sabI32) pushCommand(sabI32, CMD_SET_FLAGS, dspFlags);
      commitHistory(`FX Flags ${dspFlags}`);
    });
  };
  bindFlag('tog-eq', FLAG_EQ);
  bindFlag('tog-comp', FLAG_COMP);
  bindFlag('tog-rev', FLAG_REVERB);
  bindFlag('tog-conv', FLAG_CONVOLVER);
  bindFlag('tog-lim', FLAG_LIMITER);

  $('btn-bench-mode')?.addEventListener('click', () => {
    setBenchmarkMode(!benchmarkMode);
  });

  $('sl-prims').addEventListener('input', (e) => {
    const k = Number(e.target.value);
    $('lbl-prims').textContent = `${k}k`;
    if (renderer.benchmarkMode) {
      renderer.rebuildStaticScene(k * 1000);
    }
  });

  $('btn-opfs-save').addEventListener('click', () => {
    saveCurrentProject().catch((err) => setStatus(`Save error: ${err.message || err}`));
  });
  $('btn-opfs-load').addEventListener('click', () => {
    const name = $('sel-opfs-projects').value;
    if (!name) return;
    loadProjectByName(name).catch((err) => setStatus(`Load error: ${err.message || err}`));
  });
  $('btn-json-export').addEventListener('click', () => {
    const snap = captureProjectSnapshot();
    const json = projectStore.exportProjectJson(snap);
    const slug = snap.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || 'flodium_session';
    triggerBrowserDownload(new TextEncoder().encode(json), `${slug}.flodium.json`, 'application/json');
    setStatus(`Exported ${slug}.flodium.json`);
  });
  $('inp-json-import').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const snap = projectStore.importProjectJson(await file.text());
      applyProjectSnapshot(snap, true);
      if (history) history.reset(captureProjectSnapshot(), `Imported ${snap.name || file.name}`);
      updateHistoryUi();
      setStatus(`Imported ${file.name}`);
    } catch (err) {
      setStatus(`JSON import error: ${err.message || err}`);
    }
  });
  $('inp-audio-import').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      await importAudioFile(file);
    } catch (err) {
      setStatus(`Audio import error: ${err.message || err}`);
    }
  });
  $('btn-proj-reset').addEventListener('click', () => {
    if (!defaultSnapshot) return;
    if (benchmarkMode) setBenchmarkMode(false);
    applyProjectSnapshot(defaultSnapshot, true);
    if (history) history.reset(captureProjectSnapshot(), 'New Empty Session');
    updateHistoryUi();
    setStatus('Created clean empty Flodium Session');
  });
  $('btn-load-demo')?.addEventListener('click', () => loadDemoSession());
  $('btn-bounce-wav').addEventListener('click', () => runBounceExport());
  $('btn-export-midi').addEventListener('click', () => {
    const snap = captureProjectSnapshot();
    const midiBytes = encodeMidiFile(snap);
    const slug = snap.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || 'flodium_session';
    triggerBrowserDownload(midiBytes, `${slug}.mid`, 'audio/midi');
    setStatus(`Exported ${slug}.mid (${midiBytes.byteLength} bytes, SMF1 480 PPQ)`);
  });
  $('btn-midi-panic').addEventListener('click', () => {
    if (sabI32) pushCommand8(sabI32, CMD_RESET_DSP);
    if ($('midi-last-msg')) $('midi-last-msg').textContent = 'All Notes Off';
    setStatus('DSP Reset / MIDI Panic sent');
  });

  const vp = document.querySelector('.viewport-wrap');
  if (vp) {
    vp.addEventListener('dragover', (e) => {
      e.preventDefault();
      vp.classList.add('drag-over');
    });
    vp.addEventListener('dragleave', () => vp.classList.remove('drag-over'));
    vp.addEventListener('drop', async (e) => {
      e.preventDefault();
      vp.classList.remove('drag-over');
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      try {
        await importAudioFile(file);
      } catch (err) {
        setStatus(`Drop import error: ${err.message || err}`);
      }
    });
  }

  // Dock tabs + Expand + Collapse
  const tabs = ['tab-pianoroll', 'tab-devices', 'tab-mixer', 'tab-project', 'tab-perf'];
  const panes = ['pane-pianoroll', 'pane-devices', 'pane-mixer', 'pane-project', 'pane-perf'];
  const refreshSizes = () => {
    setTimeout(() => {
      renderer.resize();
      if (pianoRoll) pianoRoll.resize();
    }, 0);
  };
  const activateTab = (tabId, paneId) => {
    for (const id of tabs) $(id).classList.toggle('active', id === tabId);
    for (const id of panes) $(id).classList.toggle('active', id === paneId);
    $('app-root').classList.remove('dock-collapsed');
    $('btn-collapse-dock').textContent = 'Hide Dock';
    refreshSizes();
  };
  $('tab-pianoroll').addEventListener('click', () => activateTab('tab-pianoroll', 'pane-pianoroll'));
  $('tab-devices').addEventListener('click', () => activateTab('tab-devices', 'pane-devices'));
  $('tab-mixer').addEventListener('click', () => activateTab('tab-mixer', 'pane-mixer'));
  $('tab-project').addEventListener('click', () => activateTab('tab-project', 'pane-project'));
  $('tab-perf').addEventListener('click', () => activateTab('tab-perf', 'pane-perf'));

  $('btn-expand-dock').addEventListener('click', () => {
    $('app-root').classList.remove('dock-collapsed');
    const expanded = $('app-root').classList.toggle('dock-expanded');
    $('btn-expand-dock').textContent = expanded ? 'Normal' : 'Expand';
    $('btn-collapse-dock').textContent = 'Hide Dock';
    refreshSizes();
  });

  $('btn-collapse-dock').addEventListener('click', () => {
    $('app-root').classList.remove('dock-expanded');
    $('btn-expand-dock').textContent = 'Expand';
    const collapsed = $('app-root').classList.toggle('dock-collapsed');
    $('btn-collapse-dock').textContent = collapsed ? 'Show Dock' : 'Hide Dock';
    refreshSizes();
  });
}

function updateHud(now, avgFrameMs, fps) {
  const primsK = (renderer.totalPrimitivesDrawn / 1000).toFixed(1);
  $('val-fps').textContent = `${fps.toFixed(0)} FPS`;
  const tag = renderer.isSoftware ? `${renderer.backend} SW` : renderer.backend;
  $('sub-gpu').textContent = `${tag} · ${avgFrameMs.toFixed(1)} ms · ${renderer.benchmarkMode ? `${primsK}k` : renderer.totalPrimitivesDrawn} prims`;
  const perfOk = renderer.isSoftware ? avgFrameMs < 500 : fps >= 55;
  const gpuPass = renderer.benchmarkMode ? (renderer.totalPrimitivesDrawn >= 100000 && perfOk) : perfOk;
  setBadge($('gate-gpu'), gpuPass ? `${tag} OK` : tag, gpuPass ? 'pass' : 'warn');

  const beats = isPlaying && audioInitialized ? (telSnap[21] || 0) : simBeats;
  $('clock-readout').textContent = formatBarBeatTick(beats);

  if (!audioInitialized || !sabI32) return;

  const avgUs = telSnap[1];
  const p99Us = telSnap[2];
  const budgetPct = telSnap[4];
  const xruns = telSnap[5];
  const blocks = telSnap[6];
  const heapBytes = telSnap[7];
  const heapDelta = telSnap[8];
  const sr = telSnap[9] || 48000;
  const truePeak = telSnap[15];
  const lufs = telSnap[16];
  const limGr = telSnap[17];
  const totalPdc = Math.round(telSnap[22] || 0);

  $('pdc-badge').textContent = `PDC ${totalPdc} smpl (${((totalPdc / sr) * 1000).toFixed(2)} ms)`;

  for (const st of trackStates) {
    const o = TEL_TRACKS_OFFSET + st.idx * 3;
    const pk = Math.min(100, Math.max(telSnap[o] || 0, telSnap[o + 1] || 0) * 650);
    if (st.meterEl) st.meterEl.style.width = `${pk.toFixed(1)}%`;
  }
  for (const bs of busStates) {
    const o = TEL_BUSES_OFFSET + bs.idx * 4;
    const pk = Math.min(100, Math.max(telSnap[o] || 0, telSnap[o + 1] || 0) * 320);
    if (bs.meterEl) bs.meterEl.style.width = `${pk.toFixed(1)}%`;
    if (bs.pdcEl) bs.pdcEl.textContent = `+${Math.round(telSnap[o + 2] || 0)} smpl`;
  }

  $('val-budget').textContent = `${budgetPct.toFixed(1)} %`;
  $('sub-budget').textContent = `avg ${avgUs.toFixed(0)} µs · p99 ${p99Us.toFixed(0)} µs / ${(128 / sr * 1e6).toFixed(0)} µs`;
  $('val-xruns').textContent = `${Math.round(xruns)}`;
  $('sub-xruns').textContent = `${Math.round(xruns)} / ${Math.round(blocks)} blocks (${(sr / 1000).toFixed(0)} kHz / 128)`;
  $('val-heap').textContent = `${Math.round(heapDelta)} B`;
  $('sub-heap').textContent = `WASM mem ${(heapBytes / 1024).toFixed(0)} KiB (0 runtime alloc)`;
  $('val-lufs').textContent = `${lufs.toFixed(1)} LUFS`;
  $('sub-lufs').textContent = `TP ${linToDb(truePeak)} dBTP · GR ${limGr.toFixed(1)} dB`;

  if (isPlaying && blocks > 10) {
    const passBudget = budgetPct < 30.0;
    const passXruns = xruns === 0;
    const passHeap = heapDelta === 0;
    setBadge($('gate-budget'), passBudget ? 'PASS' : 'FAIL', passBudget ? 'pass' : 'fail');
    setBadge($('gate-xruns'), passXruns ? 'PASS' : 'FAIL', passXruns ? 'pass' : 'fail');
    setBadge($('gate-heap'), passHeap ? 'PASS' : 'FAIL', passHeap ? 'pass' : 'fail');

    const allPass = passBudget && passXruns && passHeap && gpuPass;
    setBadge($('gate-overall'), allPass ? 'GATE PASSED' : 'CHECK', allPass ? 'pass' : 'warn');
    $('val-overall').textContent = allPass ? 'NATIVE 1:1' : 'TUNING';
    $('sub-overall').textContent = allPass
      ? `${activeTracks}ch DAG + PDC ${totalPdc}s · ${tag} ${primsK}k`
      : 'Review red/amber gate metrics';
  }
}

function scheduleNextFrame(drawMs) {
  if (renderer.isSoftware) {
    setTimeout(() => requestAnimationFrame(frameLoop), 100);
  } else if (drawMs > 28) {
    setTimeout(() => requestAnimationFrame(frameLoop), 16);
  } else {
    requestAnimationFrame(frameLoop);
  }
}

function frameLoop(now) {
  const dt = now - lastFrameTime;
  lastFrameTime = now;
  if (dt > 0 && dt < 500) {
    frameDt[framePos] = dt;
    framePos = (framePos + 1) % FRAME_RING;
    if (frameCount < FRAME_RING) frameCount++;
  }

  if (sabI32 && sabF32) {
    readTelemetrySnapshot(sabI32, sabF32, telSnap);
  }

  let sampleNorm;
  if (isPlaying && audioInitialized) {
    sampleNorm = ((telSnap[21] || 0) / 16.0) % 1.0;
  } else {
    sampleNorm = (simBeats / 16.0) % 1.0;
  }

  const tDraw0 = performance.now();
  if (!renderer.isSoftware) {
    renderer.render(telSnap, activeTracks, sampleNorm);
  } else {
    const camMoved = renderer.camX !== lastSwCamX || renderer.camY !== lastSwCamY ||
                     renderer.zoomX !== lastSwZoomX || renderer.zoomY !== lastSwZoomY;
    const needSwRender = renderer.dirty || camMoved || (isPlaying && now - lastSwRender >= 350);
    if (needSwRender) {
      renderer.render(telSnap, activeTracks, sampleNorm);
      lastSwRender = now;
      lastSwCamX = renderer.camX;
      lastSwCamY = renderer.camY;
      lastSwZoomX = renderer.zoomX;
      lastSwZoomY = renderer.zoomY;
    }
  }
  if (deviceRack) deviceRack.drawVisuals(telSnap);
  if (pianoRoll && $('pane-pianoroll').classList.contains('active')) {
    pianoRoll.draw(isPlaying && audioInitialized ? (telSnap[21] || 0) : simBeats);
  }
  const drawMs = performance.now() - tDraw0;

  if (now - lastHudTime >= 100) {
    lastHudTime = now;
    let sum = 0;
    for (let i = 0; i < frameCount; i++) sum += frameDt[i];
    const avgMs = frameCount > 0 ? sum / frameCount : 16.67;
    const fps = avgMs > 0.1 ? 1000 / avgMs : 0;
    updateHud(now, avgMs, fps);
  }

  scheduleNextFrame(drawMs);
}

async function boot() {
  const sabOk = typeof SharedArrayBuffer !== 'undefined' && window.crossOriginIsolated;
  setBadge($('sab-badge'), sabOk ? 'SAB + COOP/COEP' : 'SAB BLOCKED', sabOk ? 'pass' : 'fail');

  buildMixerConsole();
  deviceRack = new DeviceRackController($('device-rack'), {
    getSabI32: () => sabI32,
    getAudioCtx: () => audioCtx,
    getWorkletNode: () => workletNode,
    getDspFlags: () => dspFlags,
    getTrackInfo,
    ensureAudio,
    toggleFlag: (bit) => {
      dspFlags ^= bit;
      if (bit === FLAG_CONVOLVER) {
        $('tog-conv').classList.toggle('active', (dspFlags & bit) !== 0);
      }
      if (sabI32) pushCommand(sabI32, CMD_SET_FLAGS, dspFlags);
      commitHistory(`FX Flags ${dspFlags}`);
    },
    onSelectTrack: (idx) => selectTrack(idx, false),
    onSourceChanged: (t, kind) => {
      if (arrangement) arrangement.updateTrackInstrumentKind(t, kind);
      renderTrackHeaders();
    },
    onStatus: setStatus,
    onStateMutated: (label, key) => commitHistory(label, key),
    onMidiEvent: (summary, isStatus = false) => {
      if (isStatus && $('midi-io-status')) $('midi-io-status').textContent = summary;
      else if ($('midi-last-msg')) $('midi-last-msg').textContent = summary;
    },
  });

  arrangement = new ArrangementController(canvas, $('clip-inspector'), renderer, {
    getSabI32: () => sabI32,
    getBpm: () => bpm,
    getPlayheadBeat: () => (isPlaying && audioInitialized ? (telSnap[21] || 0) : simBeats),
    getSelectedTrack: () => selectedTrack,
    getTrackInfo,
    getPunchState: () => ({
      loopEnabled,
      loopStart: 0,
      loopEnd: 16,
      punchEnabled,
      punchIn: punchInBeat,
      punchOut: punchOutBeat,
      recEnabled,
    }),
    onSelectTrack: (idx, syncDev) => selectTrack(idx, syncDev),
    onSelectMidiClip: (clip) => {
      if (pianoRoll) pianoRoll.setActiveClip(clip);
    },
    onClipsChanged: (_clips, selClip) => {
      if (pianoRoll) {
        pianoRoll.refreshClipOptions();
        if (selClip && selClip.kind === 'midi') pianoRoll.setActiveClip(selClip);
        else pianoRoll.draw(isPlaying && audioInitialized ? (telSnap[21] || 0) : simBeats);
      }
    },
    onImportAudioFile: importAudioFile,
    onConsolidateAudio: handleConsolidateAudio,
    onStatus: setStatus,
    onStateMutated: (label, key) => commitHistory(label, key),
  });

  pianoRoll = new PianoRollController($('piano-roll'), {
    getSabI32: () => sabI32,
    ensureAudio,
    getMidiClips: () => (arrangement ? arrangement.getMidiClips() : []),
    onClipsChanged: () => {
      if (arrangement) arrangement.syncOverlay();
    },
    onStateMutated: (label, key) => commitHistory(label, key),
  });

  renderTrackHeaders();
  syncBounceScopeOptions();
  defaultSnapshot = captureProjectSnapshot();
  history = new HistoryManager(defaultSnapshot, 100);
  updateHistoryUi();

  projectStore.init().then(({ backend }) => {
    setBadge($('opfs-badge'), backend, backend === 'OPFS' ? 'pass' : 'warn');
    refreshProjectList();
  }).catch(() => {
    setBadge($('opfs-badge'), 'LocalStorage', 'warn');
    refreshProjectList();
  });

  try {
    const backend = await renderer.init();
    renderer.setTrackCount(trackStates.length);
    setBadge($('gate-gpu'), backend, 'pass');
  } catch (err) {
    setBadge($('gate-gpu'), 'NO GPU', 'fail');
    console.error(err);
    return;
  }

  window.addEventListener('resize', () => {
    renderer.resize();
    if (pianoRoll) pianoRoll.resize();
    renderTrackHeaders();
  });
  setupPointerControls();
  setupUiControls();
  requestAnimationFrame(frameLoop);
}

boot();
