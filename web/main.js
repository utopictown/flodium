import {
  createSharedMemory,
  pushCommand,
  readTelemetrySnapshot,
  CMD_SET_PLAYING,
  CMD_SET_TRACKS,
  CMD_SET_MASTER_GAIN,
  CMD_SET_FLAGS,
  CMD_RESET_STATS,
  FLAG_EQ,
  FLAG_COMP,
  FLAG_REVERB,
  FLAG_LIMITER,
  FLAG_ALL,
} from './shared_ring.js';
import { FlodiumGpuRenderer } from './gpu_renderer.js';

const $ = (id) => document.getElementById(id);

const canvas = $('gpu-canvas');
const renderer = new FlodiumGpuRenderer(canvas);

const telSnap = new Float32Array(768);
let sab = null;
let sabI32 = null;
let sabF32 = null;
let audioCtx = null;
let workletNode = null;
let audioInitialized = false;
let isPlaying = false;
let activeTracks = 64;
let dspFlags = FLAG_ALL;

// Frame pacing stats (zero allocation)
const FRAME_RING = 120;
const frameDt = new Float32Array(FRAME_RING);
let framePos = 0;
let frameCount = 0;
let lastFrameTime = performance.now();
let lastHudTime = 0;
let simSamplePos = 0;

function setBadge(el, text, cls) {
  el.textContent = text;
  el.className = `badge ${cls}`;
}

function linToDb(v) {
  if (v <= 1e-6) return '-inf';
  return (20 * Math.log10(v)).toFixed(1);
}

async function initAudioGraph() {
  if (audioInitialized) return;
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
}

function setupPointerControls() {
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  canvas.addEventListener('pointerdown', (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    renderer.camX = Math.max(0, Math.min(4400, renderer.camX - dx / renderer.zoomX));
    renderer.camY = Math.max(0, Math.min(900, renderer.camY - dy / renderer.zoomY));
  });

  canvas.addEventListener('pointerup', (e) => {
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
        renderer.zoomY = Math.max(0.5, Math.min(4.0, renderer.zoomY * factor));
      } else {
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const worldBefore = renderer.camX + mx / renderer.zoomX;
        renderer.zoomX = Math.max(0.2, Math.min(8.0, renderer.zoomX * factor));
        renderer.camX = Math.max(0, worldBefore - mx / renderer.zoomX);
      }
    },
    { passive: false },
  );
}

function setupUiControls() {
  const btnAudio = $('btn-audio');
  btnAudio.addEventListener('click', async () => {
    try {
      if (!audioInitialized) {
        btnAudio.textContent = 'Booting WASM...';
        await initAudioGraph();
      }
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      isPlaying = !isPlaying;
      pushCommand(sabI32, CMD_SET_TRACKS, activeTracks);
      pushCommand(sabI32, CMD_SET_FLAGS, dspFlags);
      pushCommand(sabI32, CMD_SET_PLAYING, isPlaying ? 1 : 0);
      btnAudio.textContent = isPlaying ? 'Stop Audio' : 'Start 64-Track Audio';
    } catch (err) {
      btnAudio.textContent = 'Audio Error';
      console.error(err);
    }
  });

  $('btn-reset').addEventListener('click', () => {
    if (sabI32) pushCommand(sabI32, CMD_RESET_STATS);
  });

  $('sl-tracks').addEventListener('input', (e) => {
    activeTracks = Number(e.target.value);
    $('lbl-tracks').textContent = String(activeTracks);
    if (sabI32) pushCommand(sabI32, CMD_SET_TRACKS, activeTracks);
  });

  $('sl-gain').addEventListener('input', (e) => {
    const g = Number(e.target.value) / 100.0;
    $('lbl-gain').textContent = g.toFixed(2);
    if (sabI32) pushCommand(sabI32, CMD_SET_MASTER_GAIN, 0, g);
  });

  const bindFlag = (id, bit) => {
    const btn = $(id);
    btn.addEventListener('click', () => {
      dspFlags ^= bit;
      btn.classList.toggle('active', (dspFlags & bit) !== 0);
      if (sabI32) pushCommand(sabI32, CMD_SET_FLAGS, dspFlags);
    });
  };
  bindFlag('tog-eq', FLAG_EQ);
  bindFlag('tog-comp', FLAG_COMP);
  bindFlag('tog-rev', FLAG_REVERB);
  bindFlag('tog-lim', FLAG_LIMITER);

  $('sl-prims').addEventListener('input', (e) => {
    const k = Number(e.target.value);
    $('lbl-prims').textContent = `${k}k`;
    renderer.rebuildStaticScene(k * 1000);
  });
}

function updateHud(now, avgFrameMs, fps) {
  const primsK = (renderer.totalPrimitivesDrawn / 1000).toFixed(1);
  $('val-fps').textContent = `${fps.toFixed(0)} FPS`;
  const tag = renderer.isSoftware ? `${renderer.backend} SW` : renderer.backend;
  $('sub-gpu').textContent = `${tag} · ${avgFrameMs.toFixed(1)} ms · ${primsK}k prims`;
  const gpuPass = renderer.totalPrimitivesDrawn >= 100000 && (renderer.isSoftware ? avgFrameMs < 200 : fps >= 55);
  setBadge($('gate-gpu'), gpuPass ? `${tag} OK` : tag, gpuPass ? 'pass' : 'warn');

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
      ? `${activeTracks}ch SIMD128 + ${tag} ${primsK}k prims`
      : 'Review red/amber gate metrics';
  }
}

function scheduleNextFrame(drawMs) {
  // On hardware GPUs (drawMs < 12ms), run raw requestAnimationFrame at native 60-120Hz.
  // On CPU software rasterizers (e.g. headless SwiftShader), yield a macrotask so input/DOM stay responsive.
  if (renderer.isSoftware || drawMs > 28) {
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
    sampleNorm = ((telSnap[18] || 0) / (48000 * 16)) % 1.0;
  } else {
    simSamplePos = (simSamplePos + dt * 48) % (48000 * 16);
    sampleNorm = simSamplePos / (48000 * 16);
  }

  const tDraw0 = performance.now();
  renderer.render(telSnap, activeTracks, sampleNorm);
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

  try {
    const backend = await renderer.init();
    setBadge($('gate-gpu'), backend, 'pass');
  } catch (err) {
    setBadge($('gate-gpu'), 'NO GPU', 'fail');
    console.error(err);
    return;
  }

  window.addEventListener('resize', () => renderer.resize());
  setupPointerControls();
  setupUiControls();
  requestAnimationFrame(frameLoop);
}

boot();
