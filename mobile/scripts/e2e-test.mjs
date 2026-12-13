// End-to-end test that mimics exactly what the app does:
// GET /api/datasets -> POST /api/analyze (multipart) -> poll /api/jobs/{id}
// Usage: node scripts/e2e-test.mjs [baseUrl] [videoPath] [datasetId] [expectedUtc]
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

const base = process.argv[2] || 'http://127.0.0.1:8000';
const video = process.argv[3] || '../enf-timestamp-app/test-video-realistico.mp4';
const datasetId = process.argv[4] || 'ce-2026';
const expected = process.argv[5] || '2026-11-20 17:55:00 UTC';

const datasets = await (await fetch(`${base}/api/datasets`)).json();
console.log('datasets:', datasets.map((d) => d.id).join(', '));

const data = await readFile(video);
const form = new FormData();
form.append('file', new Blob([data], { type: 'video/mp4' }), basename(video));
form.append('nominal', 'auto');
form.append('dataset_id', datasetId);
form.append('modality', 'auto');

const up = await fetch(`${base}/api/analyze`, { method: 'POST', body: form });
if (!up.ok) throw new Error(`upload failed: ${up.status} ${await up.text()}`);
const { job_id } = await up.json();
console.log('job:', job_id);

let job;
for (let i = 0; i < 400; i += 1) {
  job = await (await fetch(`${base}/api/jobs/${job_id}`)).json();
  if (job.status === 'done' || job.status === 'error') break;
  await new Promise((r) => setTimeout(r, 2500));
}
console.log('status:', job.status, 'error:', job.error);
if (job.status !== 'done') process.exit(1);

const r = job.result;
console.log('best:', r.best.start.utc, '| corr', r.best.correlation.toFixed(4),
  '| RMSE mHz', (r.best.rmse_hz * 1000).toFixed(2), '| credible', r.credible,
  '| confidence', r.confidence, r.confidence_label);
console.log('segment:', JSON.stringify(r.segment && { start_s: r.segment.start_s, end_s: r.segment.end_s, consensus: r.segment.consensus }));

const ok = r.best.start.utc === expected && r.credible === true;
console.log(ok ? `PASS: data esatta (${expected}) e credible=true` : `FAIL: atteso ${expected}`);
process.exit(ok ? 0 : 1);
