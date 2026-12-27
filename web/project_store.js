// Flodium Phase-4 OPFS Persistence Store + Pure-JS RIFF WAV Decoder.
// Uses Origin Private File System (OPFS) under /flodium/{projects,audio} with graceful
// fallback to localStorage + in-memory audio pool cache when OPFS is unavailable.

const LS_PREFIX = 'flodium_proj_';
const LS_INDEX_KEY = 'flodium_proj_index';
const MAX_POOL_FRAMES = 48000;

function slugifyName(name) {
  const clean = String(name || 'untitled').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return clean || 'untitled';
}

function readAscii(view, offset, len) {
  let out = '';
  for (let i = 0; i < len && offset + i < view.byteLength; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

/**
 * Pure-JS RIFF/WAVE decoder supporting PCM 16-bit, PCM 24-bit, and IEEE Float 32-bit mono/stereo.
 * Returns { sampleRate, left: Float32Array, right: Float32Array, frames }.
 */
export function parseWavArrayBuffer(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (view.byteLength < 44) throw new Error('WAV file too short');
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new Error('Not a valid RIFF/WAVE header');
  }

  let audioFormat = 1;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos + 8 <= view.byteLength) {
    const chunkId = readAscii(view, pos, 4);
    const chunkSize = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16) {
      audioFormat = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = body;
      dataSize = Math.min(chunkSize, view.byteLength - body);
      break;
    }
    pos = body + chunkSize + (chunkSize & 1);
  }

  if (dataOffset < 0 || dataSize <= 0) throw new Error('WAV missing data chunk');
  if (channels < 1 || channels > 8) throw new Error(`Unsupported channel count: ${channels}`);

  const bytesPerSample = bitsPerSample >> 3;
  const frameBytes = channels * bytesPerSample;
  if (frameBytes <= 0) throw new Error('Invalid WAV frame size');

  const totalFrames = Math.floor(dataSize / frameBytes);
  const frames = Math.min(MAX_POOL_FRAMES, totalFrames);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);

  const readSample = (byteOff) => {
    if (audioFormat === 3 && bitsPerSample === 32) {
      return Math.max(-1, Math.min(1, view.getFloat32(byteOff, true)));
    }
    if (audioFormat === 1 && bitsPerSample === 16) {
      return view.getInt16(byteOff, true) / 32768.0;
    }
    if (audioFormat === 1 && bitsPerSample === 24) {
      const b0 = view.getUint8(byteOff);
      const b1 = view.getUint8(byteOff + 1);
      const b2 = view.getUint8(byteOff + 2);
      let v = b0 | (b1 << 8) | (b2 << 16);
      if (v & 0x800000) v -= 0x1000000;
      return v / 8388608.0;
    }
    throw new Error(`Unsupported WAV format=${audioFormat} bits=${bitsPerSample}`);
  };

  for (let i = 0; i < frames; i++) {
    const base = dataOffset + i * frameBytes;
    const l = readSample(base);
    const r = channels > 1 ? readSample(base + bytesPerSample) : l;
    left[i] = l;
    right[i] = r;
  }

  return { sampleRate, left, right, frames };
}

export function validateProjectSnapshot(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Project payload must be a JSON object');
  }
  if (data.version !== 1) {
    throw new Error(`Unsupported project schema version: ${data.version}`);
  }
  if (!data.transport || !Array.isArray(data.tracks) || !Array.isArray(data.buses)) {
    throw new Error('Project missing required transport/tracks/buses sections');
  }
  return data;
}

export class ProjectStore {
  constructor() {
    this.backend = 'LocalStorage';
    this.projectsDir = null;
    this.audioDir = null;
    this.memoryPools = new Map();
  }

  async init() {
    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.getDirectory === 'function'
    ) {
      try {
        const root = await navigator.storage.getDirectory();
        const flodiumDir = await root.getDirectoryHandle('flodium', { create: true });
        this.projectsDir = await flodiumDir.getDirectoryHandle('projects', { create: true });
        this.audioDir = await flodiumDir.getDirectoryHandle('audio', { create: true });
        this.backend = 'OPFS';
      } catch {
        this.backend = 'LocalStorage';
        this.projectsDir = null;
        this.audioDir = null;
      }
    }
    const projects = await this.listProjects();
    return { backend: this.backend, projects };
  }

  async saveProject(name, snapshot) {
    const safeName = String(name || 'Untitled').trim() || 'Untitled';
    const slug = slugifyName(safeName);
    const payload = { ...snapshot, name: safeName, savedAt: new Date().toISOString() };
    const text = JSON.stringify(payload);

    if (this.backend === 'OPFS' && this.projectsDir) {
      const handle = await this.projectsDir.getFileHandle(`${slug}.json`, { create: true });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return { name: safeName, slug, backend: this.backend };
    }

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${LS_PREFIX}${slug}`, text);
      const idx = this.readLsIndex();
      idx[slug] = safeName;
      localStorage.setItem(LS_INDEX_KEY, JSON.stringify(idx));
    }
    return { name: safeName, slug, backend: this.backend };
  }

  async loadProject(nameOrSlug) {
    const slug = slugifyName(nameOrSlug);
    let text = null;
    if (this.backend === 'OPFS' && this.projectsDir) {
      const handle = await this.projectsDir.getFileHandle(`${slug}.json`, { create: false });
      const file = await handle.getFile();
      text = await file.text();
    } else if (typeof localStorage !== 'undefined') {
      text = localStorage.getItem(`${LS_PREFIX}${slug}`);
    }
    if (!text) throw new Error(`Project "${nameOrSlug}" not found`);
    return validateProjectSnapshot(JSON.parse(text));
  }

  async listProjects() {
    if (this.backend === 'OPFS' && this.projectsDir) {
      const names = [];
      for await (const [entryName, handle] of this.projectsDir.entries()) {
        if (handle.kind === 'file' && entryName.endsWith('.json')) {
          try {
            const f = await handle.getFile();
            const parsed = JSON.parse(await f.text());
            names.push(parsed.name || entryName.slice(0, -5));
          } catch {
            names.push(entryName.slice(0, -5));
          }
        }
      }
      return names.sort((a, b) => a.localeCompare(b));
    }
    return Object.values(this.readLsIndex()).sort((a, b) => a.localeCompare(b));
  }

  async saveAudioPool(poolId, leftF32, rightF32, meta = {}) {
    const len = Math.min(MAX_POOL_FRAMES, leftF32.length);
    const lCopy = new Float32Array(leftF32.subarray(0, len));
    const rCopy = new Float32Array((rightF32 || leftF32).subarray(0, len));
    this.memoryPools.set(poolId, { left: lCopy, right: rCopy, meta });

    if (this.backend === 'OPFS' && this.audioDir) {
      const interleaved = new Float32Array(len * 2);
      for (let i = 0; i < len; i++) {
        interleaved[i * 2] = lCopy[i];
        interleaved[i * 2 + 1] = rCopy[i];
      }
      const handle = await this.audioDir.getFileHandle(`pool_${poolId}.f32`, { create: true });
      const writable = await handle.createWritable();
      await writable.write(interleaved.buffer);
      await writable.close();
    }
  }

  async loadAudioPool(poolId) {
    if (this.memoryPools.has(poolId)) {
      return this.memoryPools.get(poolId);
    }
    if (this.backend === 'OPFS' && this.audioDir) {
      try {
        const handle = await this.audioDir.getFileHandle(`pool_${poolId}.f32`, { create: false });
        const file = await handle.getFile();
        const buf = await file.arrayBuffer();
        const interleaved = new Float32Array(buf);
        const len = Math.floor(interleaved.length / 2);
        const left = new Float32Array(len);
        const right = new Float32Array(len);
        for (let i = 0; i < len; i++) {
          left[i] = interleaved[i * 2];
          right[i] = interleaved[i * 2 + 1];
        }
        const entry = { left, right, meta: { restored: true } };
        this.memoryPools.set(poolId, entry);
        return entry;
      } catch {
        return null;
      }
    }
    return null;
  }

  async loadAllAudioPools(maxPools = 8) {
    const out = new Map();
    for (let pid = 0; pid < maxPools; pid++) {
      const entry = await this.loadAudioPool(pid);
      if (entry && entry.left && entry.left.length >= 4) {
        out.set(pid, entry);
      }
    }
    return out;
  }

  getLoadedPoolsMap() {
    return this.memoryPools;
  }

  exportProjectJson(snapshot) {
    return JSON.stringify(snapshot, null, 2);
  }

  importProjectJson(text) {
    return validateProjectSnapshot(JSON.parse(text));
  }

  readLsIndex() {
    if (typeof localStorage === 'undefined') return {};
    try {
      return JSON.parse(localStorage.getItem(LS_INDEX_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }
}
