"""ENF extraction (visual rolling-shutter + audio hum) and grid matching.

Visual modality: mains-powered lighting flickers at 2*f0 (100 Hz for a 50 Hz
grid). A rolling-shutter sensor exposes rows at successive instants, so the
per-row mean luma of consecutive frames forms a 1-D signal sampled at
fps * n_rows, fast enough to track the flicker and its slow ENF drift even
when fps << 2*flicker. We assume the row readout spans the full frame period;
the true readout time is device-dependent and reported as an assumption.

Audio modality: STFT peak tracking on mains hum harmonics (2f0, 3f0, 4f0).

Matching: FFT-based sliding normalized cross-correlation of the 1 Hz ENF
trace against a 1 Hz reference grid series, with RMSE and peak diagnostics.
"""
import json
import math
import subprocess

import numpy as np
from scipy import signal


# ---------------------------------------------------------------- probe ----
def probe(path: str) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json",
         "-show_streams", "-show_format", path],
        capture_output=True, text=True, check=True).stdout
    info = json.loads(out)
    v = next((s for s in info["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    fps = 0.0
    if v:
        num, _, den = v.get("r_frame_rate", "0/1").partition("/")
        fps = float(num) / float(den or 1)
    return {
        "duration_s": float(info["format"].get("duration", 0) or 0),
        "width": int(v["width"]) if v else None,
        "height": int(v["height"]) if v else None,
        "fps": fps,
        "video_codec": v.get("codec_name") if v else None,
        "has_audio": a is not None,
        "audio_codec": a.get("codec_name") if a else None,
        "audio_sample_rate": int(a["sample_rate"]) if a else None,
    }


# ------------------------------------------------------------- utilities ----
def _parabolic(mag: np.ndarray, k: int) -> float:
    if k <= 0 or k >= len(mag) - 1:
        return float(k)
    a, b, c = np.log(mag[k - 1] + 1e-12), np.log(mag[k] + 1e-12), np.log(mag[k + 1] + 1e-12)
    d = a - 2 * b + c
    return float(k + (0.5 * (a - c) / d if abs(d) > 1e-14 else 0.0))


def _track_peak(mag: np.ndarray, freqs: np.ndarray, center: float, half_band: float):
    """Return (peak_freq, prominence_ratio) tracking a peak near `center`."""
    lo = np.searchsorted(freqs, center - half_band)
    hi = np.searchsorted(freqs, center + half_band)
    lo = max(lo, 1)
    hi = min(hi, len(mag) - 1)
    if hi <= lo:
        return None, 0.0
    k = lo + int(np.argmax(mag[lo:hi]))
    peak_bin = _parabolic(mag, k)
    df = freqs[1] - freqs[0] if len(freqs) > 1 else 1.0
    peak_freq = freqs[0] + peak_bin * df
    band = mag[lo:hi]
    noise = np.median(band) + 1e-12
    return float(peak_freq), float(mag[k] / noise)


def _resample_1hz(times: np.ndarray, values: np.ndarray, weights=None):
    """Median-bin an irregular ENF trace onto a 1 Hz grid starting at t=0."""
    if len(times) == 0:
        return np.array([]), np.array([])
    dur = int(math.floor(times[-1])) + 1
    grid_t = np.arange(dur, dtype=float)
    grid_v = np.full(dur, np.nan)
    idx = np.clip(np.round(times).astype(int), 0, dur - 1)
    for i in range(dur):
        sel = values[idx == i]
        if len(sel):
            grid_v[i] = np.median(sel)
    # interpolate small gaps, drop leading/trailing NaNs
    ok = ~np.isnan(grid_v)
    if ok.sum() < 5:
        return grid_t, grid_v
    grid_v = np.interp(grid_t, grid_t[ok], grid_v[ok])
    return grid_t, grid_v


# -------------------------------------------------------- visual modality ----
def extract_visual(path: str, meta: dict, nominal: float, log) -> dict:
    fps = meta["fps"] or 30.0
    flicker = 2.0 * nominal
    log(f"Visual ENF: decoding frames (fps={fps:.2f}), tracking flicker at {flicker:.0f} Hz via rolling-shutter row signal")
    w = 320
    if meta.get("width") and meta.get("height"):
        # width fixed at 320; height from probe scaled proportionally (even)
        h = int(round(meta["height"] * w / meta["width"] / 2.0) * 2)
        scale = "scale=320:-2,format=gray"
    else:
        # metadata missing (some webm files): force a known frame size
        h = 240
        scale = "scale=320:240,format=gray"
    cmd = ["ffmpeg", "-v", "quiet", "-i", path,
           "-vf", scale, "-f", "rawvideo", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    frame_bytes = w * h
    row_means = []
    frame_means = []
    while True:
        buf = proc.stdout.read(frame_bytes)
        if len(buf) < frame_bytes:
            break
        frame = np.frombuffer(buf, dtype=np.uint8).reshape(h, w).astype(np.float64)
        row_means.append(frame.mean(axis=1))
        frame_means.append(frame.mean())
    proc.wait()
    if len(row_means) < int(fps * 5):
        raise ValueError("Video too short or undecodable for visual ENF (need >= ~5 s of frames).")
    rows = np.array(row_means)                     # (frames, H)
    n_frames, H = rows.shape
    log(f"Decoded {n_frames} frames at {w}x{H}; row-signal sample rate = fps*H = {fps*H:.0f} Hz (readout assumed = frame period)")
    sig = rows.reshape(-1)
    fs = fps * H
    sig = sig - np.median(sig)
    # bandpass around flicker
    sos = signal.butter(4, [flicker - 4, flicker + 4], btype="bandpass", fs=fs, output="sos")
    sig_f = signal.sosfiltfilt(sos, sig)
    # STFT peak tracking
    win_s = 6.0
    nperseg = int(min(len(sig_f), 2 ** int(math.log2(fs * win_s))))
    hop = int(fs * 1.0)
    freqs, times, Z = signal.stft(sig_f, fs=fs, window="hann", nperseg=nperseg,
                                  noverlap=nperseg - hop, boundary=None, padded=False)
    mag = np.abs(Z)
    enf_t, enf_v, prom = [], [], []
    for j in range(mag.shape[1]):
        pf, pr = _track_peak(mag[:, j], freqs, flicker, 3.0)
        if pf is None:
            continue
        enf_t.append(times[j])
        enf_v.append(pf / 2.0)
        prom.append(pr)
    enf_t = np.array(enf_t); enf_v = np.array(enf_v); prom = np.array(prom)
    gt, gv = _resample_1hz(enf_t, enf_v)
    # per-second match weights from peak prominence (same scheme as audio)
    gw = np.zeros(len(gt))
    if len(prom):
        prom_db = 20 * np.log10(np.maximum(prom, 1e-12))
        w_frame = np.clip((prom_db - 6.0) / 15.0, 0.05, 1.0)
        widx = np.clip(np.round(enf_t).astype(int), 0, len(gt) - 1)
        for i in range(len(gt)):
            sel = w_frame[widx == i]
            if len(sel):
                gw[i] = sel.max()
    snr_db = float(20 * np.log10(np.median(prom) + 1e-12)) if len(prom) else 0.0
    snr_db = max(snr_db, -10.0)  # avoid absurd -240 dB display on silent tracks
    log(f"Visual track: {len(gt)} s of ENF, median peak prominence {np.median(prom):.1f}x (SNR ~{snr_db:.1f} dB), freq resolution {freqs[1]-freqs[0]:.3f} Hz")
    warnings = []
    if fps < 2 * flicker:
        warnings.append(
            f"Frame rate {fps:.0f} fps < 2x flicker ({2*flicker:.0f} Hz): frame-mean flicker would alias; "
            "rolling-shutter row signal used instead. Result assumes row readout spans the frame period; "
            "a shorter true readout scales the apparent flicker frequency.")
    if snr_db < 6:
        warnings.append("Low flicker SNR: scene may lack mains-powered lighting or exposure may suppress flicker (long shutter / DC lighting).")
    return {"t": gt, "enf": gv, "weights": gw, "snr_db": snr_db, "modality": "visual",
            "warnings": warnings,
            "diagnostics": {"frames": int(n_frames), "row_rate_hz": float(fs),
                            "stft_window_s": float(nperseg / fs),
                            "freq_resolution_hz": float(freqs[1] - freqs[0]),
                            "median_prominence": float(np.median(prom)) if len(prom) else 0.0}}


# --------------------------------------------------------- audio modality ----
def _sideband_prominence_db(mag_col: np.ndarray, freqs: np.ndarray, f0: float, half: float = 0.35) -> float:
    band = (freqs >= f0 - half) & (freqs <= f0 + half)
    n1 = (freqs >= f0 - 8.0) & (freqs <= f0 - 3.0)
    n2 = (freqs >= f0 + 3.0) & (freqs <= f0 + 8.0)
    if not band.any() or not (n1.any() or n2.any()):
        return 0.0
    peak = mag_col[band].max()
    noise = np.median(np.concatenate([mag_col[n1], mag_col[n2]])) + 1e-12
    return float(20 * np.log10(peak / noise + 1e-12))


def _detect_motor_tone(x: np.ndarray, sr: int, nominal: float) -> dict:
    """Detect a mains-driven device tone that can masquerade as grid hum.

    Two signatures (after aslmd.project's ENF analysis, Part 3):
    1. Offset motor tone: an induction motor rotates at f_rot = f(1-s), so its
       dominant acoustic tone sits at f_c = 2f(1-s), i.e. 96.5-99.5 Hz for a
       50 Hz grid with slip s in 0.25-3.5% - below the 99.6-100.4 Hz band the
       grid's own 2f harmonic can occupy. A persistent strong tone there,
       separated from the grid peak by a spectral valley and ideally with a
       harmonic comb at 2f_c/3f_c, is a motor, not the grid.
    2. Constant tone: a device tone sitting near 2f itself (e.g. an electric
       hair clipper) whose frequency barely drifts, unlike grid ENF which
       wanders by tens of mHz.
    Uses its own long-window STFT (df ~0.12 Hz) so the motor/grid separation
    is resolvable. Returns a diagnostics dict; `flagged` True means the tone
    must not be tracked as grid ENF.
    """
    result = {"flagged": False, "kind": None, "fc_hz": None, "slip_pct": None,
              "prominence_db": 0.0, "drift_std_mhz": None, "comb": False,
              "frames_frac": 0.0}
    if len(x) < sr * 10:
        return result
    nperseg = 65536 if sr >= 8000 else 16384
    freqs, times, Z = signal.stft(x, fs=sr, window="hann", nperseg=nperseg,
                                  noverlap=nperseg - sr, boundary=None, padded=False)
    mag = np.abs(Z)
    if mag.shape[1] < 10:
        return result
    f2 = 2.0 * nominal
    df = freqs[1] - freqs[0]

    def track(f0, half=0.3):
        tb = np.where((freqs >= f0 - half) & (freqs <= f0 + half))[0]
        tr = np.empty(mag.shape[1]); pr = np.empty(mag.shape[1])
        for j in range(mag.shape[1]):
            kk = tb[int(np.argmax(mag[tb, j]))]
            tr[j] = freqs[0] + _parabolic(mag[:, j], kk) * df
            pr[j] = _sideband_prominence_db(mag[:, j], freqs, f0)
        return tr, pr

    med_spec = np.percentile(mag, 70, axis=1)
    # grid peak on median spectrum
    gb = np.where((freqs >= f2 - 0.5) & (freqs <= f2 + 0.5))[0]
    gk = gb[int(np.argmax(med_spec[gb]))] if len(gb) else None
    grid_peak_hz = float(freqs[gk]) if gk is not None else f2
    # Constant fundamental reference tone: a pure synthesized 50/60 Hz sine
    # (e.g. a "mains hum reference tone" video) has a very strong fundamental
    # with almost no drift and essentially no harmonics. Real grid hum drifts
    # by several mHz even over a minute and carries measurable harmonics, so
    # this combination cannot be dated: any match would be invented from
    # codec noise near the (absent) harmonics.
    fb = np.where((freqs >= nominal - 0.5) & (freqs <= nominal + 0.5))[0]
    fund_mag = float(med_spec[fb].max()) if len(fb) else 0.0
    if fund_mag > 0:
        harm_rel_db = []
        for hmul in (2, 4, 6):
            hb = np.where((freqs >= hmul * nominal - 0.5)
                          & (freqs <= hmul * nominal + 0.5))[0]
            if len(hb):
                harm_rel_db.append(20 * np.log10(float(med_spec[hb].max()) / fund_mag))
        max_harm_rel_db = max(harm_rel_db) if harm_rel_db else -999.0
        ftr, fpr = track(nominal, half=0.4)
        fstrong = fpr > 12.0
        if fstrong.sum() > 20:
            fdrift = float(np.std(ftr[fstrong]) * 1000)
            if fdrift < 1.5 and max_harm_rel_db < -45.0:
                result.update({"flagged": True, "kind": "constant-fundamental",
                               "fc_hz": float(np.median(ftr[fstrong])),
                               "prominence_db": float(np.median(fpr[fstrong])),
                               "drift_std_mhz": fdrift, "comb": False,
                               "frames_frac": float(fstrong.mean()),
                               "harmonic_rel_db": float(max_harm_rel_db)})
                return result
    # motor candidate: strongest median-spectrum peak in [f2-3.5, f2-0.55]
    band = np.where((freqs >= f2 - 3.5) & (freqs <= f2 - 0.55))[0]
    if len(band):
        k = band[int(np.argmax(med_spec[band]))]
        fc = float(freqs[k])
        # valley test: spectrum between fc and grid peak must dip >=3 dB
        # below the weaker of the two peaks (else fc is grid leakage/shoulder);
        # fc must also be a local maximum, not a point on the grid peak's skirt
        lo_i, hi_i = (k, gk) if k < gk else (gk, k)
        valley_ok = False
        local_max = bool(med_spec[k] >= med_spec[max(0, k - 2):k + 3].max() - 1e-12
                         and med_spec[k] > med_spec[max(0, k - 4)]
                         and med_spec[k] > med_spec[min(len(med_spec) - 1, k + 4)])
        if hi_i - lo_i > 2:
            valley = med_spec[lo_i:hi_i + 1].min()
            weaker = min(med_spec[k], med_spec[gk])
            valley_ok = bool(local_max and 20 * np.log10(weaker / (valley + 1e-12)) >= 3.0)
        # absolute-level guard: a real motor tone is a substantial acoustic
        # tone, not codec noise tens of dB below the fundamental
        if valley_ok and (grid_peak_hz - fc) >= 0.7 and med_spec[k] >= fund_mag * 0.01:
            tr, pr = track(fc)
            strong = pr > 8.0
            frac = float(strong.mean())
            med_prom = float(np.median(pr[strong])) if strong.any() else 0.0
            comb_prom = []
            for hmul in (2, 3):
                _, cp = track(hmul * fc, half=0.6)
                comb_prom.append(float(np.median(cp[strong])) if strong.any() else 0.0)
            comb = bool(max(comb_prom) > 8.0)
            if frac > 0.25 and med_prom > 8.0:
                fc_med = float(np.median(tr[strong]))
                result.update({"flagged": True, "kind": "offset-motor", "fc_hz": fc_med,
                               "slip_pct": float((1 - fc_med / f2) * 100),
                               "prominence_db": med_prom,
                               "drift_std_mhz": float(np.std(tr[strong]) * 1000),
                               "comb": comb, "frames_frac": frac})
                return result
    # constant-tone check at 2f itself
    gtrack, gprom = track(f2, half=0.4)
    gstrong = gprom > 10.0
    if gstrong.sum() > 30:
        gstd = float(np.std(gtrack[gstrong]) * 1000)
        if gstd < 8.0:
            result.update({"flagged": True, "kind": "constant-tone",
                           "fc_hz": float(np.median(gtrack[gstrong])),
                           "prominence_db": float(np.median(gprom[gstrong])),
                           "drift_std_mhz": gstd, "comb": False,
                           "frames_frac": float(gstrong.mean())})
    return result


def extract_audio(path: str, nominal: float, log) -> dict:
    log("Audio ENF: extracting mono 8 kHz audio and tracking mains hum harmonics")
    cmd = ["ffmpeg", "-v", "quiet", "-i", path, "-vn", "-ac", "1", "-ar", "8000",
           "-f", "s16le", "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    x = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768.0
    sr = 8000
    if len(x) < sr * 5:
        raise ValueError("Audio track too short or missing for audio ENF (need >= ~5 s).")
    nperseg = 65536
    hop = 8000
    freqs, times, Z = signal.stft(x, fs=sr, window="hann", nperseg=nperseg,
                                  noverlap=nperseg - hop, boundary=None, padded=False)
    mag = np.abs(Z)
    motor = _detect_motor_tone(x, sr, nominal)
    if motor["flagged"] and motor["kind"] == "offset-motor":
        # mask motor bins (fundamental + harmonics) so grid tracking cannot lock on
        for hmul in (1, 2, 3):
            mb = (freqs >= hmul * motor["fc_hz"] - 0.35) & (freqs <= hmul * motor["fc_hz"] + 0.35)
            if mb.any():
                mag[mb, :] = np.median(mag[mb, :], axis=0, keepdims=True)
        log(f"Motor tone detected at {motor['fc_hz']:.2f} Hz (slip ~{motor['slip_pct']:.2f}%, "
            f"prominence {motor['prominence_db']:.1f} dB, comb={motor['comb']}); bins masked from grid tracking")
    # 100/200/300 Hz on 50 Hz grids (120/240/360 on 60 Hz): the validated
    # aslmd-replication pipeline; the 150 Hz harmonic sits in the voice band
    # and contaminates the trace.
    harmonics = [2, 4, 6]
    # per-harmonic DP continuity tracking (per-frame argmax jumps to voice
    # peaks; the DP path penalizes frequency jumps), then prominence-weighted
    # combination with cross-harmonic outlier rejection
    df = freqs[1] - freqs[0]
    power = mag ** 2

    def dp_track(f0, halfband=0.3, lam=200.0):
        band = np.where((freqs >= f0 - halfband) & (freqs <= f0 + halfband))[0]
        fb = freqs[band]
        S = np.log(power[band] + 1e-20)
        S = S - S.max(axis=0, keepdims=True)
        nb, nt = S.shape
        D = (fb[:, None] - fb[None, :]) ** 2
        cost = -S[:, 0].copy()
        back = np.zeros((nb, nt), dtype=np.int32)
        for k in range(1, nt):
            trans = cost[:, None] + lam * D
            back[:, k] = np.argmin(trans, axis=0)
            cost = trans[back[:, k], np.arange(nb)] - S[:, k]
        path = np.zeros(nt, dtype=np.int32)
        path[-1] = np.argmin(cost)
        for k in range(nt - 1, 0, -1):
            path[k - 1] = back[path[k], k]
        out = fb[path].copy()
        for k in range(nt):
            i = path[k]
            if 0 < i < nb - 1:
                a, b, c = S[i - 1, k], S[i, k], S[i + 1, k]
                den = a - 2 * b + c
                if den != 0:
                    out[k] += 0.5 * (a - c) / den * df
        return out

    h_freq = {}
    h_prom = {}
    for hmul in harmonics:
        h_freq[hmul] = dp_track(hmul * nominal) / hmul
        h_prom[hmul] = np.array([_sideband_prominence_db(mag[:, j], freqs, hmul * nominal)
                                 for j in range(mag.shape[1])])
    E = np.vstack([h_freq[h] for h in harmonics])
    P = np.vstack([h_prom[h] for h in harmonics])
    W = np.where(np.isnan(E), 0.0, np.maximum(P - 6.0, 0.0) ** 2)
    med = np.nanmedian(np.where(np.isnan(E), np.nan, E), axis=0)
    W = np.where(np.abs(E - med[None, :]) > 0.06, 0.0, W)
    wsum = W.sum(axis=0)
    comb = np.where(wsum > 0, np.nansum(W * np.where(np.isnan(E), 0, E), axis=0) / np.maximum(wsum, 1e-9), med)
    maxprom = P.max(axis=0)
    good = (wsum > 0) & (maxprom > 8.0)
    if good.sum() < 5:
        raise ValueError("No mains hum harmonics detected in the audio track.")
    idx = np.arange(len(times))
    comb_i = np.interp(idx, idx[good], comb[good])
    comb_f = signal.medfilt(comb_i, 5)
    enf_t = times
    enf_v = comb_f
    prom = maxprom[good]
    gt, gv = _resample_1hz(enf_t, enf_v)
    # per-second match weights: interpolated/low-prominence seconds count ~0
    w_frame = np.where(good, np.clip((maxprom - 8.0) / 15.0, 0.05, 1.0), 0.0)
    gw = np.zeros(len(gt))
    widx = np.clip(np.round(enf_t).astype(int), 0, len(gt) - 1)
    for i in range(len(gt)):
        sel = w_frame[widx == i]
        if len(sel):
            gw[i] = sel.max()
    snr_db = float(np.median(prom)) if len(prom) else 0.0
    log(f"Audio track: {len(gt)} s of ENF from harmonics {harmonics}, median prominence {snr_db:.1f} dB")
    warnings = []
    if motor["flagged"] and motor["kind"] == "offset-motor":
        warnings.append(
            f"Probable motor/device tone at {motor['fc_hz']:.2f} Hz (induction-motor slip ~{motor['slip_pct']:.1f}%, "
            f"prominence {motor['prominence_db']:.0f} dB{', harmonic comb present' if motor['comb'] else ''}): "
            "this is not grid hum. Its bins were excluded from ENF tracking; dating relies on the weaker grid line.")
    if motor["flagged"] and motor["kind"] == "constant-fundamental":
        warnings.append(
            f"Constant {motor['fc_hz']:.2f} Hz reference tone with almost no drift "
            f"(std {motor['drift_std_mhz']:.1f} mHz) and no measurable harmonics "
            f"({motor.get('harmonic_rel_db', -999):.0f} dB vs fundamental): this is a "
            "synthesized tone, not grid hum, so it carries no ENF date.")
    if motor["flagged"] and motor["kind"] == "constant-tone":
        warnings.append(
            f"Constant tone at {motor['fc_hz']:.2f} Hz with almost no drift (std {motor['drift_std_mhz']:.1f} mHz): "
            "grid ENF drifts by tens of mHz, so this is probably a device (e.g. hair clipper/motor), not the grid. "
            "Any date from this tone would be unreliable.")
    if snr_db < 6:
        warnings.append("Low hum SNR: recording may have weak mains hum (battery devices, noise suppression, or outdoor recording).")
    return {"t": gt, "enf": gv, "weights": gw, "snr_db": snr_db, "modality": "audio",
            "warnings": warnings,
            "diagnostics": {"sample_rate": sr, "stft_window_s": nperseg / sr,
                            "freq_resolution_hz": float(freqs[1] - freqs[0]),
                            "harmonics": harmonics, "motor_tone": motor,
                            "median_prominence": float(np.median(prom))}}


# --------------------------------------------------------------- matching ----
def match(query: np.ndarray, ref: np.ndarray, ref_start_epoch: float, log, weights=None) -> dict:
    """Sliding normalized cross-correlation of query (1 Hz) over ref (1 Hz).

    With `weights` (per query sample, >=0), computes a weighted Pearson
    correlation and weighted RMSE so interpolated/low-SNR seconds of the
    extracted trace do not count as evidence.
    """
    q = np.asarray(query, dtype=np.float64)
    r = np.asarray(ref, dtype=np.float64)
    if np.isnan(r).any():  # reference gaps: interpolate so FFT stays finite,
        idx = np.arange(len(r)); ok = ~np.isnan(r)  # but invalidate windows
        gap = (~ok).astype(float)                    # dominated by invented data
        r = np.interp(idx, idx[ok], r[ok])
    else:
        gap = np.zeros(len(r))
    # forward-filled constant runs in the reference are also invented data:
    # a constant window makes normalized correlation degenerate (corr -> 1)
    if len(r) > 30:
        same = np.concatenate([[False], r[1:] == r[:-1]])
        run_start = 0
        idxs = np.where(~same)[0]
        bounds = np.concatenate([idxs, [len(r)]])
        prev = 0
        for b in bounds:
            if b - prev >= 30:
                gap[prev:b] = 1.0
            prev = b
    n, m = len(q), len(r)
    if n < 10:
        raise ValueError("Extracted ENF trace is shorter than 10 s; matching would be unreliable.")
    if m < n:
        raise ValueError("Reference dataset is shorter than the extracted ENF trace.")
    log(f"Matching {n} s ENF trace against {m:,} s reference (FFT normalized cross-correlation)")
    if weights is not None:
        w = np.asarray(weights, dtype=np.float64)
        W = w.sum()
        if W < 20:
            raise ValueError("Too few reliable ENF seconds to match (weighted evidence < 20 s).")
        qm = (w * q).sum() / W
        qw = w * (q - qm)
        qn = np.sqrt((w * (q - qm) ** 2).sum())
        if qn < 1e-9:
            raise ValueError("Extracted ENF trace is flat (no measurable drift); cannot match.")
        num = signal.fftconvolve(r, qw[::-1], mode="valid")
        sw_r = signal.fftconvolve(r, w[::-1], mode="valid")
        sw_r2 = signal.fftconvolve(r ** 2, w[::-1], mode="valid")
        rm = sw_r / W
        rv = np.maximum(sw_r2 / W - rm ** 2, 1e-12)
        corr = np.clip(num / (qn * np.sqrt(rv * W)), -1.0, 1.0)
    else:
        qc = q - q.mean()
        qnorm = np.sqrt(np.sum(qc ** 2))
        if qnorm < 1e-9:
            raise ValueError("Extracted ENF trace is flat (no measurable drift); cannot match.")
        # numerator: cross-correlation of qc with r
        num = signal.fftconvolve(r, qc[::-1], mode="valid")
        # local sums for reference window mean/variance
        csum = np.concatenate([[0.0], np.cumsum(r)])
        csum2 = np.concatenate([[0.0], np.cumsum(r ** 2)])
        s1 = csum[n:] - csum[:-n]
        s2 = csum2[n:] - csum2[:-n]
        local_var = s2 - s1 ** 2 / n
        local_var = np.maximum(local_var, 1e-12)
        corr = num / (qnorm * np.sqrt(local_var))
        corr = np.clip(corr, -1.0, 1.0)
    if gap.any():  # windows >10% interpolated reference are not evidence
        gsum = np.concatenate([[0.0], np.cumsum(gap)])
        frac = (gsum[n:] - gsum[:-n]) / n
        corr = np.where(frac > 0.10, -1.0, corr)
    peaks, _ = signal.find_peaks(corr, distance=max(1, n // 2))
    # find_peaks never reports the array edges; a true match at offset 0 or
    # at the very end of the reference must still be a candidate.
    edge = [i for i in (0, len(corr) - 1) if len(corr) > 1 and corr[i] > 0.5]
    if edge:
        peaks = np.unique(np.concatenate([peaks, np.array(edge, dtype=int)]))
    if len(peaks) == 0:
        peaks = np.array([int(np.argmax(corr))])
    order = peaks[np.argsort(corr[peaks])[::-1]][:20]
    candidates = []
    for off in order:
        seg = r[off:off + n]
        if weights is not None:
            rmse = float(np.sqrt((w * (seg - q) ** 2).sum() / W))
        else:
            rmse = float(np.sqrt(np.mean((seg - q) ** 2)))
        candidates.append({
            "start_epoch": float(ref_start_epoch + off),
            "end_epoch": float(ref_start_epoch + off + n - 1),
            "offset_s": int(off),
            "correlation": float(corr[off]),
            "rmse_hz": rmse,
        })
    # daily aliases can tie on correlation; among near-ties (within 0.03)
    # the lower RMSE wins, as in aslmd's epsilon(k) criterion
    candidates.sort(key=lambda c: -c["correlation"])
    if candidates:
        top = candidates[0]["correlation"]
        near = [c for c in candidates if top - c["correlation"] <= 0.03]
        rest = [c for c in candidates if top - c["correlation"] > 0.03]
        near.sort(key=lambda c: c["rmse_hz"])
        candidates = (near + rest)[:10]
    best = candidates[0]
    # Ambiguous only if a rival peak is close in correlation AND comparably
    # good in RMSE; a rival with much worse RMSE is a rejected daily alias,
    # not a genuine ambiguity. Check every rival, not just candidates[1].
    ambiguous = best["correlation"] > 0 and any(
        c["correlation"] >= 0.95 * best["correlation"]
        and c["rmse_hz"] <= 2.0 * best["rmse_hz"]
        for c in candidates[1:]
    )
    # downsample correlation curve for plotting (max ~2000 points)
    step = max(1, len(corr) // 2000)
    curve = corr[::step]
    log(f"Best match correlation {best['correlation']:.4f}, RMSE {best['rmse_hz']*1000:.2f} mHz"
        + ("; WARNING: ambiguous (second peak within 95% of best)" if ambiguous else ""))
    return {"candidates": candidates, "ambiguous": bool(ambiguous),
            "corr_curve": curve.tolist(), "corr_step_s": int(step),
            "corr_start_epoch": float(ref_start_epoch)}
