"""ENF Video Timestamp Estimation — FastAPI backend.

Endpoints:
  GET  /api/datasets            list reference grid datasets
  POST /api/datasets/upload     add a reference CSV dataset
  POST /api/analyze             upload a video, start an analysis job
  POST /api/demo                generate a ground-truth demo video and analyze it
  GET  /api/jobs/{job_id}       job status, pipeline steps and result
  GET  /                        frontend
"""
import os
import threading
import time
import uuid
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import datasets as ds_mod
import enf

BASE = os.path.dirname(__file__)
FRONTEND = os.path.join(BASE, "..", "frontend")
UPLOAD_DIR = os.path.join(BASE, "..", "uploads")
os.makedirs(UPLOAD_DIR, exist_ok=True)

app = FastAPI(title="ENF Video Timestamp Estimation")
# CORS: the mobile app (Expo web/native) calls this API cross-origin.
# Tighten allow_origins to the app's domains before a public deployment.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
JOBS = {}


@app.on_event("startup")
def _startup():
    ds_mod.init_datasets()


def _json_safe(obj):
    """Replace NaN/Inf floats with None so FastAPI JSON never 500s."""
    if isinstance(obj, float):
        return obj if np.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_json_safe(v) for v in obj]
    return obj


def _fmt_ts(epoch: float):
    utc = datetime.fromtimestamp(epoch, timezone.utc)
    local = utc.astimezone(ZoneInfo("Europe/Rome"))
    return {"utc": utc.strftime("%Y-%m-%d %H:%M:%S UTC"),
            "local": local.strftime("%Y-%m-%d %H:%M:%S %Z")}


def _smooth5(v: np.ndarray) -> np.ndarray:
    """Symmetric 5 s moving average (applied to BOTH trace and reference,
    as in the validated aslmd replication pipeline)."""
    v = np.asarray(v, dtype=np.float64)
    if len(v) < 5:
        return v.copy()
    k = np.ones(5) / 5.0
    return np.convolve(np.pad(v, 2, mode="reflect"), k, mode="valid")[:len(v)]


def _match_with_segments(ext: dict, ds: dict, log):
    """Auto-select the cleanest ENF segment and match it (project spec:
    fully automatic, like the website).

    Slides 150 s windows (step 30 s) over the extracted 1 Hz trace, runs a
    weighted match per window on symmetrically smoothed trace+reference,
    then picks the recording-start (t0) with the strongest consensus.
    Returns (match_dict, segment_info, credible, reason_it).
    match_dict candidates are shifted so start_epoch = recording start.
    """
    q = np.asarray(ext["enf"], dtype=np.float64)
    w = ext.get("weights")
    w = np.ones(len(q)) if w is None else np.asarray(w, dtype=np.float64)
    w = np.where(w > 0, np.clip(w, 0.05, 1.0), 0.0)
    ref = np.asarray(ds["values"], dtype=np.float64)
    ok = ~np.isnan(ref)
    if not ok.any():
        raise ValueError("Reference dataset contains no valid grid data.")
    ref_filled = np.interp(np.arange(len(ref)), np.nonzero(ok)[0], ref[ok]) if not ok.all() else ref
    # NaN-aware smoothing: smooth the filled reference, then restore NaN at
    # gap positions (original NaNs and forward-filled constant runs >= 30 s)
    # so enf.match's gap invalidation still sees invented-data windows.
    gap = ~ok
    if len(ref) > 30:
        same = np.concatenate([[False], ref_filled[1:] == ref_filled[:-1]])
        idxs = np.where(~same)[0]
        bounds = np.concatenate([idxs, [len(ref)]])
        prev = 0
        for bnd in bounds:
            if bnd - prev >= 30:
                gap[prev:bnd] = True
            prev = bnd
    ref_s = _smooth5(ref_filled)
    ref_s = np.where(gap, np.nan, ref_s)
    dur = len(q)
    motor = (ext.get("diagnostics") or {}).get("motor_tone") or {}
    if motor.get("kind") == "constant-fundamental":
        reason = (f"Il video contiene un tono costante di riferimento a "
                  f"{motor.get('fc_hz', 0):.2f} Hz: la frequenza resta ferma "
                  f"(deriva misurata {motor.get('drift_std_mhz', 0):.1f} mHz) e non ci sono "
                  f"armoniche misurabili ({motor.get('harmonic_rel_db', -999):.0f} dB rispetto "
                  f"alla fondamentale). Un tono sintetizzato così non porta la deriva della "
                  f"rete elettrica, quindi non può essere datato con l'ENF: serve un video "
                  f"reale registrato con luce o ronzio di rete.")
        seg_info = {"start_s": 0, "end_s": int(dur), "consensus": 0,
                    "windows": [], "band": "rejected"}
        log("Constant fundamental reference tone: rejected, no ENF date possible.")
        return None, seg_info, False, reason
    win = 150
    if dur <= win + 30:
        # short video: full trace plus two 120 s sub-windows (when long
        # enough) so consensus does not depend on a single window
        win_list = [(0, dur)]
        if dur >= 120:
            win_list += [(0, 120), (dur - 120, dur)]
    else:
        starts = list(range(0, dur - win + 1, 30))
        if starts[-1] != dur - win:
            starts.append(dur - win)
        win_list = [(a, a + win) for a in starts]
    results = []
    for a, b in win_list:
        qw, ww = q[a:b], w[a:b]
        if ww.sum() < 20:
            continue
        try:
            m = enf.match(_smooth5(qw), ref_s, ds["start_epoch"], lambda s: None, weights=ww)
        except Exception:
            continue
        c = m["candidates"][0]
        results.append({"a": a, "b": b, "t0": c["start_epoch"] - a,
                        "corr": float(c["correlation"]), "rmse_mhz": float(c["rmse_hz"] * 1000),
                        "match": m})
    if not results:
        # fall back to a single full-trace match; if even that lacks
        # evidence, report an honest rejected result with measured numbers
        # instead of a raw error.
        try:
            m = enf.match(_smooth5(q), ref_s, ds["start_epoch"], log, weights=w)
        except ValueError as ve:
            reliable = float(w.sum())
            reason = (f"Nel video ci sono solo {reliable:.0f} secondi di segnale ENF affidabile "
                      f"(SNR mediano {ext['snr_db']:.1f} dB): troppo pochi per confrontare la "
                      f"frequenza con i dati ufficiali della rete. Succede con video dei social "
                      f"(compressione e riduzione del rumore), luci LED o a batteria, "
                      f"registrazioni all'aperto o con molta voce sopra il ronzio. "
                      f"(Dettaglio tecnico: {ve})")
            seg_info = {"start_s": 0, "end_s": int(dur), "consensus": 0,
                        "windows": [], "band": "rejected"}
            log(f"No usable ENF evidence: {reliable:.0f} reliable s, SNR {ext['snr_db']:.1f} dB")
            return None, seg_info, False, reason
        c = m["candidates"][0]
        results = [{"a": 0, "b": dur, "t0": c["start_epoch"],
                    "corr": float(c["correlation"]), "rmse_mhz": float(c["rmse_hz"] * 1000),
                    "match": m}]
    # Window selection: daily aliases share high correlation, so among
    # windows with corr >= 0.85 the lowest RMSE wins (aslmd's epsilon
    # criterion); otherwise take the highest correlation.
    strong = [r for r in results if r["corr"] >= 0.85]
    best = min(strong, key=lambda x: x["rmse_mhz"]) if strong else max(results, key=lambda x: x["corr"])

    # Refinement: extra windows around the winner (finer segment alignment)
    # so genuine matches gain multi-window consensus.
    for a2 in (best["a"] - 20, best["a"] - 10, best["a"] + 10, best["a"] + 20):
        b2 = a2 + win
        if a2 < 0 or b2 > dur or any(r["a"] == a2 for r in results):
            continue
        qw, ww = q[a2:b2], w[a2:b2]
        if ww.sum() < 20:
            continue
        try:
            m2 = enf.match(_smooth5(qw), ref_s, ds["start_epoch"], lambda s: None, weights=ww)
        except Exception:
            continue
        c2 = m2["candidates"][0]
        results.append({"a": a2, "b": b2, "t0": c2["start_epoch"] - a2,
                        "corr": float(c2["correlation"]), "rmse_mhz": float(c2["rmse_hz"] * 1000),
                        "match": m2})
    strong = [r for r in results if r["corr"] >= 0.85]
    best = min(strong, key=lambda x: x["rmse_mhz"]) if strong else max(results, key=lambda x: x["corr"])
    # Consensus counts only reasonably independent windows (start at least
    # 30 s away from the winner's, or a different window length), so the
    # ±10/20 s refinement windows cannot inflate it on their own.
    cluster = [x for x in results
               if abs(x["t0"] - best["t0"]) <= 5
               and (abs(x["a"] - best["a"]) >= 30 or (x["b"] - x["a"]) != (best["b"] - best["a"]))]
    consensus = 1 + len(cluster)

    # Local ±5 s alignment: STFT framing can shift the trace by a couple of
    # seconds; pick the integer shift minimizing weighted RMSE at the
    # winning reference offset.
    off = int(best["match"]["candidates"][0]["offset_s"])
    a, b = best["a"], best["b"]
    best_d, best_rmse = 0, best["rmse_mhz"]
    for d in range(-5, 6):
        if d == 0 or a + d < 0 or b + d > dur:
            continue
        seg_q = _smooth5(q[a + d:b + d])
        seg_r = ref_s[off:off + (b - a)]
        ww = w[a + d:b + d]
        if len(seg_r) < len(seg_q) or ww.sum() < 20:
            continue
        rmse_d = float(np.sqrt((ww * (seg_r[:len(seg_q)] - seg_q) ** 2).sum() / ww.sum()) * 1000)
        if rmse_d < best_rmse:
            best_d, best_rmse = d, rmse_d
    if best_d != 0:
        # recompute correlation for the shifted slice so band, JSON payload
        # and displayed metrics all describe the same alignment
        seg_q = _smooth5(q[a + best_d:b + best_d])
        seg_r = ref_s[off:off + (b - a)]
        ww = w[a + best_d:b + best_d]
        ok_seg = ~np.isnan(seg_r[:len(seg_q)])
        if ok_seg.sum() > 20:
            qq = seg_q[ok_seg]
            rr = seg_r[:len(seg_q)][ok_seg]
            wq = ww[ok_seg]
            qm = (wq * qq).sum() / wq.sum()
            rm = (wq * rr).sum() / wq.sum()
            num = (wq * (qq - qm) * (rr - rm)).sum()
            den = np.sqrt((wq * (qq - qm) ** 2).sum() * (wq * (rr - rm) ** 2).sum())
            corr_d = float(num / den) if den > 0 else best["corr"]
        else:
            corr_d = best["corr"]
        best = {**best, "a": a + best_d, "b": b + best_d,
                "t0": best["t0"] - best_d, "rmse_mhz": best_rmse, "corr": corr_d}
        top_c = best["match"]["candidates"][0]
        top_c["rmse_hz"] = best_rmse / 1000.0
        top_c["correlation"] = corr_d
        log(f"Local alignment shift {best_d:+d} s (RMSE {best_rmse:.2f} mHz, corr {corr_d:.4f})")
    # Three-band result rule (team debate 2026-12-10: Codex proposed an
    # uncertain estimate with visible confidence; Antigravity added a
    # minimum-signal rejection floor; Codex accepted):
    #  1. below minimum signal (SNR < 6 dB or weighted evidence < 20 s):
    #     reject with a measured explanation;
    #  2. intermediate: estimate shown, labelled "stima incerta, non una
    #     data verificata", confidence always visible;
    #  3. above the verification threshold (high correlation, low RMSE,
    #     multi-window consensus, not ambiguous): confirmed date.
    evidence_s = float(w.sum())
    if ext["snr_db"] < 6.0 or evidence_s < 20:
        band = "rejected"
    elif (best["corr"] >= 0.90 and best["rmse_mhz"] <= 8.0
          and (consensus >= 2 or best["corr"] >= 0.97)
          and not best["match"]["ambiguous"]):
        band = "confirmed"
    elif (best["corr"] >= 0.75 and best["rmse_mhz"] <= 15.0
          and (not best["match"]["ambiguous"] or consensus >= 2)):
        band = "uncertain"
    else:
        band = "rejected"
    credible = band != "rejected"
    log(f"Segment search: {len(results)} windows matched; best window {best['a']}-{best['b']} s "
        f"corr {best['corr']:.4f} RMSE {best['rmse_mhz']:.2f} mHz, consensus {consensus} window(s), "
        f"band={band}")
    m = best["match"]
    # shift candidates to recording start (subtract window offset, extend end to full duration)
    for c in m["candidates"]:
        c["start_epoch"] = float(c["start_epoch"] - best["a"])
        c["end_epoch"] = float(c["start_epoch"] + dur - 1)
        c["offset_s"] = int(c["offset_s"] - best["a"])
    seg_info = {"start_s": int(best["a"]), "end_s": int(best["b"]), "consensus": consensus,
                "windows": [{"start_s": int(r["a"]), "corr": round(r["corr"], 4),
                             "rmse_mhz": round(r["rmse_mhz"], 2),
                             "t0_utc": _fmt_ts(r["t0"])["utc"]} for r in results]}
    reason = None
    if not credible:
        reason = (f"Il segnale ENF misurato non è abbastanza pulito per una data affidabile: "
                  f"SNR {ext['snr_db']:.1f} dB, {evidence_s:.0f} secondi di segnale affidabile, "
                  f"migliore correlazione {best['corr']:.2f}, "
                  f"errore {best['rmse_mhz']:.1f} mHz, finestre coerenti {consensus}. "
                  f"Succede con video dei social (compressione e riduzione del rumore), "
                  f"luci LED o a batteria, registrazioni all'aperto o con molta voce sopra il ronzio.")
        if best["match"]["ambiguous"]:
            reason += (" Inoltre il confronto è ambiguo: più momenti diversi della rete "
                       "somigliano troppo a questa traccia, quindi scegliere una data "
                       "sarebbe un'invenzione.")
    seg_info["band"] = band
    return m, seg_info, credible, reason


def _run_job(job_id: str, path: str, nominal_req: str, dataset_id: str,
             modality_req: str, ground_truth_epoch=None):
    job = JOBS[job_id]

    def log(msg):
        job["steps"].append({"t": time.strftime("%H:%M:%S"), "msg": msg})

    try:
        job["status"] = "running"
        meta = enf.probe(path)
        log(f"Probed media: {meta['width']}x{meta['height']} @ {meta['fps']:.2f} fps, "
            f"{meta['duration_s']:.1f} s, audio={'yes' if meta['has_audio'] else 'no'}")
        if meta["duration_s"] < 15:
            job["warnings"].append("Short clip (<15 s): ENF matching reliability is limited; "
                                   "60 s or more is recommended.")
        ds = ds_mod.DATASETS.get(dataset_id)
        if ds is None:
            raise ValueError(f"Unknown dataset '{dataset_id}'.")
        nominal = ds["nominal_hz"] if nominal_req == "auto" else float(nominal_req)
        if nominal_req == "auto":
            log(f"Nominal grid frequency auto-selected from dataset: {nominal:.0f} Hz")
        results = {}
        modalities = []
        if modality_req in ("auto", "visual"):
            modalities.append("visual")
        if modality_req in ("auto", "audio") and meta["has_audio"]:
            modalities.append("audio")
        if modality_req == "audio" and not meta["has_audio"]:
            raise ValueError("Audio modality requested but the file has no audio track.")
        for mod in modalities:
            try:
                if mod == "visual":
                    results[mod] = enf.extract_visual(path, meta, nominal, log)
                else:
                    results[mod] = enf.extract_audio(path, nominal, log)
            except Exception as e:
                log(f"{mod.capitalize()} extraction failed: {e}")
                job["warnings"].append(f"{mod.capitalize()} extraction failed: {e}")
        if not results:
            raise ValueError("ENF extraction failed on all available modalities.")
        # Match every extracted modality and keep the best outcome: SNR
        # alone can mislead (a loud but flat hum beats a noisier visual
        # trace that actually carries the grid drift). Rank by band, then
        # by RMSE of the best candidate, then by SNR.
        band_rank = {"confirmed": 2, "uncertain": 1, "rejected": 0}
        attempts = []
        for mod_name, ext_try in results.items():
            m_try, seg_try, cred_try, reason_try = _match_with_segments(ext_try, ds, log)
            rmse_try = (m_try["candidates"][0]["rmse_hz"] * 1000) if m_try else 1e9
            attempts.append((band_rank.get(seg_try.get("band", "rejected"), 0),
                             -rmse_try, ext_try["snr_db"], mod_name,
                             m_try, seg_try, cred_try, reason_try, ext_try))
            log(f"Modality {mod_name}: band={seg_try.get('band')}, "
                f"RMSE={rmse_try:.2f} mHz, SNR {ext_try['snr_db']:.1f} dB")
        attempts.sort(key=lambda a: (a[0], a[1], a[2]), reverse=True)
        _, _, _, best_mod, m, seg_info, credible, no_signal_reason, ext = attempts[0]
        log(f"Selected modality: {best_mod} (band={seg_info.get('band')}, SNR {ext['snr_db']:.1f} dB)")
        job["warnings"].extend(ext["warnings"])
        if m is None:
            # honest rejected result: measured diagnostics, no invented date
            result = {
                "media": meta,
                "modality": best_mod,
                "nominal_hz": nominal,
                "dataset": {"id": ds["id"], "name": ds["name"], "region": ds["region"]},
                "extracted": {"t": ext["t"].tolist(), "enf": [round(float(v), 4) for v in ext["enf"]],
                              "snr_db": ext["snr_db"], "diagnostics": ext["diagnostics"]},
                "matched_reference": [],
                "candidates": [],
                "best": None,
                "confidence": 0.0,
                "confidence_label": "Low",
                "ambiguous": False,
                "credible": False,
                "no_signal_reason": no_signal_reason,
                "segment": seg_info,
                "corr_curve": [],
                "corr_step_s": 1,
                "corr_start_epoch": float(ds["start_epoch"]),
                "warnings": job["warnings"],
            }
            job["result"] = _json_safe(result)
            job["status"] = "done"
            log("Analysis complete: no usable ENF signal (rejected band).")
            return
        best = m["candidates"][0]
        # confidence: correlation tempered by extraction SNR
        snr_factor = min(1.0, max(0.0, ext["snr_db"] / 15.0))
        confidence = float(max(0.0, best["correlation"]) * (0.5 + 0.5 * snr_factor))
        if m["ambiguous"]:
            confidence *= 0.7
        _off = max(0, int(best["offset_s"]))
        _ref_clean = np.nan_to_num(np.asarray(ds["values"], dtype=np.float64), nan=0.0)
        seg = _ref_clean[_off:_off + len(ext["enf"])]
        candidates = []
        for c in m["candidates"]:
            candidates.append({**c, "start": _fmt_ts(c["start_epoch"]),
                               "end": _fmt_ts(c["end_epoch"])})
        result = {
            "media": meta,
            "modality": best_mod,
            "nominal_hz": nominal,
            "dataset": {"id": ds["id"], "name": ds["name"], "region": ds["region"]},
            "extracted": {"t": ext["t"].tolist(), "enf": [round(float(v), 4) for v in ext["enf"]],
                          "snr_db": ext["snr_db"], "diagnostics": ext["diagnostics"]},
            "matched_reference": [round(float(v), 4) for v in seg],
            "candidates": candidates,
            "best": candidates[0],
            "confidence": round(confidence, 4),
            "confidence_label": ("High" if confidence >= 0.85 else
                                 "Medium" if confidence >= 0.6 else "Low"),
            "ambiguous": m["ambiguous"],
            "credible": credible,
            "no_signal_reason": no_signal_reason,
            "segment": seg_info,
            "corr_curve": [round(float(v), 4) for v in m["corr_curve"]],
            "corr_step_s": m["corr_step_s"],
            "corr_start_epoch": m["corr_start_epoch"],
            "warnings": job["warnings"],
        }
        if ground_truth_epoch is not None:
            err = best["start_epoch"] - ground_truth_epoch
            result["ground_truth"] = {**_fmt_ts(ground_truth_epoch),
                                      "error_s": float(err)}
            log(f"Demo ground truth error: {err:+.1f} s")
        job["result"] = _json_safe(result)
        job["status"] = "done"
        log("Analysis complete.")
    except Exception as e:
        job["status"] = "error"
        job["error"] = str(e)
        log(f"ERROR: {e}")


def _new_job():
    job_id = uuid.uuid4().hex[:12]
    JOBS[job_id] = {"id": job_id, "status": "queued", "steps": [],
                    "warnings": [], "result": None, "error": None}
    return job_id


@app.get("/api/datasets")
def list_datasets():
    return ds_mod.public_list()


@app.post("/api/datasets/upload")
async def upload_dataset(file: UploadFile = File(...), name: str = Form(...),
                         nominal_hz: float = Form(50.0), region: str = Form("Custom")):
    text = (await file.read()).decode("utf-8", errors="replace")
    try:
        start, grid = ds_mod.parse_reference_csv(text)
    except ValueError as e:
        raise HTTPException(400, str(e))
    ds_id = "custom-" + uuid.uuid4().hex[:8]
    ds_mod._register(ds_id, name, region, nominal_hz, start, grid,
                     f"User upload: {file.filename}")
    return {"id": ds_id, "seconds": int(len(grid))}


@app.post("/api/analyze")
async def analyze(file: UploadFile = File(...), nominal: str = Form("auto"),
                  dataset_id: str = Form("ce-2026"), modality: str = Form("auto")):
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext not in (".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".3gp", ".mts", ".m2ts",
                   ".ts", ".mpg", ".mpeg", ".mp3", ".wav", ".m4a", ".ogg"):
        raise HTTPException(400, f"Unsupported file type '{ext}'.")
    job_id = _new_job()
    path = os.path.join(UPLOAD_DIR, f"{job_id}{ext}")
    with open(path, "wb") as f:
        f.write(await file.read())
    threading.Thread(target=_run_job, args=(job_id, path, nominal, dataset_id, modality),
                     daemon=True).start()
    return {"job_id": job_id}


@app.post("/api/demo")
def demo(dataset_id: str = Form("ce-2026")):
    import demo_video
    ds = ds_mod.DATASETS.get(dataset_id)
    if ds is None:
        raise HTTPException(400, f"Unknown dataset '{dataset_id}'.")
    job_id = _new_job()
    path = os.path.join(UPLOAD_DIR, f"{job_id}-demo.mp4")
    truth = demo_video.make_demo_video(path, ds)
    threading.Thread(target=_run_job,
                     args=(job_id, path, "auto", dataset_id, "auto", truth),
                     daemon=True).start()
    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(404, "Unknown job.")
    return job


@app.get("/")
def index():
    return FileResponse(os.path.join(FRONTEND, "index.html"))


app.mount("/static", StaticFiles(directory=FRONTEND), name="static")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8000)
