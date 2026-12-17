import dns from 'node:dns';
import net from 'node:net';
import type express from 'express';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function normalizeRemoteIp(rawAddr: string | undefined): string {
  const cleaned = (rawAddr || '').trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('::ffff:')) {
    return cleaned.slice(7);
  }
  return cleaned;
}

export function isLoopbackRemoteAddress(rawAddr: string | undefined): boolean {
  const cleaned = (rawAddr || '').trim().toLowerCase();
  if (!cleaned) return false;
  return LOOPBACK_ADDRESSES.has(cleaned);
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateOrLanRemoteAddress(rawAddr: string | undefined): boolean {
  if (isLoopbackRemoteAddress(rawAddr)) return true;
  const normalized = normalizeRemoteIp(rawAddr);
  if (!normalized) return false;

  if (net.isIPv4(normalized)) {
    return isPrivateOrReservedIpv4(normalized);
  }

  const lower = normalized.toLowerCase();
  return (
    lower.startsWith('fe80:') ||
    lower.startsWith('fc') ||
    lower.startsWith('fd')
  );
}

export function getClientSocketIp(req: express.Request): string {
  return normalizeRemoteIp(req.socket?.remoteAddress) || 'unknown';
}

/**
 * Verifies the caller originated strictly from localhost (127.0.0.1 / ::1).
 * Never trusts spoofable headers like X-Forwarded-For to elevate a remote caller.
 * In non-managed environments (local dev, self-hosted server, or Electron .exe),
 * forwarded headers pointing to a non-loopback origin also block localhost-only access.
 */
export function isLoopbackHostCaller(req: express.Request): boolean {
  const socketIp = req.socket?.remoteAddress;
  const isManagedCloudRun = Boolean(process.env.K_SERVICE);

  // Inside managed Cloud Run preview runtime, requests arrive from in-pod loopback/link-local proxy
  if (isManagedCloudRun) {
    if (isLoopbackRemoteAddress(socketIp)) {
      return true;
    }
    const norm = normalizeRemoteIp(socketIp);
    if (norm.startsWith('169.254.') || norm === '::1') {
      return true;
    }
    return false;
  }

  if (!isLoopbackRemoteAddress(socketIp)) {
    return false;
  }

  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    const rawList = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
    const hops = rawList
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (hops.some((hop) => !isLoopbackRemoteAddress(hop))) {
      return false;
    }
  }

  return true;
}

export const requireLocalhostOnly: express.RequestHandler = (req, res, next) => {
  if (!isLoopbackHostCaller(req)) {
    res.status(403).json({
      error: 'Access denied: private host features and local data are restricted to localhost only.',
    });
    return;
  }
  next();
};

export function isPrivateOrLanCaller(req: express.Request): boolean {
  if (isLoopbackHostCaller(req)) return true;

  const socketIp = req.socket?.remoteAddress;
  if (!isPrivateOrLanRemoteAddress(socketIp)) {
    return false;
  }

  if (!process.env.K_SERVICE) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
      const rawList = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
      const hops = rawList
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (hops.some((hop) => !isPrivateOrLanRemoteAddress(hop))) {
        return false;
      }
    }
  }

  return true;
}

export function applyMultiplayerCors(
  req: express.Request,
  res: express.Response
): boolean {
  const rawOrigin = req.headers.origin;
  const varyHeaders: string[] = [];

  if (typeof rawOrigin === 'string' && rawOrigin.trim()) {
    try {
      const parsed = new URL(rawOrigin.trim());
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password
      ) {
        res.setHeader('Access-Control-Allow-Origin', parsed.origin);
        varyHeaders.push('Origin');
      }
    } catch {
      // Ignore malformed Origin headers
    }
  }

  // Chromium / Electron Private Network Access (PNA) preflight support
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    varyHeaders.push('Access-Control-Request-Private-Network');
  }

  if (varyHeaders.length > 0) {
    res.setHeader('Vary', varyHeaders.join(', '));
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, bypass-tunnel-reminder'
  );
  res.setHeader('Access-Control-Max-Age', '600');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

export function sanitizeRemoteMessage(
  rawMessage: unknown,
  fallbackMessage: string
): string {
  const str = typeof rawMessage === 'string' ? rawMessage : '';
  if (!str.trim()) return fallbackMessage;

  // Strip Windows paths (C:\...), Unix paths (/Users/..., /home/..., /app/...), and internal stack traces
  const masked = str
    .replace(/[A-Za-z]:\\[^\s"'`<>|*?]+/g, '[host-path]')
    .replace(/\/(?:Users|home|app|var|etc|tmp|opt|srv|mnt)\/[^\s"'`<>|*?]+/g, '[host-path]')
    .split('\n')[0]
    .trim();

  return (masked || fallbackMessage).slice(0, 220);
}

export function isSafeCardOrPlaymatImageUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;

  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    try {
      const parsed = new URL(trimmed);
      return !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  }

  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(
    trimmed
  );
}

const ALLOWED_REMOTE_MP_PATH_REGEX =
  /^(?:\/api\/health|\/api\/multiplayer\/lan-rooms|\/api\/multiplayer\/rooms\/UP-[A-Z0-9]{4}(?:-S[1-4])?\/(?:lookup|join-request|join-status|approve-request|configure-seat|lobby-settings|ready|seat-life|start|state|sse-ticket|chat|action))$/;

const ALLOWED_REMOTE_SSE_PATH_REGEX =
  /^\/api\/multiplayer\/rooms\/UP-[A-Z0-9]{4}\/events\?ticket=[A-Za-z0-9_-]{16,128}$/;

function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (
    lower === '169.254.169.254' ||
    lower.startsWith('169.254.') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata.goog' ||
    lower.endsWith('.internal') ||
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }
  return false;
}

export interface ValidatedRemoteTarget {
  origin: string;
  protocol: 'http:' | 'https:';
  hostname: string;
  port: number;
  targetUrl: string;
}

/**
 * Strictly validates a user-supplied remote Umbras Pass host URL + multiplayer API path
 * for the localhost-only remote proxy / SSE relay.
 * - Enforces http/https only, no embedded credentials, strict path allowlist.
 * - Always blocks cloud metadata & link-local addresses.
 * - In managed cloud environments (allowPrivateLan === false), also resolves DNS and
 *   blocks all loopback, private, and reserved IP ranges to prevent SSRF.
 */
export async function validateRemoteMultiplayerTarget(
  rawBaseUrl: string,
  rawPath: string,
  options: { allowPrivateLan: boolean; allowSsePath?: boolean }
): Promise<ValidatedRemoteTarget> {
  const trimmedBase = (rawBaseUrl || '').trim().replace(/\/+$/, '');
  const trimmedPath = (rawPath || '').trim();

  if (!trimmedBase) {
    throw new Error('Host URL is required.');
  }
  if (!trimmedPath || trimmedPath.includes('..') || trimmedPath.includes('\\')) {
    throw new Error('Invalid multiplayer endpoint path.');
  }

  const pathValid = options.allowSsePath
    ? ALLOWED_REMOTE_SSE_PATH_REGEX.test(trimmedPath)
    : ALLOWED_REMOTE_MP_PATH_REGEX.test(trimmedPath);
  if (!pathValid) {
    throw new Error('Requested path is not an allowed multiplayer endpoint.');
  }

  let parsed: URL;
  try {
    const withProto =
      trimmedBase.startsWith('http://') || trimmedBase.startsWith('https://')
        ? trimmedBase
        : `http://${trimmedBase}`;
    parsed = new URL(withProto);
  } catch {
    throw new Error(
      'Invalid host URL. Use http://<host-ip>:3000 or an https:// tunnel URL.'
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// host URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials are not allowed in host URLs.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isBlockedMetadataOrLinkLocalHost(hostname)) {
    throw new Error('Target host address is restricted.');
  }

  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
    ? 443
    : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Target host port is invalid.');
  }

  if (!options.allowPrivateLan) {
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.local') ||
      isPrivateOrLanRemoteAddress(hostname)
    ) {
      throw new Error(
        'Cannot reach private/LAN addresses from a cloud browser session. Run Umbras Pass locally on your PC to join a LAN host.'
      );
    }

    // Resolve DNS and verify all resolved IPs are public (blocks DNS rebinding to private/metadata IPs)
    if (!net.isIP(hostname)) {
      let records: Array<{ address: string }>;
      try {
        records = await dns.promises.lookup(hostname, { all: true });
      } catch {
        throw new Error(`Could not resolve hostname "${hostname}". Check the spelling or DNS.`);
      }
      if (!records.length) {
        throw new Error(`No DNS records found for "${hostname}".`);
      }
      for (const rec of records) {
        if (
          isBlockedMetadataOrLinkLocalHost(rec.address) ||
          isPrivateOrLanRemoteAddress(rec.address)
        ) {
          throw new Error('Target hostname resolved to a restricted internal address.');
        }
      }
    }
  }

  return {
    origin: parsed.origin,
    protocol: parsed.protocol,
    hostname,
    port,
    targetUrl: `${parsed.origin}${trimmedPath}`,
  };
}

export function describeRemoteNetworkError(
  err: unknown,
  hostDisplay: string
): { code: string; message: string } {
  const errObj = err as {
    name?: string;
    message?: string;
    code?: string;
    cause?: { code?: string; message?: string };
  };
  const code = String(
    errObj?.cause?.code || errObj?.code || errObj?.name || 'NETWORK_ERROR'
  );

  if (code === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return {
      code,
      message: `Connection timed out reaching ${hostDisplay}. Check: (1) Host Windows Defender Firewall allows inbound TCP port 3000, (2) Router forwards external TCP 3000 -> host PC LAN IP:3000, (3) If on the same Wi-Fi as the host, use their LAN IP (192.168.x.x:3000) instead of Public IPv4 (Hairpin NAT), or (4) Use a zero-port-forwarding Cloudflare Tunnel.`,
    };
  }
  if (code === 'ECONNREFUSED') {
    return {
      code,
      message: `Connection refused by ${hostDisplay}. Make sure the host has Umbras Pass open and listening on that port, and that the router forwards to the host PC's current LAN IP.`,
    };
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return {
      code,
      message: `Could not resolve host address ${hostDisplay}. Double-check the IP address, DDNS hostname, or tunnel URL.`,
    };
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return {
      code,
      message: `Host ${hostDisplay} is unreachable from this network. Verify your internet/Wi-Fi connection and host IP address.`,
    };
  }
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    return {
      code,
      message: `Connection to ${hostDisplay} was reset before a response arrived. Verify the host is using http:// (not https://) for direct IPv4 port 3000, or check host firewall/router rules.`,
    };
  }
  if (code.startsWith('ERR_TLS') || code.startsWith('CERT_') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    return {
      code,
      message: `TLS/HTTPS handshake failed for ${hostDisplay}. For a direct IPv4 address on port 3000, use http:// instead of https://.`,
    };
  }

  return {
    code,
    message: sanitizeRemoteMessage(
      errObj?.cause?.message || errObj?.message,
      `Could not connect to host ${hostDisplay}. Verify the host is running and port 3000 is open.`
    ),
  };
}
