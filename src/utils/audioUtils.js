// ─── Audio utility helpers ────────────────────────────────────────────────────
// Browser-only helpers (used exclusively by MicrophoneStreamer on web).

/**
 * Returns the best MIME type the current browser supports for recording.
 * Preference order: webm/opus > webm > ogg/opus > ogg > mp4 > browser default.
 */
export function getSupportedMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/mp4',
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return ''; // Let the browser decide
}

/**
 * Returns getUserMedia audio constraints tuned for speech on mobile.
 * Mono, echo-cancelled, noise-suppressed — minimises bandwidth and
 * reduces background interference before the audio reaches the backend.
 */
export function getAudioConstraints() {
  return {
    audio: {
      channelCount:       1,
      echoCancellation:   true,
      noiseSuppression:   true,
      autoGainControl:    true,
      // sampleRate intentionally omitted — browser honours what hardware supports;
      // forcing 16 kHz can cause getUserMedia to fail on some iOS versions.
    },
    video: false,
  };
}

/**
 * Derives a WebSocket URL from an HTTP base URL and a path suffix.
 * e.g. deriveWsUrl('http://10.0.0.1:8000/api/v1', '/ws/audio')
 *   => 'ws://10.0.0.1:8000/ws/audio'
 */
export function deriveWsUrl(httpBaseUrl, wsPath = '/ws/audio') {
  try {
    const url = new URL(httpBaseUrl);
    const wsProtocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProtocol}//${url.host}${wsPath}`;
  } catch {
    console.error('[audioUtils] Could not parse BASE_URL:', httpBaseUrl);
    return null;
  }
}

/**
 * Human-readable byte size string for debug logs.
 */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}
