import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar as RNStatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';

import { ApiError, pingDatasets, pollJob, uploadVideo } from './src/api';
import {
  AppButton,
  Badge,
  BarChart,
  Card,
  ProgressBar,
  ScreenHeader,
  SignalTrafficLight,
  THEME,
} from './src/components';
import {
  clearHistory,
  DEFAULT_BACKEND_URL,
  deleteHistoryItem,
  loadBackendUrl,
  loadHistory,
  saveBackendUrl,
  saveHistoryItem,
} from './src/storage';
import {
  AnalysisResult,
  Dataset,
  HistoryEntry,
  JobResponse,
  JobStep,
  PickedVideo,
  ScreenName,
  ServerStatus,
  UploadTaskHandle,
} from './src/types';
import {
  formatBytes,
  formatDuration,
  formatElapsed,
  formatItalianDateTime,
  formatItalianShortDate,
  formatRmseMhz,
  getBestCandidate,
  getResultBand,
  isResultCredible,
  signalQuality,
  isSupportedVideoFile,
  mapNoSignalReason,
  SUPPORTED_VIDEO_FORMATS_TEXT,
  translateConfidence,
  translateModality,
} from './src/utils';

export default function App() {
  const [screen, setScreen] = useState<ScreenName>('home');
  const [showAbout, setShowAbout] = useState(false);

  // Server status
  const [serverStatus, setServerStatus] = useState<ServerStatus>('checking');
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [backendUrlInput, setBackendUrlInput] = useState<string>(DEFAULT_BACKEND_URL);

  // Pick screen state
  const [selectedVideo, setSelectedVideo] = useState<PickedVideo | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);

  // Analyzing screen state
  const [analysisPhase, setAnalysisPhase] = useState<'uploading' | 'polling' | 'error'>('uploading');
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  const [jobSteps, setJobSteps] = useState<JobStep[]>([]);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [analysisError, setAnalysisError] = useState<string | null>(null);

  // Result screen state
  const [currentResult, setCurrentResult] = useState<AnalysisResult | null>(null);
  const [currentResultError, setCurrentResultError] = useState<string | null>(null);
  const [currentFileName, setCurrentFileName] = useState<string>('');
  const [showTechDetails, setShowTechDetails] = useState<boolean>(false);
  const [openedFromHistory, setOpenedFromHistory] = useState<boolean>(false);

  // History screen state
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [confirmClearHistory, setConfirmClearHistory] = useState<boolean>(false);

  // Settings screen state
  const [settingsChecking, setSettingsChecking] = useState<boolean>(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Cancellation refs for active upload/poll
  const uploadHandleRef = useRef<UploadTaskHandle | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const canceledByUserRef = useRef<boolean>(false);

  const checkServer = useCallback(async (overrideUrl?: string) => {
    setServerStatus('checking');
    try {
      const list = await pingDatasets(overrideUrl);
      setDatasets(list);
      setServerStatus('connected');
      return list;
    } catch {
      setServerStatus('unreachable');
      return null;
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      const [savedUrl, savedHistory] = await Promise.all([
        loadBackendUrl(),
        loadHistory(),
      ]);
      if (!mounted) return;
      setBackendUrlInput(savedUrl);
      setHistory(savedHistory);
      await checkServer(savedUrl);
    })();
    return () => {
      mounted = false;
    };
  }, [checkServer]);

  const stopAnalysisTimersAndHandles = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
    uploadHandleRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      stopAnalysisTimersAndHandles();
    };
  }, [stopAnalysisTimersAndHandles]);

  const persistAnalysisResult = useCallback(
    async (
      file: PickedVideo,
      result: AnalysisResult | null,
      errorMessage: string | null,
    ) => {
      const credible = isResultCredible(result);
      const best = getBestCandidate(result);
      const entry: HistoryEntry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        analyzedAtIso: new Date().toISOString(),
        fileName: file.name,
        fileSize: file.size,
        credible,
        estimatedLocal:
          credible && best
            ? formatItalianDateTime(best.start.utc, best.start.local)
            : undefined,
        estimatedUtc: credible && best ? best.start.utc : undefined,
        confidenceLabel: result?.confidence_label ?? null,
        correlation: best?.correlation,
        result,
        errorMessage,
      };
      const updated = await saveHistoryItem(entry);
      setHistory(updated);
    },
    [],
  );

  const selectImagePickerVideo = useCallback(
    (asset: ImagePicker.ImagePickerAsset, fallbackName: string) => {
      const uriName = asset.uri.split('/').pop()?.split('?')[0];
      const name = asset.fileName || uriName || fallbackName;
      const mimeType =
        asset.mimeType ||
        (name.toLowerCase().endsWith('.mov') ? 'video/quicktime' : 'video/mp4');

      if (!isSupportedVideoFile(name, mimeType)) {
        setPickError(
          `Formato video non supportato (${name}). Formati supportati: ${SUPPORTED_VIDEO_FORMATS_TEXT}.`,
        );
        return false;
      }

      setSelectedVideo({
        uri: asset.uri,
        name,
        mimeType,
        size: asset.fileSize,
        durationSec:
          typeof asset.duration === 'number' && asset.duration > 0
            ? asset.duration / 1000
            : null,
        webFile: asset.file,
      });
      return true;
    },
    [],
  );

  const pickWithDocumentPicker = useCallback(async () => {
    setPickError(null);
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: 'video/*',
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }
      const asset = res.assets[0];
      const name = asset.name || 'video.mp4';
      const mimeType = asset.mimeType || 'video/mp4';

      if (!isSupportedVideoFile(name, mimeType)) {
        setPickError(
          `Formato file non supportato (${name}). Scegli un video nei formati: ${SUPPORTED_VIDEO_FORMATS_TEXT}.`,
        );
        return;
      }

      setSelectedVideo({
        uri: asset.uri,
        name,
        mimeType,
        size: asset.size,
        durationSec: null,
        webFile: asset.file,
      });
    } catch {
      setPickError('Impossibile selezionare il file. Riprova.');
    }
  }, []);

  const pickFromGallery = useCallback(async () => {
    setPickError(null);
    if (Platform.OS === 'web') {
      // DocumentPicker avoids reading large videos into base64 DataURL on web
      await pickWithDocumentPicker();
      return;
    }

    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        setPickError(
          'Permesso galleria negato. Concedi l’accesso dalle impostazioni o usa "Da file".',
        );
        return;
      }

      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['videos'],
        allowsEditing: false,
        quality: 1,
      });

      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }

      selectImagePickerVideo(res.assets[0], 'video_galleria.mp4');
    } catch {
      await pickWithDocumentPicker();
    }
  }, [pickWithDocumentPicker, selectImagePickerVideo]);

  const recordFromCamera = useCallback(async () => {
    setPickError(null);
    if (Platform.OS === 'web') {
      setPickError(
        'La registrazione diretta è disponibile nell’app sul telefono. Sul web scegli un video dalla galleria o da file.',
      );
      return;
    }

    try {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) {
        setPickError(
          'Permesso fotocamera negato. Concedi l’accesso dalle impostazioni o scegli un video dalla galleria.',
        );
        return;
      }

      const res = await ImagePicker.launchCameraAsync({
        mediaTypes: ['videos'],
        allowsEditing: false,
        quality: 1,
        videoMaxDuration: 180,
        cameraType: ImagePicker.CameraType.back,
        videoQuality: ImagePicker.UIImagePickerControllerQualityType.High,
        videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
      });

      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }

      selectImagePickerVideo(
        res.assets[0],
        Platform.OS === 'ios' ? 'video_registrato.mov' : 'video_registrato.mp4',
      );
    } catch {
      setPickError(
        'Impossibile aprire la fotocamera. Riprova o scegli un video dalla galleria.',
      );
    }
  }, [selectImagePickerVideo]);

  const startAnalysis = useCallback(
    async (video: PickedVideo) => {
      stopAnalysisTimersAndHandles();
      canceledByUserRef.current = false;

      setScreen('analyzing');
      setAnalysisPhase('uploading');
      setUploadProgress(0);
      setJobSteps([]);
      setElapsedSec(0);
      setAnalysisError(null);
      setCurrentFileName(video.name);
      setShowTechDetails(false);
      setOpenedFromHistory(false);

      const startedAt = Date.now();
      timerRef.current = setInterval(() => {
        setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
      }, 1000);

      try {
        // Tutto automatico: prova i dati di rete più recenti e, se il segnale
        // non è credibile (video più vecchio), riprova da solo con gli anni
        // precedenti disponibili sul server.
        const datasetOrder = ['ce-2026', 'ce-2023', 'ce-2017'];
        let finalJob: JobResponse | null = null;
        let bestFallback: JobResponse | null = null;

        for (let attempt = 0; attempt < datasetOrder.length; attempt += 1) {
          const datasetId = datasetOrder[attempt];
          if (attempt > 0) {
            setAnalysisPhase('uploading');
            setUploadProgress(0);
            setJobSteps((prev) => [
              ...prev,
              {
                t: new Date().toLocaleTimeString('it-IT'),
                msg: `Nessuna data affidabile con i dati precedenti: provo automaticamente con i dati ${datasetId.replace('ce-', '')}…`,
              },
            ]);
          }

          const jobId = await uploadVideo(
            video.uri,
            video.name,
            video.mimeType,
            (fraction) => {
              if (!canceledByUserRef.current) {
                setUploadProgress(fraction);
              }
            },
            {
              webFile: video.webFile,
              datasetId,
              onCancelHandle: (handle) => {
                uploadHandleRef.current = handle;
              },
            },
          );

          if (canceledByUserRef.current) {
            return;
          }

          uploadHandleRef.current = null;
          setAnalysisPhase('polling');

          const abortController = new AbortController();
          pollAbortRef.current = abortController;

          const job = await pollJob(
            jobId,
            (j) => {
              if (!canceledByUserRef.current) {
                setJobSteps(j.steps || []);
              }
            },
            { signal: abortController.signal, intervalMs: 2500 },
          );

          if (canceledByUserRef.current) {
            return;
          }

          if (job.status === 'done' && job.result && isResultCredible(job.result)) {
            finalJob = job;
            break;
          }
          if (
            job.status === 'done' &&
            job.result &&
            (!bestFallback?.result ||
              (job.result.best?.correlation ?? 0) >
                (bestFallback.result.best?.correlation ?? 0))
          ) {
            bestFallback = job;
          }
          if (job.status === 'error' && attempt === 0) {
            // errore di estrazione (es. nessun ronzio): inutile riprovare altri anni
            finalJob = job;
            break;
          }
          finalJob = bestFallback ?? job;
        }

        if (!finalJob) {
          throw new Error('Analisi terminata senza un risultato utilizzabile.');
        }

        stopAnalysisTimersAndHandles();

        if (finalJob.status === 'done' && finalJob.result) {
          setCurrentResult(finalJob.result);
          setCurrentResultError(finalJob.error);
          await persistAnalysisResult(video, finalJob.result, finalJob.error);
          setScreen('result');
        } else {
          const errText =
            finalJob.error ||
            finalJob.warnings?.[0] ||
            'Analisi terminata senza un risultato utilizzabile.';
          setCurrentResult(finalJob.result);
          setCurrentResultError(errText);
          await persistAnalysisResult(video, finalJob.result, errText);
          setScreen('result');
        }
      } catch (err) {
        stopAnalysisTimersAndHandles();
        if (canceledByUserRef.current) {
          return;
        }
        if (err instanceof ApiError && err.code === 'CANCELLED') {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : 'Errore imprevisto durante l’analisi del video.';
        setAnalysisPhase('error');
        setAnalysisError(message);
      }
    },
    [persistAnalysisResult, stopAnalysisTimersAndHandles],
  );

  const cancelAnalysis = useCallback(async () => {
    canceledByUserRef.current = true;
    const uploadHandle = uploadHandleRef.current;
    stopAnalysisTimersAndHandles();
    if (uploadHandle) {
      try {
        await uploadHandle.cancel();
      } catch {
        // ignore cancellation cleanup errors
      }
    }
    setScreen('home');
  }, [stopAnalysisTimersAndHandles]);

  const handleOpenHistoryItem = useCallback((entry: HistoryEntry) => {
    setCurrentResult(entry.result);
    setCurrentResultError(entry.errorMessage ?? null);
    setCurrentFileName(entry.fileName);
    setShowTechDetails(false);
    setOpenedFromHistory(true);
    setScreen('result');
  }, []);

  const handleDeleteHistoryItem = useCallback(async (id: string) => {
    const next = await deleteHistoryItem(id);
    setHistory(next);
  }, []);

  const handleConfirmClearHistory = useCallback(async () => {
    await clearHistory();
    setHistory([]);
    setConfirmClearHistory(false);
  }, []);

  const handleVerifySettings = useCallback(async () => {
    setSettingsChecking(true);
    setSettingsFeedback(null);
    try {
      const savedUrl = await saveBackendUrl(backendUrlInput);
      setBackendUrlInput(savedUrl);
      const list = await pingDatasets(savedUrl);
      setDatasets(list);
      setServerStatus('connected');
      const names = list.map((d) => `${d.name} (${d.id})`).join(', ');
      setSettingsFeedback({
        ok: true,
        message:
          list.length > 0
            ? `Connessione riuscita. Dataset disponibili: ${names}.`
            : 'Connessione riuscita, ma nessun dataset configurato sul server.',
      });
    } catch (err) {
      setServerStatus('unreachable');
      const msg =
        err instanceof Error
          ? err.message
          : 'Impossibile raggiungere il server specificato.';
      setSettingsFeedback({
        ok: false,
        message: msg,
      });
    } finally {
      setSettingsChecking(false);
    }
  }, [backendUrlInput]);

  const handleSaveSettingsOnly = useCallback(async () => {
    const saved = await saveBackendUrl(backendUrlInput);
    setBackendUrlInput(saved);
    setSettingsFeedback({
      ok: true,
      message: `Indirizzo salvato: ${saved}`,
    });
    void checkServer(saved);
  }, [backendUrlInput, checkServer]);

  const renderHomeScreen = () => {
    const dotColor =
      serverStatus === 'connected'
        ? THEME.success
        : serverStatus === 'unreachable'
          ? THEME.danger
          : THEME.warning;

    const statusText =
      serverStatus === 'connected'
        ? 'Server collegato'
        : serverStatus === 'unreachable'
          ? 'Server non raggiungibile'
          : 'Verifica server...';

    return (
      <ScrollView
        style={styles.darkScreen}
        contentContainerStyle={styles.homeContent}
      >
        <View style={styles.heroBlock}>
          <Image
            source={require('./assets/icon.png')}
            style={styles.logoImage}
            accessibilityLabel="Logo ENF Ora"
          />
          <Text style={styles.heroTitle}>ENF Ora</Text>
          <Text style={styles.heroSubtitle}>
            Data i tuoi video dalla rete elettrica, gratis
          </Text>
        </View>

        <View style={styles.homeActions}>
          <AppButton
            title="Inizia"
            onPress={() => {
              setPickError(null);
              setScreen('pick');
            }}
          />
          <AppButton
            title="Cos'è l'ENF?"
            variant="secondary"
            onPress={() => setShowAbout((v) => !v)}
          />
        </View>

        {showAbout ? (
          <Card dark style={styles.aboutCard}>
            <Text style={styles.aboutTitle}>Cos'è l'ENF?</Text>
            <Text style={styles.aboutText}>
              La frequenza della rete elettrica (50 Hz in Europa) oscilla
              leggermente in continuazione, in modo unico e irripetibile. Queste
              oscillazioni restano registrate nei video: nello sfarfallio delle
              luci e nel ronzio di fondo. ENF Ora estrae questa firma (gli hertz)
              dal tuo video e la confronta con i dati ufficiali della rete per
              stimare quando è stato registrato: giorno, ora, minuti e secondi.
            </Text>
            <Text style={styles.aboutText}>
              Il risultato ha tre livelli: data confermata, stima incerta (con la
              confidenza sempre visibile) oppure segnale non utilizzabile, quando
              il video non contiene una firma leggibile. L'app non inventa mai
              una data.
            </Text>
          </Card>
        ) : null}

        <Text style={styles.privacyNote}>
          Privacy: il video scelto viene caricato sul server solo per l'analisi
          e cancellato subito dopo. Nessun account, nessun tracciamento.
        </Text>

        <Card dark style={styles.statusCard}>
          <View style={styles.statusRow}>
            <View style={styles.statusLeft}>
              <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
              <Text style={styles.statusText}>{statusText}</Text>
            </View>
            <Pressable
              onPress={() => void checkServer()}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.statusRefreshBtn,
                pressed && { opacity: 0.7 },
              ]}
            >
              <Text style={styles.statusRefreshText}>Aggiorna</Text>
            </Pressable>
          </View>
          {serverStatus === 'connected' && datasets.length > 0 ? (
            <Text style={styles.statusSubtext}>
              Archivio attivo: {datasets.find((d) => d.id === 'ce-2026')?.name ?? datasets[0].name}
            </Text>
          ) : null}
          {serverStatus === 'unreachable' ? (
            <Text style={styles.statusSubtext}>
              Controlla la connessione o verifica l'indirizzo del server in Impostazioni.
            </Text>
          ) : null}
        </Card>

        <View style={styles.homeActions}>
          <View style={styles.homeLinksRow}>
            <Pressable
              onPress={() => {
                setConfirmClearHistory(false);
                setScreen('history');
              }}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.homeLinkBtn,
                pressed && { opacity: 0.75 },
              ]}
            >
              <Text style={styles.homeLinkText}>
                Cronologia{history.length > 0 ? ` (${history.length})` : ''}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => {
                setSettingsFeedback(null);
                setScreen('settings');
              }}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.homeLinkBtn,
                pressed && { opacity: 0.75 },
              ]}
            >
              <Text style={styles.homeLinkText}>Impostazioni</Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    );
  };

  const renderPickScreen = () => {
    return (
      <View style={styles.screenRoot}>
        <ScreenHeader title="Scegli un video" onBack={() => setScreen('home')} />
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <Card>
            <Text style={styles.sectionTitle}>Seleziona la sorgente</Text>
            <Text style={styles.bodyText}>
              Puoi registrare ora con la fotocamera del telefono, scegliere un
              video già registrato in galleria oppure caricare un file. Per
              preservare il segnale ENF usa il video originale: 2–3 minuti,
              luce di rete accesa, telefono fermo.
            </Text>

            <View style={styles.stackGap}>
              <AppButton
                title="Registra ora con fotocamera"
                onPress={() => void recordFromCamera()}
              />
              <AppButton
                title="Dalla galleria"
                variant="secondary"
                onPress={() => void pickFromGallery()}
              />
              <AppButton
                title="Da file"
                variant="secondary"
                onPress={() => void pickWithDocumentPicker()}
              />
            </View>
          </Card>

          {pickError ? (
            <Card style={styles.errorBanner}>
              <Text style={styles.errorTitle}>Video non valido</Text>
              <Text style={styles.errorText}>{pickError}</Text>
            </Card>
          ) : null}

          {selectedVideo ? (
            <Card>
              <Text style={styles.sectionTitle}>Video selezionato</Text>
              <View style={styles.kvRow}>
                <Text style={styles.kvLabel}>Video</Text>
                <Text style={styles.kvValue} numberOfLines={2}>
                  {selectedVideo.name}
                </Text>
              </View>
              <View style={styles.kvRow}>
                <Text style={styles.kvLabel}>Dimensione</Text>
                <Text style={styles.kvValue}>
                  {formatBytes(selectedVideo.size)}
                </Text>
              </View>
              {selectedVideo.durationSec ? (
                <View style={styles.kvRow}>
                  <Text style={styles.kvLabel}>Durata</Text>
                  <Text style={styles.kvValue}>
                    {formatDuration(selectedVideo.durationSec)}
                  </Text>
                </View>
              ) : null}
            </Card>
          ) : (
            <Card>
              <Text style={styles.mutedText}>
                Nessun video selezionato. Formati supportati:{' '}
                {SUPPORTED_VIDEO_FORMATS_TEXT}.
              </Text>
            </Card>
          )}

          <AppButton
            title="Analizza"
            disabled={!selectedVideo}
            onPress={() => {
              if (selectedVideo) {
                void startAnalysis(selectedVideo);
              }
            }}
          />
        </ScrollView>
      </View>
    );
  };

  const renderAnalyzingScreen = () => {
    const recentSteps = jobSteps.slice(-3);
    // Live signal-quality traffic light: the backend reports the measured
    // SNR in its progress steps as soon as extraction finishes.
    const snrFromSteps = (() => {
      for (let i = jobSteps.length - 1; i >= 0; i -= 1) {
        const msg = jobSteps[i].msg;
        const m =
          msg.match(/SNR[^0-9]*([0-9]+(?:\.[0-9]+)?)\s*dB/i) ||
          msg.match(/prominence\s*([0-9]+(?:\.[0-9]+)?)\s*dB/i);
        if (m) {
          return Number(m[1]);
        }
      }
      return null;
    })();

    return (
      <View style={styles.screenRoot}>
        <ScreenHeader title="Analisi in corso" />
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <Card>
            <Text style={styles.sectionTitle} numberOfLines={2}>
              {currentFileName || 'Video selezionato'}
            </Text>

            {analysisPhase === 'uploading' ? (
              <View style={styles.analyzingBlock}>
                <ProgressBar
                  progress={uploadProgress}
                  label="Caricamento sul server"
                />
                <Text style={styles.mutedText}>
                  Tempo trascorso: {formatElapsed(elapsedSec)}
                </Text>
              </View>
            ) : null}

            {analysisPhase === 'polling' ? (
              <View style={styles.analyzingBlock}>
                <View style={styles.spinnerRow}>
                  <ActivityIndicator size="large" color={THEME.primary} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.pollingHeadline}>
                      Elaborazione ENF sul server...
                    </Text>
                    <Text style={styles.mutedText}>
                      Tempo trascorso: {formatElapsed(elapsedSec)}
                    </Text>
                  </View>
                </View>

                <SignalTrafficLight snrDb={snrFromSteps} />

                {recentSteps.length > 0 ? (
                  <View style={styles.stepsBox}>
                    <Text style={styles.stepsTitle}>Ultimi passaggi</Text>
                    {recentSteps.map((step, index) => (
                      <Text key={`${step.t}-${index}`} style={styles.stepItem}>
                        • {step.msg}
                      </Text>
                    ))}
                  </View>
                ) : (
                  <Text style={styles.mutedText}>
                    In attesa dei primi passaggi di estrazione dal server...
                  </Text>
                )}
              </View>
            ) : null}

            {analysisPhase === 'error' ? (
              <View style={styles.analyzingBlock}>
                <View style={styles.errorBoxInner}>
                  <Text style={styles.errorTitle}>Errore di analisi</Text>
                  <Text style={styles.errorText}>
                    {analysisError ||
                      'Si è verificato un errore di comunicazione con il server.'}
                  </Text>
                </View>
                <View style={styles.stackGap}>
                  {selectedVideo ? (
                    <AppButton
                      title="Riprova"
                      onPress={() => void startAnalysis(selectedVideo)}
                    />
                  ) : null}
                  <AppButton
                    title="Scegli un altro video"
                    variant="secondary"
                    onPress={() => setScreen('pick')}
                  />
                  <AppButton
                    title="Torna alla home"
                    variant="ghost"
                    onPress={() => setScreen('home')}
                  />
                </View>
              </View>
            ) : null}
          </Card>

          {analysisPhase !== 'error' ? (
            <AppButton
              title="Annulla"
              variant="secondary"
              onPress={() => void cancelAnalysis()}
            />
          ) : null}
        </ScrollView>
      </View>
    );
  };

  const renderTechnicalDetails = (result: AnalysisResult) => {
    const candidates = result.candidates?.slice(0, 5) ?? [];

    return (
      <Card>
        <Pressable
          onPress={() => setShowTechDetails((prev) => !prev)}
          accessibilityRole="button"
          style={styles.expandHeader}
        >
          <Text style={styles.sectionTitle}>Dettagli tecnici (hertz)</Text>
          <Text style={styles.expandToggle}>
            {showTechDetails ? 'Nascondi ▲' : 'Mostra ▼'}
          </Text>
        </Pressable>

        {showTechDetails ? (
          <View style={styles.techContent}>
            <View style={styles.kvRow}>
              <Text style={styles.kvLabel}>Modalità rilevata</Text>
              <Text style={styles.kvValue}>
                {translateModality(result.modality)}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvLabel}>Frequenza nominale</Text>
              <Text style={styles.kvValue}>{result.nominal_hz} Hz</Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvLabel}>Rapporto SNR</Text>
              <Text style={styles.kvValue}>
                {Number.isFinite(result.extracted?.snr_db)
                  ? `${result.extracted.snr_db.toFixed(1)} dB`
                  : 'N/D'}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvLabel}>Dataset</Text>
              <Text style={styles.kvValue}>
                {result.dataset?.name} ({result.dataset?.region})
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvLabel}>Video</Text>
              <Text style={styles.kvValue}>
                {result.media.width}×{result.media.height},{' '}
                {result.media.fps.toFixed(1)} fps,{' '}
                {formatDuration(result.media.duration_s)} (
                {result.media.has_audio ? 'con audio' : 'senza audio'})
              </Text>
            </View>

            {result.segment ? (
              <View style={styles.segmentBox}>
                <Text style={styles.segmentText}>
                  Segmento analizzato: da {result.segment.start_s.toFixed(0)}s a{' '}
                  {result.segment.end_s.toFixed(0)}s, finestre coerenti{' '}
                  {result.segment.consensus}
                </Text>
              </View>
            ) : null}

            <View style={styles.subSection}>
              <Text style={styles.subSectionTitle}>Traccia ENF estratta</Text>
              <BarChart
                values={result.extracted?.enf ?? []}
                matchedReference={result.matched_reference}
                nominalHz={result.nominal_hz}
              />
            </View>

            {candidates.length > 0 ? (
              <View style={styles.subSection}>
                <Text style={styles.subSectionTitle}>
                  Migliori candidati (top {candidates.length})
                </Text>
                {candidates.map((cand, idx) => (
                  <View key={`${cand.start_epoch}-${idx}`} style={styles.candRow}>
                    <Text style={styles.candRank}>#{idx + 1}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.candDate}>{cand.start.utc}</Text>
                      <Text style={styles.candMetrics}>
                        Corr {cand.correlation.toFixed(3)} · RMSE{' '}
                        {formatRmseMhz(cand.rmse_hz)}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {result.warnings && result.warnings.length > 0 ? (
              <View style={styles.subSection}>
                <Text style={styles.subSectionTitle}>Avvisi</Text>
                {result.warnings.map((w, idx) => (
                  <Text key={idx} style={styles.warningItem}>
                    • {w}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </Card>
    );
  };

  const renderResultScreen = () => {
    const credible = isResultCredible(currentResult);
    const best = getBestCandidate(currentResult);

    if (credible && currentResult && best) {
      const band = getResultBand(currentResult);
      const quality = signalQuality(currentResult);
      const conf = translateConfidence(currentResult.confidence_label, true);
      const formattedLocal = formatItalianDateTime(
        best.start.utc,
        best.start.local,
      );

      return (
        <View style={styles.screenRoot}>
          <ScreenHeader
            title="Risultato analisi"
            onBack={() => setScreen(openedFromHistory ? 'history' : 'home')}
          />
          <ScrollView contentContainerStyle={styles.scrollContent}>
            <Card dark style={styles.resultHeroCard}>
              <Text style={styles.resultOverline}>Registrato il</Text>
              <Text style={styles.resultBigDate}>{formattedLocal}</Text>
              <Text style={styles.resultUtc}>UTC: {best.start.utc}</Text>

              <View style={styles.resultBadgeRow}>
                <Badge
                  label={
                    band === 'confirmed'
                      ? 'Data confermata'
                      : 'Stima incerta, non una data verificata'
                  }
                  tone={band === 'confirmed' ? 'high' : 'medium'}
                />
                <Badge label={`Affidabilità: ${conf.text}`} tone={conf.tone} />
              </View>

              {band === 'uncertain' ? (
                <View style={styles.ambiguousBox}>
                  <Text style={styles.ambiguousText}>
                    Stima incerta: la confidenza è visibile qui sotto. Verifica
                    con altri elementi prima di usarla come prova.
                  </Text>
                </View>
              ) : null}

              <View style={styles.qualityBlock}>
                <SignalTrafficLight
                  snrDb={currentResult.extracted?.snr_db ?? null}
                  dark
                />
                <Text style={styles.qualityLabel}>
                  Qualità complessiva: {Math.round(quality * 100)}%
                </Text>
                <ProgressBar progress={quality} />
                <Text style={styles.qualitySub}>
                  SNR {currentResult.extracted?.snr_db?.toFixed(1) ?? '—'} dB ·
                  finestre coerenti {currentResult.segment?.consensus ?? 0}
                </Text>
              </View>

              <View style={styles.metricsGrid}>
                <View style={styles.metricBox}>
                  <Text style={styles.metricLabel}>Correlazione</Text>
                  <Text style={styles.metricValue}>
                    {best.correlation.toFixed(3)}
                  </Text>
                </View>
                <View style={styles.metricBox}>
                  <Text style={styles.metricLabel}>RMSE</Text>
                  <Text style={styles.metricValue}>
                    {formatRmseMhz(best.rmse_hz)}
                  </Text>
                </View>
              </View>

              {currentResult.ambiguous ? (
                <View style={styles.ambiguousBox}>
                  <Text style={styles.ambiguousText}>
                    Risultato potenzialmente ambiguo: controlla gli altri
                    candidati nei dettagli tecnici.
                  </Text>
                </View>
              ) : null}
            </Card>

            {currentFileName ? (
              <Text style={styles.fileCaption}>File: {currentFileName}</Text>
            ) : null}

            {renderTechnicalDetails(currentResult)}

            <View style={styles.stackGap}>
              <AppButton
                title="Nuova analisi"
                onPress={() => {
                  setPickError(null);
                  setScreen('pick');
                }}
              />
              <AppButton
                title="Salva in cronologia"
                variant="secondary"
                onPress={() => setScreen('home')}
              />
            </View>
          </ScrollView>
        </View>
      );
    }

    // Not credible or error state
    const reasonText = mapNoSignalReason(currentResult, currentResultError);
    const bestMeasured = getBestCandidate(currentResult);

    return (
      <View style={styles.screenRoot}>
        <ScreenHeader
          title="Esito analisi"
          onBack={() => setScreen(openedFromHistory ? 'history' : 'home')}
        />
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <Card style={styles.noSignalCard}>
            <Badge label="Non stimabile" tone="neutral" />
            <Text style={styles.noSignalTitle}>Segnale ENF non utilizzabile</Text>
            <Text style={styles.bodyText}>{reasonText}</Text>

            {currentResult && bestMeasured ? (
              <View style={styles.measuredPillRow}>
                <Text style={styles.measuredPillText}>
                  Correlazione misurata: {bestMeasured.correlation.toFixed(3)} ·
                  SNR: {currentResult.extracted?.snr_db?.toFixed(1) ?? 'N/D'} dB
                </Text>
              </View>
            ) : null}
          </Card>

          <Card>
            <Text style={styles.sectionTitle}>
              Consigli per una registrazione valida
            </Text>
            <View style={styles.tipsList}>
              <Text style={styles.tipItem}>
                • Registra al chiuso con luci collegate alla rete elettrica
                accese.
              </Text>
              <Text style={styles.tipItem}>
                • Registra almeno 60–120 secondi continui.
              </Text>
              <Text style={styles.tipItem}>
                • Tieni il telefono fermo su un supporto.
              </Text>
              <Text style={styles.tipItem}>
                • Riduci i rumori ambientali (silenzio o poche voci).
              </Text>
              <Text style={styles.tipItem}>
                • Usa il file originale, non compresso da WhatsApp o social.
              </Text>
            </View>
          </Card>

          {currentResult ? renderTechnicalDetails(currentResult) : null}

          <View style={styles.stackGap}>
            <AppButton
              title="Prova un altro video"
              onPress={() => {
                setPickError(null);
                setScreen('pick');
              }}
            />
            <AppButton
              title="Torna alla home"
              variant="secondary"
              onPress={() => setScreen('home')}
            />
          </View>
        </ScrollView>
      </View>
    );
  };

  const renderHistoryScreen = () => {
    return (
      <View style={styles.screenRoot}>
        <ScreenHeader
          title="Cronologia"
          onBack={() => setScreen('home')}
          rightSlot={
            history.length > 0 ? (
              <Pressable
                onPress={() => setConfirmClearHistory(true)}
                accessibilityRole="button"
                style={styles.headerActionBtn}
              >
                <Text style={styles.headerActionText}>Svuota</Text>
              </Pressable>
            ) : undefined
          }
        />
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {confirmClearHistory ? (
            <Card style={styles.errorBanner}>
              <Text style={styles.errorTitle}>Svuota cronologia</Text>
              <Text style={styles.errorText}>
                Vuoi eliminare tutte le analisi salvate sul dispositivo?
              </Text>
              <View style={styles.confirmRow}>
                <AppButton
                  title="Svuota cronologia"
                  variant="danger"
                  onPress={() => void handleConfirmClearHistory()}
                  style={{ flex: 1 }}
                />
                <AppButton
                  title="Annulla"
                  variant="secondary"
                  onPress={() => setConfirmClearHistory(false)}
                  style={{ flex: 1 }}
                />
              </View>
            </Card>
          ) : null}

          {history.length === 0 ? (
            <Card>
              <Text style={styles.sectionTitle}>Nessuna analisi salvata</Text>
              <Text style={styles.bodyText}>
                I risultati delle tue analisi video verranno salvati qui
                automaticamente.
              </Text>
              <AppButton
                title="Scegli un video"
                onPress={() => {
                  setPickError(null);
                  setScreen('pick');
                }}
                style={{ marginTop: 12 }}
              />
            </Card>
          ) : (
            <>
              {history.map((entry) => {
                const conf = translateConfidence(
                  entry.confidenceLabel,
                  entry.credible,
                );
                return (
                  <Pressable
                    key={entry.id}
                    onPress={() => handleOpenHistoryItem(entry)}
                    onLongPress={() => void handleDeleteHistoryItem(entry.id)}
                    accessibilityRole="button"
                  >
                    <Card style={styles.historyCard}>
                      <View style={styles.historyTopRow}>
                        <Text style={styles.historyFile} numberOfLines={1}>
                          {entry.fileName}
                        </Text>
                        <Badge label={conf.text} tone={conf.tone} />
                      </View>
                      <Text style={styles.historyEstimate}>
                        {entry.credible && entry.estimatedLocal
                          ? entry.estimatedLocal
                          : 'non stimabile'}
                      </Text>
                      <View style={styles.historyBottomRow}>
                        <Text style={styles.historyDate}>
                          Analizzato: {formatItalianShortDate(entry.analyzedAtIso)}
                        </Text>
                        <Pressable
                          onPress={() => void handleDeleteHistoryItem(entry.id)}
                          accessibilityRole="button"
                          hitSlop={8}
                          style={styles.deleteItemBtn}
                        >
                          <Text style={styles.deleteItemText}>Elimina</Text>
                        </Pressable>
                      </View>
                    </Card>
                  </Pressable>
                );
              })}

              {!confirmClearHistory ? (
                <AppButton
                  title="Svuota cronologia"
                  variant="ghost"
                  onPress={() => setConfirmClearHistory(true)}
                />
              ) : null}
            </>
          )}
        </ScrollView>
      </View>
    );
  };

  const renderSettingsScreen = () => {
    return (
      <View style={styles.screenRoot}>
        <ScreenHeader title="Impostazioni" onBack={() => setScreen('home')} />
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <Card>
            <Text style={styles.sectionTitle}>Indirizzo del server ENF</Text>
            <Text style={styles.bodyText}>
              Inserisci l’URL del backend di analisi ENF.
            </Text>

            <TextInput
              value={backendUrlInput}
              onChangeText={setBackendUrlInput}
              placeholder={DEFAULT_BACKEND_URL}
              placeholderTextColor="#94a3b8"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={styles.urlInput}
            />

            <View style={styles.stackGap}>
              <AppButton
                title={
                  settingsChecking
                    ? 'Verifica in corso...'
                    : 'Verifica connessione'
                }
                disabled={settingsChecking}
                onPress={() => void handleVerifySettings()}
              />
              <AppButton
                title="Salva"
                variant="secondary"
                disabled={settingsChecking}
                onPress={() => void handleSaveSettingsOnly()}
              />
            </View>

            {settingsFeedback ? (
              <View
                style={[
                  styles.feedbackBox,
                  settingsFeedback.ok ? styles.feedbackOk : styles.feedbackErr,
                ]}
              >
                <Text
                  style={[
                    styles.feedbackText,
                    settingsFeedback.ok
                      ? styles.feedbackOkText
                      : styles.feedbackErrText,
                  ]}
                >
                  {settingsFeedback.message}
                </Text>
              </View>
            ) : null}
          </Card>

          <Card>
            <Text style={styles.sectionTitle}>Nota di configurazione</Text>
            <Text style={styles.bodyText}>
              Per l'uso reale il server deve essere pubblicato online (HTTPS). In
              sviluppo usa l'indirizzo del tuo computer sulla stessa rete Wi-Fi,
              es. http://192.168.1.10:8000.
            </Text>
          </Card>
        </ScrollView>
      </View>
    );
  };

  return (
    <SafeAreaView
      style={[
        styles.safeArea,
        screen === 'home' ? styles.safeAreaDark : styles.safeAreaLight,
      ]}
    >
      <StatusBar style="light" backgroundColor={THEME.navy} />
      {screen === 'home' && renderHomeScreen()}
      {screen === 'pick' && renderPickScreen()}
      {screen === 'analyzing' && renderAnalyzingScreen()}
      {screen === 'result' && renderResultScreen()}
      {screen === 'history' && renderHistoryScreen()}
      {screen === 'settings' && renderSettingsScreen()}
    </SafeAreaView>
  );
}

const androidTopPad =
  Platform.OS === 'android' ? RNStatusBar.currentHeight ?? 0 : 0;

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    paddingTop: androidTopPad,
  },
  safeAreaDark: {
    backgroundColor: THEME.navy,
  },
  safeAreaLight: {
    backgroundColor: THEME.navy,
  },
  screenRoot: {
    flex: 1,
    backgroundColor: THEME.background,
  },
  darkScreen: {
    flex: 1,
    backgroundColor: THEME.navy,
  },
  homeContent: {
    padding: 20,
    paddingTop: 32,
    paddingBottom: 36,
    gap: 20,
    maxWidth: 600,
    width: '100%',
    alignSelf: 'center',
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 36,
    gap: 14,
    maxWidth: 640,
    width: '100%',
    alignSelf: 'center',
  },
  heroBlock: {
    gap: 12,
    alignItems: 'flex-start',
  },
  logoImage: {
    width: 96,
    height: 96,
    borderRadius: 22,
  },
  aboutCard: {
    gap: 8,
  },
  aboutTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: THEME.textOnDark,
  },
  aboutText: {
    fontSize: 14,
    lineHeight: 21,
    color: THEME.textOnDarkMuted,
  },
  privacyNote: {
    fontSize: 12,
    lineHeight: 17,
    color: THEME.textOnDarkMuted,
    textAlign: 'center',
  },
  qualityBlock: {
    gap: 6,
    marginTop: 6,
  },
  qualityLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: THEME.textOnDark,
  },
  qualitySub: {
    fontSize: 12,
    color: THEME.textOnDarkMuted,
  },
  brandPill: {
    alignSelf: 'flex-start',
    backgroundColor: THEME.navyLight,
    borderWidth: 1,
    borderColor: THEME.navyBorder,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  brandPillText: {
    color: '#93c5fd',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  heroTitle: {
    fontSize: 32,
    fontWeight: '800',
    color: THEME.textOnDark,
    letterSpacing: -0.4,
  },
  heroSubtitle: {
    fontSize: 16,
    lineHeight: 24,
    color: THEME.textOnDarkMuted,
  },
  statusCard: {
    gap: 6,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  statusLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
  },
  statusDot: {
    width: 11,
    height: 11,
    borderRadius: 999,
  },
  statusText: {
    fontSize: 15,
    fontWeight: '700',
    color: THEME.textOnDark,
  },
  statusSubtext: {
    fontSize: 13,
    color: THEME.textOnDarkMuted,
    lineHeight: 18,
  },
  statusRefreshBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: THEME.navy,
    borderWidth: 1,
    borderColor: THEME.navyBorder,
  },
  statusRefreshText: {
    color: '#93c5fd',
    fontSize: 13,
    fontWeight: '600',
  },
  homeActions: {
    gap: 14,
    marginTop: 4,
  },
  homeLinksRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
  },
  homeLinkBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: 12,
    backgroundColor: THEME.navyLight,
    borderWidth: 1,
    borderColor: THEME.navyBorder,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  homeLinkText: {
    color: '#e2e8f0',
    fontSize: 15,
    fontWeight: '600',
  },
  sectionTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: THEME.text,
    marginBottom: 6,
  },
  bodyText: {
    fontSize: 15,
    lineHeight: 22,
    color: THEME.textMuted,
  },
  mutedText: {
    fontSize: 14,
    lineHeight: 20,
    color: THEME.textMuted,
  },
  stackGap: {
    gap: 10,
    marginTop: 12,
  },
  kvRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: THEME.borderLight,
  },
  kvLabel: {
    fontSize: 14,
    color: THEME.textMuted,
    fontWeight: '600',
  },
  kvValue: {
    fontSize: 14,
    color: THEME.text,
    fontWeight: '600',
    textAlign: 'right',
    flex: 1,
  },
  errorBanner: {
    borderColor: '#fca5a5',
    backgroundColor: THEME.dangerBg,
  },
  errorBoxInner: {
    padding: 12,
    borderRadius: 12,
    backgroundColor: THEME.dangerBg,
    borderWidth: 1,
    borderColor: '#fca5a5',
  },
  errorTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: THEME.dangerText,
    marginBottom: 4,
  },
  errorText: {
    fontSize: 14,
    lineHeight: 20,
    color: THEME.dangerText,
  },
  analyzingBlock: {
    marginTop: 10,
    gap: 14,
  },
  spinnerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  pollingHeadline: {
    fontSize: 16,
    fontWeight: '700',
    color: THEME.text,
    marginBottom: 2,
  },
  stepsBox: {
    backgroundColor: '#f8fafc',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: THEME.borderLight,
    gap: 6,
  },
  stepsTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: THEME.textMuted,
    textTransform: 'uppercase',
  },
  stepItem: {
    fontSize: 14,
    lineHeight: 20,
    color: THEME.text,
  },
  resultHeroCard: {
    gap: 8,
  },
  resultOverline: {
    fontSize: 13,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    color: '#93c5fd',
  },
  resultBigDate: {
    fontSize: 25,
    lineHeight: 32,
    fontWeight: '800',
    color: '#ffffff',
    textTransform: 'capitalize',
  },
  resultUtc: {
    fontSize: 13,
    color: THEME.textOnDarkMuted,
    fontVariant: ['tabular-nums'],
  },
  resultBadgeRow: {
    marginTop: 6,
  },
  metricsGrid: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 10,
  },
  metricBox: {
    flex: 1,
    backgroundColor: THEME.navy,
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: THEME.navyBorder,
  },
  metricLabel: {
    fontSize: 12,
    color: THEME.textOnDarkMuted,
    marginBottom: 2,
  },
  metricValue: {
    fontSize: 18,
    fontWeight: '800',
    color: '#ffffff',
    fontVariant: ['tabular-nums'],
  },
  ambiguousBox: {
    marginTop: 8,
    padding: 10,
    borderRadius: 10,
    backgroundColor: THEME.warningBg,
  },
  ambiguousText: {
    fontSize: 13,
    fontWeight: '600',
    color: THEME.warningText,
  },
  fileCaption: {
    fontSize: 13,
    color: THEME.textMuted,
    paddingHorizontal: 4,
  },
  expandHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  expandToggle: {
    fontSize: 13,
    fontWeight: '700',
    color: THEME.primary,
  },
  techContent: {
    marginTop: 10,
    gap: 6,
  },
  segmentBox: {
    marginTop: 8,
    padding: 10,
    borderRadius: 10,
    backgroundColor: THEME.primarySoft,
  },
  segmentText: {
    fontSize: 13,
    color: THEME.navy,
    fontWeight: '600',
  },
  subSection: {
    marginTop: 12,
    gap: 6,
  },
  subSectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: THEME.text,
  },
  candRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: THEME.borderLight,
  },
  candRank: {
    fontSize: 13,
    fontWeight: '800',
    color: THEME.primary,
    width: 24,
  },
  candDate: {
    fontSize: 13,
    fontWeight: '600',
    color: THEME.text,
    fontVariant: ['tabular-nums'],
  },
  candMetrics: {
    fontSize: 12,
    color: THEME.textMuted,
    fontVariant: ['tabular-nums'],
  },
  warningItem: {
    fontSize: 13,
    lineHeight: 19,
    color: THEME.warningText,
  },
  noSignalCard: {
    gap: 10,
  },
  noSignalTitle: {
    fontSize: 22,
    fontWeight: '800',
    color: THEME.text,
  },
  measuredPillRow: {
    backgroundColor: '#f8fafc',
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: THEME.borderLight,
  },
  measuredPillText: {
    fontSize: 13,
    color: THEME.textMuted,
    fontVariant: ['tabular-nums'],
  },
  tipsList: {
    gap: 8,
    marginTop: 4,
  },
  tipItem: {
    fontSize: 14,
    lineHeight: 20,
    color: THEME.text,
  },
  headerActionBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: THEME.navyLight,
    borderWidth: 1,
    borderColor: THEME.navyBorder,
    justifyContent: 'center',
  },
  headerActionText: {
    color: '#fca5a5',
    fontSize: 13,
    fontWeight: '700',
  },
  confirmRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 10,
  },
  historyCard: {
    gap: 6,
  },
  historyTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
  },
  historyFile: {
    fontSize: 15,
    fontWeight: '700',
    color: THEME.text,
    flex: 1,
  },
  historyEstimate: {
    fontSize: 15,
    fontWeight: '600',
    color: THEME.navy,
    textTransform: 'capitalize',
  },
  historyBottomRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 2,
  },
  historyDate: {
    fontSize: 12,
    color: THEME.textMuted,
  },
  deleteItemBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    backgroundColor: THEME.dangerBg,
  },
  deleteItemText: {
    fontSize: 12,
    fontWeight: '700',
    color: THEME.dangerText,
  },
  urlInput: {
    marginTop: 12,
    borderWidth: 1.5,
    borderColor: THEME.border,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    color: THEME.text,
    backgroundColor: '#f8fafc',
  },
  feedbackBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
  },
  feedbackOk: {
    backgroundColor: THEME.successBg,
    borderColor: '#86efac',
  },
  feedbackErr: {
    backgroundColor: THEME.dangerBg,
    borderColor: '#fca5a5',
  },
  feedbackText: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '600',
  },
  feedbackOkText: {
    color: THEME.successText,
  },
  feedbackErrText: {
    color: THEME.dangerText,
  },
});
