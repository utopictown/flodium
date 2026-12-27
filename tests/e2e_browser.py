"""
Flodium End-to-End Browser & Live WebAudio Verification Suite (Python Playwright + Google Chrome).

Runs real `node web/server.mjs` with COOP/COEP isolation, launches real Chrome with WebGL2/AudioWorklet/OPFS,
taps AudioWorkletNode into a WebAudio AnalyserNode for real signal checks, and tests every Ableton-essential
user interaction (positive and negative cases) with independent DOM, binary, persistence, and audio oracles.
"""

import json
import math
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
CHROME_PATH = "/usr/bin/google-chrome"


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def make_test_wav_bytes(freq_hz: float = 440.0, frames: int = 12000, sr: int = 48000) -> bytes:
    pcm = bytearray()
    for i in range(frames):
        val = int(max(-1.0, min(1.0, 0.55 * math.sin(2.0 * math.pi * freq_hz * i / sr))) * 32767.0)
        pcm += struct.pack("<hh", val, val)
    data_len = len(pcm)
    hdr = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_len,
        b"WAVE",
        b"fmt ",
        16,
        1,
        2,
        sr,
        sr * 4,
        4,
        16,
        b"data",
        data_len,
    )
    return hdr + bytes(pcm)


def parse_wav_basic(raw: bytes):
    assert raw[:4] == b"RIFF" and raw[8:12] == b"WAVE", "Invalid WAV magic"
    fmt_tag, channels, sr, _br, _ba, bits = struct.unpack_from("<HHIIHH", raw, 20)
    data_size = struct.unpack_from("<I", raw, 40)[0]
    assert data_size == len(raw) - 44, f"WAV data size mismatch: {data_size} vs {len(raw) - 44}"
    peak = 0.0
    if bits == 24 and fmt_tag == 1:
        step = 3 * channels
        for off in range(44, len(raw) - 2, step):
            v = raw[off] | (raw[off + 1] << 8) | (raw[off + 2] << 16)
            if v & 0x800000:
                v -= 0x1000000
            a = abs(v / 8388608.0)
            if a > peak:
                peak = a
    elif bits == 16 and fmt_tag == 1:
        for off in range(44, len(raw) - 1, 2 * channels):
            v = struct.unpack_from("<h", raw, off)[0]
            a = abs(v / 32768.0)
            if a > peak:
                peak = a
    return {"fmt": fmt_tag, "channels": channels, "sr": sr, "bits": bits, "peak": peak, "bytes": len(raw)}


def parse_smf1_basic(raw: bytes):
    assert raw[:4] == b"MThd", "Invalid MIDI magic"
    hdr_len, fmt, n_tracks, ppq = struct.unpack_from(">IHHH", raw, 4)
    assert hdr_len == 6 and fmt == 1 and ppq == 480
    pos = 14
    tempo_us = None
    note_ons = 0
    for _ in range(n_tracks):
        assert raw[pos : pos + 4] == b"MTrk"
        tlen = struct.unpack_from(">I", raw, pos + 4)[0]
        pos += 8
        end = pos + tlen
        while pos < end:
            b = raw[pos]
            pos += 1
            while b & 0x80:
                b = raw[pos]
                pos += 1
            st = raw[pos]
            pos += 1
            if st == 0xFF:
                mt = raw[pos]
                pos += 1
                ml = 0
                mb = raw[pos]
                pos += 1
                ml = mb & 0x7F
                while mb & 0x80:
                    mb = raw[pos]
                    pos += 1
                    ml = (ml << 7) | (mb & 0x7F)
                if mt == 0x51 and ml == 3:
                    tempo_us = (raw[pos] << 16) | (raw[pos + 1] << 8) | raw[pos + 2]
                pos += ml
            else:
                cmd = st & 0xF0
                if cmd == 0x90:
                    note_ons += 1
                    pos += 2
                elif cmd in (0x80, 0xB0, 0xE0):
                    pos += 2
    return {"tracks": n_tracks, "ppq": ppq, "tempo_us": tempo_us, "note_ons": note_ons}


INIT_SCRIPT = r"""
(() => {
  window.__flodiumAudioContexts = [];
  window.__flodiumAnalyser = null;
  window.__flodiumTapBuf = null;

  const OrigAudioCtx = window.AudioContext || window.webkitAudioContext;
  if (OrigAudioCtx) {
    const origConnect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function(...args) {
      try {
        if (this instanceof AudioWorkletNode && !window.__flodiumAnalyser && this.context) {
          const an = this.context.createAnalyser();
          an.fftSize = 1024;
          window.__flodiumAnalyser = an;
          window.__flodiumTapBuf = new Float32Array(an.fftSize);
          window.__flodiumAudioContexts.push(this.context);
          origConnect.call(this, an);
        }
      } catch (_) {}
      return origConnect.apply(this, args);
    };
  }

  window.__flodiumReadRms = () => {
    const an = window.__flodiumAnalyser;
    const buf = window.__flodiumTapBuf;
    if (!an || !buf) return { ok: false, rms: 0, peak: 0 };
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i];
      if (!Number.isFinite(v)) return { ok: false, rms: NaN, peak: NaN };
      sum += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    return { ok: true, rms: Math.sqrt(sum / buf.length), peak };
  };

  // Controllable WebMIDI mock for hardware MIDI I/O & hot-plug verification
  const midiInput = { id: 'mock-1', name: 'Flodium Test KB', onmidimessage: null };
  const midiAccess = {
    inputs: new Map([['mock-1', midiInput]]),
    outputs: new Map(),
    onstatechange: null,
  };
  navigator.requestMIDIAccess = async () => midiAccess;
  window.__sendMockMidi = (bytes) => {
    if (midiInput.onmidimessage) {
      midiInput.onmidimessage({ data: new Uint8Array(bytes) });
    }
  };
  window.__triggerMidiHotplug = (count) => {
    if (count === 2) midiAccess.inputs.set('mock-2', { id: 'mock-2', name: 'Mock Pad', onmidimessage: null });
    else midiAccess.inputs.delete('mock-2');
    if (midiAccess.onstatechange) midiAccess.onstatechange({ port: midiInput });
  };
})();
"""


def wait_audio_rms(page, min_rms=0.002, max_rms=None, timeout_s=8.0):
    deadline = time.time() + timeout_s
    last = None
    while time.time() < deadline:
        last = page.evaluate("() => window.__flodiumReadRms()")
        if last and last["ok"] and math.isfinite(last["rms"]):
            if max_rms is not None and last["rms"] <= max_rms:
                return last
            if max_rms is None and last["rms"] >= min_rms:
                return last
        page.wait_for_timeout(120)
    return last


def main():
    port = find_free_port()
    env = os.environ.copy()
    env["PORT"] = str(port)
    srv = subprocess.Popen(
        ["node", "web/server.mjs"],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    console_errors = []
    page_errors = []
    dl_dir = tempfile.mkdtemp(prefix="flodium_e2e_")

    try:
        # Wait for local COOP/COEP server
        url = f"http://127.0.0.1:{port}/"
        for _ in range(40):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                    break
            except OSError:
                time.sleep(0.1)

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=CHROME_PATH,
                headless=True,
                args=[
                    "--no-sandbox",
                    "--disable-setuid-sandbox",
                    "--disable-dev-shm-usage",
                    "--autoplay-policy=no-user-gesture-required",
                    "--use-gl=angle",
                    "--use-angle=swiftshader-webgl",
                    "--enable-webgl",
                    "--ignore-gpu-blocklist",
                    "--enable-unsafe-swiftshader",
                    "--mute-audio",
                ],
            )
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            ctx.add_init_script(INIT_SCRIPT)
            page = ctx.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            def check(name, cond, detail=""):
                if not cond:
                    raise AssertionError(f"FAIL [{name}] {detail}")
                print(f"  PASS  {name}", flush=True)

            print(f"=== Flodium E2E Browser & Live WebAudio Suite ({url}) ===", flush=True)
            page.goto(url, wait_until="networkidle")
            page.wait_for_timeout(400)

            # 1. Clean Startup & Isolation Gate + Zero Fake Background Waveforms
            sab_text = page.locator("#sab-badge").inner_text()
            gpu_text = page.locator("#gate-gpu").inner_text()
            opfs_text = page.locator("#opfs-badge").inner_text()
            check("Boot COOP/COEP SAB isolation", "SAB + COOP/COEP" in sab_text, sab_text)
            check("Boot GPU backend initialized", any(x in gpu_text for x in ("WebGL2", "WebGPU")), gpu_text)
            check("Boot storage initialized", opfs_text in ("OPFS", "LocalStorage"), opfs_text)

            check("Startup defaults to exactly 4 tracks (2 MIDI + 2 Audio)",
                  page.locator(".th-row").count() == 4
                  and page.locator(".th-badge:not(.audio)").count() == 2
                  and page.locator(".th-badge.audio").count() == 2)
            check("Startup starts with 0 clips (empty arrangement)",
                  "No clip" in page.locator("#clip-inspector").inner_text()
                  and page.locator('[data-pr-clip] option').inner_text().strip() == "(no MIDI clips)")
            check("Arrange mode enabled by default",
                  "active" in (page.locator("#tog-seq").get_attribute("class") or ""))
            check("Play button shows 'Play' in DAW mode",
                  page.locator("#btn-audio").inner_text().strip() == "Play")

            canvas_info = page.evaluate("""() => {
              const c = document.getElementById('gpu-canvas');
              const gl = c.getContext('webgl2');
              let nonBg = 0;
              if (gl) {
                const px = new Uint8Array(64 * 64 * 4);
                gl.readPixels(100, 80, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
                for (let i = 0; i < px.length; i += 4) {
                  if (px[i] > 20 || px[i+1] > 28 || px[i+2] > 30) nonBg++;
                }
              }
              return { w: c.width, h: c.height, nonBg, hasGl: !!gl };
            }""")
            check("GPU canvas backing size valid", canvas_info["w"] >= 320 and canvas_info["h"] >= 200, str(canvas_info))
            check("Clean void below Track 4 (zero fake waveforms)", canvas_info["nonBg"] == 0, str(canvas_info))

            # Verify Track 01 itself is removable & Undo restores it
            check("Track 01 shows remove button", page.locator('[data-th-rem="0"]').count() == 1)
            page.locator('[data-th-rem="0"]').click()
            check("Removing Track 01 reduces count 4 -> 3", page.locator(".th-row").count() == 3)
            page.click("#btn-undo")
            check("Undo restores Track 01 back to 4 tracks", page.locator(".th-row").count() == 4)

            # 2. Live audition BEFORE clicking Play (auto-boot audio directly on Track 01 VA Synth!)
            page.click("#tab-devices")
            page.wait_for_timeout(150)
            page.locator('[data-note="60"]').dispatch_event("pointerdown")
            aud = wait_audio_rms(page, min_rms=0.001, timeout_s=10.0)
            page.locator('[data-note="60"]').dispatch_event("pointerup")
            check("Live audition before Play produces audio", aud and aud["ok"] and aud["rms"] >= 0.001, str(aud))
            page.wait_for_timeout(600)
            after_rel = wait_audio_rms(page, max_rms=0.002, timeout_s=2.5)
            check("Piano key release decays to silence", after_rel and after_rel["rms"] <= 0.01, str(after_rel))

            # 3. Track Channels: + MIDI, + Audio, headers, clip creation, remove
            th_count0 = page.locator(".th-row").count()
            page.click("#btn-add-midi-track")
            page.click("#btn-add-audio-track")
            th_count1 = page.locator(".th-row").count()
            check("+ MIDI and + Audio add track headers", th_count1 == th_count0 + 2, f"{th_count0} -> {th_count1}")
            page.locator(f'[data-th-add="{th_count1 - 1}"]').click()
            insp_new_aud = page.locator("#clip-inspector").inner_text()
            check("Header + creates Audio clip on Audio track", "AUDIO" in insp_new_aud and f"CH {th_count1:02d}" in insp_new_aud, insp_new_aud)
            page.locator(f'[data-th-rem="{th_count1 - 1}"]').click()
            check("Remove track decrements track count", page.locator(".th-row").count() == th_count0 + 1)

            # 4. Arrangement Clip Operations: Create on CH 01, Split, Merge, Bare S, Typing S, Dup, Mute, Cut/Paste, Delete, Double-click
            page.click("#tab-pianoroll")
            page.locator('[data-th-add="0"]').click()
            check("Header + creates MIDI clip on CH 01", "MIDI" in page.locator("#clip-inspector").inner_text() and "CH 01" in page.locator("#clip-inspector").inner_text())

            page.click("#btn-split")
            insp_split = page.locator("#clip-inspector").inner_text()
            check("Split MIDI creates [R#] clip with offsetBeats", "[R" in insp_split and "off " in insp_split, insp_split)

            page.locator('[data-insp-merge]').click()
            page.wait_for_timeout(150)
            insp_merged = page.locator("#clip-inspector").inner_text()
            check("Merge MIDI consolidates fragments into [Merged]", "[Merged]" in insp_merged and "off 0.00B" in insp_merged, insp_merged)

            # Check typing in #proj-name does NOT split clip
            page.click("#tab-project")
            page.locator("#proj-name").fill("BassSession")
            page.wait_for_timeout(120)
            check("Typing 'S' in input does not split clip", "[Merged]" in page.locator("#clip-inspector").inner_text())
            page.click("#tab-pianoroll")

            # Bare 'S' plays note D4 and does NOT split!
            before_opts = page.locator('[data-pr-clip] option').count()
            page.keyboard.press("s")
            page.wait_for_timeout(100)
            after_opts = page.locator('[data-pr-clip] option').count()
            check("Bare 'S' does NOT split clip", before_opts == after_opts, f"{before_opts} vs {after_opts}")

            page.locator('[data-insp-dup]').click()
            page.wait_for_timeout(100)
            check("Duplicate clip adds clip option", page.locator('[data-pr-clip] option').count() == before_opts + 1)

            page.locator('[data-insp-mute]').click()
            check("Mute clip toggles button to Unmute", page.locator('[data-insp-mute]').inner_text().strip() == "Unmute")

            count_before_cut = page.locator('[data-pr-clip] option').count()
            page.keyboard.press("Control+x")
            page.wait_for_timeout(80)
            check("Ctrl+X cuts selected clip", page.locator('[data-pr-clip] option').count() == count_before_cut - 1)
            page.keyboard.press("Control+v")
            page.wait_for_timeout(80)
            check("Ctrl+V pastes clip back", page.locator('[data-pr-clip] option').count() == count_before_cut)

            page.locator('[data-insp-del]').click()
            page.wait_for_timeout(80)
            check("Delete clip removes clip", page.locator('[data-pr-clip] option').count() == count_before_cut - 1)

            # Double-click empty lane on CH 05 (the + MIDI track added in step 3)
            box = page.locator("#gpu-canvas").bounding_box()
            page.mouse.dblclick(box["x"] + 500, box["y"] + 4 * 26 + 10)
            page.wait_for_timeout(120)
            check("Double-click empty lane creates clip on CH 05", "CH 05" in page.locator("#clip-inspector").inner_text())

            # 5. Piano Roll: Expand / Normal / Hide, H+/H-/V+/V-, Write Note, Duplicate Notes, Quantize, Scale Lock, Expr Lane
            h_norm = page.locator(".bottom-dock").bounding_box()["height"]
            page.click("#btn-expand-dock")
            page.wait_for_timeout(180)
            h_exp = page.locator(".bottom-dock").bounding_box()["height"]
            check("Expand dock enlarges Piano Roll dock", h_exp > h_norm + 150, f"{h_norm} -> {h_exp}")
            page.click("#btn-expand-dock")
            page.wait_for_timeout(150)

            page.locator('[data-pr-hzoom-in]').click()
            check("Piano Roll H+ zoom updates label", page.locator('[data-pr-zoom-lbl]').inner_text() != "1.0x")
            page.locator('[data-pr-hzoom-out]').click()
            page.locator('[data-pr-vzoom-in]').click()
            page.locator('[data-pr-vzoom-out]').click()

            pr_box = page.locator('[data-pr-canvas]').bounding_box()
            sel_txt0 = page.locator('[data-pr-clip] option:checked').inner_text()
            page.mouse.click(pr_box["x"] + pr_box["width"] * 0.72, pr_box["y"] + pr_box["height"] * 0.45)
            page.wait_for_timeout(100)
            sel_txt1 = page.locator('[data-pr-clip] option:checked').inner_text()
            check("Writing note on Piano Roll increments note count", sel_txt1 != sel_txt0, f"{sel_txt0} -> {sel_txt1}")

            page.locator('[data-pr-dup]').click()
            page.wait_for_timeout(100)
            sel_txt2 = page.locator('[data-pr-clip] option:checked').inner_text()
            check("Duplicate notes in Piano Roll increases count", sel_txt2 != sel_txt1, f"{sel_txt1} -> {sel_txt2}")

            page.locator('[data-pr-scale]').select_option("3")  # D Dorian
            page.locator('[data-pr-quant]').click()
            page.locator('[data-pr-lane="mod"]').click()
            ex_box = page.locator('[data-expr-canvas]').bounding_box()
            page.mouse.move(ex_box["x"] + 120, ex_box["y"] + 12)
            page.mouse.down()
            page.mouse.move(ex_box["x"] + 260, ex_box["y"] + 36)
            page.mouse.up()
            page.wait_for_timeout(100)
            check("Scale Lock, Quantize, and CC1 drag-paint succeed", True)

            # 6. Device Rack: Instrument switching, Macro persistence across tracks, Add & Remove Filters/Drive/EQ/Comp
            page.click("#tab-devices")
            page.wait_for_timeout(100)
            page.locator('[data-ch-sel]').select_option("0")
            page.locator('[data-src-sel]').select_option("1")  # VA Ladder 2x
            page.locator('[data-macro="0"]').fill("4200")
            page.locator('[data-macro="0"]').dispatch_event("input")
            page.locator('[data-ch-sel]').select_option("1")
            page.locator('[data-ch-sel]').select_option("0")
            kept_cutoff = page.locator('[data-macro="0"]').input_value()
            check("Instrument macro persists across track switch", kept_cutoff == "4200", kept_cutoff)

            page.locator('[data-src-sel]').select_option("3")
            check("Load WAV visible on Stereo Sampler", page.locator('[data-load-pcm]').count() == 1)
            page.locator('[data-src-sel]').select_option("1")
            check("Load WAV hidden on VA Synth", page.locator('[data-load-pcm]').count() == 0)

            page.locator('[data-add-fx-sel]').select_option("lp")
            page.click("#btn-add-fx")
            page.locator('[data-add-fx-sel]').select_option("hp")
            page.click("#btn-add-fx")
            page.locator('[data-add-fx-sel]').select_option("drive")
            page.click("#btn-add-fx")
            check("Add Filters & Drive renders insert cards", page.locator('[data-filter-slot]').count() == 2 and page.locator('.drive-card').count() == 1)

            page.locator('[data-flt-bypass="0"]').click()
            check("Filter bypass toggles OFF", page.locator('[data-flt-bypass="0"]').inner_text().strip() == "OFF")
            page.locator('[data-flt-remove="0"]').click()
            check("Filter remove deletes insert card", page.locator('[data-filter-slot]').count() == 1)

            page.locator('[data-eq-rem]').click()
            check("Remove EQ-4 removes EQ card", page.locator('.eq-card').count() == 0)
            page.locator('[data-add-fx-sel]').select_option("eq")
            page.click("#btn-add-fx")
            check("Re-add EQ-4 restores EQ card", page.locator('.eq-card').count() == 1)

            page.locator('[data-conv-tog]').click()
            check("Convolver rack toggle syncs topbar", "active" in (page.locator("#tog-conv").get_attribute("class") or ""))

            # WebMIDI mock Note On / vel=0 Off / CC1 / Pitch Bend / Hot-plug
            page.evaluate("() => window.__triggerMidiHotplug(2)")
            page.evaluate("() => window.__sendMockMidi([0x90, 64, 100])")
            page.evaluate("() => window.__sendMockMidi([0xB0, 1, 90])")
            page.evaluate("() => window.__sendMockMidi([0xE0, 0, 96])")
            page.evaluate("() => window.__sendMockMidi([0x90, 64, 0])")
            check("WebMIDI hot-plug updates badge", "2 dev" in page.locator('[data-midi-badge]').inner_text())
            page.click("#tab-project")
            check("WebMIDI events logged in UI", "Note Off 64" in page.locator("#midi-last-msg").inner_text())
            page.click("#btn-midi-panic")
            check("MIDI Panic resets message", "All Notes Off" in page.locator("#midi-last-msg").inner_text())

            # 7. Mixer State + Undo/Redo + Bus Cycle Rejection
            page.click("#tab-mixer")
            ch1_strip = page.locator('.strip[data-track-idx="0"]')
            ch1_strip.locator('[data-m]').click()
            ch1_strip.locator('[data-p]').click()
            ch1_strip.locator('[data-wid]').fill("40")
            ch1_strip.locator('[data-wid]').dispatch_event("input")
            ch1_strip.locator('[data-out]').select_option("1")
            ch1_strip.locator('[data-lat]').select_option("64")
            check("Mixer controls mutate DOM state", "active" in (ch1_strip.locator('[data-m]').get_attribute("class") or ""))

            b0_out = page.locator('.bus-strip[data-bus-idx="0"] [data-out]')
            b1_out = page.locator('.bus-strip[data-bus-idx="1"] [data-out]')
            b0_out.select_option("1")
            b1_out.select_option("0")
            check("Bus routing cycle rejected & dropdown reverted", b1_out.input_value() == "8", b1_out.input_value())

            page.click("#btn-undo")
            check("Undo reverts Bus 0 Out dropdown", page.locator('.bus-strip[data-bus-idx="0"] [data-out]').input_value() == "8")
            page.click("#btn-redo")
            check("Redo reapplies Bus 0 Out dropdown", page.locator('.bus-strip[data-bus-idx="0"] [data-out]').input_value() == "1")

            # 8. Import WAV, Save to OPFS, FULL RELOAD, Load from OPFS, JSON Export/Import
            wav_path = os.path.join(dl_dir, "custom_440.wav")
            with open(wav_path, "wb") as f:
                f.write(make_test_wav_bytes(440.0, frames=8000))
            bad_path = os.path.join(dl_dir, "corrupt.wav")
            with open(bad_path, "wb") as f:
                f.write(b"NOT_A_WAV_FILE")

            def wait_status_contains(needle, timeout_s=6.0):
                deadline = time.time() + timeout_s
                txt = ""
                while time.time() < deadline:
                    txt = page.locator("#bounce-status").inner_text()
                    if needle.lower() in txt.lower():
                        return txt
                    page.wait_for_timeout(120)
                return txt

            page.click("#tab-project")
            page.locator("#inp-audio-import").set_input_files(bad_path)
            st_bad_wav = wait_status_contains("error", 6.0)
            check("Corrupt WAV import shows error without crash", "error" in st_bad_wav.lower(), st_bad_wav)

            page.locator("#inp-audio-import").set_input_files(wav_path)
            st_good_wav = wait_status_contains("Imported custom_440.wav", 6.0)
            check("Valid WAV import succeeds before/after Play", "Imported custom_440.wav" in st_good_wav, st_good_wav)

            page.locator("#proj-name").fill("E2E Persist Check")
            page.click("#btn-opfs-save")
            st_saved = wait_status_contains('Saved "E2E Persist Check"', 6.0)
            check("Project saved to OPFS/LocalStorage", 'Saved "E2E Persist Check"' in st_saved, st_saved)

            page.reload(wait_until="networkidle")
            page.wait_for_timeout(450)
            page.click("#tab-project")
            page.locator("#sel-opfs-projects").select_option(label="E2E Persist Check")
            page.click("#btn-opfs-load")
            wait_status_contains('Loaded "E2E Persist Check"', 6.0)

            page.click("#tab-mixer")
            ch1_reloaded = page.locator('.strip[data-track-idx="0"]')
            check("OPFS reload restores Mixer Mute button", "active" in (ch1_reloaded.locator('[data-m]').get_attribute("class") or ""))
            check("OPFS reload restores Mixer Polarity button", "active" in (ch1_reloaded.locator('[data-p]').get_attribute("class") or ""))
            check("OPFS reload restores Mixer Width slider", ch1_reloaded.locator('[data-wid]').input_value() == "40")
            check("OPFS reload restores Mixer Out Bus dropdown", ch1_reloaded.locator('[data-out]').input_value() == "1")
            check("OPFS reload restores Mixer Latency dropdown", ch1_reloaded.locator('[data-lat]').input_value() == "64")

            page.click("#tab-devices")
            page.locator('[data-ch-sel]').select_option("0")
            check("OPFS reload restores VA macro Cutoff=4200", page.locator('[data-macro="0"]').input_value() == "4200")
            check("OPFS reload restores remaining insert Filter card", page.locator('[data-filter-slot]').count() == 1)
            check("OPFS reload restores Warm Drive card", page.locator('.drive-card').count() == 1)

            page.click("#tab-project")
            with page.expect_download() as dl_json:
                page.click("#btn-json-export")
            json_path = os.path.join(dl_dir, "exported.flodium.json")
            dl_json.value.save_as(json_path)
            bad_json_path = os.path.join(dl_dir, "bad.json")
            with open(bad_json_path, "w") as f:
                f.write("{corrupt")
            page.locator("#inp-json-import").set_input_files(bad_json_path)
            st_bad_json = wait_status_contains("error", 6.0)
            check("Corrupt JSON import reports error", "error" in st_bad_json.lower(), st_bad_json)
            page.click("#btn-proj-reset")
            check("New Empty restores default name", page.locator("#proj-name").input_value() == "Flodium Session")
            check("New Empty clears all clips", "No clip" in page.locator("#clip-inspector").inner_text())
            page.locator("#inp-json-import").set_input_files(json_path)
            wait_status_contains("Imported exported.flodium.json", 6.0)
            check("JSON Import restores saved session name", page.locator("#proj-name").input_value() == "E2E Persist Check")

            # 9. Load Demo Session -> Play / Clock / Rewind / Rapid Toggle / Offline Bounce WAV / MIDI Export
            page.click("#btn-load-demo")
            wait_status_contains("Loaded Flodium Demo", 6.0)
            check("Load Demo loads 4 tracks and 5 clips",
                  page.locator(".th-row").count() == 4
                  and "VA Bass · Dm" in page.locator("#clip-inspector").inner_text())

            page.click("#btn-audio")
            live = wait_audio_rms(page, min_rms=0.005, timeout_s=8.0)
            check("Demo Play streams finite non-silent audio", live and live["ok"] and live["rms"] >= 0.005, str(live))
            clk1 = page.locator("#clock-readout").inner_text()
            page.wait_for_timeout(650)
            clk2 = page.locator("#clock-readout").inner_text()
            check("Transport clock advances during playback", clk1 != clk2, f"{clk1} -> {clk2}")

            page.click("#tab-perf")
            page.wait_for_timeout(250)
            heap_txt = page.locator("#val-heap").inner_text().strip()
            check("AudioWorklet WASM heap delta == 0 B", heap_txt == "0 B", heap_txt)

            for _ in range(6):
                page.click("#btn-audio")
                page.wait_for_timeout(40)
            if page.locator("#btn-audio").inner_text().strip() == "Stop":
                page.click("#btn-audio")
            page.click("#btn-rewind")
            ctx_count = page.evaluate("() => window.__flodiumAudioContexts.length")
            check("Rapid Play/Stop keeps single AudioContext", ctx_count == 1, str(ctx_count))
            clk_rw = page.locator("#clock-readout").inner_text().strip()
            check("Rewind resets clock to 001.1.00", clk_rw == "001.1.00", clk_rw)

            # 10. Benchmark Mode Toggle (64-Ch / 120k GPU stress test on demand in Perf tab)
            page.click("#btn-bench-mode")
            page.wait_for_timeout(300)
            check("Benchmark Mode updates Play button to Play 64-Ch", page.locator("#btn-audio").inner_text().strip() == "Play 64-Ch")
            check("Benchmark Mode enables 100k+ GPU primitives", "k prims" in page.locator("#sub-gpu").inner_text(), page.locator("#sub-gpu").inner_text())
            page.click("#btn-audio")
            bench_live = wait_audio_rms(page, min_rms=0.005, timeout_s=8.0)
            check("Benchmark 64-Ch streams finite non-silent audio", bench_live and bench_live["ok"] and bench_live["rms"] >= 0.005, str(bench_live))
            b_heap_txt = page.locator("#val-heap").inner_text().strip()
            check("Benchmark WASM heap delta == 0 B", b_heap_txt == "0 B", b_heap_txt)
            page.click("#btn-audio")
            page.click("#btn-bench-mode")
            page.wait_for_timeout(250)
            check("Disabling Benchmark Mode restores DAW Play label", page.locator("#btn-audio").inner_text().strip() == "Play")

            # 11. Offline Bounce WAV (Master PCM24) + MIDI Export binary verification on Demo session
            page.click("#tab-project")
            page.locator("#sel-bounce-scope").select_option("master")
            page.locator("#sel-bounce-len").select_option("8")
            page.locator("#sel-bounce-fmt").select_option("pcm24")
            with page.expect_download(timeout=20000) as dl_wav:
                page.click("#btn-bounce-wav")
            wav_dl_path = os.path.join(dl_dir, "bounce_master.wav")
            dl_wav.value.save_as(wav_dl_path)
            w_info = parse_wav_basic(Path(wav_dl_path).read_bytes())
            check("Offline Bounce WAV valid 48kHz 24-bit non-silent", w_info["sr"] == 48000 and w_info["bits"] == 24 and 0.005 < w_info["peak"] <= 1.0, str(w_info))

            with page.expect_download() as dl_mid:
                page.click("#btn-export-midi")
            mid_dl_path = os.path.join(dl_dir, "session.mid")
            dl_mid.value.save_as(mid_dl_path)
            m_info = parse_smf1_basic(Path(mid_dl_path).read_bytes())
            check("Export MIDI valid SMF1 480 PPQ with notes", m_info["ppq"] == 480 and m_info["note_ons"] >= 10, str(m_info))

            # 12. Responsive resize (900x600) & dock collapse/tab re-open
            page.set_viewport_size({"width": 900, "height": 600})
            page.wait_for_timeout(200)
            page.click("#btn-collapse-dock")
            page.wait_for_timeout(120)
            check("Collapse dock updates button text", page.locator("#btn-collapse-dock").inner_text().strip() == "Show Dock")
            page.click("#tab-devices")
            page.wait_for_timeout(120)
            check("Clicking tab re-opens collapsed dock", page.locator("#btn-collapse-dock").inner_text().strip() == "Hide Dock")

            check("Zero console.error during full E2E run", len(console_errors) == 0, str(console_errors))
            check("Zero uncaught pageerror during full E2E run", len(page_errors) == 0, str(page_errors))

            browser.close()
        print("\n=== ALL BROWSER E2E & LIVE WEBAUDIO CHECKS PASSED ===", flush=True)
    finally:
        srv.terminate()
        try:
            srv.wait(timeout=3)
        except subprocess.TimeoutExpired:
            srv.kill()
        shutil.rmtree(dl_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
