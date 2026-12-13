export interface Dataset {
  id: string;
  name: string;
  region: string;
  nominal_hz: number;
  source: string;
  start_utc: string;
  end_utc: string;
  seconds: number;
}

export type JobStatus = 'queued' | 'running' | 'done' | 'error';

export interface JobStep {
  t: number | string;
  msg: string;
}

export interface MediaInfo {
  width: number;
  height: number;
  fps: number;
  duration_s: number;
  has_audio: boolean;
}

export interface TimestampEndpoint {
  utc: string;
  local: string;
}

export interface Candidate {
  start_epoch: number;
  end_epoch: number;
  offset_s: number;
  correlation: number;
  rmse_hz: number;
  start: TimestampEndpoint;
  end: TimestampEndpoint;
}

export interface SegmentWindow {
  start_s: number;
  corr: number;
  rmse_mhz: number;
  t0_utc: string;
}

export type ResultBand = 'confirmed' | 'uncertain' | 'rejected';

export interface SegmentInfo {
  start_s: number;
  end_s: number;
  windows: SegmentWindow[];
  consensus: number;
  band?: ResultBand;
}

export interface ExtractedTrace {
  t: number[];
  enf: number[];
  snr_db: number;
  diagnostics: Record<string, unknown>;
}

export type ConfidenceLabel = 'High' | 'Medium' | 'Low';

export interface AnalysisResult {
  media: MediaInfo;
  modality: 'visual' | 'audio';
  nominal_hz: number;
  dataset: {
    id: string;
    name: string;
    region: string;
  };
  extracted: ExtractedTrace;
  matched_reference: number[];
  candidates: Candidate[];
  best?: Candidate | null;
  confidence: number;
  confidence_label: ConfidenceLabel;
  ambiguous: boolean;
  warnings: string[];
  segment?: SegmentInfo;
  credible?: boolean;
  no_signal_reason?: string;
}

export interface JobResponse {
  id: string;
  status: JobStatus;
  steps: JobStep[];
  warnings: string[];
  error: string | null;
  result: AnalysisResult | null;
}

export interface PickedVideo {
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
  durationSec?: number | null;
  webFile?: File;
}

export interface HistoryEntry {
  id: string;
  analyzedAtIso: string;
  fileName: string;
  fileSize?: number;
  credible: boolean;
  estimatedLocal?: string;
  estimatedUtc?: string;
  confidenceLabel: ConfidenceLabel | null;
  correlation?: number;
  result: AnalysisResult | null;
  errorMessage?: string | null;
}

export type ScreenName =
  | 'home'
  | 'pick'
  | 'analyzing'
  | 'result'
  | 'history'
  | 'settings';

export type ServerStatus = 'checking' | 'connected' | 'unreachable';

export interface UploadTaskHandle {
  cancel: () => Promise<void> | void;
}
