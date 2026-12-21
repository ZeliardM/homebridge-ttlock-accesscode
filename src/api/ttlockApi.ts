import type { Logging } from 'homebridge';

import axios from 'axios';
import crypto from 'crypto';
import { AxiosInstance } from 'axios';
import { inspect } from 'node:util';

import { ApiCallPriority, UsageTracker } from './usageTracker.js';
import { SimpleMutex } from '../utils.js';
import { FeatureInfo, Passcode, PasscodeList, SysInfo, TTLockDevice } from '../devices/deviceTypes.js';

export enum TTLockApiErrorCategory {
  AuthExpired = 'AuthExpired',
  AuthInvalid = 'AuthInvalid',
  BudgetExhausted = 'BudgetExhausted',
  ClientInvalidRequest = 'ClientInvalidRequest',
  // Not sent: the time allowed for the request ran out before it could be sent
  DeadlineExpired = 'DeadlineExpired',
  // The lock's gateway is offline (errcode -3002); sending the request again soon does not help
  GatewayOffline = 'GatewayOffline',
  InvalidResponse = 'InvalidResponse',
  NetworkTransient = 'NetworkTransient',
  RateLimited = 'RateLimited',
  ServerTransient = 'ServerTransient',
  Unknown = 'Unknown',
}

// The request never reached TTLock: the host name did not resolve, or the connection was refused or had no route
const NOT_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN']);
const TLS_CODE = /^(CERT_|ERR_TLS_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_)/;

// How many of a lock's latest polls the estimate of its API calls a poll looks at (see TTLockApi.estimatePollCalls)
const POLL_CALLS_WINDOW = 8;

// How a request that got no answer failed: 'notSent' never reached TTLock, 'noAnswer' may have reached it
// (timeouts, resets and anything not recognised), 'tls' failed on the certificate and never succeeds on a retry

// Page 1 of a TTLock list is asked for with this page size; further pages are read only if TTLock reports them.
// MAX_LIST_PAGES stops a broken page count from reading on and on.
const LIST_PAGE_SIZE = 1000;
const MAX_LIST_PAGES = 50;
export type NetworkFailure = 'notSent' | 'noAnswer' | 'tls';

// Error codes of an error and of everything it wraps. axios keeps the socket error as its cause, and a failed
// connect to a host with several addresses is an AggregateError with one error per address.
function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || seen.has(current)) {
      continue;
    }
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      codes.push(code);
    }
    queue.push((current as { cause?: unknown }).cause);
    if (current instanceof AggregateError) {
      queue.push(...current.errors);
    }
  }
  return codes;
}

function classifyNetworkFailure(codes: string[]): NetworkFailure {
  if (codes.some(code => TLS_CODE.test(code))) {
    return 'tls';
  }
  if (codes.length > 0 && codes.every(code => NOT_SENT_CODES.has(code))) {
    return 'notSent';
  }
  return 'noAnswer';
}

export class TTLockApiError extends Error {
  public wasLogged = false;
  // The gateway was busy or could not reach the lock; the request is safe to send again
  public gatewayTransient = false;
  // Set when the request got no answer from TTLock
  public networkFailure?: NetworkFailure;
  // How long TTLock asked to wait before trying again (Retry-After on HTTP 429)
  public retryAfterMs?: number;
  // Not sent: a poll skipped because the gateway queue was busy with another request. Not a failure.
  public skipped = false;
  // Only the code of the underlying error is kept. An axios error holds the request it failed on, which carries
  // the client secret, the password hash or the access token, and a logged error must never print those.
  public readonly causeCode: string | undefined;

  constructor(
    message: string,
    public readonly category: TTLockApiErrorCategory,
    public readonly retryable: boolean,
    public readonly endpoint?: string,
    public readonly statusCode?: number,
    public readonly errcode?: number,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'TTLockApiError';
    this.causeCode = errorCodes(cause)[0] ?? (cause instanceof Error ? cause.name : undefined);
  }

  public get authRelated(): boolean {
    return this.category === TTLockApiErrorCategory.AuthExpired || this.category === TTLockApiErrorCategory.AuthInvalid;
  }

  // Loggers format extra arguments with util.inspect; keep a logged error to this one line
  [inspect.custom](): string {
    return `${this.name}: ${this.message} (category=${this.category} endpoint=${this.endpoint ?? 'n/a'} ` +
      `status=${this.statusCode ?? 'n/a'} errcode=${this.errcode ?? 'n/a'} cause=${this.causeCode ?? 'n/a'})`;
  }
}

type AuthResponse = {
  access_token?: string;
  refresh_token?: string;
  errcode?: number;
  errmsg?: string;
};

type ApiErrorPayload = {
  errcode?: number;
  errmsg?: string;
};

export type RequestOptions = {
  // Which failures are sent again: 'transient' (the default) retries errors that may pass; 'notSent' only failures
  // that prove TTLock did not act on the request (for writes that must not be applied twice); 'none' never retries
  retry?: 'transient' | 'notSent' | 'none';
  // Also retry gateway busy / lock unreachable errors (only lock commands; a failed poll waits for the next poll)
  retryGatewayErrors?: boolean;
  // performance.now() time after which no attempt, the first included, is sent
  sendBy?: number | undefined;
  // performance.now() time by which a retry, including its full timeout, must be able to finish
  finishBy?: number | undefined;
  // Aborted once HomeKit stops waiting for the request: no attempt, the first included, is sent after it, and a wait
  // for the gateway or before a retry ends there. An attempt already sent is left to finish.
  signal?: AbortSignal | undefined;
  // Skip the request (it fails with skipped set) instead of waiting while the gateway queue is busy (polls)
  skipIfGatewayBusy?: boolean;
  // The caller logs a failure itself and says which lock it was (a poll logs once per run of failed polls); it is
  // logged here at debug only
  callerLogsFailure?: boolean;
  // 'user' for what HomeKit asks for (locking, unlocking, access codes), which may use the API calls kept in reserve
  // at the end of the month; 'background' (the default) for polls and discovery, which may not
  priority?: ApiCallPriority;
};

export type LockCommandOptions = {
  finishBy: number;
};

export type TTLockSetupLock = {
  battery?: number | undefined;
  id: string;
  mac?: string | undefined;
  name: string;
  passcodeSupported: boolean;
};

export class TTLockApi {
  private apiClient: AxiosInstance;
  public accessToken: string | null = null;
  public refreshToken: string | null = null;
  private tokenMutex = new SimpleMutex();
  private usageTracker: UsageTracker | undefined;
  private authUsername: string | null = null;
  private authPassword: string | null = null;
  private readonly requestTimeoutMs = 15000;
  // Requests that reach the lock through its gateway over Bluetooth can take 15s+
  private readonly gatewayRequestTimeoutMs = 25000;
  private readonly maxRetries = 3;
  // A request that TTLock asks to wait longer than this before retrying is not retried: the wait would hold up
  // the lock's other requests. The next poll or discovery tries again.
  private readonly maxRetryDelayMs = 10000;
  // A gateway handles one request at a time and answers "busy" (-3003) to a second one, and locks can share a
  // gateway. So requests through a gateway go one at a time, with a short gap between them.
  private readonly gatewayQueue = new SimpleMutex();
  private readonly gatewayGapMs = 1000;
  private lastGatewayRequestEndAt = Number.NEGATIVE_INFINITY;
  // By lock, whether each of its last POLL_CALLS_WINDOW polls (oldest first) found the battery level in
  // lock/queryOpenState; such a poll takes one API call. A poll that does not find it takes two:
  // lock/queryElectricQuantity reads the battery level. Discovery's own lock/queryOpenState read is recorded here
  // too (see recordDiscoveryStateRead).
  private readonly recentPollsWithBattery = new Map<string, boolean[]>();
  // Gateway requests that are safe to send again after the gateway could not reach the lock (errcode 1): reads and
  // lock/unlock. Not passcode add/change/delete, which TTLock may have applied.
  private static readonly resendSafeGatewayEndpoints = ['lock/queryOpenState', 'lock/queryElectricQuantity', 'lock/lock', 'lock/unlock'];
  // Passcodes are added, changed and deleted via the gateway (addType/changeType/deleteType 2)
  private static readonly passcodeGatewayEndpoints = ['keyboardPwd/add', 'keyboardPwd/change', 'keyboardPwd/delete'];
  // Requests that go through the lock's gateway
  private static readonly viaGatewayEndpoints = [...TTLockApi.resendSafeGatewayEndpoints, ...TTLockApi.passcodeGatewayEndpoints];
  // Error codes TTLock returns for a rejected or expired token and for too many requests
  private static readonly authErrcodes = [10002, 10003, 10004, 10005, 10006];
  private static readonly rateLimitErrcodes = [10018, 10019, 10020];
  // Set by stop(): nothing more is sent
  private stopped = false;
  // Wake the waits in progress (before a retry, or for the gap between gateway requests) when the client stops
  private readonly sleepWakers = new Set<() => void>();

  constructor(private log: Logging, private clientId: string, private clientSecret: string, usageTracker?: UsageTracker) {
    this.apiClient = axios.create({
      baseURL: 'https://euapi.ttlock.com/',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      timeout: this.requestTimeoutMs,
    });
    this.log.debug('TTLockApi initialized');
    this.usageTracker = usageTracker;
  }

  // Homebridge is shutting down. A request already sent is left to finish, but nothing more is sent: no retry, no
  // login and no request still waiting for the gateway, so a lock does not move after Homebridge has stopped.
  public stop(): void {
    this.stopped = true;
    for (const wake of this.sleepWakers) {
      wake();
    }
  }

  private encryptPassword(password: string): string {
    return crypto.createHash('md5').update(password).digest('hex');
  }

  // The startup login, without which nothing HomeKit asks for can be done, so it may use the calls kept in reserve
  public async authenticate(username: string, password: string): Promise<void> {
    this.authUsername = username;
    this.authPassword = password;
    await this.authenticateWithPassword(username, password, 'user');
  }

  private async authenticateWithPassword(username: string, password: string, priority: ApiCallPriority): Promise<void> {
    this.log.debug('Authenticating with TTLock API...');
    try {
      const encryptedPassword = this.encryptPassword(password);
      if (this.usageTracker) {
        const ok = await this.usageTracker.tryReserve(1, 'authenticate', priority);
        if (!ok) {
          throw this.budgetExhaustedError('oauth2/token', 'authenticate', priority);
        }
      }

      const response = await this.apiClient.post<AuthResponse>('oauth2/token', new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: 'password',
        username,
        password: encryptedPassword,
      }).toString());

      if (response.data.access_token && response.data.refresh_token) {
        this.accessToken = response.data.access_token;
        this.refreshToken = response.data.refresh_token;
        this.log.info('Authenticated with TTLock API');
      } else {
        throw new TTLockApiError(
          'Authentication failed: no token in response ' +
          `(errcode=${response.data.errcode ?? 'n/a'} errmsg=${response.data.errmsg ?? 'n/a'})`,
          TTLockApiErrorCategory.AuthInvalid,
          false,
          'oauth2/token',
          undefined,
          response.data.errcode,
        );
      }
    } catch (error) {
      const normalized = this.normalizeError(error, 'oauth2/token');
      this.logApiError('Failed to authenticate with TTLock API', normalized);
      throw normalized;
    }
  }

  private async refreshTokenIfNeededLocked(priority: ApiCallPriority): Promise<void> {
    if (!this.refreshToken) {
      throw new TTLockApiError(
        'No refresh token available. Full re-authentication required.',
        TTLockApiErrorCategory.AuthInvalid,
        false,
        'oauth2/token',
      );
    }

    try {
      this.log.debug('Refreshing access token...');
      if (this.usageTracker) {
        const ok = await this.usageTracker.tryReserve(1, 'refreshToken', priority);
        if (!ok) {
          throw this.budgetExhaustedError('oauth2/token', 'refreshToken', priority);
        }
      }

      const response = await this.apiClient.post<AuthResponse>('oauth2/token', new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
      }).toString());

      if (response.data.access_token && response.data.refresh_token) {
        this.accessToken = response.data.access_token;
        this.refreshToken = response.data.refresh_token;
        this.log.debug('Access token refreshed');
      } else {
        throw new TTLockApiError(
          'Failed to refresh token: no token in response ' +
          `(errcode=${response.data.errcode ?? 'n/a'} errmsg=${response.data.errmsg ?? 'n/a'})`,
          TTLockApiErrorCategory.AuthInvalid,
          false,
          'oauth2/token',
          undefined,
          response.data.errcode,
        );
      }
    } catch (error) {
      throw this.normalizeError(error, 'oauth2/token');
    }
  }

  // A login counts as the request that needs it: one for a poll does not use the calls kept in reserve
  private async recoverAuthentication(failedToken: string | null, endpoint: string, priority: ApiCallPriority): Promise<void> {
    const release = await this.tokenMutex.acquire();
    try {
      if (this.accessToken && this.accessToken !== failedToken) {
        this.log.debug(`Token already refreshed by a concurrent request for endpoint ${endpoint}`);
        return;
      }
      this.ensureNotStopped(endpoint);

      if (this.refreshToken) {
        try {
          await this.refreshTokenIfNeededLocked(priority);
          this.log.debug(`Recovered authentication via refresh token for endpoint ${endpoint}`);
          return;
        } catch (refreshError) {
          const normalizedRefreshError = this.normalizeError(refreshError, endpoint);
          this.log.warn(`Refresh token flow failed for endpoint ${endpoint}: ${normalizedRefreshError.message}`);
          // Log in with the password only when TTLock turned the refresh token down. After a network or server
          // error, or with the budget used up, the login would fail the same way and cost another call.
          if (!normalizedRefreshError.authRelated) {
            throw normalizedRefreshError;
          }
        }
      }

      if (!this.authUsername || !this.authPassword) {
        throw new TTLockApiError(
          'No stored credentials available for full re-authentication',
          TTLockApiErrorCategory.AuthInvalid,
          false,
          endpoint,
        );
      }

      await this.authenticateWithPassword(this.authUsername, this.authPassword, priority);
      this.log.info(`Recovered authentication via full credential re-login for endpoint ${endpoint}`);
    } finally {
      release();
    }
  }

  private async makeAuthenticatedRequest<T>(
    endpoint: string,
    method: 'GET' | 'POST' = 'GET',
    data?: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<T> {
    const viaGateway = TTLockApi.viaGatewayEndpoints.includes(endpoint);
    const timeout = viaGateway ? this.gatewayRequestTimeoutMs : this.requestTimeoutMs;
    const priority = options.priority ?? 'background';
    let authRecoveryAttempted = false;
    // The last failure that was not resolved by logging in again
    let lastError: TTLockApiError | undefined;

    // Under the token mutex, so requests that start together before the first login log in only once
    if (!this.accessToken) {
      await this.recoverAuthentication(null, endpoint, priority);
    }
    if (!this.accessToken) {
      throw new TTLockApiError(
        'Not authenticated and credentials are unavailable',
        TTLockApiErrorCategory.AuthInvalid,
        false,
        endpoint,
      );
    }

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      // Do not wait for the gateway once the time has run out, or once Homebridge is shutting down
      this.ensureNotStopped(endpoint, options, lastError);
      this.ensureTimeLeft(endpoint, options, lastError);
      // Held for this attempt only, so other requests can go between retries and while logging in again
      const releaseGateway = viaGateway ? await this.acquireGatewayQueue(endpoint, options, lastError) : undefined;
      let attemptedToken: string | null;
      let normalized: TTLockApiError;
      try {
        // Outside the request's catch: a request whose time ran out (also while it waited for the gateway) is neither
        // counted nor retried. This also covers the resend after logging in again.
        this.ensureNotStopped(endpoint, options, lastError);
        this.ensureTimeLeft(endpoint, options, lastError);
        // Every attempt is a real API call, so every attempt counts against the budget. The resend after a new
        // login is not a first attempt, even though it does not use up an attempt.
        await this.reserveApiCall(endpoint, attempt === 0 && !authRecoveryAttempted, priority);
        // Reserving can wait for the usage file. Check again, so nothing is sent after its time ran out or after
        // shutdown began; the call reserved then counts without being sent.
        this.ensureNotStopped(endpoint, options, lastError);
        this.ensureTimeLeft(endpoint, options, lastError);
        attemptedToken = this.accessToken;
        try {
          return await this.sendRequest<T>(endpoint, method, data, timeout);
        } catch (error) {
          normalized = this.normalizeError(error, endpoint);
        } finally {
          if (viaGateway) {
            this.lastGatewayRequestEndAt = performance.now();
          }
        }
      } finally {
        releaseGateway?.();
      }

      if (normalized.authRelated && !authRecoveryAttempted) {
        authRecoveryAttempted = true;
        this.log.warn(`Auth failure for ${endpoint}; attempting internal re-authentication`);
        await this.recoverAuthentication(attemptedToken, endpoint, priority);
        // The resend with the new token does not use up an attempt, so it happens even after the last one.
        // Like any attempt, it is only sent if its time has not run out (checked at the top of the loop).
        attempt--;
        continue;
      }
      lastError = normalized;

      const isLastAttempt = attempt >= this.maxRetries;
      const delay = Math.max(this.getRetryDelayMs(attempt), normalized.retryAfterMs ?? 0);
      const fitsInTime = options.finishBy === undefined || performance.now() + delay + timeout <= options.finishBy;
      if (!isLastAttempt && !this.stopped && this.shouldRetry(normalized, options) && fitsInTime && delay <= this.maxRetryDelayMs) {
        this.log.warn(
          `Retryable TTLock API error on ${endpoint}; category=${normalized.category}; ` +
          `attempt=${attempt + 1}/${this.maxRetries + 1}; retrying in ${delay}ms`,
        );
        // Ends early once HomeKit stops waiting; the retry is then not sent (checked at the top of the loop)
        await this.sleep(delay, options.signal);
        continue;
      }

      this.logRequestFailure(endpoint, normalized, options);
      throw normalized;
    }

    if (lastError) {
      throw lastError;
    }
    throw new TTLockApiError('Max retries reached', TTLockApiErrorCategory.Unknown, false, endpoint);
  }

  private async sendRequest<T>(
    endpoint: string,
    method: 'GET' | 'POST',
    data: Record<string, unknown> | undefined,
    timeout: number,
  ): Promise<T> {
    const requestData = {
      ...data,
      clientId: this.clientId,
      accessToken: this.accessToken,
      date: Date.now(),
    };

    const response = await this.apiClient.request({
      url: `v3/${endpoint}`,
      method,
      timeout,
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
      },
      params: method === 'GET' ? requestData : undefined,
      data: method === 'POST'
        ? new URLSearchParams(
          Object.entries(requestData).reduce<Record<string, string>>(
            (acc, [key, value]) => {
              acc[key] = String(value);
              return acc;
            },
            {},
          ),
        ).toString()
        : undefined,
    });

    if (this.isObject(response.data) && 'errcode' in response.data && response.data.errcode !== 0) {
      const payload = response.data as ApiErrorPayload;
      throw this.normalizeApiResponseError(payload, endpoint);
    }
    // A body that is not JSON comes back as a string; reading fields from it would give undefined values
    if (!this.isObject(response.data)) {
      throw new TTLockApiError(
        `Unreadable response from TTLock for ${endpoint}`,
        TTLockApiErrorCategory.InvalidResponse,
        false,
        endpoint,
        response.status,
      );
    }

    return response.data as T;
  }

  // A request whose time ran out, or that HomeKit stopped waiting for, is not sent. A retry that can no longer be sent
  // in time ends with the failure that called for it.
  private ensureTimeLeft(endpoint: string, options: RequestOptions, lastError: TTLockApiError | undefined): void {
    const stoppedWaiting = options.signal?.aborted === true;
    if (!stoppedWaiting && (options.sendBy === undefined || performance.now() <= options.sendBy)) {
      return;
    }
    if (lastError) {
      this.logRequestFailure(endpoint, lastError, options);
      throw lastError;
    }
    throw new TTLockApiError(
      stoppedWaiting
        ? `Not sent: HomeKit stopped waiting for ${endpoint} before it could be sent`
        : `Not sent: the time for ${endpoint} ran out before it could be sent`,
      TTLockApiErrorCategory.DeadlineExpired,
      false,
      endpoint,
    );
  }

  // Nothing is sent once the client has stopped. Like a retry whose time ran out, a retry that is not sent ends with
  // the failure that called for it.
  private ensureNotStopped(endpoint: string, options: RequestOptions = {}, lastError?: TTLockApiError): void {
    if (!this.stopped) {
      return;
    }
    if (lastError) {
      this.logRequestFailure(endpoint, lastError, options);
      throw lastError;
    }
    this.log.debug(`Not sending ${endpoint}: Homebridge is shutting down`);
    const error = new TTLockApiError(
      `Not sent: Homebridge is shutting down (${endpoint})`,
      TTLockApiErrorCategory.Unknown,
      false,
      endpoint,
    );
    // TTLock never got it, so it cannot have changed anything
    error.networkFailure = 'notSent';
    error.wasLogged = true;
    throw error;
  }

  // Waits for this request's turn at the gateway, then for the gap after the previous gateway request. A poll does
  // not wait: while another request holds the queue or waits for it, the poll is skipped. A request HomeKit stops
  // waiting for leaves the queue at once, or ends the gap early and is then not sent.
  private async acquireGatewayQueue(
    endpoint: string,
    options: RequestOptions,
    lastError: TTLockApiError | undefined,
  ): Promise<() => void> {
    if (options.skipIfGatewayBusy && this.gatewayQueue.locked) {
      const skipped = new TTLockApiError(
        `Skipped ${endpoint}: the gateway is busy with another request`,
        TTLockApiErrorCategory.ServerTransient,
        false,
        endpoint,
      );
      skipped.gatewayTransient = true;
      skipped.skipped = true;
      skipped.wasLogged = true;
      throw skipped;
    }
    let release: () => void;
    try {
      release = await this.gatewayQueue.acquire(options.signal);
    } catch (error) {
      // HomeKit stopped waiting while the request waited its turn
      this.ensureTimeLeft(endpoint, options, lastError);
      throw error;
    }
    const gapLeft = this.lastGatewayRequestEndAt + this.gatewayGapMs - performance.now();
    if (gapLeft > 0) {
      await this.sleep(gapLeft, options.signal);
    }
    return release;
  }

  private async reserveApiCall(endpoint: string, firstAttempt: boolean, priority: ApiCallPriority): Promise<void> {
    if (!this.usageTracker) {
      return;
    }
    // Discovery reserves its calls up front; only the first attempt of a request may use that reservation
    if (firstAttempt && await this.usageTracker.consumePendingReservation(1)) {
      return;
    }
    const reason = firstAttempt ? `request:${endpoint}` : `retry:${endpoint}`;
    if (!await this.usageTracker.tryReserve(1, reason, priority)) {
      throw this.budgetExhaustedError(endpoint, endpoint, priority);
    }
  }

  // A call the monthly budget does not allow. Polls and discovery already stop at the calls kept in reserve for
  // locking, unlocking and access codes.
  private budgetExhaustedError(endpoint: string, what: string, priority: ApiCallPriority): TTLockApiError {
    return new TTLockApiError(
      priority === 'background'
        ? `API usage budget: no calls left this month for polls and discovery (${what})`
        : `API usage budget exhausted (${what})`,
      TTLockApiErrorCategory.BudgetExhausted,
      false,
      endpoint,
    );
  }

  // A request that failed for good. An offline gateway is left to the caller, which knows which lock it is.
  private logRequestFailure(endpoint: string, error: TTLockApiError, options: RequestOptions): void {
    if (options.callerLogsFailure) {
      this.log.debug(`Request failed for ${endpoint}: ${error.message}`);
      return;
    }
    if (!this.isGatewayOfflineError(error)) {
      this.logApiError(`Request failed for ${endpoint}`, error);
    }
  }

  private logApiError(message: string, error: TTLockApiError): void {
    if (error.wasLogged) {
      return;
    }

    error.wasLogged = true;
    if (error.gatewayTransient) {
      this.log.warn(
        `${message}: ${error.message} (endpoint=${error.endpoint ?? 'unknown'} errcode=${error.errcode ?? 'n/a'}).`,
      );
      return;
    }
    if (this.isGatewayOfflineError(error)) {
      this.log.warn(
        `${message}: gateway offline (endpoint=${error.endpoint ?? 'unknown'} errcode=${error.errcode ?? 'n/a'}). ` +
        'Will retry on next poll/discovery cycle.',
      );
      return;
    }

    const network = error.networkFailure ? ` network=${error.networkFailure} code=${error.causeCode ?? 'n/a'}` : '';
    this.log.error(
      `${message}: category=${error.category} retryable=${error.retryable} endpoint=${error.endpoint ?? 'unknown'} ` +
      `status=${error.statusCode ?? 'n/a'} errcode=${error.errcode ?? 'n/a'}${network} message=${error.message}`,
    );
  }

  private isGatewayOfflineError(error: TTLockApiError): boolean {
    return error.category === TTLockApiErrorCategory.GatewayOffline;
  }

  // Known error codes decide first; the message text is only a fallback for codes not handled here
  private normalizeApiResponseError(payload: ApiErrorPayload, endpoint: string): TTLockApiError {
    const errcode = payload.errcode;
    const errmsg = payload.errmsg ?? 'Unknown API error';
    if (errcode === -3002) {
      return this.gatewayOfflineError(errmsg, endpoint, errcode);
    }
    // -3003: the gateway is busy. errcode 1 ("failed or means no") on a read or lock/unlock through the gateway: the
    // gateway could not reach the lock this time. Those are safe to send again; a passcode add or delete is not.
    if (errcode === -3003 || (errcode === 1 && TTLockApi.resendSafeGatewayEndpoints.includes(endpoint))) {
      const error = new TTLockApiError(
        errcode === -3003 ? `TTLock gateway busy: ${errmsg}` : `TTLock gateway could not reach the lock: ${errmsg}`,
        TTLockApiErrorCategory.ServerTransient,
        false,
        endpoint,
        undefined,
        errcode,
      );
      error.gatewayTransient = true;
      return error;
    }
    if (this.looksAuthError(undefined, errcode, errmsg)) {
      return new TTLockApiError(
        `TTLock authentication error: ${errmsg}`,
        TTLockApiErrorCategory.AuthExpired,
        false,
        endpoint,
        undefined,
        errcode,
      );
    }
    if (this.looksRateLimitError(undefined, errcode, errmsg)) {
      return new TTLockApiError(
        `TTLock rate limit error: ${errmsg}`,
        TTLockApiErrorCategory.RateLimited,
        true,
        endpoint,
        undefined,
        errcode,
      );
    }
    if (/gateway is offline/i.test(errmsg)) {
      return this.gatewayOfflineError(errmsg, endpoint, errcode);
    }
    return new TTLockApiError(
      `TTLock API returned errcode=${errcode ?? 'n/a'} errmsg=${errmsg}`,
      TTLockApiErrorCategory.ClientInvalidRequest,
      false,
      endpoint,
      undefined,
      errcode,
    );
  }

  // Not gatewayTransient: retrying within a lock command's time limit does not bring a gateway back
  private gatewayOfflineError(errmsg: string, endpoint: string, errcode: number | undefined): TTLockApiError {
    return new TTLockApiError(
      `TTLock gateway offline: ${errmsg}`,
      TTLockApiErrorCategory.GatewayOffline,
      false,
      endpoint,
      undefined,
      errcode,
    );
  }

  private normalizeError(error: unknown, endpoint?: string): TTLockApiError {
    if (error instanceof TTLockApiError) {
      return error;
    }

    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const responseData = error.response?.data as ApiErrorPayload | undefined;
      const errcode = this.isObject(responseData) ? responseData.errcode : undefined;
      const errmsg = this.isObject(responseData) ? responseData.errmsg : undefined;

      if (this.looksAuthError(status, errcode, errmsg)) {
        return new TTLockApiError(
          `Authentication failed for ${endpoint ?? 'request'}: ${errmsg ?? error.message}`,
          TTLockApiErrorCategory.AuthExpired,
          false,
          endpoint,
          status,
          errcode,
          error,
        );
      }

      if (this.looksRateLimitError(status, errcode, errmsg)) {
        const retryAfterMs = status === 429 ? this.parseRetryAfterMs(error.response?.headers?.['retry-after']) : undefined;
        const rateLimited = new TTLockApiError(
          `Rate limited on ${endpoint ?? 'request'}: ${errmsg ?? error.message}` +
          (retryAfterMs !== undefined ? ` (TTLock asked to wait ${Math.ceil(retryAfterMs / 1000)}s)` : ''),
          TTLockApiErrorCategory.RateLimited,
          true,
          endpoint,
          status,
          errcode,
          error,
        );
        if (retryAfterMs !== undefined) {
          rateLimited.retryAfterMs = retryAfterMs;
        }
        return rateLimited;
      }

      if (!error.response || error.code === 'ECONNABORTED') {
        const networkFailure = classifyNetworkFailure(errorCodes(error));
        const networkError = networkFailure === 'tls'
          ? new TTLockApiError(
            `TLS error on ${endpoint ?? 'request'}: ${error.message} (check the system clock and CA certificates)`,
            TTLockApiErrorCategory.NetworkTransient,
            false,
            endpoint,
            status,
            errcode,
            error,
          )
          : new TTLockApiError(
            `Network error on ${endpoint ?? 'request'}: ${error.message}`,
            TTLockApiErrorCategory.NetworkTransient,
            true,
            endpoint,
            status,
            errcode,
            error,
          );
        networkError.networkFailure = networkFailure;
        return networkError;
      }

      if (status !== undefined && status >= 500) {
        return new TTLockApiError(
          `Server error on ${endpoint ?? 'request'}: status=${status}`,
          TTLockApiErrorCategory.ServerTransient,
          true,
          endpoint,
          status,
          errcode,
          error,
        );
      }

      if (status !== undefined && status >= 400) {
        return new TTLockApiError(
          `Client error on ${endpoint ?? 'request'}: status=${status}`,
          TTLockApiErrorCategory.ClientInvalidRequest,
          false,
          endpoint,
          status,
          errcode,
          error,
        );
      }

      return new TTLockApiError(
        `Unknown axios error on ${endpoint ?? 'request'}: ${error.message}`,
        TTLockApiErrorCategory.Unknown,
        false,
        endpoint,
        status,
        errcode,
        error,
      );
    }

    if (error instanceof Error) {
      const isTimeout = /timed out|timeout/i.test(error.message);
      return new TTLockApiError(
        error.message,
        isTimeout ? TTLockApiErrorCategory.NetworkTransient : TTLockApiErrorCategory.Unknown,
        isTimeout,
        endpoint,
        undefined,
        undefined,
        error,
      );
    }

    return new TTLockApiError(
      `Unknown error: ${JSON.stringify(error)}`,
      TTLockApiErrorCategory.Unknown,
      false,
      endpoint,
      undefined,
      undefined,
      error,
    );
  }

  private looksAuthError(status?: number, errcode?: number, message?: string): boolean {
    if (status === 401 || status === 403) {
      return true;
    }
    if (typeof errcode === 'number' && TTLockApi.authErrcodes.includes(errcode)) {
      return true;
    }
    // Only wording that names a token problem. Words like 'auth', 'login' or 'expired' also appear in lock and
    // passcode errors, and treating those as auth errors costs a token refresh, a login and a retry each time.
    return /invalid.?token|token.*(expired|invalid)|invalid_grant|access.?token/i.test(message ?? '');
  }

  private looksRateLimitError(status?: number, errcode?: number, message?: string): boolean {
    if (status === 429) {
      return true;
    }
    if (typeof errcode === 'number' && TTLockApi.rateLimitErrcodes.includes(errcode)) {
      return true;
    }
    // Not a bare 'limit', which also appears in other errors (for example a limit on passcodes); rate limited
    // requests are retried, and a passcode add must not be sent again for that
    return /too many requests|rate.?limit|too frequent/i.test(message ?? '');
  }

  // Retry-After is a number of seconds or an HTTP date
  private parseRetryAfterMs(value: unknown): number | undefined {
    if (typeof value !== 'string' && typeof value !== 'number') {
      return undefined;
    }
    const text = String(value).trim();
    if (/^\d+(\.\d+)?$/.test(text)) {
      return Math.round(Number(text) * 1000);
    }
    const date = Date.parse(text);
    return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
  }

  private shouldRetry(error: TTLockApiError, options: RequestOptions): boolean {
    switch (options.retry ?? 'transient') {
      case 'none':
        return false;
      case 'notSent':
        // Only failures that prove TTLock did not act on the request: it never reached TTLock, the gateway was
        // busy, or TTLock turned it away for too many requests
        return error.networkFailure === 'notSent' || error.errcode === -3003 || error.category === TTLockApiErrorCategory.RateLimited;
      case 'transient':
        return error.retryable || (error.gatewayTransient && options.retryGatewayErrors === true);
    }
  }

  private getRetryDelayMs(attempt: number): number {
    const baseDelay = Math.min(8000, Math.pow(2, attempt) * 1000);
    const jitter = Math.floor(Math.random() * 250);
    return baseDelay + jitter;
  }

  // Ends early when the client stops, so a wait does not hold up Homebridge's shutdown, and once signal aborts
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.stopped || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        this.sleepWakers.delete(wake);
        signal?.removeEventListener('abort', wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.sleepWakers.add(wake);
      signal?.addEventListener('abort', wake, { once: true });
    });
  }

  // TTLock lists come in pages. Page 1 is asked for with a large page size, so the next pages are read only when TTLock
  // reports more than one (it may cap the page size). Each page is an API call.
  private async readRemainingPages<Item>(
    endpoint: string,
    data: Record<string, unknown>,
    first: { list: Item[]; pages?: unknown },
    options: RequestOptions = {},
  ): Promise<Item[]> {
    const items = [...first.list];
    const pages = typeof first.pages === 'number' && Number.isFinite(first.pages) ? Math.min(first.pages, MAX_LIST_PAGES) : 1;
    for (let pageNo = 2; pageNo <= pages; pageNo++) {
      this.log.debug(`Reading page ${pageNo} of ${pages} of ${endpoint}`);
      const page = await this.makeAuthenticatedRequest<{ list?: Item[] }>(endpoint, 'GET', { ...data, pageNo }, options);
      if (!Array.isArray(page.list) || page.list.length === 0) {
        break;
      }
      items.push(...page.list);
    }
    return items;
  }

  private isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
  }

  public async listLocksForSetup(): Promise<TTLockSetupLock[]> {
    const response = await this.makeAuthenticatedRequest<{
      list: { electricQuantity?: number; featureValue?: string; lockAlias?: string; lockId: string | number; lockMac?: string }[];
      pageNo: number;
      pageSize: number;
      pages: number;
      total: number;
    }>('lock/list', 'GET', { pageNo: 1, pageSize: LIST_PAGE_SIZE });

    if (!response.list || !Array.isArray(response.list)) {
      this.log.error('Invalid response format: expected list of locks');
      throw new TTLockApiError(
        'Invalid response format: expected list of locks',
        TTLockApiErrorCategory.InvalidResponse,
        false,
        'lock/list',
      );
    }

    const lockEntries = await this.readRemainingPages('lock/list', { pageSize: LIST_PAGE_SIZE }, response);
    const locks: TTLockSetupLock[] = [];
    for (const lock of lockEntries) {
      const featureInfo = await this.getFeatureInfo(lock.featureValue ?? '');
      const id = lock.lockId.toString();
      locks.push({
        battery: lock.electricQuantity,
        id,
        mac: lock.lockMac,
        name: lock.lockAlias || id,
        passcodeSupported: featureInfo.passcode,
      });
    }
    return locks;
  }

  // skipStateFor: locks whose state is not read, because their own polls keep it current. Each read is an API call
  // and a gateway request.
  public async getDevices(
    skipStateFor: ReadonlySet<string> = new Set(),
    priority: ApiCallPriority = 'background',
  ): Promise<TTLockDevice[]> {
    const response = await this.makeAuthenticatedRequest<{
      list: { electricQuantity: number; featureValue: string; lockAlias: string; lockId: string; lockMac: string }[];
      pageNo: number;
      pageSize: number;
      pages: number;
      total: number;
    }>('lock/list', 'GET', { pageNo: 1, pageSize: LIST_PAGE_SIZE }, { priority });

    if (!response.list || !Array.isArray(response.list)) {
      this.log.error('Invalid response format: expected list of locks');
      throw new TTLockApiError(
        'Invalid response format: expected list of locks',
        TTLockApiErrorCategory.InvalidResponse,
        false,
        'lock/list',
      );
    }

    const lockEntries = await this.readRemainingPages('lock/list', { pageSize: LIST_PAGE_SIZE }, response, { priority });
    const lockList: TTLockDevice[] = [];
    for (const lock of lockEntries) {
      const featureInfo = await this.getFeatureInfo(lock.featureValue);
      try {
        const ttlockDevice: TTLockDevice = {} as TTLockDevice;
        ttlockDevice.feature_info = featureInfo;
        ttlockDevice.sys_info = await this.getDeviceDetails(lock.lockId, !skipStateFor.has(String(lock.lockId)), priority) as SysInfo;
        ttlockDevice.sys_info.alias = lock.lockAlias;
        const battery = this.toBatteryLevel(lock.electricQuantity);
        if (battery !== undefined) {
          ttlockDevice.sys_info.battery = battery;
        }
        ttlockDevice.sys_info.device_id = lock.lockId.toString();
        ttlockDevice.sys_info.mac = lock.lockMac;
        if (ttlockDevice.feature_info.passcode) {
          const passcodeList = await this.getPasscodesForDiscovery(lock.lockId, priority);
          if (passcodeList) {
            ttlockDevice.sys_info.passcodes = passcodeList.passcodes;
            ttlockDevice.sys_info.passcode_list_length = passcodeList.listLength;
          }
        }
        ttlockDevice.offline = false;
        ttlockDevice.last_seen = new Date();
        lockList.push(ttlockDevice);
      } catch (error) {
        const normalized = this.normalizeError(error, 'lock/detail|lock/queryOpenState');
        this.logApiError(`Failed to fetch details for lock ${lock.lockId}`, normalized);
        // Still reported: TTLock lists the lock, so it must not look gone and be aged out of HomeKit
        lockList.push(this.incompleteDevice(lock, featureInfo));
      }
    }
    return lockList;
  }

  // What lock/list says about a lock whose details could not be read: enough to keep it, not to add it
  private incompleteDevice(
    lock: { lockAlias: string; lockId: string; lockMac: string },
    featureInfo: FeatureInfo,
  ): TTLockDevice {
    return {
      discovery_incomplete: true,
      feature_info: featureInfo,
      last_seen: new Date(),
      offline: false,
      sys_info: { alias: lock.lockAlias, device_id: lock.lockId.toString(), mac: lock.lockMac } as SysInfo,
    };
  }

  // A lock whose access codes could not be listed is kept without them; HomeKit lists them when it first asks
  private async getPasscodesForDiscovery(lockId: string, priority: ApiCallPriority): Promise<PasscodeList | undefined> {
    try {
      return await this.getPasscodes(lockId, { priority });
    } catch (error) {
      const normalized = this.normalizeError(error, 'lock/listKeyboardPwd');
      this.logApiError(`Failed to fetch access codes for lock ${lockId}`, normalized);
      this.log.debug(`Keeping lock ${lockId} without its access codes; they are listed when HomeKit asks for them`);
      return undefined;
    }
  }

  async getDeviceDetails(lockId: string, readState = true, priority: ApiCallPriority = 'background'): Promise<Partial<SysInfo>> {
    const sysInfo: Partial<SysInfo> = {};
    const detailResponse = await this.makeAuthenticatedRequest<{
      firmwareRevision: string;
      hardwareRevision: string;
      modelNum: string;
    }>('lock/detail', 'GET', { lockId }, { priority });
    const stateResponse = readState ? await this.queryStateForDiscovery(lockId, priority) : undefined;
    if (!detailResponse.firmwareRevision || !detailResponse.hardwareRevision || !detailResponse.modelNum) {
      throw new TTLockApiError(
        `Invalid lock/detail response for lockId=${lockId}`,
        TTLockApiErrorCategory.InvalidResponse,
        false,
        'lock/detail',
      );
    }
    sysInfo.fw_ver = detailResponse.firmwareRevision.split('.').slice(0, 3).join('.');
    sysInfo.hw_ver = detailResponse.hardwareRevision;
    sysInfo.model = detailResponse.modelNum;
    const state = this.toHomeKitLockState(stateResponse?.state);
    if (state !== undefined) {
      sysInfo.state = state;
      this.recordDiscoveryStateRead(String(lockId), typeof stateResponse?.electricQuantity === 'number');
    }
    return sysInfo;
  }

  // lock/queryOpenState state: 0 locked, 1 unlocked, 2 unknown. HomeKit LockCurrentState: 0 UNSECURED, 1 SECURED,
  // 2 JAMMED, 3 UNKNOWN. Anything but 0 or 1 is UNKNOWN, never JAMMED; undefined when TTLock sent no state at all.
  private toHomeKitLockState(state: unknown): number | undefined {
    if (state === 0) {
      return 1;
    }
    if (state === 1) {
      return 0;
    }
    return typeof state === 'number' ? 3 : undefined;
  }

  // A busy gateway or a lock it briefly cannot reach must not drop the lock until the next discovery (12h by
  // default). Return undefined instead, so the lock is kept and the next poll fills in its state. Not retried:
  // the lock's polls read the state again anyway, and retries would hold up the rest of discovery.
  private async queryStateForDiscovery(
    lockId: string,
    priority: ApiCallPriority,
  ): Promise<{ state: number; electricQuantity?: number } | undefined> {
    try {
      return await this.makeAuthenticatedRequest<{
        state: number;
        electricQuantity?: number;
      }>('lock/queryOpenState', 'GET', { lockId }, { retry: 'none', priority });
    } catch (error) {
      const temporary = error instanceof TTLockApiError && (
        error.gatewayTransient ||
        error.category === TTLockApiErrorCategory.GatewayOffline ||
        error.category === TTLockApiErrorCategory.NetworkTransient ||
        error.category === TTLockApiErrorCategory.RateLimited ||
        error.category === TTLockApiErrorCategory.ServerTransient
      );
      if (!temporary) {
        throw error;
      }
      this.log.warn(`Could not read the state of lock ${lockId} during discovery (${error.message}); keeping the lock`);
      return undefined;
    }
  }

  // shouldYield: whether a HomeKit write for this lock is waiting for the poll to finish
  public async getSysInfo(lockId: string, shouldYield?: () => boolean): Promise<Partial<SysInfo>> {
    this.log.debug(`Fetching sys_info for lock: ${lockId}`);
    // A failed poll is not retried: the next poll reads the lock again, and retries would hold up the lock's
    // commands, which wait for the poll to finish. Nor does it wait for the gateway: while another request uses
    // the gateway queue, the poll is skipped. The lock logs a failed poll, once per run of failures.
    const pollOptions: RequestOptions = { retry: 'none', skipIfGatewayBusy: true, callerLogsFailure: true };
    const sysInfo: Partial<SysInfo> = {};
    const stateResponse = await this.makeAuthenticatedRequest<{
      state: number;
      electricQuantity?: number;
    }>('lock/queryOpenState', 'GET', { lockId }, pollOptions);
    const state = this.toHomeKitLockState(stateResponse.state);
    if (state === undefined) {
      // Showing a state TTLock did not send would be a guess; keep the last known one
      throw new TTLockApiError(
        `lock/queryOpenState returned no lock state for lockId=${lockId}`,
        TTLockApiErrorCategory.InvalidResponse,
        false,
        'lock/queryOpenState',
      );
    }
    sysInfo.state = state;
    // lock/queryOpenState also returns electricQuantity; only make the extra call if it is missing
    let electricQuantity: unknown = stateResponse.electricQuantity;
    if (typeof electricQuantity === 'number') {
      this.recordPollCalls(lockId, true);
    } else if (shouldYield?.()) {
      // A second gateway request would hold up the waiting write by up to the gateway timeout, enough for a lock
      // command to miss its time limit. The state was read; keep the last known battery level. Counted as a poll that
      // takes two calls, as this lock's polls do when no command is waiting.
      this.recordPollCalls(lockId, false);
      this.log.debug(`Not reading the battery level of lock ${lockId} now: a HomeKit command for it is waiting`);
    } else {
      this.recordPollCalls(lockId, false);
      try {
        const batteryResponse = await this.makeAuthenticatedRequest<{
          electricQuantity?: number;
        }>(
          'lock/queryElectricQuantity',
          'GET',
          { lockId },
          pollOptions,
        );
        electricQuantity = batteryResponse.electricQuantity;
      } catch (error) {
        // The state was read; return it and keep the last known battery level
        this.log.debug(`Could not read the battery level of lock ${lockId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Left out when unknown: the poll merges this into the lock, so the last known level stays
    const battery = this.toBatteryLevel(electricQuantity);
    if (battery !== undefined) {
      sysInfo.battery = battery;
    }
    return sysInfo;
  }

  private recordPollCalls(lockId: string, withBattery: boolean): void {
    const polls = this.recentPollsWithBattery.get(lockId) ?? [];
    polls.push(withBattery);
    if (polls.length > POLL_CALLS_WINDOW) {
      polls.shift();
    }
    this.recentPollsWithBattery.set(lockId, polls);
  }

  // Discovery's lock/queryOpenState is the request a poll starts with, so its answer shows whether this lock's polls
  // take one call or two. A lock not polled yet gets it as every poll of its window, so polling is paced for it from
  // the first round instead of coming down over POLL_CALLS_WINDOW polls; a lock already polled gets it as one more poll.
  // Only this read counts: lock/list also has a battery level, but that does not show that lock/queryOpenState has one.
  private recordDiscoveryStateRead(lockId: string, withBattery: boolean): void {
    if ((this.recentPollsWithBattery.get(lockId) ?? []).length > 0) {
      this.recordPollCalls(lockId, withBattery);
      return;
    }
    this.recentPollsWithBattery.set(lockId, new Array<boolean>(POLL_CALLS_WINDOW).fill(withBattery));
  }

  // The API calls one poll of each of these locks takes, added up; polling is paced from it. Each lock counts as one
  // call plus the share of its last POLL_CALLS_WINDOW polls that took a second call, so the sum can be a fraction.
  // Polls a lock has not had yet count as taking two calls, so a lock that neither discovery nor a poll has read counts
  // as two, and no lock counts as less until a read has shown that its polls take one call. A lock whose battery level
  // comes and goes moves the sum by at most 1/POLL_CALLS_WINDOW at each poll instead of by a whole call, so it rarely
  // puts the interval of every lock well off. The other side: a lock that from now on always takes two calls counts as
  // two only after POLL_CALLS_WINDOW polls.
  public estimatePollCalls(lockIds: readonly string[]): number {
    return lockIds.reduce((calls, lockId) => {
      const pollsWithBattery = (this.recentPollsWithBattery.get(lockId) ?? []).filter(withBattery => withBattery).length;
      return calls + 2 - pollsWithBattery / POLL_CALLS_WINDOW;
    }, 0);
  }

  // electricQuantity is a percentage; anything else is not a battery level
  private toBatteryLevel(electricQuantity: unknown): number | undefined {
    if (typeof electricQuantity !== 'number' || !Number.isFinite(electricQuantity) || electricQuantity < 0) {
      return undefined;
    }
    return Math.min(100, Math.round(electricQuantity));
  }

  async getFeatureInfo(featureValue: string): Promise<FeatureInfo> {
    this.log.debug('Calculating feature info');
    const featureInfo: FeatureInfo = {} as FeatureInfo;
    try {
      if (!featureValue || typeof featureValue !== 'string') {
        featureInfo.passcode = false;
        return featureInfo;
      }
      const hex = featureValue.replace(/[^0-9a-fA-F]/g, '') || '0';
      const value = BigInt(`0x${hex}`);
      featureInfo.passcode = ((value >> 0n) & 1n) === 1n;
      return featureInfo;
    } catch (error) {
      const normalized = this.normalizeError(error, 'feature/parse');
      this.logApiError('Failed to parse featureValue', normalized);
      featureInfo.passcode = false;
      return featureInfo;
    }
  }

  // finishBy: performance.now() time by which the command must be done, so a lock never moves long after it was
  // asked to
  public async lock(lockId: string, options: LockCommandOptions): Promise<void> {
    this.log.debug(`Locking lock: ${lockId}`);
    await this.makeAuthenticatedRequest('lock/lock', 'POST', { lockId }, this.lockCommandOptions(options));
    this.log.debug(`Lock ${lockId} locked`);
  }

  public async unlock(lockId: string, options: LockCommandOptions): Promise<void> {
    this.log.debug(`Unlocking lock: ${lockId}`);
    await this.makeAuthenticatedRequest('lock/unlock', 'POST', { lockId }, this.lockCommandOptions(options));
    this.log.debug(`Lock ${lockId} unlocked`);
  }

  // Even the first attempt is only sent if it can finish, timeout included, by finishBy
  private lockCommandOptions(options: LockCommandOptions): RequestOptions {
    return {
      retryGatewayErrors: true,
      sendBy: options.finishBy - this.gatewayRequestTimeoutMs,
      finishBy: options.finishBy,
      priority: 'user',
    };
  }

  public async getPasscodes(lockId: string, options: RequestOptions = {}): Promise<PasscodeList> {
    this.log.debug(`Fetching passcodes for lock: ${lockId}`);
    const response = await this.makeAuthenticatedRequest<{
      list: ({
        keyboardPwdId?: unknown;
        keyboardPwd?: unknown;
        keyboardPwdType?: unknown;
        startDate?: unknown;
        endDate?: unknown;
      } | null)[];
      pageNo: number;
      pageSize: number;
      pages: number;
      total: number;
    }>('lock/listKeyboardPwd', 'GET', { lockId, pageNo: 1, pageSize: LIST_PAGE_SIZE, orderBy: 0 }, options);

    if (!response.list || !Array.isArray(response.list)) {
      this.log.error('Invalid response format: expected list of passcodes');
      throw new TTLockApiError(
        'Invalid response format: expected list of passcodes',
        TTLockApiErrorCategory.InvalidResponse,
        false,
        'lock/listKeyboardPwd',
      );
    }

    // An entry without an id or a code cannot be sent to HomeKit; it is left out, and the rest of the list is still
    // used
    const passcodes: Passcode[] = [];
    const passcodeEntries = await this.readRemainingPages(
      'lock/listKeyboardPwd', { lockId, pageSize: LIST_PAGE_SIZE, orderBy: 0 }, response, options,
    );
    for (const [position, item] of passcodeEntries.entries()) {
      const passcodeId = item?.keyboardPwdId;
      const passcode = item?.keyboardPwd;
      if (!item || (typeof passcodeId !== 'number' && typeof passcodeId !== 'string') || passcodeId === '' ||
        typeof passcode !== 'string' || passcode === '') {
        continue;
      }
      passcodes.push({
        passcode_id: String(passcodeId),
        lock_id: String(lockId),
        passcode,
        type: this.toOptionalNumber(item.keyboardPwdType),
        start_date: this.toOptionalNumber(item.startDate),
        end_date: this.toOptionalNumber(item.endDate),
        list_position: position,
      });
    }
    const leftOut = passcodeEntries.length - passcodes.length;
    this.log.debug(
      `Found ${passcodes.length} passcodes for lock: ${lockId}` +
      (leftOut > 0 ? ` (left out ${leftOut} without a passcode id or code)` : ''),
    );
    // The whole list's length as well, even when every entry is left out: the first HomeKit identifiers start new
    // codes after it, so a new code never gets the identifier of an entry left out
    return { passcodes, listLength: passcodeEntries.length };
  }

  private toOptionalNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  // A passcode add, change or delete that got no answer may have been applied, so it is only sent again when it surely
  // was not. signal: aborted once HomeKit stops waiting; nothing is sent after it, and a request already sent is left
  // to finish.
  public async addPasscode(lockId: string, passcode: string, signal?: AbortSignal): Promise<{ keyboardPwdId?: unknown }> {
    this.log.debug(`Adding passcode to lock: ${lockId}`);
    const response = await this.makeAuthenticatedRequest<{ keyboardPwdId?: unknown }>('keyboardPwd/add', 'POST', {
      lockId,
      keyboardPwd: passcode,
      keyboardPwdType: 2,
      addType: 2,
    }, { retry: 'notSent', signal, priority: 'user' });
    this.log.debug(`Passcode added to lock: ${lockId}`);
    return response;
  }

  // Gives the passcode a new code, keeping its id. TTLock answers only whether it did.
  public async changePasscode(lockId: string, passcodeId: string, passcode: string, signal?: AbortSignal): Promise<void> {
    this.log.debug(`Changing passcode for lock: ${lockId}`);
    await this.makeAuthenticatedRequest('keyboardPwd/change', 'POST', {
      lockId,
      keyboardPwdId: passcodeId,
      newKeyboardPwd: passcode,
      changeType: 2,
    }, { retry: 'notSent', signal, priority: 'user' });
    this.log.debug(`Passcode changed for lock: ${lockId}`);
  }

  public async deletePasscode(lockId: string, passcodeId: string, signal?: AbortSignal): Promise<void> {
    this.log.debug(`Deleting passcode for lock: ${lockId}`);
    await this.makeAuthenticatedRequest('keyboardPwd/delete', 'POST', {
      lockId,
      keyboardPwdId: passcodeId,
      deleteType: 2,
    }, { retry: 'notSent', signal, priority: 'user' });
    this.log.debug(`Passcode deleted for lock: ${lockId}`);
  }
}
