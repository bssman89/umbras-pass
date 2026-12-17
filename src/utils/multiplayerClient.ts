import type {
  MultiplayerBotSeatConfig,
  MultiplayerConnectionMode,
  MultiplayerDeckSummary,
  MultiplayerGameActionPayload,
  MultiplayerRoomClientView,
  NetworkDiagnosticsReport,
} from '../types/multiplayer';
import {
  isSameOriginAsWindow,
  normalizeMultiplayerHostUrl,
} from './multiplayerInvite';

export function normalizeHostBaseUrl(rawUrl?: string): string {
  return normalizeMultiplayerHostUrl(rawUrl);
}

// Tracks whether the current page's own server supports the localhost-only remote proxy.
// Starts unknown (null); flips to true on first valid proxy response or false if 403/404.
let localRemoteProxyAvailable: boolean | null = null;

function formatDirectFetchFailure(targetOrigin: string): string {
  const isHttpsPage =
    typeof window !== 'undefined' && window.location.protocol === 'https:';
  if (isHttpsPage && targetOrigin.startsWith('http://')) {
    return `Could not reach ${targetOrigin} because this page is loaded over HTTPS and the browser blocked the HTTP request. Click "Open Direct Host Session" below or run Umbras Pass locally.`;
  }
  return `Could not reach host at ${targetOrigin}. Check that: (1) the host has Umbras Pass open on port 3000, (2) host Windows Firewall allows inbound TCP port 3000, (3) router Port Forwarding points to the host PC's LAN IP, or (4) if you are on the same Wi-Fi as the host, enter their LAN IP (192.168.x.x:3000) instead of Public IPv4.`;
}

async function fetchMultiplayerJson<T>(
  baseUrl: string,
  path: string,
  options: RequestInit = {},
  bearerToken?: string
): Promise<T> {
  const cleanBase = normalizeHostBaseUrl(baseUrl);
  const method = (options.method || 'GET').toUpperCase();
  const isRemoteHost = Boolean(cleanBase) && !isSameOriginAsWindow(cleanBase);

  // 1. Cross-host request: route through local server proxy first so Electron / Browser clients
  //    never hit CORS, Private Network Access (PNA), Mixed Content, or opaque "Failed to fetch" errors.
  if (isRemoteHost && localRemoteProxyAvailable !== false) {
    try {
      const proxyHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (bearerToken) {
        proxyHeaders.Authorization = `Bearer ${bearerToken}`;
      }

      let parsedBody: unknown = undefined;
      if (method === 'POST' && typeof options.body === 'string' && options.body.trim()) {
        try {
          parsedBody = JSON.parse(options.body);
        } catch {
          parsedBody = undefined;
        }
      }

      const proxyRes = await fetch('/api/multiplayer/remote-proxy', {
        method: 'POST',
        headers: proxyHeaders,
        body: JSON.stringify({
          targetBaseUrl: cleanBase,
          path,
          method,
          body: parsedBody,
        }),
      });

      const proxyData = (await proxyRes.json().catch(() => ({}))) as T & {
        error?: string;
        code?: string;
      };

      // If this page is served by a remote host (where /remote-proxy is blocked by localhost firewall)
      // or an older server without /remote-proxy, fall through cleanly to direct fetch.
      const isProxyUnavailable =
        proxyRes.status === 404 ||
        (proxyRes.status === 403 &&
          typeof proxyData.error === 'string' &&
          proxyData.error.toLowerCase().includes('restricted to localhost'));

      if (isProxyUnavailable) {
        localRemoteProxyAvailable = false;
      } else {
        localRemoteProxyAvailable = true;
        if (!proxyRes.ok) {
          throw new Error(
            proxyData.error || `Multiplayer request failed (${proxyRes.status}).`
          );
        }
        return proxyData;
      }
    } catch (proxyErr) {
      // Only fall through if the local proxy endpoint itself wasn't reachable;
      // otherwise rethrow the exact upstream diagnostic message from our server!
      if (localRemoteProxyAvailable === true) {
        throw proxyErr;
      }
      if (
        proxyErr instanceof Error &&
        !proxyErr.message.toLowerCase().includes('failed to fetch') &&
        !proxyErr.message.toLowerCase().includes('networkerror')
      ) {
        throw proxyErr;
      }
    }
  }

  // 2. Direct request (same-origin OR fallback when local proxy is unavailable)
  const effectiveBase = isRemoteHost ? cleanBase : '';
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
  };
  // Only set Content-Type when sending a body so GET requests avoid unnecessary CORS preflights
  if (options.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  if (isRemoteHost && cleanBase.toLowerCase().includes('.loca.lt')) {
    headers['bypass-tunnel-reminder'] = 'true';
  }

  let res: Response;
  try {
    res = await fetch(`${effectiveBase}${path}`, {
      ...options,
      headers,
    });
  } catch {
    throw new Error(formatDirectFetchFailure(cleanBase || window.location.origin));
  }

  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Multiplayer request failed (${res.status}).`);
  }
  return data;
}

export interface RemoteHostTestResult {
  ok: boolean;
  tcpReachable: boolean;
  httpHealthOk: boolean;
  targetOrigin?: string;
  latencyMs?: number;
  errorCode?: string;
  detail: string;
}

export async function testRemoteHostConnection(
  targetBaseUrl: string
): Promise<RemoteHostTestResult> {
  const cleanBase = normalizeHostBaseUrl(targetBaseUrl);
  if (!cleanBase || isSameOriginAsWindow(cleanBase)) {
    const started = Date.now();
    try {
      const res = await fetch('/api/health');
      const ok = res.ok;
      return {
        ok,
        tcpReachable: ok,
        httpHealthOk: ok,
        targetOrigin: typeof window !== 'undefined' ? window.location.origin : cleanBase,
        latencyMs: Date.now() - started,
        detail: ok
          ? `Connected to current host server (${Date.now() - started} ms).`
          : `Host server returned HTTP ${res.status}.`,
      };
    } catch {
      return {
        ok: false,
        tcpReachable: false,
        httpHealthOk: false,
        detail: 'Could not reach the current host server.',
      };
    }
  }

  if (localRemoteProxyAvailable !== false) {
    try {
      const res = await fetch('/api/multiplayer/test-host', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetBaseUrl: cleanBase }),
      });
      const data = (await res.json().catch(() => ({}))) as RemoteHostTestResult & {
        error?: string;
      };
      const unavailable =
        res.status === 404 ||
        (res.status === 403 &&
          typeof data.error === 'string' &&
          data.error.toLowerCase().includes('restricted to localhost'));
      if (!unavailable) {
        localRemoteProxyAvailable = true;
        return {
          ok: Boolean(data.ok),
          tcpReachable: Boolean(data.tcpReachable),
          httpHealthOk: Boolean(data.httpHealthOk),
          targetOrigin: data.targetOrigin || cleanBase,
          latencyMs: data.latencyMs,
          errorCode: data.errorCode,
          detail: data.detail || data.error || 'Connection test completed.',
        };
      }
      localRemoteProxyAvailable = false;
    } catch {
      // Fall back to direct health check
    }
  }

  const started = Date.now();
  try {
    const res = await fetch(`${cleanBase}/api/health`, { method: 'GET' });
    const txt = await res.text();
    const ok = res.ok && txt.includes('"ok":true');
    const latencyMs = Date.now() - started;
    return {
      ok,
      tcpReachable: true,
      httpHealthOk: ok,
      targetOrigin: cleanBase,
      latencyMs,
      detail: ok
        ? `Connected to Umbras Pass host at ${cleanBase} (${latencyMs} ms).`
        : `Host ${cleanBase} replied with HTTP ${res.status} instead of Umbras Pass health JSON.`,
    };
  } catch {
    return {
      ok: false,
      tcpReachable: false,
      httpHealthOk: false,
      targetOrigin: cleanBase,
      detail: formatDirectFetchFailure(cleanBase),
    };
  }
}

export async function fetchNetworkDiagnostics(
  baseUrl = ''
): Promise<NetworkDiagnosticsReport> {
  return fetchMultiplayerJson<NetworkDiagnosticsReport>(
    baseUrl,
    '/api/multiplayer/network-info',
    { method: 'GET' }
  );
}

export async function fetchHostPublicIp(
  force = false,
  baseUrl = ''
): Promise<{
  publicIpv4: string;
  publicHostUrl: string;
  listeningPort: number;
}> {
  return fetchMultiplayerJson(
    baseUrl,
    `/api/multiplayer/host-public-ip${force ? '?force=1' : ''}`,
    { method: 'GET' }
  );
}

export async function runPortReachabilityTest(
  externalHost?: string,
  baseUrl = ''
): Promise<{
  listeningPort: number;
  loopbackReachable: boolean;
  lanReachable: boolean;
  externalHostInput: string;
  externalPortReachable: boolean | null;
  externalHttpHealthOk?: boolean | null;
  externalCheckDetail: string;
}> {
  return fetchMultiplayerJson(baseUrl, '/api/multiplayer/port-check', {
    method: 'POST',
    body: JSON.stringify({ externalHost: externalHost || '' }),
  });
}

export async function lookupRoomOnHost(params: {
  baseUrl?: string;
  roomCode: string;
}): Promise<{
  exists: boolean;
  roomCode: string;
  format: string;
  connectionMode: MultiplayerConnectionMode;
  requireHostApproval: boolean;
}> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/lookup`,
    { method: 'GET' }
  );
}

export interface DiscoveredLanRoomSummary {
  roomCode: string;
  roomName: string;
  connectionMode: MultiplayerConnectionMode;
  format: string;
  maxSeats: 1 | 2 | 3 | 4;
  occupiedSeats: number;
  status: string;
  createdAt: string;
}

export async function fetchDiscoveredLanRooms(
  baseUrl = ''
): Promise<DiscoveredLanRoomSummary[]> {
  const res = await fetchMultiplayerJson<{ rooms: DiscoveredLanRoomSummary[] }>(
    baseUrl,
    '/api/multiplayer/lan-rooms',
    { method: 'GET' }
  );
  return Array.isArray(res.rooms) ? res.rooms : [];
}

export async function createMultiplayerRoom(params: {
  baseUrl?: string;
  roomName: string;
  connectionMode: MultiplayerConnectionMode;
  format: string;
  maxSeats: 1 | 2 | 3 | 4;
  requireHostApproval?: boolean;
  hostName: string;
  passcode: string;
  hostDeck: MultiplayerDeckSummary;
  botSeats?: Array<{
    seatIndex: number;
    kind: 'open' | 'bot';
    botConfig?: MultiplayerBotSeatConfig;
  }>;
}): Promise<{ sessionToken: string; room: MultiplayerRoomClientView }> {
  return fetchMultiplayerJson(
    params.baseUrl || '',
    '/api/multiplayer/rooms',
    {
      method: 'POST',
      body: JSON.stringify(params),
    }
  );
}

export async function submitGuestJoinRequest(params: {
  baseUrl?: string;
  roomCode: string;
  playerName: string;
  passcode: string;
  deckSummary: MultiplayerDeckSummary;
}): Promise<{
  requestId: string;
  requestToken: string;
  status: 'pending' | 'approved' | 'denied';
  roomName: string;
  roomCode: string;
  seatIndex?: number;
  sessionToken?: string;
  room?: MultiplayerRoomClientView;
}> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/join-request`,
    {
      method: 'POST',
      body: JSON.stringify({
        playerName: params.playerName,
        passcode: params.passcode,
        deckSummary: params.deckSummary,
      }),
    }
  );
}

export async function checkGuestJoinApprovalStatus(params: {
  baseUrl?: string;
  roomCode: string;
  requestToken: string;
}): Promise<{
  status: 'pending' | 'approved' | 'denied';
  seatIndex?: number;
  sessionToken?: string;
  room?: MultiplayerRoomClientView;
  roomName?: string;
}> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/join-status`,
    { method: 'GET' },
    params.requestToken
  );
}

export async function respondToJoinRequest(params: {
  baseUrl?: string;
  roomCode: string;
  hostToken: string;
  requestId: string;
  approve: boolean;
  targetSeatIndex?: number;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/approve-request`,
    {
      method: 'POST',
      body: JSON.stringify({
        requestId: params.requestId,
        approve: params.approve,
        targetSeatIndex: params.targetSeatIndex,
      }),
    },
    params.hostToken
  );
}

export async function configureRoomSeat(params: {
  baseUrl?: string;
  roomCode: string;
  hostToken: string;
  seatIndex: number;
  kind: 'open' | 'bot';
  botConfig?: MultiplayerBotSeatConfig;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/configure-seat`,
    {
      method: 'POST',
      body: JSON.stringify({
        seatIndex: params.seatIndex,
        kind: params.kind,
        botConfig: params.botConfig,
      }),
    },
    params.hostToken
  );
}

export async function updateMultiplayerLobbySettings(params: {
  baseUrl?: string;
  roomCode: string;
  hostToken: string;
  maxSeats?: 1 | 2 | 3 | 4;
  newPasscode?: string;
  requireHostApproval?: boolean;
  roomName?: string;
  tabletopThemeId?: string;
  tabletopArtworkPresetId?: string;
  tabletopCustomImageUrl?: string;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/lobby-settings`,
    {
      method: 'POST',
      body: JSON.stringify({
        maxSeats: params.maxSeats,
        newPasscode: params.newPasscode,
        requireHostApproval: params.requireHostApproval,
        roomName: params.roomName,
        tabletopThemeId: params.tabletopThemeId,
        tabletopArtworkPresetId: params.tabletopArtworkPresetId,
        tabletopCustomImageUrl: params.tabletopCustomImageUrl,
      }),
    },
    params.hostToken
  );
}

export async function updateSeatReadyOrDeck(params: {
  baseUrl?: string;
  roomCode: string;
  sessionToken: string;
  ready?: boolean;
  deckSummary?: MultiplayerDeckSummary;
  playmatThemeId?: string;
  playmatArtworkPresetId?: string;
  playmatCustomImageUrl?: string;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/ready`,
    {
      method: 'POST',
      body: JSON.stringify({
        ready: params.ready,
        deckSummary: params.deckSummary,
        playmatThemeId: params.playmatThemeId,
        playmatArtworkPresetId: params.playmatArtworkPresetId,
        playmatCustomImageUrl: params.playmatCustomImageUrl,
      }),
    },
    params.sessionToken
  );
}

export async function updateLobbySeatLife(params: {
  baseUrl?: string;
  roomCode: string;
  sessionToken: string;
  seatIndex?: number;
  delta?: number;
  lifeTotal?: number;
  resetAll?: boolean;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/seat-life`,
    {
      method: 'POST',
      body: JSON.stringify({
        seatIndex: params.seatIndex,
        delta: params.delta,
        lifeTotal: params.lifeTotal,
        resetAll: params.resetAll,
      }),
    },
    params.sessionToken
  );
}

export async function startMultiplayerMatch(params: {
  baseUrl?: string;
  roomCode: string;
  hostToken: string;
  firstSeatIndex?: number;
  diceSummary?: string;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/start`,
    {
      method: 'POST',
      body: JSON.stringify({
        firstSeatIndex: params.firstSeatIndex,
        diceSummary: params.diceSummary,
      }),
    },
    params.hostToken
  );
}

export async function fetchMultiplayerRoomState(params: {
  baseUrl?: string;
  roomCode: string;
  sessionToken: string;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/state`,
    { method: 'GET' },
    params.sessionToken
  );
}

export async function sendMultiplayerChatMessage(params: {
  baseUrl?: string;
  roomCode: string;
  sessionToken: string;
  text: string;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/chat`,
    {
      method: 'POST',
      body: JSON.stringify({ text: params.text }),
    },
    params.sessionToken
  );
}

export async function sendMultiplayerGameAction(params: {
  baseUrl?: string;
  roomCode: string;
  sessionToken: string;
  action: MultiplayerGameActionPayload;
}): Promise<{ room: MultiplayerRoomClientView }> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  return fetchMultiplayerJson(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/action`,
    {
      method: 'POST',
      body: JSON.stringify(params.action),
    },
    params.sessionToken
  );
}

export async function requestSseTicket(params: {
  baseUrl?: string;
  roomCode: string;
  sessionToken: string;
}): Promise<string> {
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());
  const res = await fetchMultiplayerJson<{ ticket: string; expiresInSeconds: number }>(
    params.baseUrl || '',
    `/api/multiplayer/rooms/${code}/sse-ticket`,
    { method: 'POST', body: JSON.stringify({}) },
    params.sessionToken
  );
  return res.ticket;
}

export function subscribeToMultiplayerRoomEvents(params: {
  baseUrl?: string;
  roomCode: string;
  sessionToken: string;
  onUpdate: (room: MultiplayerRoomClientView) => void;
  onConnectionChange?: (connected: boolean) => void;
}): () => void {
  const cleanBase = normalizeHostBaseUrl(params.baseUrl);
  const code = encodeURIComponent(params.roomCode.trim().toUpperCase());

  let disposed = false;
  let es: EventSource | null = null;
  let reconnectTimer: number | null = null;

  const connectStream = async () => {
    if (disposed) return;
    try {
      const ticket = await requestSseTicket({
        baseUrl: params.baseUrl,
        roomCode: params.roomCode,
        sessionToken: params.sessionToken,
      });
      if (disposed || !ticket) return;

      const isRemoteHost = Boolean(cleanBase) && !isSameOriginAsWindow(cleanBase);
      const useLocalSseRelay = isRemoteHost && localRemoteProxyAvailable !== false;
      const streamUrl = useLocalSseRelay
        ? `/api/multiplayer/remote-events?targetBaseUrl=${encodeURIComponent(
            cleanBase
          )}&roomCode=${code}&ticket=${encodeURIComponent(ticket)}`
        : `${isRemoteHost ? cleanBase : ''}/api/multiplayer/rooms/${code}/events?ticket=${encodeURIComponent(
            ticket
          )}`;
      if (es) {
        es.close();
        es = null;
      }

      es = new EventSource(streamUrl);
      es.onopen = () => {
        if (!disposed) params.onConnectionChange?.(true);
      };
      es.onmessage = (evt) => {
        if (disposed || !evt.data) return;
        try {
          const parsed = JSON.parse(evt.data) as MultiplayerRoomClientView;
          if (parsed && parsed.roomCode) {
            params.onUpdate(parsed);
          }
        } catch {
          // Ignore non-JSON frames
        }
      };
      es.onerror = () => {
        if (disposed) return;
        params.onConnectionChange?.(false);
        es?.close();
        es = null;
        if (reconnectTimer === null) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            void connectStream();
          }, 3000);
        }
      };
    } catch {
      if (!disposed) {
        params.onConnectionChange?.(false);
      }
    }
  };

  void connectStream();

  // Fallback polling reconciliation every 2.5s so state stays synced across strict network proxies
  const pollTimer = window.setInterval(() => {
    if (disposed) return;
    void fetchMultiplayerRoomState({
      baseUrl: params.baseUrl,
      roomCode: params.roomCode,
      sessionToken: params.sessionToken,
    })
      .then((res) => {
        if (!disposed && res.room) {
          params.onConnectionChange?.(true);
          params.onUpdate(res.room);
        }
      })
      .catch(() => {
        if (!disposed) params.onConnectionChange?.(false);
      });
  }, 2500);

  return () => {
    disposed = true;
    window.clearInterval(pollTimer);
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      es.close();
      es = null;
    }
  };
}
