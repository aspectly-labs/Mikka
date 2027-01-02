import { publishDiagnosticError } from '../primitives/diagnostics'

export type ReplyRead<T> = { done: false } | { done: true; value: T };
/** Subscriptions own transport recovery; reconnection requests one fresh read. */
export type ReplyObserver = { readonly lost: boolean; close(): void };
export type ReplyChanged = (reason?: "notification" | "lost") => void;
export type ReplySubscription = (
  changed: ReplyChanged,
  signal: AbortSignal,
) => (() => void) | ReplyObserver | Promise<(() => void) | ReplyObserver>;
export type ReplyWaitCompletion = {
  outcome: "resolved" | "deadline" | "aborted" | "error";
  readCalls: number;
  finalReadCalls: number;
  notificationWakes: number;
  lossWakes: number;
  fallbackWakes: number;
  observedLost: boolean;
  observerKind: "none" | "callback" | "transactional";
  setupState: "not_started" | "pending" | "ready";
  observerClosed: boolean;
  aborted: boolean;
  setupMs: number;
  durationMs: number;
};

type ReplyWaitState = {
  readonly started: number;
  readonly fallbackWakes: 0;
  outcome: ReplyWaitCompletion["outcome"];
  readCalls: number;
  finalReadCalls: number;
  notificationWakes: number;
  lossWakes: number;
  observedLost: boolean;
  observerClosed: boolean;
  observerKind: ReplyWaitCompletion["observerKind"];
  setupState: ReplyWaitCompletion["setupState"];
  setupStarted: number | undefined;
  setupEnded: number | undefined;
  dirty: boolean;
  wake: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  unsubscribe: () => void;
  observer: ReplyObserver | undefined;
  closed: boolean;
};

function createReplyWaitState(): ReplyWaitState {
  return {
    started: Date.now(),
    fallbackWakes: 0,
    outcome: "error",
    readCalls: 0,
    finalReadCalls: 0,
    notificationWakes: 0,
    lossWakes: 0,
    observedLost: false,
    observerClosed: false,
    observerKind: "none",
    setupState: "not_started",
    setupStarted: undefined,
    setupEnded: undefined,
    dirty: false,
    wake: undefined,
    timer: undefined,
    unsubscribe: () => {},
    observer: undefined,
    closed: false,
  };
}

function createAbortRace(signal?: AbortSignal) {
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => {
    rejectAbort(
      signal?.reason ??
        new DOMException("The waiting request was cancelled", "AbortError"),
    );
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    aborted,
    dispose: () => signal?.removeEventListener("abort", onAbort),
  };
}

async function subscribeForReply(
  state: ReplyWaitState,
  subscribe: ReplySubscription,
  changed: ReplyChanged,
  deadline: number,
  lifetime: AbortController,
  aborted: Promise<never>,
  signal?: AbortSignal,
): Promise<void> {
  // Abort/deadline do not wait behind LISTEN establishment. A late result
  // closes itself; the shared subscriber receives the same cancellation.
  let deadlineReached = false;
  state.setupState = "pending";
  state.setupStarted = Date.now();
  const preparing = Promise.resolve(subscribe(changed, lifetime.signal)).then(
    (value) => {
      state.setupState = "ready";
      state.setupEnded = Date.now();
      state.observerKind =
        typeof value === "function" ? "callback" : "transactional";
      const close = () => {
        try {
          if (typeof value === "function") value();
          else value.close();
          state.observerClosed = true;
        } catch (error) {
          state.outcome = "error";
          throw error;
        }
      };
      if (state.closed || deadlineReached || signal?.aborted) close();
      else {
        state.unsubscribe = close;
        if (typeof value !== "function") state.observer = value;
      }
    },
  );
  await Promise.race([
    preparing,
    aborted,
    new Promise<void>((resolve) => {
      state.timer = setTimeout(
        () => {
          deadlineReached = true;
          lifetime.abort();
          resolve();
        },
        Math.max(0, deadline - Date.now()),
      );
    }),
  ]);
  clearTimeout(state.timer);
  state.timer = undefined;
}

async function waitForNextWake(
  state: ReplyWaitState,
  deadline: number,
  aborted: Promise<never>,
): Promise<void> {
  await Promise.race([
    new Promise<void>((resolve) => {
      state.wake = resolve;
      if (state.observer?.lost) state.observedLost = true;
      // A lost transport reconnects in the observer. Never turn loss into
      // periodic business reads; a restored subscription emits one wake.
      state.timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    }),
    aborted,
  ]);
  clearTimeout(state.timer);
  state.timer = undefined;
  state.wake = undefined;
}

function emitReplyCompletion(
  state: ReplyWaitState,
  signal: AbortSignal | undefined,
  onComplete: ((completion: ReplyWaitCompletion) => void) | undefined,
): void {
  // Observe only counters and lifecycle state, after logical unsubscribe.
  // A pending setup's late close is not claimed complete by this snapshot.
  const ended = Date.now();
  try {
    onComplete?.({
      outcome: state.outcome,
      readCalls: state.readCalls,
      finalReadCalls: state.finalReadCalls,
      notificationWakes: state.notificationWakes,
      lossWakes: state.lossWakes,
      fallbackWakes: state.fallbackWakes,
      observedLost: state.observedLost,
      observerKind: state.observerKind,
      setupState: state.setupState,
      observerClosed: state.observerClosed,
      aborted: signal?.aborted ?? false,
      setupMs:
        state.setupStarted === undefined
          ? 0
          : Math.max(0, (state.setupEnded ?? ended) - state.setupStarted),
      durationMs: Math.max(0, ended - state.started),
    });
  } catch (error) {
    publishDiagnosticError('mcp.replyWait.diagnostic', error);
  }
}

/** A notification is a hint to reread, never a reply or an authorization result.
 * Register first, then read; a change during a read requires another read. */
export async function waitForReply<T>(
  read: (final: boolean) => Promise<ReplyRead<T>>,
  options: {
    deadline: number;
    subscribe: ReplySubscription;
    signal?: AbortSignal;
    onComplete?: (completion: ReplyWaitCompletion) => void;
  },
): Promise<T> {
  const { deadline, signal } = options;
  const state = createReplyWaitState();
  const lifetime = new AbortController();
  const { aborted, dispose } = createAbortRace(signal);
  const changed: ReplyChanged = (reason = "notification") => {
    if (reason === "lost") {
      state.lossWakes++;
      state.observedLost = true;
    } else state.notificationWakes++;
    state.dirty = true;
    state.wake?.();
  };
  try {
    signal?.throwIfAborted();
    if (Date.now() < deadline) {
      await subscribeForReply(
        state,
        options.subscribe,
        changed,
        deadline,
        lifetime,
        aborted,
        signal,
      );
    }
    for (;;) {
      signal?.throwIfAborted();
      state.dirty = false;
      const began = Date.now();
      const final = began >= deadline;
      state.readCalls++;
      if (final) state.finalReadCalls++;
      const result = await Promise.race([read(final), aborted]);
      if (result.done) {
        state.outcome = final ? "deadline" : "resolved";
        return result.value;
      }
      if (final)
        throw new Error(
          "The deadline read must return the current reply state",
        );
      if (state.dirty || Date.now() >= deadline) continue;
      await waitForNextWake(state, deadline, aborted);
    }
  } catch (error) {
    if (signal?.aborted) state.outcome = "aborted";
    throw error;
  } finally {
    state.closed = true;
    lifetime.abort();
    clearTimeout(state.timer);
    dispose();
    try {
      state.unsubscribe();
    } finally {
      emitReplyCompletion(state, signal, options.onComplete);
    }
  }
}
