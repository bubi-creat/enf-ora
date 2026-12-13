"""Reference grid-frequency datasets: built-in real CE 2026 series,
a synthetic demo series, and user-uploaded CSV series.

Each dataset is stored as a 1 Hz float32 array plus the UTC epoch of its
first sample. The real Continental Europe series comes from the official
netztransparenz.de second-by-second frequency publication (SG HoBA),
converted to ISO CSV (Europe/Rome local time, CET) and indexed here.
"""
import csv
import os
from datetime import datetime, timezone

import numpy as np

DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data")
CE_CSV = os.path.join(DATA_DIR, "ce_2026_reference.csv")
CE_NPZ = os.path.join(DATA_DIR, "ce_2026_index.npz")

DATASETS = {}


def _load_ce2026():
    if os.path.exists(CE_NPZ):
        z = np.load(CE_NPZ)
        return float(z["start_epoch"]), z["values"].astype(np.float64)
    times, vals = [], []
    with open(CE_CSV, newline="") as f:
        r = csv.reader(f)
        next(r)
        for row in r:
            if len(row) < 2:
                continue
            ts = datetime.fromisoformat(row[0])
            times.append(ts.timestamp())
            vals.append(float(row[1]))
    times = np.array(times)
    vals = np.array(vals, dtype=np.float64)
    start = times[0]
    grid = np.full(int(times[-1] - start) + 1, np.nan)
    idx = np.round(times - start).astype(int)
    grid[idx] = vals
    ok = ~np.isnan(grid)
    grid = np.interp(np.arange(len(grid)), np.nonzero(ok)[0], grid[ok])
    np.savez_compressed(CE_NPZ, start_epoch=start, values=grid.astype(np.float32))
    return float(start), grid


def _synthetic(nominal: float, days: int = 7, seed: int = 42):
    rng = np.random.default_rng(seed)
    n = days * 86400
    walk = np.cumsum(rng.normal(0, 0.004, n))
    walk = walk - np.linspace(0, walk[-1], n)  # detrend ends
    t = np.arange(n)
    daily = 0.02 * np.sin(2 * np.pi * t / 86400 + 1.3)
    vals = nominal + np.clip(walk, -0.25, 0.25) + daily
    start = datetime(2026, 1, 5, tzinfo=timezone.utc).timestamp()
    return start, vals


def _register(ds_id, name, region, nominal, start_epoch, values, source):
    DATASETS[ds_id] = {
        "id": ds_id, "name": name, "region": region, "nominal_hz": nominal,
        "start_epoch": float(start_epoch), "values": np.asarray(values, dtype=np.float64),
        "source": source,
    }


def init_datasets(log=print):
    try:
        start, vals = _load_ce2026()
        _register("ce-2026", "Continental Europe 2026 (real, netztransparenz.de)",
                  "Continental Europe (IT/ES/MA synchronous area)", 50.0, start, vals,
                  "Official SG HoBA second-by-second frequency via netztransparenz.de")
        log(f"Dataset ce-2026: {len(vals):,} s from {datetime.fromtimestamp(start, timezone.utc).isoformat()}")
    except Exception as e:  # keep app usable with synthetic data
        log(f"WARNING: could not load CE 2026 dataset: {e}")
    # Historical real datasets (used by the mobile app + 2017 regression test)
    for ds_id, fname, label in (
        ("ce-2017", "ce_2017_utc.npz", "Continental Europe 2017 (real, archived)"),
        ("ce-2023", "ce_2023_utc.npz", "Continental Europe 2023 (real, archived)"),
    ):
        try:
            path = os.path.join(DATA_DIR, fname)
            if not os.path.exists(path):
                continue
            d = np.load(path)
            vals = np.asarray(d["freq"], dtype=np.float64)
            if "mask" in d:
                vals = np.where(np.asarray(d["mask"], dtype=bool), vals, np.nan)
            start = float(d["start_epoch"])
            _register(ds_id, label,
                      "Continental Europe (IT/ES/MA synchronous area)", 50.0, start, vals,
                      f"Archived second-by-second grid frequency ({fname})")
            log(f"Dataset {ds_id}: {len(vals):,} s from {datetime.fromtimestamp(start, timezone.utc).isoformat()}")
        except Exception as e:
            log(f"WARNING: could not load {ds_id} dataset: {e}")
    # Zenodo multi-region datasets (zenodo_ingest.py output: data/zenodo/*.npz
    # with start_epoch/freq/mask/nominal/area). Covers GB/Nordic 50 Hz and
    # 60 Hz areas (NA/SA) with the same matcher: nominal comes from the file.
    zen_dir = os.path.join(DATA_DIR, "zenodo")
    if os.path.isdir(zen_dir):
        for fname in sorted(os.listdir(zen_dir)):
            if not fname.endswith(".npz"):
                continue
            try:
                d = np.load(os.path.join(zen_dir, fname))
                vals = np.asarray(d["freq"], dtype=np.float64)
                if "mask" in d:
                    vals = np.where(np.asarray(d["mask"], dtype=bool), vals, np.nan)
                start = float(d["start_epoch"])
                nominal = float(d["nominal"]) if "nominal" in d else 50.0
                area = str(d["area"]) if "area" in d else "CE"
                year = datetime.fromtimestamp(start, timezone.utc).year
                ds_id = f"{area.lower()}-{year}-zenodo"
                _register(ds_id, f"{area} {year} (Zenodo Pre-Processed Grid Frequency)",
                          area, nominal, start, vals,
                          "Zenodo DOI 10.5281/zenodo.3744121 (pre-processed 1 s series)")
                log(f"Dataset {ds_id}: {len(vals):,} s @ {nominal:.0f} Hz from "
                    f"{datetime.fromtimestamp(start, timezone.utc).isoformat()}")
            except Exception as e:
                log(f"WARNING: could not load Zenodo dataset {fname}: {e}")
    s50, v50 = _synthetic(50.0)
    _register("synthetic-50", "Synthetic demo 50 Hz (7 days, simulated)",
              "Simulated", 50.0, s50, v50, "Generated in-app for testing/demo")
    s60, v60 = _synthetic(60.0, seed=7)
    _register("synthetic-60", "Synthetic demo 60 Hz (7 days, simulated)",
              "Simulated", 60.0, s60, v60, "Generated in-app for testing/demo")


def parse_reference_csv(text: str):
    """Flexible parse: (timestamp, frequency) with ISO/epoch timestamps."""
    rows = []
    for line in text.replace("\ufeff", "").splitlines():
        line = line.strip()
        if not line:
            continue
        parts = [p.strip().strip('"') for p in line.replace(";", ",").split(",")]
        if len(parts) < 2:
            continue
        ts = None
        try:
            ts = float(parts[0])
            if ts > 1e12:
                ts /= 1000.0
        except ValueError:
            try:
                ts = datetime.fromisoformat(parts[0].replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
        try:
            hz = float(parts[1].replace(",", "."))
        except ValueError:
            continue
        if 40.0 < hz < 70.0:
            rows.append((ts, hz))
    if len(rows) < 60:
        raise ValueError("Reference CSV needs at least 60 valid (timestamp, frequency) rows.")
    rows.sort()
    t = np.array([r[0] for r in rows])
    v = np.array([r[1] for r in rows])
    start = t[0]
    grid = np.full(int(t[-1] - start) + 1, np.nan)
    idx = np.round(t - start).astype(int)
    grid[idx] = v
    ok = ~np.isnan(grid)
    grid = np.interp(np.arange(len(grid)), np.nonzero(ok)[0], grid[ok])
    return float(start), grid


def public_list():
    out = []
    for ds in DATASETS.values():
        n = len(ds["values"])
        out.append({
            "id": ds["id"], "name": ds["name"], "region": ds["region"],
            "nominal_hz": ds["nominal_hz"], "source": ds["source"],
            "start_utc": datetime.fromtimestamp(ds["start_epoch"], timezone.utc).isoformat(),
            "end_utc": datetime.fromtimestamp(ds["start_epoch"] + n - 1, timezone.utc).isoformat(),
            "seconds": int(n),
        })
    return out
