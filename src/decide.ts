export const DEFAULT_IDLE_MINUTES = 31
export const DEFAULT_MIN_TOKENS = 60_000

const MS_PER_MINUTE = 60_000

export interface IdleCompactOptions {
  readonly idleMinutes: number
  readonly minTokens: number
}

export interface SessionSummary {
  readonly id?: string
  readonly parentID?: string | null
}

export interface DecideInput {
  readonly session?: SessionSummary | null
  readonly lastActivityAt?: number | null
  readonly inputTokens?: number | null
  readonly compactedAfterLastActivity?: boolean
  readonly now: number
  readonly options?: Partial<IdleCompactOptions>
}

export type SkipReason =
  | "missing-session"
  | "subagent-session"
  | "already-compacted"
  | "missing-activity-time"
  | "idle-below-threshold"
  | "missing-tokens"
  | "tokens-below-threshold"

export type DecideResult =
  | {
      readonly action: "compact"
      readonly reason: "idle-and-large-context"
      readonly idleMinutes: number
      readonly inputTokens: number
    }
  | {
      readonly action: "skip"
      readonly reason: SkipReason
      readonly idleMinutes: number | null
      readonly inputTokens: number | null
    }

export interface TokenUsageLike {
  readonly input?: unknown
  readonly cache?: {
    readonly read?: unknown
    readonly write?: unknown
  } | null
}

export interface ContextMessageLike {
  readonly id?: unknown
  readonly type?: unknown
  readonly status?: unknown
  readonly tokens?: TokenUsageLike | null
  readonly time?: {
    readonly created?: unknown
    readonly firstToken?: unknown
    readonly streamed?: unknown
    readonly completed?: unknown
  } | null
}

export interface ContextMetrics {
  readonly lastAssistantID?: string
  readonly lastActivityAt?: number
  readonly inputTokens?: number
  readonly hasCompactionAfterLastActivity: boolean
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isNonNegativeFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0
}

export function resolveOptions(raw?: Readonly<Record<string, unknown>> | null): IdleCompactOptions {
  const idleMinutes =
    raw && isPositiveFinite(raw.idleMinutes) ? raw.idleMinutes : DEFAULT_IDLE_MINUTES
  const minTokens =
    raw && isNonNegativeFinite(raw.minTokens) ? raw.minTokens : DEFAULT_MIN_TOKENS
  return { idleMinutes, minTokens }
}

export function extractInputTokens(tokens: TokenUsageLike | null | undefined): number | undefined {
  if (!tokens || typeof tokens !== "object") return undefined
  const cache = tokens.cache
  if (!cache || typeof cache !== "object") return undefined
  if (
    !isNonNegativeFinite(tokens.input) ||
    !isNonNegativeFinite(cache.read) ||
    !isNonNegativeFinite(cache.write)
  ) {
    return undefined
  }
  return tokens.input + cache.read + cache.write
}

export function extractAssistantActivityTime(
  time: ContextMessageLike["time"],
): number | undefined {
  if (!time || typeof time !== "object") return undefined
  for (const candidate of [time.completed, time.streamed, time.firstToken, time.created]) {
    if (isPositiveFinite(candidate)) return candidate
  }
  return undefined
}

export function extractContextMetrics(
  messages: ReadonlyArray<ContextMessageLike> | null | undefined,
): ContextMetrics {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { hasCompactionAfterLastActivity: false }
  }

  let lastAssistantIndex = -1
  let lastAssistant: ContextMessageLike | undefined
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg && msg.type === "assistant") {
      lastAssistantIndex = i
      lastAssistant = msg
      break
    }
  }

  const lastAssistantID =
    lastAssistant && typeof lastAssistant.id === "string" && lastAssistant.id.length > 0
      ? lastAssistant.id
      : undefined
  const lastActivityAt = lastAssistant
    ? extractAssistantActivityTime(lastAssistant.time)
    : undefined
  const inputTokens = lastAssistant ? extractInputTokens(lastAssistant.tokens) : undefined

  let hasCompactionAfterLastActivity = false
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (!msg || msg.type !== "compaction") continue
    if (msg.status === "failed") continue

    if (lastAssistantIndex === -1) {
      hasCompactionAfterLastActivity = true
      break
    }

    if (i > lastAssistantIndex) {
      hasCompactionAfterLastActivity = true
      break
    }

    const compactionCreated = msg.time?.created
    if (
      isPositiveFinite(compactionCreated) &&
      lastActivityAt !== undefined &&
      compactionCreated >= lastActivityAt
    ) {
      hasCompactionAfterLastActivity = true
      break
    }
  }

  return {
    lastAssistantID,
    lastActivityAt,
    inputTokens,
    hasCompactionAfterLastActivity,
  }
}

export function decide(input: DecideInput): DecideResult {
  const options = resolveOptions(input.options)
  const validTokens = isNonNegativeFinite(input.inputTokens) ? input.inputTokens : null
  const validIdleMinutes =
    isPositiveFinite(input.lastActivityAt) && isFiniteNumber(input.now)
      ? (input.now - input.lastActivityAt) / MS_PER_MINUTE
      : null

  if (!input.session || typeof input.session !== "object") {
    return {
      action: "skip",
      reason: "missing-session",
      idleMinutes: validIdleMinutes,
      inputTokens: validTokens,
    }
  }

  if (typeof input.session.parentID === "string" && input.session.parentID.length > 0) {
    return {
      action: "skip",
      reason: "subagent-session",
      idleMinutes: validIdleMinutes,
      inputTokens: validTokens,
    }
  }

  if (input.compactedAfterLastActivity) {
    return {
      action: "skip",
      reason: "already-compacted",
      idleMinutes: validIdleMinutes,
      inputTokens: validTokens,
    }
  }

  if (validIdleMinutes === null) {
    return {
      action: "skip",
      reason: "missing-activity-time",
      idleMinutes: null,
      inputTokens: validTokens,
    }
  }

  if (validIdleMinutes <= options.idleMinutes) {
    return {
      action: "skip",
      reason: "idle-below-threshold",
      idleMinutes: validIdleMinutes,
      inputTokens: validTokens,
    }
  }

  if (validTokens === null) {
    return {
      action: "skip",
      reason: "missing-tokens",
      idleMinutes: validIdleMinutes,
      inputTokens: null,
    }
  }

  if (validTokens < options.minTokens) {
    return {
      action: "skip",
      reason: "tokens-below-threshold",
      idleMinutes: validIdleMinutes,
      inputTokens: validTokens,
    }
  }

  return {
    action: "compact",
    reason: "idle-and-large-context",
    idleMinutes: validIdleMinutes,
    inputTokens: validTokens,
  }
}
