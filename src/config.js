// ─── Backend configuration ────────────────────────────────────────────────────
export const BASE_URL = 'http://10.250.30.121:8000/api/v1';

// WebSocket root (derived from BASE_URL host; path set per feature).
// Override this if the WS server lives on a different host/port.
export const WS_BASE_URL = 'ws://10.250.30.121:8000';
