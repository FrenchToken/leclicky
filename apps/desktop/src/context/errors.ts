// Typed errors of the context layer (SPEC §G). Callers branch on `code`, never on message text.

export class ContextError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A CDP call did not get an answer in time. */
export class CdpTimeoutError extends ContextError {
  constructor(readonly method: string, readonly timeoutMs: number) {
    super('cdp_timeout', `CDP ${method} timed out after ${timeoutMs} ms`);
  }
}

/** The browser answered with a protocol error. */
export class CdpProtocolError extends ContextError {
  constructor(readonly method: string, readonly protocolCode: number, protocolMessage: string, readonly data?: string) {
    super('cdp_protocol', `CDP ${method} failed (${protocolCode}): ${protocolMessage}${data ? ` — ${data}` : ''}`);
  }
}

/** The websocket closed (or never opened) while a call was pending. */
export class CdpClosedError extends ContextError {
  constructor(reason: string) {
    super('cdp_closed', `CDP connection closed: ${reason}`);
  }
}

/** Guided Chrome cannot run here (binary missing, launch failure, profile locked). */
export class GuidedChromeError extends ContextError {
  constructor(code: 'chrome_missing' | 'chrome_launch' | 'chrome_profile_locked' | 'chrome_not_open', message: string) {
    super(code, message);
  }
}

/** D5: the frame still shows OpenClicky marks after one retry. Grounding must return `stale`. */
export class StaleFrameError extends ContextError {
  constructor(readonly sourceId: string, readonly inkPixels: number) {
    super('stale', `frame from ${sourceId} still contains ${inkPixels} ink pixel(s) inside live marks; withheld`);
  }
}

/** No screen source can produce a real frame (no permission, no test surface). */
export class ScreenUnavailableError extends ContextError {
  constructor(readonly reason: string, readonly permission?: 'screen') {
    super(permission ? 'screen_permission' : 'screen_unavailable', reason);
  }
}

/** The DOM context cannot be captured (no guided Chrome page, evaluate failed). */
export class DomUnavailableError extends ContextError {
  constructor(reason: string) {
    super('dom_unavailable', reason);
  }
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

export function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}
