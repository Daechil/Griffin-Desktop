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
  suppressed: boolean;
}

export interface LosslessPendingSnapshot {
  providerId: LosslessProviderId;
  label: string;
  stage: LosslessVerifyStage;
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
}

export interface LosslessStreamPayload {
  url: string;
  format: StreamFormat;
  transport: 'dash' | null;
}

export interface LosslessCallOptions {
  foreground?: boolean;
}

export interface GriffinLosslessApi {
  snapshot(): Promise<LosslessSnapshot | null>;
  setEnabled(id: LosslessProviderId, enabled: boolean): Promise<LosslessSnapshot | null>;
  setAutoVerify(on: boolean): Promise<LosslessSnapshot | null>;
  setAuthMode(mode: LosslessAuthMode): Promise<LosslessSnapshot | null>;
  verify(id: LosslessProviderId): Promise<LosslessSnapshot | null>;
  verifyAll(): Promise<LosslessSnapshot | null>;
  retryVerify(): Promise<LosslessSnapshot | null>;
  cancelVerify(): Promise<LosslessSnapshot | null>;
  reopenBrowser(): Promise<boolean>;
  copyRelayUrl(): Promise<boolean>;
  renewNow(id: LosslessProviderId): Promise<number | null>;
  notifyWindowFocus(): Promise<void>;
  search(id: LosslessProviderId, query: string, limit?: number, opts?: LosslessCallOptions): Promise<LosslessTrack[]>;
  stream(id: LosslessProviderId, trackId: string, opts?: LosslessCallOptions): Promise<LosslessStreamPayload | null>;
  onChange(callback: (snapshot: LosslessSnapshot) => void): () => void;
  onNotice(callback: (notice: LosslessNotice) => void): () => void;
}
