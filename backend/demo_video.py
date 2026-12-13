"""Generate a ground-truth demo video whose lighting flicker and audio hum
follow a real segment of the reference grid series, so the full pipeline
can be verified end to end.

The scene is synthetic: a gradient room with a moving bright rectangle,
illuminated by mains lighting whose brightness flickers at 2*f(t) with
rolling-shutter row timing. The audio track carries a 2f(t) hum.
"""
import subprocess
from datetime import datetime, timezone

import numpy as np

FPS = 30
W, H = 320, 180
DUR = 90  # seconds


def _segment(ds, dur=DUR):
    """Pick a segment with strong frequency wander (good identifiability).

    Scoring by std(diff) alone can select a nearly flat segment offset from
    50 Hz, whose hum is almost constant and therefore unidentifiable; the
    segment's own standard deviation (wander) is what makes ENF matching
    work, so score primarily on that.
    """
    vals = ds["values"]
    best_off, best_score = 0, -1
    step = 3600
    for off in range(0, len(vals) - dur - 1, step):
        seg = vals[off:off + dur]
        if np.isnan(seg).any():
            continue
        score = float(np.std(seg)) + 0.5 * float(np.std(np.diff(seg)))
        if score > best_score:
            best_off, best_score = off, score
    return best_off, vals[best_off:best_off + dur]


def make_demo_video(path: str, ds) -> float:
    off, fseg = _segment(ds)
    truth_epoch = ds["start_epoch"] + off
    nominal = ds["nominal_hz"]
    # fine time grid at row rate for phase integration
    fs_row = FPS * H
    t_fine = np.arange(0, DUR, 1.0 / fs_row)
    f_fine = np.interp(t_fine, np.arange(len(fseg)), fseg)
    phase = 2 * np.pi * np.cumsum(2.0 * f_fine) / fs_row  # flicker at 2f
    flicker = 0.5 + 0.5 * np.sin(phase)                    # 0..1
    rng = np.random.default_rng(3)
    # static scene: vertical gradient + wall panel
    yy, xx = np.mgrid[0:H, 0:W]
    base = 70 + 60 * (yy / H) + 25 * np.sin(xx / 40.0)
    frames = []
    for k in range(FPS * DUR):
        rows = flicker[k * H:(k + 1) * H]                  # per-row flicker
        img = base * (0.72 + 0.45 * rows[:, None])
        # moving bright rectangle (scene motion)
        cx = int((k * 1.3) % (W + 60)) - 30
        img[60:110, max(cx, 0):cx + 50] += 55
        img += rng.normal(0, 2.2, img.shape)
        frames.append(np.clip(img, 0, 255).astype(np.uint8))
    raw = np.stack(frames).tobytes()
    # audio hum at 2f(t), 8 kHz
    sr = 8000
    t_a = np.arange(DUR * sr) / sr
    f_a = np.interp(t_a, np.arange(len(fseg)), fseg)
    ph_a = 2 * np.pi * np.cumsum(2.0 * f_a) / sr
    audio = 0.25 * np.sin(ph_a) + 0.05 * np.sin(2 * ph_a) + rng.normal(0, 0.012, len(t_a))
    pcm = (np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes()
    cmd = ["ffmpeg", "-y", "-v", "quiet",
           "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
           "-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", "-",
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20",
           "-c:a", "aac", "-shortest", path]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    # feed video on stdin is not possible for two inputs; write audio to temp
    proc.kill()
    import tempfile, os
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        wav_path = tf.name
    subprocess.run(["ffmpeg", "-y", "-v", "quiet", "-f", "s16le", "-ar", str(sr),
                    "-ac", "1", "-i", "-", wav_path], input=pcm, check=True)
    cmd = ["ffmpeg", "-y", "-v", "quiet",
           "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
           "-i", wav_path,
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20",
           "-c:a", "aac", "-shortest", path]
    subprocess.run(cmd, input=raw, check=True)
    os.unlink(wav_path)
    return float(truth_epoch)
