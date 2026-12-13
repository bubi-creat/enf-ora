import * as FileSystem from 'expo-file-system';
import { Platform } from 'react-native';
import { loadBackendUrl, normalizeBackendUrl } from './storage';
import { Dataset, JobResponse, UploadTaskHandle } from './types';
import { SUPPORTED_VIDEO_FORMATS_TEXT } from './utils';

export type ApiErrorCode =
  | 'NETWORK'
  | 'HTTP'
  | 'CANCELLED'
  | 'UNSUPPORTED_FORMAT'
  | 'SERVER';

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status?: number;

  constructor(code: ApiErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

export const DEFAULT_DATASET_ID = 'ce-2026';

export async function getBaseUrl(): Promise<string> {
  return loadBackendUrl();
}

function parseDetailFromBody(rawBody: string): string {
  if (!rawBody) {
    return '';
  }
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.detail === 'string') {
        return obj.detail;
      }
      if (typeof obj.error === 'string') {
        return obj.error;
      }
      if (typeof obj.message === 'string') {
        return obj.message;
      }
    }
  } catch {
    // non-JSON response body
  }
  return rawBody.slice(0, 240);
}

function buildHttpError(status: number, rawBody: string): ApiError {
  const detail = parseDetailFromBody(rawBody);
  const lower = detail.toLowerCase();
  if (
    status === 415 ||
    lower.includes('unsupported') ||
    lower.includes('format') ||
    lower.includes('mime') ||
    lower.includes('extension')
  ) {
    return new ApiError(
      'UNSUPPORTED_FORMAT',
      `Formato video non supportato (${detail || 'file non valido'}). Formati supportati: ${SUPPORTED_VIDEO_FORMATS_TEXT}.`,
      status,
    );
  }
  return new ApiError(
    'HTTP',
    detail
      ? `Errore del server (${status}): ${detail}`
      : `Il server ha risposto con errore HTTP ${status}.`,
    status,
  );
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = 10000, signal: externalSignal, ...rest } = options;
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...rest, signal: controller.signal });
  } catch (err) {
    if (externalSignal?.aborted) {
      throw new ApiError('CANCELLED', 'Operazione annullata.');
    }
    if (timedOut) {
      throw new ApiError(
        'NETWORK',
        'Tempo scaduto nella comunicazione con il server. Controlla la rete o l’indirizzo del server.',
      );
    }
    const msg = err instanceof Error ? err.message : 'Errore di rete';
    throw new ApiError(
      'NETWORK',
      `Errore di rete: impossibile raggiungere il server (${msg}).`,
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function pingDatasets(overrideUrl?: string): Promise<Dataset[]> {
  const base = overrideUrl ? normalizeBackendUrl(overrideUrl) : await getBaseUrl();
  const res = await fetchWithTimeout(`${base}/api/datasets`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    timeoutMs: 8000,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw buildHttpError(res.status, body);
  }

  const data: unknown = await res.json();
  if (!Array.isArray(data)) {
    throw new ApiError('SERVER', 'Risposta /api/datasets non valida dal server.');
  }
  return data as Dataset[];
}

export interface UploadVideoOptions {
  webFile?: File;
  datasetId?: string;
  onCancelHandle?: (handle: UploadTaskHandle) => void;
}

function parseJobIdResponse(rawBody: string): string {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { job_id?: unknown }).job_id === 'string'
    ) {
      return (parsed as { job_id: string }).job_id;
    }
  } catch {
    // fall through
  }
  throw new ApiError('SERVER', 'Il server non ha restituito un job_id valido.');
}

async function uploadVideoWeb(
  url: string,
  uri: string,
  name: string,
  mime: string,
  datasetId: string,
  onProgress: (fraction: number) => void,
  options?: UploadVideoOptions,
): Promise<string> {
  let blobOrFile: Blob;
  if (options?.webFile) {
    blobOrFile = options.webFile;
  } else {
    try {
      const response = await fetch(uri);
      blobOrFile = await response.blob();
    } catch {
      throw new ApiError(
        'SERVER',
        'Impossibile leggere il file video selezionato dal browser.',
      );
    }
  }

  const formData = new FormData();
  formData.append('file', blobOrFile, name || 'video.mp4');
  formData.append('nominal', 'auto');
  formData.append('dataset_id', datasetId);
  formData.append('modality', 'auto');

  return new Promise<string>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    options?.onCancelHandle?.({
      cancel: () => {
        if (!settled) {
          xhr.abort();
        }
      },
    });

    xhr.open('POST', url);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(1, Math.max(0, event.loaded / event.total)));
      }
    };

    xhr.onload = () => {
      settled = true;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          onProgress(1);
          resolve(parseJobIdResponse(xhr.responseText));
        } catch (err) {
          reject(err);
        }
      } else {
        reject(buildHttpError(xhr.status, xhr.responseText || ''));
      }
    };

    xhr.onerror = () => {
      settled = true;
      reject(
        new ApiError(
          'NETWORK',
          'Connessione interrotta durante il caricamento del video.',
        ),
      );
    };

    xhr.onabort = () => {
      settled = true;
      reject(new ApiError('CANCELLED', 'Caricamento annullato.'));
    };

    try {
      xhr.send(formData);
    } catch {
      settled = true;
      reject(new ApiError('NETWORK', 'Impossibile avviare il caricamento del video.'));
    }
  });
}

export async function uploadVideo(
  uri: string,
  name: string,
  mime: string,
  onProgress: (fraction: number) => void,
  options?: UploadVideoOptions,
): Promise<string> {
  const base = await getBaseUrl();
  const url = `${base}/api/analyze`;
  const datasetId = options?.datasetId || DEFAULT_DATASET_ID;
  const safeMime = mime && mime.trim() ? mime : 'video/mp4';

  if (Platform.OS === 'web') {
    return uploadVideoWeb(url, uri, name, safeMime, datasetId, onProgress, options);
  }

  // Native pickers may return content:// URIs without a file extension;
  // the backend validates by extension, so copy the video into the app
  // cache under its real name first.
  let uploadUri = uri;
  const safeName = name && name.includes('.') ? name : 'video.mp4';
  try {
    const cacheTarget = `${FileSystem.cacheDirectory}enf-upload-${safeName}`;
    await FileSystem.copyAsync({ from: uri, to: cacheTarget });
    uploadUri = cacheTarget;
  } catch {
    // fall back to the original URI
  }

  let canceled = false;
  const task = FileSystem.createUploadTask(
    url,
    uploadUri,
    {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.MULTIPART,
      fieldName: 'file',
      mimeType: safeMime,
      parameters: {
        nominal: 'auto',
        dataset_id: datasetId,
        modality: 'auto',
      },
    },
    (data) => {
      if (data.totalBytesExpectedToSend > 0) {
        const ratio = data.totalBytesSent / data.totalBytesExpectedToSend;
        onProgress(Math.min(1, Math.max(0, ratio)));
      }
    },
  );

  options?.onCancelHandle?.({
    cancel: async () => {
      canceled = true;
      await task.cancelAsync();
    },
  });

  try {
    const result = await task.uploadAsync();
    if (canceled || !result) {
      throw new ApiError('CANCELLED', 'Caricamento annullato.');
    }
    if (result.status < 200 || result.status >= 300) {
      throw buildHttpError(result.status, result.body);
    }
    onProgress(1);
    return parseJobIdResponse(result.body);
  } catch (err) {
    if (err instanceof ApiError) {
      throw err;
    }
    if (canceled) {
      throw new ApiError('CANCELLED', 'Caricamento annullato.');
    }
    const msg = err instanceof Error ? err.message : 'Errore sconosciuto';
    throw new ApiError(
      'NETWORK',
      `Errore durante il caricamento del video: ${msg}`,
    );
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError('CANCELLED', 'Analisi annullata.'));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError('CANCELLED', 'Analisi annullata.'));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function pollJob(
  jobId: string,
  onUpdate: (job: JobResponse) => void,
  options?: { signal?: AbortSignal; intervalMs?: number },
): Promise<JobResponse> {
  const intervalMs = options?.intervalMs ?? 2500;
  const signal = options?.signal;
  const base = await getBaseUrl();
  const url = `${base}/api/jobs/${encodeURIComponent(jobId)}`;
  const deadline = Date.now() + 15 * 60 * 1000;
  let transientFailures = 0;

  while (true) {
    if (signal?.aborted) {
      throw new ApiError('CANCELLED', 'Analisi annullata.');
    }
    if (Date.now() > deadline) {
      throw new ApiError(
        'NETWORK',
        'Analisi troppo lunga: il server non ha completato il lavoro entro 15 minuti. Riprova con un video più corto.',
      );
    }

    let job: JobResponse;
    try {
      const res = await fetchWithTimeout(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
        timeoutMs: 12000,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw buildHttpError(res.status, body);
      }

      job = (await res.json()) as JobResponse;
      transientFailures = 0;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CANCELLED') {
        throw err;
      }
      // tolerate brief network hiccups instead of aborting the analysis
      transientFailures += 1;
      if (transientFailures > 5) {
        throw err;
      }
      await sleepWithAbort(Math.min(10000, intervalMs * transientFailures), signal);
      continue;
    }

    if (!signal?.aborted) {
      onUpdate(job);
    }

    if (job.status === 'done' || job.status === 'error') {
      return job;
    }

    await sleepWithAbort(intervalMs, signal);
  }
}
