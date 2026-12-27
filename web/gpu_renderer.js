// Flodium Phase-0 120fps GPU Canvas Engine
// Primary: WebGPU instanced SDF rounded-rect pipeline (WGSL)
// Fallback: WebGL2 instanced SDF rounded-rect pipeline (GLSL ES 3.00)
//
// Zero-allocation hot path:
//   - Static scene (100,000–250,000 waveform/MIDI/grid primitives) stays resident in GPU VRAM
//     and pans/zooms purely via GPU uniform matrix (0 ms CPU work per frame).
//   - Dynamic overlay (~450 primitives: 64x stereo meters, GR bars, oscilloscope, playhead)
//     writes into one pre-allocated Float32Array and uploads ~14 KB per vsync.

import {
  MAX_TRACKS,
  SCOPE_SAMPLES,
  TEL_TRACKS_OFFSET,
  TEL_SCOPE_L_OFFSET,
  TEL_SCOPE_R_OFFSET,
} from './shared_ring.js';

const FLOATS_PER_INST = 8; // [x, y, w, h, r, g, b, aAndRadius]
const BYTES_PER_INST = FLOATS_PER_INST * 4;
const MAX_STATIC_INSTANCES = 262144;
const MAX_DYNAMIC_INSTANCES = 2048;
const METER_STRIP_W = 188;
const WORLD_WIDTH = 4800;
const TRACK_H = 18;
const WORLD_HEIGHT = MAX_TRACKS * TRACK_H;

// Dark-Flat-Minty palette (linear-ish sRGB floats)
const C_VOID = [0.043, 0.059, 0.063];
const C_LANE_A = [0.055, 0.075, 0.078];
const C_LANE_B = [0.067, 0.090, 0.094];
const C_BORDER = [0.133, 0.188, 0.200];
const C_GRID_BAR = [0.165, 0.235, 0.247];
const C_GRID_BEAT = [0.102, 0.149, 0.157];
const C_CLIP_BG = [0.094, 0.165, 0.153];
const C_CLIP_HDR = [0.125, 0.247, 0.220];
const C_MINT = [0.247, 0.878, 0.710];
const C_MINT_BRIGHT = [0.392, 0.949, 0.788];
const C_MINT_DEEP = [0.165, 0.620, 0.510];
const C_AMBER = [0.957, 0.757, 0.322];
const C_CORAL = [1.0, 0.369, 0.424];
const C_PANEL = [0.067, 0.090, 0.094];
const C_METER_BG = [0.094, 0.129, 0.137];

function packAlphaRadius(alpha, radiusPx) {
  // Encodes alpha in [0, 1] and corner radius in [0, 15] into one float: floor(r) * 2 + clamp(a,0,1)
  const r = Math.max(0, Math.min(15, Math.round(radiusPx)));
  const a = Math.max(0, Math.min(0.999, alpha));
  return r * 2.0 + a;
}

function writeInst(buf, idx, x, y, w, h, rgb, alpha = 0.999, radius = 0) {
  const o = idx * FLOATS_PER_INST;
  buf[o + 0] = x;
  buf[o + 1] = y;
  buf[o + 2] = w;
  buf[o + 3] = h;
  buf[o + 4] = rgb[0];
  buf[o + 5] = rgb[1];
  buf[o + 6] = rgb[2];
  buf[o + 7] = packAlphaRadius(alpha, radius);
  return idx + 1;
}

const WGSL_SHADER = /* wgsl */ `
struct Uniforms {
  viewport : vec2<f32>,
  camera   : vec2<f32>,
  zoom     : vec2<f32>,
  mode     : vec2<f32>, // x = 1.0 world-space, 0.0 screen-space; y = clipRightPx
};

@group(0) @binding(0) var<uniform> u : Uniforms;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) localPos : vec2<f32>,
  @location(1) size : vec2<f32>,
  @location(2) color : vec4<f32>,
  @location(3) radius : f32,
  @location(4) screenX : f32,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid : u32,
  @location(0) rect : vec4<f32>,
  @location(1) colRad : vec4<f32>,
) -> VSOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 1.0),
  );
  let uv = corners[vid];

  var x = rect.x;
  var y = rect.y;
  var w = rect.z;
  var h = rect.w;

  if (u.mode.x > 0.5) {
    x = (x - u.camera.x) * u.zoom.x;
    y = (y - u.camera.y) * u.zoom.y;
    w = w * u.zoom.x;
    h = h * u.zoom.y;
    // Early vertex-shader frustum cull (zero fragment cost for off-screen primitives)
    if (x + w < 0.0 || x > u.mode.y || y + h < 0.0 || y > u.viewport.y) {
      var culled : VSOut;
      culled.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
      culled.localPos = vec2<f32>(0.0, 0.0);
      culled.size = vec2<f32>(0.0, 0.0);
      culled.color = vec4<f32>(0.0, 0.0, 0.0, 0.0);
      culled.radius = 0.0;
      culled.screenX = -1.0;
      return culled;
    }
  }

  let px = x + uv.x * w;
  let py = y + uv.y * h;
  let ndcX = (px / u.viewport.x) * 2.0 - 1.0;
  let ndcY = 1.0 - (py / u.viewport.y) * 2.0;

  let packed = colRad.w;
  let rad = floor(packed * 0.5);
  let alpha = packed - rad * 2.0;

  var out : VSOut;
  out.pos = vec4<f32>(ndcX, ndcY, 0.0, 1.0);
  out.localPos = uv * vec2<f32>(w, h);
  out.size = vec2<f32>(w, h);
  out.color = vec4<f32>(colRad.xyz, alpha);
  out.radius = rad;
  out.screenX = px;
  return out;
}

@fragment
fn fs_main(in : VSOut) -> @location(0) vec4<f32> {
  if (u.mode.x > 0.5 && in.screenX > u.mode.y) {
    discard;
  }
  if (in.radius <= 0.01) {
    return in.color;
  }
  let halfSize = in.size * 0.5;
  let r = min(in.radius, min(halfSize.x, halfSize.y));
  let p = abs(in.localPos - halfSize) - (halfSize - vec2<f32>(r, r));
  let dist = length(max(p, vec2<f32>(0.0, 0.0))) + min(max(p.x, p.y), 0.0) - r;
  let cov = clamp(0.5 - dist, 0.0, 1.0);
  return vec4<f32>(in.color.rgb, in.color.a * cov);
}
`;

const GLSL_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_colRad;

uniform vec2 u_viewport;
uniform vec2 u_camera;
uniform vec2 u_zoom;
uniform vec2 u_mode;

out vec2 v_localPos;
out vec2 v_size;
out vec4 v_color;
out float v_radius;
out float v_screenX;

void main() {
  vec2 corners[6];
  corners[0] = vec2(0.0, 0.0);
  corners[1] = vec2(1.0, 0.0);
  corners[2] = vec2(0.0, 1.0);
  corners[3] = vec2(1.0, 0.0);
  corners[4] = vec2(1.0, 1.0);
  corners[5] = vec2(0.0, 1.0);
  vec2 uv = corners[gl_VertexID];

  float x = a_rect.x;
  float y = a_rect.y;
  float w = a_rect.z;
  float h = a_rect.w;

  if (u_mode.x > 0.5) {
    x = (x - u_camera.x) * u_zoom.x;
    y = (y - u_camera.y) * u_zoom.y;
    w = w * u_zoom.x;
    h = h * u_zoom.y;
    // Early vertex-shader frustum cull (zero fragment cost for off-screen primitives)
    if (x + w < 0.0 || x > u_mode.y || y + h < 0.0 || y > u_viewport.y) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      v_localPos = vec2(0.0);
      v_size = vec2(0.0);
      v_color = vec4(0.0);
      v_radius = 0.0;
      v_screenX = -1.0;
      return;
    }
  }

  float px = x + uv.x * w;
  float py = y + uv.y * h;
  float ndcX = (px / u_viewport.x) * 2.0 - 1.0;
  float ndcY = 1.0 - (py / u_viewport.y) * 2.0;

  float packed = a_colRad.w;
  float rad = floor(packed * 0.5);
  float alpha = packed - rad * 2.0;

  gl_Position = vec4(ndcX, ndcY, 0.0, 1.0);
  v_localPos = uv * vec2(w, h);
  v_size = vec2(w, h);
  v_color = vec4(a_colRad.rgb, alpha);
  v_radius = rad;
  v_screenX = px;
}
`;

const GLSL_FS = `#version 300 es
precision highp float;

uniform vec2 u_mode;

in vec2 v_localPos;
in vec2 v_size;
in vec4 v_color;
in float v_radius;
in float v_screenX;

out vec4 outColor;

void main() {
  if (u_mode.x > 0.5 && v_screenX > u_mode.y) {
    discard;
  }
  if (v_radius <= 0.01) {
    outColor = v_color;
    return;
  }
  vec2 halfSize = v_size * 0.5;
  float r = min(v_radius, min(halfSize.x, halfSize.y));
  vec2 p = abs(v_localPos - halfSize) - (halfSize - vec2(r));
  float dist = length(max(p, vec2(0.0))) + min(max(p.x, p.y), 0.0) - r;
  float cov = clamp(0.5 - dist, 0.0, 1.0);
  outColor = vec4(v_color.rgb, v_color.a * cov);
}
`;

export class FlodiumGpuRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.backend = 'none';
    this.adapterName = '';
    this.isSoftware = false;
    this.width = 1280;
    this.height = 720;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    // Camera state (world coordinates)
    this.camX = 0;
    this.camY = 0;
    this.zoomX = 0.72;
    this.zoomY = 1.45;

    // Pre-allocated CPU staging arrays (zero per-frame alloc)
    this.staticData = new Float32Array(MAX_STATIC_INSTANCES * FLOATS_PER_INST);
    this.staticCount = 0;
    this.dynamicData = new Float32Array(MAX_DYNAMIC_INSTANCES * FLOATS_PER_INST);
    this.dynamicCount = 0;
    this.peakHold = new Float32Array(MAX_TRACKS * 2);

    this.targetPrimitives = 120000;
    this.totalPrimitivesDrawn = 0;
    this.dirty = true;
    this.benchmarkMode = false;
    this.visibleTrackCount = 4;
    this.overlayClips = [];
    this.selectedClipId = null;
    this.selectedClipIds = new Set();
    this.punchState = { loopEnabled: true, loopStart: 0, loopEnd: 16, punchEnabled: false, punchIn: 4, punchOut: 12, recEnabled: false };

    // WebGPU handles
    this.device = null;
    this.context = null;
    this.pipeline = null;
    this.staticBuf = null;
    this.dynamicBuf = null;
    this.worldUniBuf = null;
    this.screenUniBuf = null;
    this.worldBindGroup = null;
    this.screenBindGroup = null;
    this.uniScratch = new Float32Array(8);

    // WebGL2 handles
    this.gl = null;
    this.glProg = null;
    this.glStaticVao = null;
    this.glDynamicVao = null;
    this.glStaticBuf = null;
    this.glDynamicBuf = null;
    this.glLoc = null;
  }

  setTrackCount(count) {
    this.visibleTrackCount = Math.max(1, Math.min(MAX_TRACKS, count | 0));
    if (!this.benchmarkMode && (this.device || this.gl)) {
      this.rebuildStaticScene(this.targetPrimitives);
    }
    this.dirty = true;
  }

  setBenchmarkMode(enabled, targetPrims = this.targetPrimitives) {
    this.benchmarkMode = !!enabled;
    if (this.device || this.gl) {
      this.rebuildStaticScene(targetPrims);
    }
    this.dirty = true;
  }

  setOverlayClips(clips, selectedClipIds, punchState) {
    this.overlayClips = clips || [];
    if (selectedClipIds instanceof Set) {
      this.selectedClipIds = selectedClipIds;
      this.selectedClipId = selectedClipIds.values().next().value || null;
    } else {
      this.selectedClipId = selectedClipIds || null;
      this.selectedClipIds = selectedClipIds ? new Set([selectedClipIds]) : new Set();
    }
    if (punchState) this.punchState = punchState;
    this.dirty = true;
  }

  getTrackRowHeightPx() {
    return TRACK_H * this.zoomY;
  }

  getTrackAtScreenY(sy) {
    return Math.floor((sy / this.zoomY + this.camY) / TRACK_H);
  }

  beatToWorldX(beat) {
    return (beat / 16.0) * (WORLD_WIDTH * 0.25);
  }

  worldXToBeat(wx) {
    return (wx / (WORLD_WIDTH * 0.25)) * 16.0;
  }

  screenToWorld(sx, sy) {
    return {
      wx: sx / this.zoomX + this.camX,
      wy: sy / this.zoomY + this.camY,
      beat: this.worldXToBeat(sx / this.zoomX + this.camX),
      track: Math.floor((sy / this.zoomY + this.camY) / TRACK_H),
    };
  }

  getClipScreenRect(clip) {
    const wx = this.beatToWorldX(clip.startBeat);
    const ww = Math.max(12, this.beatToWorldX(clip.lenBeats));
    const wy = clip.track * TRACK_H + 1;
    const wh = TRACK_H - 2;
    return {
      x: (wx - this.camX) * this.zoomX,
      y: (wy - this.camY) * this.zoomY,
      w: ww * this.zoomX,
      h: wh * this.zoomY,
    };
  }

  async init() {
    if (await this.tryInitWebGPU()) {
      this.backend = 'WebGPU';
    } else if (this.tryInitWebGL2()) {
      this.backend = 'WebGL2';
    } else {
      throw new Error('Neither WebGPU nor WebGL2 is available in this browser');
    }
    this.resize();
    this.rebuildStaticScene(this.targetPrimitives);
    return this.backend;
  }

  async tryInitWebGPU() {
    if (!('gpu' in navigator) || !navigator.gpu) return false;
    try {
      const withTimeout = (p, ms) =>
        Promise.race([
          p,
          new Promise((_, rej) => setTimeout(() => rej(new Error('WebGPU init timeout')), ms)),
        ]);
      const adapter = await withTimeout(
        navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }),
        800,
      );
      if (!adapter) return false;
      this.isSoftware = Boolean(adapter.isFallbackAdapter);
      this.adapterName = adapter.info?.description || adapter.info?.architecture || 'WebGPU';
      const device = await withTimeout(adapter.requestDevice(), 800);
      const context = this.canvas.getContext('webgpu');
      if (!context) return false;
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({ device, format, alphaMode: 'opaque' });

      const module = device.createShaderModule({ code: WGSL_SHADER });
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module,
          entryPoint: 'vs_main',
          buffers: [
            {
              arrayStride: BYTES_PER_INST,
              stepMode: 'instance',
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x4' },
                { shaderLocation: 1, offset: 16, format: 'float32x4' },
              ],
            },
          ],
        },
        fragment: {
          module,
          entryPoint: 'fs_main',
          targets: [
            {
              format,
              blend: {
                color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              },
            },
          ],
        },
        primitive: { topology: 'triangle-list' },
      });

      this.device = device;
      this.context = context;
      this.pipeline = pipeline;
      this.staticBuf = device.createBuffer({
        size: MAX_STATIC_INSTANCES * BYTES_PER_INST,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.dynamicBuf = device.createBuffer({
        size: MAX_DYNAMIC_INSTANCES * BYTES_PER_INST,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.worldUniBuf = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.screenUniBuf = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.worldBindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.worldUniBuf } }],
      });
      this.screenBindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.screenUniBuf } }],
      });
      return true;
    } catch {
      return false;
    }
  }

  tryInitWebGL2() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });
    if (!gl) return false;

    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const ren = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : String(gl.getParameter(gl.RENDERER) || '');
    this.adapterName = ren || 'WebGL2';
    this.isSoftware = /swiftshader|llvmpipe|softpipe|software/i.test(ren);

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh) || 'GLSL compile error');
      }
      return sh;
    };

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, GLSL_VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, GLSL_FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) || 'GLSL link error');
    }

    const setupVao = (usage, byteLen) => {
      const vao = gl.createVertexArray();
      const buf = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, byteLen, usage);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, BYTES_PER_INST, 0);
      gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, BYTES_PER_INST, 16);
      gl.vertexAttribDivisor(1, 1);
      gl.bindVertexArray(null);
      return { vao, buf };
    };

    const st = setupVao(gl.STATIC_DRAW, MAX_STATIC_INSTANCES * BYTES_PER_INST);
    const dy = setupVao(gl.DYNAMIC_DRAW, MAX_DYNAMIC_INSTANCES * BYTES_PER_INST);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.gl = gl;
    this.glProg = prog;
    this.glStaticVao = st.vao;
    this.glStaticBuf = st.buf;
    this.glDynamicVao = dy.vao;
    this.glDynamicBuf = dy.buf;
    this.glLoc = {
      viewport: gl.getUniformLocation(prog, 'u_viewport'),
      camera: gl.getUniformLocation(prog, 'u_camera'),
      zoom: gl.getUniformLocation(prog, 'u_zoom'),
      mode: gl.getUniformLocation(prog, 'u_mode'),
    };
    return true;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(320, Math.floor(rect.width));
    this.height = Math.max(240, Math.floor(rect.height));
    const pw = Math.floor(this.width * this.dpr);
    const ph = Math.floor(this.height * this.dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    this.dirty = true;
  }

  /**
   * Generates `targetCount` (>= 100,000) realistic DAW timeline primitives (64 tracks of
   * alternating lane rows, bar/beat gridlines, multi-clip containers, dense stereo waveform
   * mipmap peak bars, and instanced MIDI piano-roll notes) and uploads them ONCE to VRAM.
   */
  rebuildStaticScene(targetCount) {
    this.targetPrimitives = Math.max(10000, Math.min(MAX_STATIC_INSTANCES - 2048, targetCount | 0));
    const d = this.staticData;
    let n = 0;

    if (!this.benchmarkMode) {
      // Clean DAW mode: render ONLY real track lanes and crisp bar/beat gridlines (zero fake waveforms)
      const rows = Math.max(1, Math.min(MAX_TRACKS, this.visibleTrackCount));
      const totalH = rows * TRACK_H;
      for (let t = 0; t < rows; t++) {
        const y = t * TRACK_H;
        n = writeInst(d, n, 0, y, WORLD_WIDTH, TRACK_H, (t & 1) ? C_LANE_B : C_LANE_A, 0.999, 0);
        n = writeInst(d, n, 0, y + TRACK_H - 1, WORLD_WIDTH, 1, C_BORDER, 0.75, 0);
      }

      const barPx = WORLD_WIDTH / 64;
      for (let b = 0; b <= 256; b++) {
        const gx = b * (barPx * 0.25);
        const isBar = (b & 3) === 0;
        n = writeInst(d, n, gx, 0, isBar ? 1.2 : 0.8, totalH, isBar ? C_GRID_BAR : C_GRID_BEAT, isBar ? 0.75 : 0.45, 0);
      }
    } else {
      // Benchmark mode: 64 track lanes + 100k-240k VRAM stress-test primitives
      for (let t = 0; t < MAX_TRACKS; t++) {
        const y = t * TRACK_H;
        n = writeInst(d, n, 0, y, WORLD_WIDTH, TRACK_H, (t & 1) ? C_LANE_B : C_LANE_A, 0.999, 0);
        n = writeInst(d, n, 0, y + TRACK_H - 1, WORLD_WIDTH, 1, C_BORDER, 0.75, 0);
      }

      const barPx = WORLD_WIDTH / 64;
      for (let b = 0; b <= 256; b++) {
        const gx = b * (barPx * 0.25);
        const isBar = (b & 3) === 0;
        n = writeInst(d, n, gx, 0, isBar ? 1.2 : 0.8, WORLD_HEIGHT, isBar ? C_GRID_BAR : C_GRID_BEAT, isBar ? 0.75 : 0.45, 0);
      }

      for (let t = 0; t < MAX_TRACKS; t++) {
        const y = t * TRACK_H + 1;
        for (let c = 0; c < 4; c++) {
          const cx = c * (WORLD_WIDTH * 0.25) + ((t * 37) % 140) + 12;
          const cw = WORLD_WIDTH * 0.22 - ((t * 19) % 80);
          n = writeInst(d, n, cx, y, cw, TRACK_H - 2, C_CLIP_BG, 0.82, 2);
          n = writeInst(d, n, cx, y, cw, 2.5, (t % 3 === 0) ? C_MINT : C_CLIP_HDR, 0.92, 1);
        }
      }

      const remaining = Math.max(0, this.targetPrimitives - n);
      const perTrack = Math.floor(remaining / MAX_TRACKS);
      const stepX = (WORLD_WIDTH - 24) / Math.max(1, perTrack);

      let seed = 0x1337BEEF;
      const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
      };

      for (let t = 0; t < MAX_TRACKS; t++) {
        const isMidi = (t % 4) === 1;
        const midY = t * TRACK_H + TRACK_H * 0.56;
        const maxAmp = TRACK_H * 0.36;
        const freqA = 0.018 + (t % 9) * 0.004;
        const freqB = 0.11 + (t % 7) * 0.03;

        for (let k = 0; k < perTrack && n < MAX_STATIC_INSTANCES; k++) {
          const x = 12 + k * stepX;
          const r = nextRand();
          if (isMidi) {
            const pitchLane = (Math.floor(Math.sin(k * freqA + t) * 4 + 4 + r * 2) % 6);
            const ny = t * TRACK_H + 4 + pitchLane * 2.1;
            const nw = Math.max(1.2, stepX * (0.65 + r * 0.28));
            const col = (r > 0.72) ? C_MINT_BRIGHT : C_MINT;
            n = writeInst(d, n, x, ny, nw, 1.8, col, 0.92, 1);
          } else {
            const beatEnv = 0.35 + 0.65 * Math.pow(Math.abs(Math.sin(k * freqA + t * 0.4)), 1.6);
            const fine = 0.55 + 0.45 * Math.abs(Math.cos(k * freqB + r * 1.2));
            const h = Math.max(1.5, maxAmp * 2.0 * beatEnv * fine);
            const w = Math.max(1.0, stepX * 0.78);
            const col = (beatEnv * fine > 0.84) ? C_MINT_BRIGHT : (t & 1) ? C_MINT : C_MINT_DEEP;
            n = writeInst(d, n, x, midY - h * 0.5, w, h, col, 0.88, 0);
          }
        }
      }
    }

    this.staticCount = n;
    const byteLen = n * BYTES_PER_INST;

    if (this.backend === 'WebGPU') {
      this.device.queue.writeBuffer(this.staticBuf, 0, this.staticData.buffer, 0, byteLen);
    } else if (this.backend === 'WebGL2') {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.glStaticBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.staticData.subarray(0, n * FLOATS_PER_INST));
    }
    this.dirty = true;
  }

  /** Renders one frame at up to 120fps with live Blood WASM SAB telemetry overlay. */
  render(telSnapshot, activeTracks, samplePosNormalized) {
    const W = this.width;
    const H = this.height;
    const clipRight = W - METER_STRIP_W;

    // Build dynamic overlay (~430 primitives, zero allocation)
    const d = this.dynamicData;
    let n = 0;

    // 0. Loop & Punch braces (screen-space timeline region)
    const ps = this.punchState;
    if (ps && ps.loopEnabled) {
      const lx0 = Math.max(0, (this.beatToWorldX(ps.loopStart) - this.camX) * this.zoomX);
      const lx1 = Math.min(clipRight, (this.beatToWorldX(ps.loopEnd) - this.camX) * this.zoomX);
      if (lx1 > lx0) {
        n = writeInst(d, n, lx0, 0, lx1 - lx0, 4, C_MINT, 0.85, 0);
      }
    }
    if (ps && ps.punchEnabled) {
      const px0 = Math.max(0, (this.beatToWorldX(ps.punchIn) - this.camX) * this.zoomX);
      const px1 = Math.min(clipRight, (this.beatToWorldX(ps.punchOut) - this.camX) * this.zoomX);
      if (px1 > px0) {
        n = writeInst(d, n, px0, 4, px1 - px0, 4, C_CORAL, ps.recEnabled ? 0.92 : 0.55, 0);
        n = writeInst(d, n, px0, 4, 1.5, H, C_CORAL, ps.recEnabled ? 0.55 : 0.25, 0);
        n = writeInst(d, n, px1, 4, 1.5, H, C_CORAL, ps.recEnabled ? 0.55 : 0.25, 0);
      }
    }

    // 0.5 Interactive Arrangement Clips (Tracks 0..15 + split/duplicated/merged clips)
    const clips = this.overlayClips;
    const selIds = this.selectedClipIds || new Set();
    for (let i = 0; i < clips.length && n + 40 < MAX_DYNAMIC_INSTANCES; i++) {
      const c = clips[i];
      const r = this.getClipScreenRect(c);
      if (r.x + r.w < 0 || r.x > clipRight || r.y + r.h < 0 || r.y > H) continue;
      const cx0 = Math.max(0, r.x);
      const cx1 = Math.min(clipRight, r.x + r.w);
      const cw = cx1 - cx0;
      if (cw <= 1) continue;
      const isMidi = c.kind === 'midi';
      const isSel = selIds.has(c.uid);
      const isMuted = !!c.muted;
      const bodyCol = isMuted
        ? [0.09, 0.12, 0.13]
        : (isMidi ? [0.10, 0.26, 0.23] : [0.11, 0.22, 0.24]);
      const hdrCol = isMuted
        ? C_BORDER
        : (isMidi ? C_MINT : (c.warpEnabled ? C_AMBER : C_MINT_DEEP));
      n = writeInst(d, n, cx0, r.y, cw, r.h, bodyCol, isMuted ? 0.55 : (isSel ? 0.94 : 0.84), 2);
      n = writeInst(d, n, cx0, r.y, cw, 3.0, hdrCol, isMuted ? 0.55 : 0.95, 1);

      // Audio clip flat waveform silhouette + fade-in/fade-out slope markers
      if (!isMidi) {
        const barCount = Math.min(28, Math.max(4, Math.floor(cw / 6)));
        const step = cw / barCount;
        const innerH = Math.max(4, r.h - 6);
        const midY = r.y + 4 + innerH * 0.5;
        const seedBase = ((c.poolId || 0) + 1) * 1.7 + (c.srcOffsetSec || 0) * 3.1;
        const wCol = isMuted ? C_BORDER : C_MINT;
        for (let bi = 0; bi < barCount && n < MAX_DYNAMIC_INSTANCES; bi++) {
          const u = (bi + 0.5) / barCount;
          const env = 0.28 + 0.72 * Math.abs(Math.sin(seedBase + u * Math.PI * 5.0 + (c.engineId || 0) * 0.6));
          const fine = 0.55 + 0.45 * Math.abs(Math.cos(seedBase * 2.1 + u * Math.PI * 13.0));
          const bh = Math.max(2, innerH * env * fine * 0.9);
          n = writeInst(d, n, cx0 + bi * step + 1, midY - bh * 0.5, Math.max(1.2, step - 2), bh, wCol, isMuted ? 0.28 : 0.58, 0);
        }

        const fiW = Math.min(cw * 0.45, this.beatToWorldX(c.fadeInBeats || 0) * this.zoomX);
        const foW = Math.min(cw * 0.45, this.beatToWorldX(c.fadeOutBeats || 0) * this.zoomX);
        if (fiW > 2) {
          for (let s = 0; s < 3 && n < MAX_DYNAMIC_INSTANCES; s++) {
            const frac = (s + 1) / 3;
            const fx = r.x + fiW * (s / 3);
            if (fx >= cx0 && fx <= cx1) {
              n = writeInst(d, n, fx, r.y + r.h * (1 - frac), Math.max(1.5, Math.min(cx1 - fx, fiW / 3)), r.h * frac, C_MINT_BRIGHT, isMuted ? 0.08 : 0.22, 0);
            }
          }
        }
        if (foW > 2) {
          for (let s = 0; s < 3 && n < MAX_DYNAMIC_INSTANCES; s++) {
            const frac = (3 - s) / 3;
            const fx = r.x + r.w - foW + foW * (s / 3);
            if (fx >= cx0 && fx <= cx1) {
              n = writeInst(d, n, fx, r.y + r.h * (1 - frac), Math.max(1.5, Math.min(cx1 - fx, foW / 3)), r.h * frac, C_MINT_BRIGHT, isMuted ? 0.08 : 0.22, 0);
            }
          }
        }
      } else if (c.notes && c.notes.length > 0 && cw > 14) {
        // Mini note preview bars inside MIDI clip
        const maxDraw = Math.min(c.notes.length, 16);
        for (let ni = 0; ni < maxDraw && n < MAX_DYNAMIC_INSTANCES; ni++) {
          const nt = c.notes[ni];
          const nb = c.startBeat + (nt.startBeat - (c.offsetBeats || 0));
          if (nb < c.startBeat || nb >= c.startBeat + c.lenBeats) continue;
          const nx = (this.beatToWorldX(nb) - this.camX) * this.zoomX;
          const nw = Math.max(2, Math.min(r.x + r.w - nx, this.beatToWorldX(nt.durBeat) * this.zoomX));
          if (nx + nw < cx0 || nx > cx1) continue;
          const pyNorm = 1 - Math.max(0, Math.min(1, (nt.pitch - 36) / 48));
          const ny = r.y + 4 + pyNorm * Math.max(2, r.h - 7);
          n = writeInst(d, n, Math.max(cx0, nx), ny, nw, 2.0, isMuted ? C_BORDER : C_MINT_BRIGHT, isMuted ? 0.45 : 0.85, 0);
        }
      }

      // Highlight selected clip outline & right-edge resize grip
      if (isSel) {
        const edgeCol = isMuted ? C_AMBER : C_MINT_BRIGHT;
        n = writeInst(d, n, cx0, r.y, cw, 1.5, edgeCol, 0.99, 0);
        n = writeInst(d, n, cx0, r.y + r.h - 1.5, cw, 1.5, edgeCol, 0.99, 0);
        n = writeInst(d, n, cx0, r.y, 1.5, r.h, edgeCol, 0.99, 0);
        n = writeInst(d, n, cx1 - 2.5, r.y, 2.5, r.h, edgeCol, 0.99, 0);
      }
    }

    // Highlight overlapping crossfade zones on the same track in amber
    for (let i = 0; i < clips.length && n + 4 < MAX_DYNAMIC_INSTANCES; i++) {
      const a = clips[i];
      if (a.kind !== 'audio') continue;
      for (let j = i + 1; j < clips.length && n + 4 < MAX_DYNAMIC_INSTANCES; j++) {
        const b = clips[j];
        if (b.kind !== 'audio' || b.track !== a.track) continue;
        const ov0 = Math.max(a.startBeat, b.startBeat);
        const ov1 = Math.min(a.startBeat + a.lenBeats, b.startBeat + b.lenBeats);
        if (ov1 - ov0 > 0.01) {
          const ox0 = Math.max(0, (this.beatToWorldX(ov0) - this.camX) * this.zoomX);
          const ox1 = Math.min(clipRight, (this.beatToWorldX(ov1) - this.camX) * this.zoomX);
          const oy = (a.track * TRACK_H + 1 - this.camY) * this.zoomY;
          const oh = (TRACK_H - 2) * this.zoomY;
          if (ox1 > ox0) {
            n = writeInst(d, n, ox0, oy, ox1 - ox0, oh, C_AMBER, 0.36, 0);
          }
        }
      }
    }

    // 1. Live playhead cursor in timeline region
    const worldPlayX = this.beatToWorldX(samplePosNormalized * 16.0);
    const screenPlayX = (worldPlayX - this.camX) * this.zoomX;
    if (screenPlayX >= 0 && screenPlayX <= clipRight) {
      n = writeInst(d, n, screenPlayX - 0.75, 0, 1.5, H, C_MINT_BRIGHT, 0.96, 0);
      n = writeInst(d, n, screenPlayX - 5, 0, 10, 6, C_MINT_BRIGHT, 0.99, 2);
    }

    // 2. Right-side meter & oscilloscope dock panel
    const px = clipRight;
    n = writeInst(d, n, px, 0, METER_STRIP_W, H, C_PANEL, 0.999, 0);
    n = writeInst(d, n, px, 0, 1, H, C_BORDER, 0.999, 0);

    // 3. Live stereo peak meters aligned to camera Y / zoomY
    const meterX = px + 10;
    const meterW = METER_STRIP_W - 20;
    const meterRows = this.benchmarkMode ? MAX_TRACKS : Math.min(MAX_TRACKS, this.visibleTrackCount);
    for (let t = 0; t < meterRows; t++) {
      const sy = (t * TRACK_H - this.camY) * this.zoomY;
      const sh = TRACK_H * this.zoomY;
      if (sy + sh < 0 || sy > H - 108) continue;

      const tOff = TEL_TRACKS_OFFSET + t * 3;
      const pkL = Math.min(1.0, (telSnapshot[tOff] || 0) * 6.5);
      const pkR = Math.min(1.0, (telSnapshot[tOff + 1] || 0) * 6.5);
      const gr = Math.min(1.0, (telSnapshot[tOff + 2] || 0) / 18.0);
      const enabled = t < activeTracks;

      // Peak hold decay
      const phL = Math.max(pkL, this.peakHold[t * 2] * 0.965);
      const phR = Math.max(pkR, this.peakHold[t * 2 + 1] * 0.965);
      this.peakHold[t * 2] = phL;
      this.peakHold[t * 2 + 1] = phR;

      const barH = Math.max(2, (sh - 5) * 0.5);
      n = writeInst(d, n, meterX, sy + 2, meterW, sh - 3, C_METER_BG, enabled ? 0.92 : 0.35, 2);

      if (enabled) {
        const colL = pkL > 0.92 ? C_CORAL : pkL > 0.72 ? C_AMBER : C_MINT;
        const colR = pkR > 0.92 ? C_CORAL : pkR > 0.72 ? C_AMBER : C_MINT;
        if (pkL > 0.005) {
          n = writeInst(d, n, meterX + 1, sy + 2.5, (meterW - 2) * pkL, barH, colL, 0.95, 1);
        }
        if (pkR > 0.005) {
          n = writeInst(d, n, meterX + 1, sy + 3 + barH, (meterW - 2) * pkR, barH, colR, 0.95, 1);
        }
        // Peak hold ticks
        if (phL > 0.02) {
          n = writeInst(d, n, meterX + 1 + (meterW - 4) * phL, sy + 2.5, 2, barH, C_MINT_BRIGHT, 0.95, 0);
        }
        // Compressor GR indicator from right edge in amber
        if (gr > 0.01) {
          const gw = (meterW - 2) * gr * 0.4;
          n = writeInst(d, n, meterX + meterW - 1 - gw, sy + 2, gw, 2, C_AMBER, 0.85, 0);
        }
      }
    }

    // 4. Bottom-right Live Stereo Oscilloscope (128 downsampled points L + R)
    const scopeTop = H - 102;
    const scopeH = 92;
    n = writeInst(d, n, px, scopeTop - 6, METER_STRIP_W, scopeH + 16, C_PANEL, 0.999, 0);
    n = writeInst(d, n, px, scopeTop - 6, METER_STRIP_W, 1, C_BORDER, 0.999, 0);
    n = writeInst(d, n, meterX, scopeTop, meterW, scopeH, C_VOID, 0.999, 4);
    n = writeInst(d, n, meterX, scopeTop + scopeH * 0.5, meterW, 1, C_BORDER, 0.65, 0);

    const scopePts = 128;
    const ptW = meterW / scopePts;
    const midScope = scopeTop + scopeH * 0.5;
    const ampScope = scopeH * 0.44;
    for (let i = 0; i < scopePts && n + 2 < MAX_DYNAMIC_INSTANCES; i++) {
      const idx = i * 2;
      const sl = Math.max(-1, Math.min(1, telSnapshot[TEL_SCOPE_L_OFFSET + idx] || 0));
      const sr = Math.max(-1, Math.min(1, telSnapshot[TEL_SCOPE_R_OFFSET + idx] || 0));
      const sx = meterX + i * ptW;
      n = writeInst(d, n, sx, midScope - sl * ampScope - 1, Math.max(1.4, ptW), 2.0, C_MINT_BRIGHT, 0.95, 0);
      n = writeInst(d, n, sx, midScope - sr * ampScope - 1, Math.max(1.4, ptW), 1.6, C_MINT_DEEP, 0.72, 0);
    }

    this.dynamicCount = n;
    this.totalPrimitivesDrawn = this.staticCount + this.dynamicCount;

    if (this.backend === 'WebGPU') {
      this.renderWebGPU(W, H, clipRight);
    } else if (this.backend === 'WebGL2') {
      this.renderWebGL2(W, H, clipRight);
    }
    this.dirty = false;
  }

  renderWebGPU(W, H, clipRight) {
    const q = this.device.queue;
    const u = this.uniScratch;

    u[0] = W;
    u[1] = H;
    u[2] = this.camX;
    u[3] = this.camY;
    u[4] = this.zoomX;
    u[5] = this.zoomY;
    u[6] = 1.0;
    u[7] = clipRight;
    q.writeBuffer(this.worldUniBuf, 0, u.buffer, 0, 32);

    u[6] = 0.0;
    u[7] = W;
    q.writeBuffer(this.screenUniBuf, 0, u.buffer, 0, 32);

    if (this.dynamicCount > 0) {
      q.writeBuffer(this.dynamicBuf, 0, this.dynamicData.buffer, 0, this.dynamicCount * BYTES_PER_INST);
    }

    const encoder = this.device.createCommandEncoder();
    const view = this.context.getCurrentTexture().createView();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view,
          clearValue: { r: C_VOID[0], g: C_VOID[1], b: C_VOID[2], a: 1.0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });

    pass.setPipeline(this.pipeline);
    // Draw 100k+ VRAM-resident timeline primitives in 1 instanced draw call
    pass.setBindGroup(0, this.worldBindGroup);
    pass.setVertexBuffer(0, this.staticBuf);
    pass.draw(6, this.staticCount, 0, 0);

    // Draw dynamic live meters, oscilloscope & playhead in 1 instanced draw call
    if (this.dynamicCount > 0) {
      pass.setBindGroup(0, this.screenBindGroup);
      pass.setVertexBuffer(0, this.dynamicBuf);
      pass.draw(6, this.dynamicCount, 0, 0);
    }

    pass.end();
    q.submit([encoder.finish()]);
  }

  renderWebGL2(W, H, clipRight) {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(C_VOID[0], C_VOID[1], C_VOID[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.glProg);
    gl.uniform2f(this.glLoc.viewport, W, H);
    gl.uniform2f(this.glLoc.camera, this.camX, this.camY);
    gl.uniform2f(this.glLoc.zoom, this.zoomX, this.zoomY);

    // Pass 1: 100k+ static VRAM primitives
    gl.uniform2f(this.glLoc.mode, 1.0, clipRight);
    gl.bindVertexArray(this.glStaticVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.staticCount);

    // Pass 2: dynamic overlay
    if (this.dynamicCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.glDynamicBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.dynamicData.subarray(0, this.dynamicCount * FLOATS_PER_INST));
      gl.uniform2f(this.glLoc.mode, 0.0, W);
      gl.bindVertexArray(this.glDynamicVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.dynamicCount);
    }
    gl.bindVertexArray(null);
  }
}
