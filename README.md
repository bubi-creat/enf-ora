# ENF Ora

**Date your videos from the power grid — free.**
**Data i tuoi video dalla rete elettrica, gratis.**

ENF Ora estimates when a video was recorded by extracting its Electric
Network Frequency (ENF) trace — the tiny, constantly drifting fingerprint of
the power grid (nominally 50 Hz in Europe) — and matching it against official
grid-frequency reference data. The result is a recording day, hour, minute
and second, always shown with a confidence level, or an honest
"no usable signal" explanation when the video does not contain a readable
ENF trace. The app never invents a date.

ENF Ora stima quando è stato registrato un video estraendo la sua traccia di
frequenza di rete elettrica (ENF, nominalmente 50 Hz in Europa) e
confrontandola con i dati ufficiali di frequenza della rete. Il risultato è
giorno, ora, minuti e secondi di registrazione, sempre con un livello di
confidenza, oppure una spiegazione onesta di "segnale non utilizzabile"
quando nel video non c'è una traccia ENF leggibile. L'app non inventa mai
una data.

## Status / Stato

- **In active development** (December 2026). Not yet published on the
  App Store / Google Play; no public hosted backend yet.
- **Free for everyone** — no in-app purchases, no subscription, no ads.
- In sviluppo attivo (dicembre 2026). Non ancora pubblicata sugli store;
  nessun backend pubblico ospitato per ora.
- **Gratis per tutti** — nessun acquisto in-app, nessun abbonamento,
  nessuna pubblicità.

## How it works / Come funziona

1. **Visual ENF (primary).** Mains lighting flickers at twice the grid
   frequency (100 Hz on a 50 Hz grid). A rolling-shutter camera exposes rows
   at successive instants, so per-row mean luma across frames forms a signal
   sampled fast enough to track the flicker and its slow drift.
   Pipeline: decode frames (ffmpeg) → row-mean signal → bandpass at 2f₀ →
   STFT peak tracking with parabolic interpolation → 1 Hz ENF trace.
2. **Audio ENF (fallback).** STFT peak tracking on mains-hum harmonics
   (100/200/300 Hz) in the audio track.
3. **Cleanest-segment selection.** The whole audio is scanned and the
   cleanest hum segment is auto-selected, with multi-window consensus and
   second-level alignment.
4. **Matching.** FFT-based sliding normalized cross-correlation of the 1 Hz
   ENF trace over the reference grid series; reports top candidates,
   correlation, RMSE (mHz), ambiguity and a confidence score combining
   correlation with extraction SNR.
5. **Three-band result.** Below a minimum signal threshold the estimate is
   rejected with a measured explanation; in the middle band it is shown as
   an *uncertain estimate* with visible confidence; only above the
   verification threshold is a date shown as *confirmed*.

In breve: lo sfarfallio delle luci di rete (100 Hz) letto dal rolling
shutter è la via primaria, il ronzio audio (armoniche 100/200/300 Hz) è il
fallback; la traccia estratta viene correlata con i dati ufficiali di rete e
il risultato segue la regola a tre bande — rifiuto sotto soglia, stima
incerta con confidenza visibile in fascia intermedia, data confermata solo
sopra la soglia di verifica.

## Repository layout / Struttura

```
backend/    FastAPI analysis backend (Python, numpy/scipy, ffmpeg)
frontend/   Single-page web UI served by the backend
mobile/     ENF Ora mobile app (Expo / React Native, TypeScript, Italian UI)
data/       Grid reference data goes here (not included, see below)
```

## Running locally / Avvio locale

Backend (Python 3.12, `ffmpeg`/`ffprobe` required):

```bash
pip install -r backend/requirements.txt
cd backend && python app.py        # http://127.0.0.1:8000
```

API: `GET /api/datasets`, `POST /api/datasets/upload`, `POST /api/analyze`,
`POST /api/demo`, `GET /api/jobs/{id}`.

Mobile app:

```bash
cd mobile
npm install
npx expo start        # scan the QR code with Expo Go, or press w for web
```

In the app settings, point the backend URL to your running backend
(same Wi-Fi: `http://<computer-IP>:8000`; start the backend with host
`0.0.0.0` to accept LAN connections).

## Grid reference data / Dati di rete

Reference grid-frequency series are **not included in this repository**
(they are large and re-downloadable). The backend expects them under
`data/`, e.g. `data/ce_2026_reference.csv` / `data/ce_2026_index.npz`
(Continental Europe, second-by-second, from
[netztransparenz.de](https://www.netztransparenz.de)), historical
`ce_2017_utc.npz` / `ce_2023_utc.npz`, or Zenodo multi-region datasets
ingested with `backend/zenodo_ingest.py`. A custom CSV
(`timestamp,frequency`, ISO 8601 or epoch, 1 Hz) can also be uploaded
through the API. Synthetic 50/60 Hz demo datasets are generated in-app
for testing (`POST /api/demo`).

I dati di riferimento della rete **non sono inclusi in questo repository**
(sono pesanti e riscaricabili dalle fonti ufficiali); vanno messi in
`data/` come descritto sopra.

## Recording tips / Consigli di registrazione

- Indoor, mains-powered lighting on, daylight minimized; plain lit wall
  in frame.
- Phone still on a support; silence in the room; lock exposure/focus
  (AE/AF) if you can; no digital zoom.
- 2–3 continuous minutes (about 60 s minimum); send/use the original,
  unedited file — social-media recompression weakens the signal.

## Honest limitations / Limiti onesti

- Best on indoor videos lit by mains-powered lighting, ≥ 60 s. Outdoor,
  voice-heavy, heavily compressed or very short clips often contain no
  usable ENF signal and are rejected rather than dated.
- DC/battery-powered lighting (many LED drivers) may not flicker at all.
- Visual extraction assumes row readout spans the frame period; a shorter
  true readout scales the apparent flicker frequency (flagged in
  diagnostics).
- A recording date outside the reference-data coverage cannot be matched.
- This is an estimation tool with visible confidence, not a forensic
  guarantee.

## Verification so far / Verifiche finora

- Synthetic ground-truth video whose flicker/hum follow a real Continental
  Europe grid segment: visual modality recovered the start second with
  correlation 0.962 (RMSE 4.02 mHz); audio-only modality exact to the
  second, correlation 0.872.
- Known-time real recordings used as ground truth were recovered to the
  exact second in internal tests (120 s clip, correlation ≈ 0.99);
  mute, 8-second and social-media-reel clips were correctly rejected.
- Real-world videos without a usable signal are reported as not datable,
  with the measured reason — by design.

## License / Licenza

MIT — see [LICENSE](LICENSE). Copyright © 2026 Walid Elqasemy.
