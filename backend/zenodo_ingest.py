"""Ingestione dataset Zenodo "Pre-Processed Power Grid Frequency Time Series".

Scarica i file CSV di un record Zenodo (DOI 10.5281/zenodo.3744121 e
versioni successive), li parsa gestendo timestamp UTC e valori mancanti
(NaN), e li registra come dataset ENF utilizzabili dal matcher.

Struttura attesa dei CSV Zenodo (aree sincrone CE / GB / Nordic):
colonne con timestamp e frequenza a 1 s (o aggregata), separatore
virgola o punto e virgola. Il parser accetta varianti comuni di nome
colonna e formati timestamp ISO/epoch.

Uso:
    python zenodo_ingest.py --record 3744121 --out data/zenodo
    python zenodo_ingest.py --csv file.csv --area CE --nominal 50
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import os
import sys
import urllib.request
from datetime import datetime, timezone

import numpy as np

ZENODO_API = "https://zenodo.org/api/records/{record}"

AREAS = {
    "CE": {"nominal": 50.0, "label": "Continental Europe"},
    "GB": {"nominal": 50.0, "label": "Great Britain"},
    "NORDIC": {"nominal": 50.0, "label": "Nordic"},
    # Estensioni 60 Hz: stesse strutture, nominale diverso.
    "NA-EAST": {"nominal": 60.0, "label": "North America Eastern Interconnection"},
    "NA-WEST": {"nominal": 60.0, "label": "North America Western Interconnection"},
    "SA-BR": {"nominal": 60.0, "label": "Brazil (SIN)"},
}

_TS_NAMES = ("timestamp", "time", "datetime", "date", "utc", "epoch")
_F_NAMES = ("frequency", "freq", "f", "hz", "value")


def _parse_ts(raw: str) -> float:
    raw = raw.strip()
    try:
        v = float(raw)
        # epoch in ms -> s
        return v / 1000.0 if v > 1e11 else v
    except ValueError:
        pass
    s = raw.replace("Z", "+00:00")
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def parse_frequency_csv(text: str) -> tuple[float, np.ndarray, np.ndarray]:
    """Ritorna (start_epoch_utc, valori_hz_1hz, maschera_validi).

    Gestisce separatori , o ; , colonne timestamp/frequenza con nomi
    varianti, NaN e buchi temporali (riempiti con NaN sulla griglia 1 s).
    """
    sample = text[:4096]
    delim = ";" if sample.count(";") > sample.count(",") else ","
    reader = csv.reader(io.StringIO(text), delimiter=delim)
    rows = [r for r in reader if r and any(c.strip() for c in r)]
    if not rows:
        raise ValueError("CSV vuoto")
    header = [c.strip().lower() for c in rows[0]]
    ts_i = next((i for i, h in enumerate(header) if any(h.startswith(n) for n in _TS_NAMES)), 0)
    f_i = next((i for i, h in enumerate(header) if h in _F_NAMES or "freq" in h), 1)
    data = rows[1:] if any(not _is_number(c) for c in rows[0]) else rows
    ts, fs = [], []
    for r in data:
        if len(r) <= max(ts_i, f_i):
            continue
        try:
            t = _parse_ts(r[ts_i])
        except Exception:
            continue
        raw_f = r[f_i].strip().replace(",", ".")
        try:
            f = float(raw_f)
        except ValueError:
            f = float("nan")
        ts.append(t)
        fs.append(f)
    if len(ts) < 10:
        raise ValueError("troppi pochi campioni parsati")
    ts = np.asarray(ts, float)
    fs = np.asarray(fs, float)
    order = np.argsort(ts)
    ts, fs = ts[order], fs[order]
    start = float(np.floor(ts[0]))
    n = int(np.ceil(ts[-1] - start)) + 1
    grid = np.full(n, np.nan)
    idx = np.clip(np.round(ts - start).astype(int), 0, n - 1)
    grid[idx] = fs
    mask = ~np.isnan(grid)
    return start, grid, mask


def _is_number(s: str) -> bool:
    try:
        float(s.replace(",", "."))
        return True
    except Exception:
        return False


def fetch_record_files(record: str) -> list[dict]:
    url = ZENODO_API.format(record=record)
    req = urllib.request.Request(url, headers={"User-Agent": "ENF-Ora/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    return payload.get("files", [])


def download_file(url: str, dest: str) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "ENF-Ora/1.0"})
    with urllib.request.urlopen(req, timeout=300) as resp, open(dest, "wb") as fh:
        while True:
            chunk = resp.read(1 << 20)
            if not chunk:
                break
            fh.write(chunk)


def save_dataset(out_dir: str, area: str, start: float, values: np.ndarray, mask: np.ndarray) -> str:
    os.makedirs(out_dir, exist_ok=True)
    name = f"{area.lower()}_{int(start)}.npz"
    path = os.path.join(out_dir, name)
    np.savez_compressed(path, start_epoch=start, freq=values, mask=mask,
                        nominal=AREAS[area]["nominal"], area=area)
    return path


def main() -> int:
    ap = argparse.ArgumentParser(description="Ingestione Zenodo ENF")
    ap.add_argument("--record", help="id record Zenodo, es. 3744121")
    ap.add_argument("--csv", help="CSV locale da parsare invece del download")
    ap.add_argument("--area", default="CE", choices=sorted(AREAS))
    ap.add_argument("--out", default="data/zenodo")
    args = ap.parse_args()

    if args.csv:
        text = open(args.csv, encoding="utf-8", errors="replace").read()
        start, values, mask = parse_frequency_csv(text)
        path = save_dataset(args.out, args.area, start, values, mask)
        print(f"OK {path}: {len(values)} s, validi {mask.mean()*100:.1f}%, "
              f"da {datetime.fromtimestamp(start, timezone.utc).isoformat()}")
        return 0

    if not args.record:
        ap.error("serve --record oppure --csv")
    try:
        files = fetch_record_files(args.record)
    except Exception as exc:
        print(f"Zenodo API non raggiungibile ({exc}). "
              "Scarica i CSV dalla pagina DOI e usa --csv.", file=sys.stderr)
        return 2
    csvs = [f for f in files if f.get("key", "").lower().endswith((".csv", ".zip"))]
    print(f"Record {args.record}: {len(csvs)} file dati")
    for f in csvs:
        key = f["key"]
        link = (f.get("links") or {}).get("self")
        if not link:
            continue
        dest = os.path.join(args.out, key)
        os.makedirs(args.out, exist_ok=True)
        print(f"download {key} ...")
        download_file(link, dest)
        if key.lower().endswith(".csv"):
            text = open(dest, encoding="utf-8", errors="replace").read()
            start, values, mask = parse_frequency_csv(text)
            path = save_dataset(args.out, args.area, start, values, mask)
            print(f"  -> {path}: {len(values)} s, validi {mask.mean()*100:.1f}%")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
