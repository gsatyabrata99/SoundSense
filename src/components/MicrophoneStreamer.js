/**
 * MicrophoneStreamer
 * ─────────────────
 * Continuously captures microphone audio and streams it to the backend.
 * Starts automatically on mount; stops and cleans up on unmount.
 *
 * Platform behaviour:
 *   iOS / Android  →  expo-av Audio.Recording, segment loop (record N ms → send → repeat)
 *   Web (browser)  →  MediaRecorder API with timeslice
 *
 * Props
 * ─────
 * protocol        'websocket' | 'http'              Default: 'websocket'
 * wsUrl           string  WebSocket endpoint URL    Default: derived from BASE_URL
 * httpUrl         string  HTTP POST endpoint URL    Default: BASE_URL + '/audio/stream'
 * chunkDurationMs number  ms per chunk              Default: 250 (web) / 500 (native)
 * testMode        boolean Show live debug panel     Default: false
 * onError         (msg: string) => void
 * onStatusChange  (status: string) => void
 *   status values: 'idle' | 'requesting_permission' | 'connecting' |
 *                  'streaming' | 'reconnecting' | 'error'
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { View, Text, StyleSheet, Platform } from 'react-native';
// expo-av is loaded lazily inside MicrophoneStreamerNative so a missing native
// module (e.g. Expo Go + canary SDK) doesn't crash the whole app on import.
import { BASE_URL } from '../config';
import {
  getSupportedMimeType,
  getAudioConstraints,
  deriveWsUrl,
  formatBytes,
} from '../utils/audioUtils';

// ─── Shared constants ─────────────────────────────────────────────────────────

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS  = 30_000;
const HTTP_TIMEOUT_MS   = 5_000;

// NATIVE_RECORDING_OPTIONS is built lazily in loadExpoAv() below.

// ─── Router ───────────────────────────────────────────────────────────────────

export default function MicrophoneStreamer(props) {
  if (Platform.OS === 'web') {
    return <MicrophoneStreamerWeb {...props} />;
  }
  return <MicrophoneStreamerNative {...props} />;
}

// ─── Native implementation (expo-av) ─────────────────────────────────────────

function MicrophoneStreamerNative({
  protocol        = 'websocket',
  wsUrl,
  httpUrl,
  chunkDurationMs = 500,   // larger default on native — segment loop has overhead
  testMode        = false,
  onError,
  onStatusChange,
}) {
  const [status,    setStatus]    = useState('idle');
  const [errorMsg,  setErrorMsg]  = useState(null);
  const [debugInfo, setDebugInfo] = useState({ chunksSent: 0, lastChunkSize: 0, lastChunkTime: null });

  const cancelledRef      = useRef(false);
  const wsRef             = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectDelayRef = useRef(RECONNECT_BASE_MS);
  const chunkSeqRef       = useRef(0);

  const resolvedWsUrl   = wsUrl   || deriveWsUrl(BASE_URL, '/ws/audio');
  const resolvedHttpUrl = httpUrl || `${BASE_URL}/audio/stream`;

  // ── Helpers ───────────────────────────────────────────────────────────────
  const updateStatus = useCallback((s) => {
    if (cancelledRef.current) return;
    setStatus(s);
    onStatusChange?.(s);
    console.log(`[MicrophoneStreamer/native] status → ${s}`);
  }, [onStatusChange]);

  const failWith = useCallback((msg) => {
    if (cancelledRef.current) return;
    setErrorMsg(msg);
    updateStatus('error');
    onError?.(msg);
    console.error(`[MicrophoneStreamer/native] error: ${msg}`);
  }, [updateStatus, onError]);

  // ── WebSocket ─────────────────────────────────────────────────────────────
  const scheduleReconnect = useCallback(() => {
    if (cancelledRef.current) return;
    const delay = reconnectDelayRef.current;
    reconnectDelayRef.current = Math.min(delay * 2, RECONNECT_MAX_MS);
    updateStatus('reconnecting');
    reconnectTimerRef.current = setTimeout(() => {
      if (!cancelledRef.current) connectWebSocket();
    }, delay);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connectWebSocket = useCallback(() => {
    if (cancelledRef.current || !resolvedWsUrl) return;
    updateStatus('connecting');
    // Note: no ws.binaryType on React Native — RN WebSocket handles blobs natively
    const ws = new WebSocket(resolvedWsUrl);
    wsRef.current = ws;
    ws.onopen  = () => {
      if (cancelledRef.current) return;
      reconnectDelayRef.current = RECONNECT_BASE_MS;
      updateStatus('streaming');
      console.log('[MicrophoneStreamer/native] WS connected');
    };
    ws.onclose = () => {
      if (cancelledRef.current) return;
      console.warn('[MicrophoneStreamer/native] WS closed, reconnecting…');
      scheduleReconnect();
    };
    ws.onerror = (e) => console.warn('[MicrophoneStreamer/native] WS error:', e);
  }, [resolvedWsUrl, updateStatus, scheduleReconnect]);

  // ── Send one recorded file segment ────────────────────────────────────────
  const sendSegment = useCallback(async (uri) => {
    try {
      const seq = chunkSeqRef.current++;

      if (protocol === 'websocket') {
        // Read the WAV file as a base64 string then convert to ArrayBuffer —
        // ws.send({ uri, type, name }) does NOT reliably send file contents in RN.
        const ws = wsRef.current;
        if (ws?.readyState === WebSocket.OPEN) {
          const FileSystem = require('expo-file-system');
          const b64 = await FileSystem.readAsStringAsync(uri, {
            encoding: FileSystem.EncodingType.Base64,
          });
          // Decode base64 → Uint8Array → ArrayBuffer
          const binary = atob(b64);
          const buf = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i);
          ws.send(buf.buffer);
          console.log(`[MicrophoneStreamer/native] WS chunk #${seq} sent (${buf.length} bytes)`);
          setDebugInfo(d => ({ ...d, chunksSent: d.chunksSent + 1, lastChunkTime: Date.now() }));
        }
      } else {
        // HTTP — use FormData with the file URI (standard RN file-upload pattern)
        const formData = new FormData();
        formData.append('audio', { uri, type: 'audio/wav', name: `chunk_${seq}.wav` });
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
        fetch(resolvedHttpUrl, {
          method:  'POST',
          headers: { 'X-Chunk-Seq': String(seq), 'X-Chunk-Duration': String(chunkDurationMs) },
          body:    formData,
          signal:  controller.signal,
        })
          .then(() => {
            console.log(`[MicrophoneStreamer/native] HTTP chunk #${seq} sent`);
            setDebugInfo(d => ({ ...d, chunksSent: d.chunksSent + 1, lastChunkTime: Date.now() }));
          })
          .catch(e => { if (e.name !== 'AbortError') console.warn('[MicrophoneStreamer/native] POST failed:', e.message); })
          .finally(() => clearTimeout(t));
      }
    } catch (err) {
      console.warn('[MicrophoneStreamer/native] sendSegment error:', err.message);
    }
  }, [protocol, resolvedHttpUrl, chunkDurationMs]);

  // ── Main recording loop ───────────────────────────────────────────────────
  useEffect(() => {
    cancelledRef.current = false;

    async function run() {
      // 0. Lazy-load expo-av — if the native module is missing (Expo Go + canary SDK)
      //    we show a clear message instead of crashing the whole app.
      let Audio, recordingOptions;
      try {
        const expoAv = require('expo-av');
        Audio = expoAv.Audio;
        // LINEAR PCM produces standard WAV files that the backend can decode
        // directly. HIGH_QUALITY (M4A/AAC) produces a format that React Native's
        // WebSocket cannot send as proper binary over ws.send().
        recordingOptions = {
          android: {
            extension: '.wav',
            outputFormat: Audio.AndroidOutputFormat.DEFAULT,
            audioEncoder: Audio.AndroidAudioEncoder.DEFAULT,
            sampleRate: 16000,
            numberOfChannels: 1,
            bitRate: 256000,
          },
          ios: {
            extension: '.wav',
            outputFormat: Audio.IOSOutputFormat.LINEARPCM,
            audioQuality: Audio.IOSAudioQuality.HIGH,
            sampleRate: 16000,
            numberOfChannels: 1,
            linearPCMBitDepth: 16,
            linearPCMIsBigEndian: false,
            linearPCMIsFloat: false,
          },
          web: {
            mimeType: 'audio/webm',
            bitsPerSecond: 128000,
          },
        };
      } catch (e) {
        failWith(
          'Native mic module unavailable in Expo Go.\n' +
          'Run: npx expo run:ios   (simulator)\n' +
          'Or use the web build:   npx expo start --web'
        );
        return;
      }

      // 1. Permission
      updateStatus('requesting_permission');
      const { status: perm } = await Audio.requestPermissionsAsync();
      if (perm !== 'granted') {
        failWith('Microphone permission denied. Allow microphone access in your device settings.');
        return;
      }

      // 2. iOS audio session
      await Audio.setAudioModeAsync({
        allowsRecordingIOS:   true,
        playsInSilentModeIOS: true,
      });

      // 3. Connect transport
      if (protocol === 'websocket') {
        connectWebSocket();
        // status → 'streaming' fires from ws.onopen; loop still starts immediately
      } else {
        updateStatus('streaming');
      }

      // 4. Segment recording loop — record → send → record → …
      while (!cancelledRef.current) {
        const recording = new Audio.Recording();
        try {
          await recording.prepareToRecordAsync(recordingOptions);
          await recording.startAsync();

          // Wait for chunkDurationMs (check cancellation every 50ms)
          const end = Date.now() + chunkDurationMs;
          while (Date.now() < end && !cancelledRef.current) {
            await new Promise(r => setTimeout(r, 50));
          }

          await recording.stopAndUnloadAsync();

          if (!cancelledRef.current) {
            const uri = recording.getURI();
            if (uri) await sendSegment(uri);
          }
        } catch (err) {
          // Swallow individual segment errors; keep the loop running
          if (!cancelledRef.current) {
            console.warn('[MicrophoneStreamer/native] segment error:', err.message);
            try { await recording.stopAndUnloadAsync(); } catch (_) {}
            await new Promise(r => setTimeout(r, 300)); // brief pause before retry
          }
        }
      }
    }

    run();

    return () => {
      cancelledRef.current = true;
      clearTimeout(reconnectTimerRef.current);
      const ws = wsRef.current;
      if (ws) {
        ws.onclose = null;
        ws.onerror = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'unmounted');
        }
      }
      // Reset audio mode so other app audio works normally after unmount
      try { require('expo-av').Audio.setAudioModeAsync({ allowsRecordingIOS: false }); } catch (_) {}
      console.log('[MicrophoneStreamer/native] cleaned up');
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Render ────────────────────────────────────────────────────────────────
  if (!testMode) return null;
  return <DebugPanel status={status} errorMsg={errorMsg} debugInfo={debugInfo}
           protocol={protocol} chunkDurationMs={chunkDurationMs} platform={Platform.OS} />;
}

// ─── Web implementation (MediaRecorder) ──────────────────────────────────────

function MicrophoneStreamerWeb({
  protocol        = 'websocket',
  wsUrl,
  httpUrl,
  chunkDurationMs = 250,
  testMode        = false,
  onError,
  onStatusChange,
}) {
  const [status,    setStatus]    = useState('idle');
  const [errorMsg,  setErrorMsg]  = useState(null);
  const [debugInfo, setDebugInfo] = useState({
    chunksSent: 0, lastChunkSize: 0, lastChunkTime: null, mimeType: '', wsConnected: false,
  });

  const mediaRecorderRef  = useRef(null);
  const wsRef             = useRef(null);
  const streamRef         = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectDelayRef = useRef(RECONNECT_BASE_MS);
  const mountedRef        = useRef(true);
  const chunkSeqRef       = useRef(0);

  const resolvedWsUrl   = wsUrl   || deriveWsUrl(BASE_URL, '/ws/audio');
  const resolvedHttpUrl = httpUrl || `${BASE_URL}/audio/stream`;

  const updateStatus = useCallback((s) => {
    if (!mountedRef.current) return;
    setStatus(s); onStatusChange?.(s);
    console.log(`[MicrophoneStreamer/web] status → ${s}`);
  }, [onStatusChange]);

  const failWith = useCallback((msg) => {
    if (!mountedRef.current) return;
    setErrorMsg(msg); updateStatus('error'); onError?.(msg);
    console.error(`[MicrophoneStreamer/web] error: ${msg}`);
  }, [updateStatus, onError]);

  const postChunk = useCallback(async (blob) => {
    const seq = chunkSeqRef.current++;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      await fetch(resolvedHttpUrl, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/webm', 'X-Chunk-Seq': String(seq), 'X-Chunk-Duration': String(chunkDurationMs) },
        body: blob, signal: controller.signal,
      });
    } catch (err) {
      if (err.name !== 'AbortError') console.warn(`[MicrophoneStreamer/web] POST failed (seq ${seq}):`, err.message);
    } finally { clearTimeout(t); }
  }, [resolvedHttpUrl, chunkDurationMs]);

  const scheduleReconnect = useCallback(() => {
    if (!mountedRef.current) return;
    const delay = reconnectDelayRef.current;
    reconnectDelayRef.current = Math.min(delay * 2, RECONNECT_MAX_MS);
    updateStatus('reconnecting');
    reconnectTimerRef.current = setTimeout(() => { if (mountedRef.current) connectWebSocket(); }, delay);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connectWebSocket = useCallback(() => {
    if (!mountedRef.current || !resolvedWsUrl) return;
    updateStatus('connecting');
    const ws = new WebSocket(resolvedWsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onopen  = () => { if (!mountedRef.current) return; reconnectDelayRef.current = RECONNECT_BASE_MS; setDebugInfo(d => ({ ...d, wsConnected: true })); updateStatus('streaming'); };
    ws.onclose = () => { if (!mountedRef.current) return; setDebugInfo(d => ({ ...d, wsConnected: false })); scheduleReconnect(); };
    ws.onerror = (e) => console.warn('[MicrophoneStreamer/web] WS error:', e);
  }, [resolvedWsUrl, updateStatus, scheduleReconnect]);

  const sendChunk = useCallback(async (blob) => {
    if (blob.size === 0) return;
    const seq = chunkSeqRef.current++;   // increment once, used for both WS and HTTP
    const now = Date.now();
    setDebugInfo(d => ({ ...d, chunksSent: d.chunksSent + 1, lastChunkSize: blob.size, lastChunkTime: now }));
    console.log(`[MicrophoneStreamer/web] chunk #${seq} — ${formatBytes(blob.size)} — ${blob.type}`);
    if (protocol === 'websocket') {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) { const buf = await blob.arrayBuffer(); ws.send(buf); }
      else { console.warn(`[MicrophoneStreamer/web] WS not open (state=${ws?.readyState}) — chunk #${seq} dropped`); }
    } else { postChunk(blob); }
  }, [protocol, postChunk]);

  const startStreaming = useCallback(async () => {
    if (!navigator?.mediaDevices?.getUserMedia) { failWith('getUserMedia not supported. Try Chrome or Firefox.'); return; }
    if (typeof MediaRecorder === 'undefined')   { failWith('MediaRecorder API not available in this browser.'); return; }

    updateStatus('requesting_permission');
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia(getAudioConstraints()); }
    catch (err) {
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')
        failWith('Microphone permission denied. Allow it in browser settings and reload.');
      else if (err.name === 'NotFoundError') failWith('No microphone found on this device.');
      else failWith(`Microphone error: ${err.message}`);
      return;
    }
    if (!mountedRef.current) { stream.getTracks().forEach(t => t.stop()); return; }

    streamRef.current = stream;
    const mimeType = getSupportedMimeType();
    setDebugInfo(d => ({ ...d, mimeType: mimeType || 'browser default' }));
    console.log(`[MicrophoneStreamer/web] mimeType="${mimeType || 'default'}" chunkMs=${chunkDurationMs}`);

    if (protocol === 'websocket') { connectWebSocket(); } else { updateStatus('streaming'); }

    let recorder;
    try { recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); }
    catch (err) { failWith(`Could not create MediaRecorder: ${err.message}`); return; }

    recorder.ondataavailable = (ev) => { if (ev.data?.size > 0 && mountedRef.current) sendChunk(ev.data); };
    recorder.onerror = (ev) => failWith(`MediaRecorder error: ${ev.error?.message ?? 'unknown'}`);
    mediaRecorderRef.current = recorder;
    recorder.start(chunkDurationMs);
  }, [protocol, chunkDurationMs, connectWebSocket, sendChunk, updateStatus, failWith]);

  useEffect(() => {
    mountedRef.current = true;
    startStreaming();
    return () => {
      mountedRef.current = false;
      clearTimeout(reconnectTimerRef.current);
      const rec = mediaRecorderRef.current;
      if (rec && rec.state !== 'inactive') { try { rec.stop(); } catch (_) {} }
      streamRef.current?.getTracks().forEach(t => t.stop());
      const ws = wsRef.current;
      if (ws) {
        ws.onclose = null; ws.onerror = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000, 'unmounted');
      }
      console.log('[MicrophoneStreamer/web] cleaned up');
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!testMode) return null;
  return <DebugPanel status={status} errorMsg={errorMsg} debugInfo={debugInfo}
           protocol={protocol} chunkDurationMs={chunkDurationMs} platform="web" />;
}

// ─── Shared debug panel ───────────────────────────────────────────────────────

function DebugPanel({ status, errorMsg, debugInfo, protocol, chunkDurationMs, platform }) {
  const DOT_COLOR = {
    idle: '#94A3B8', requesting_permission: '#F59E0B', connecting: '#60A5FA',
    streaming: '#22C55E', reconnecting: '#FB923C', error: '#EF4444',
  };
  const elapsed = debugInfo.lastChunkTime
    ? `${((Date.now() - debugInfo.lastChunkTime) / 1000).toFixed(1)}s ago` : '—';

  return (
    <View style={styles.debugPanel}>
      <Text style={styles.debugTitle}>MicrophoneStreamer [{platform}]</Text>
      <View style={styles.row}>
        <View style={[styles.dot, { backgroundColor: DOT_COLOR[status] ?? '#94A3B8' }]} />
        <Text style={styles.debugLabel}>{status}</Text>
      </View>
      {errorMsg && <Text style={styles.errorText}>{errorMsg}</Text>}
      <Text style={styles.debugLine}>protocol    : {protocol}</Text>
      <Text style={styles.debugLine}>chunk ms    : {chunkDurationMs}</Text>
      {debugInfo.mimeType ? <Text style={styles.debugLine}>mime type   : {debugInfo.mimeType}</Text> : null}
      <Text style={styles.debugLine}>chunks sent : {debugInfo.chunksSent}</Text>
      <Text style={styles.debugLine}>last size   : {formatBytes(debugInfo.lastChunkSize)}</Text>
      <Text style={styles.debugLine}>last chunk  : {elapsed}</Text>
      {protocol === 'websocket' && debugInfo.wsConnected !== undefined && (
        <Text style={styles.debugLine}>ws          : {debugInfo.wsConnected ? 'connected' : 'disconnected'}</Text>
      )}
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  debugPanel: {
    backgroundColor: '#0F172A', borderRadius: 10, padding: 14, margin: 12,
    borderWidth: 1, borderColor: '#334155', gap: 4,
  },
  debugTitle: { color: '#94A3B8', fontSize: 11, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase', marginBottom: 6 },
  row:        { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  dot:        { width: 8, height: 8, borderRadius: 4 },
  debugLabel: { color: '#E2E8F0', fontSize: 13, fontWeight: '600' },
  debugLine:  { color: '#64748B', fontSize: 11, fontFamily: 'monospace' },
  errorText:  { color: '#FCA5A5', fontSize: 12, marginTop: 4 },
});
