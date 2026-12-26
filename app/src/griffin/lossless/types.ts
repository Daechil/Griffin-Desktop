import type { StreamFormat } from '@/addons/format';

export type LosslessProviderId = 'tidal' | 'qobuz';
export type LosslessAuthMode = 'external' | 'in-app';

export type LosslessVerifyStage =
  | 'PREPARING'
  | 'WAITING_BROWSER'
  | 'BROWSER_UNREACHABLE'
  | 'POPUP_BLOCKED'
  | 'POPUP_CLOSED'
  | 'TAB_CLOSED'
  | 'BROWSER_DISCONNECTED'
  | 'EXCHANGING';

export interface LosslessProviderSnapshot {
  id: LosslessProviderId;
  label: string;
  enabled: boolean;
  priority: number;
  verified: boolean;
  expired: boolean;
  expiresAtMs: number | null;
  pastEnd?: boolean;
  suppressed: boolean;
  refusedUntilMs?: number | null;
}

export interface LosslessPendingSnapshot {
  providerId: LosslessProviderId;
  label: string;
  stage: LosslessVerifyStage;
  /** Where this attempt runs; can differ from the saved `authMode` after a one-off switch or a launch fallback. */
  authMode: LosslessAuthMode;
  /** True when Main holds an active loopback relay URL; nonce-bearing URL stays in Main (B4). */
  hasRelayUrl: boolean;
  error: string | null;
  queueIndex: number;
  queueTotal: number;
  attemptId: number;
}

/** Renderer-safe snapshot pushed from Main (never contains session secrets). */
export interface LosslessSnapshot {
  autoVerify: boolean;
  authMode: LosslessAuthMode;
  lastPersistError: string | null;
  providers: Record<LosslessProviderId, LosslessProviderSnapshot>;
  pending: LosslessPendingSnapshot | null;
}

export interface LosslessNotice {
  id: number;
  kind: 'verified' | 'expired' | 'expiring' | 'renewed' | 'info' | 'error';
  providerId?: LosslessProviderId;
  message: string;
}

export interface LosslessTrack {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  durationSec: number | null;
  coverUrl: string | null;
  /** `true` = explicit, `false` = clean, `null` = unknown/not provided by catalogue. */
  explicit: boolean | null;
  /** Advertised maximum bit depth from catalogue search metadata, when known. */
  maxBitDepth?: number | null;
  /** Advertised maximum sample rate in Hz from catalogue search metadata, when known. */
  maxSampleRateHz?: number | null;
}

export interface LosslessStreamPayload {
  url: string;
  format: StreamFormat;
  transport: 'dash' | null;
}

export interface LosslessCallOptions {
  foreground?: boolean;
}

/** Renderer-safe Muzo key status returned from Main (never contains raw API keys). */
export interface MuzoKeyStatus {
  hasKey: boolean;
  maskedHint: string | null;
  cooldownUntilMs: number;
  lastPersistError: string | null;
}

export type MuzoKeySaveError =
  | 'empty_or_invalid'
  | 'too_long'
  | 'storage_unavailable'
  | 'encrypt_failed'
  | 'write_failed'
  | 'unauthorized';

export interface MuzoKeySaveResult {
  ok: boolean;
  error?: MuzoKeySaveError;
  status: MuzoKeyStatus;
}

export type MuzoTestErrorCode =
  | 'key_required'
  | 'invalid_key'
  | 'redirect_blocked'
  | 'key_refused'
  | 'no_account_endpoint'
  | 'rate_limited'
  | 'server_error'
  | 'http_error'
  | 'https_required'
  | 'network_error';

export interface MuzoTestResult {
  ok: boolean;
  kind: 'ok' | 'rejected' | 'rate_limited' | 'unreachable';
  statusCode?: number;
  errorCode?: MuzoTestErrorCode;
  reason?: string;
  cooldownUntilMs?: number;
}

export interface MuzoResolvedStream {
  url: string;
  mirrors: string[];
  durationSec: number;
  format: {
    codec: 'flac';
    bitDepth: number | null;
    sampleRateHz: number | null;
    kbps: number | null;
  };
}

export type MuzoResolveResult =
  | { ok: true; stream: MuzoResolvedStream }
  | {
      ok: false;
      kind:
        | 'no_key'
        | 'rate_limited'
        | 'not_found'
        | 'duration_mismatch'
        | 'key_refused'
        | 'redirect_blocked'
        | 'source_error'
        | 'unreachable';
      statusCode?: number;
      errorCode?: string;
      reason?: string;
      cooldownUntilMs?: number;
      actualDurationSec?: number;
      expectedDurationSec?: number;
    };

export interface GriffinLosslessApi {
  snapshot(): Promise<LosslessSnapshot | null>;
  setEnabled(id: LosslessProviderId, enabled: boolean): Promise<LosslessSnapshot | null>;
  setAutoVerify(on: boolean): Promise<LosslessSnapshot | null>;
  setAuthMode(mode: LosslessAuthMode): Promise<LosslessSnapshot | null>;
  verify(id: LosslessProviderId): Promise<LosslessSnapshot | null>;
  verifyAll(): Promise<LosslessSnapshot | null>;
  retryVerify(): Promise<LosslessSnapshot | null>;
  cancelVerify(): Promise<LosslessSnapshot | null>;
  /** Opens the pending check in the external browser; an open in-app window is closed first. */
  reopenBrowser(): Promise<boolean>;
  copyRelayUrl(): Promise<boolean>;
  renewNow(id: LosslessProviderId): Promise<number | null>;
  notifyWindowFocus(): Promise<void>;
  search(id: LosslessProviderId, query: string, limit?: number, opts?: LosslessCallOptions): Promise<LosslessTrack[]>;
  stream(id: LosslessProviderId, trackId: string, opts?: LosslessCallOptions): Promise<LosslessStreamPayload | null>;
  muzoKeyStatus?(configId: string): Promise<MuzoKeyStatus | null>;
  muzoSetKey?(configId: string, apiKey: string): Promise<MuzoKeySaveResult | null>;
  muzoDeleteKey?(configId: string): Promise<boolean>;
  muzoTestKey?(configId: string, opts?: { apiKey?: string }): Promise<MuzoTestResult | null>;
  muzoResolveStream?(
    configId: string,
    videoId: string,
    opts?: { expectedDurationSec?: number | null; lengthSlackSec?: number },
  ): Promise<MuzoResolveResult | null>;
  onChange(callback: (snapshot: LosslessSnapshot) => void): () => void;
  onNotice(callback: (notice: LosslessNotice) => void): () => void;
}
