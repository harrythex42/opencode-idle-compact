import { Plugin } from "@opencode/plugin"
import {
  decide,
  extractContextMetrics,
  resolveOptions,
  type DecideResult,
} from "./src/decide.ts"

interface StoredCompactionState {
  compactedAt?: number
  requestedForAssistantID?: string
}

const STORAGE_PREFIX = "compaction-state:"

function storageKey(sessionID: string): string {
  return `${STORAGE_PREFIX}${sessionID}`
}

function parseStoredState(raw: unknown): StoredCompactionState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const record = raw as Record<string, unknown>
  const state: StoredCompactionState = {}
  if (typeof record.compactedAt === "number" && Number.isFinite(record.compactedAt)) {
    state.compactedAt = record.compactedAt
  }
  if (
    typeof record.requestedForAssistantID === "string" &&
    record.requestedForAssistantID.length > 0
  ) {
    state.requestedForAssistantID = record.requestedForAssistantID
  }
  return state
}

function formatMinutes(minutes: number | null): string {
  return minutes === null ? "n/a" : `${minutes.toFixed(1)}m`
}

function formatTokens(tokens: number | null): string {
  return tokens === null ? "n/a" : String(Math.round(tokens))
}

function logDecision(sessionID: string, result: DecideResult): void {
  console.log(
    `[idle-compact] session=${sessionID} idle=${formatMinutes(result.idleMinutes)} tokens=${formatTokens(result.inputTokens)} decision=${result.action} reason=${result.reason}`,
  )
}

function logError(sessionID: string, stage: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  console.error(
    `[idle-compact] session=${sessionID} stage=${stage} decision=skip error=${message}`,
  )
}

export default Plugin.define({
  id: "idle-compact",
  async setup(ctx) {
    const options = resolveOptions(ctx.options)
    const localState = new Map<string, StoredCompactionState>()
    const abortController = new AbortController()

    async function readState(sessionID: string): Promise<StoredCompactionState> {
      const cached = localState.get(sessionID) ?? {}
      let persisted: StoredCompactionState = {}
      try {
        persisted = parseStoredState(await ctx.storage.get(storageKey(sessionID)))
      } catch (error) {
        logError(sessionID, "storage-get", error)
      }

      const compactedAt =
        cached.compactedAt !== undefined && persisted.compactedAt !== undefined
          ? Math.max(cached.compactedAt, persisted.compactedAt)
          : (cached.compactedAt ?? persisted.compactedAt)

      const requestedForAssistantID =
        cached.requestedForAssistantID ?? persisted.requestedForAssistantID

      return { compactedAt, requestedForAssistantID }
    }

    async function writeState(
      sessionID: string,
      patch: StoredCompactionState,
    ): Promise<void> {
      const prev = localState.get(sessionID) ?? {}
      const next: StoredCompactionState = { ...prev }
      if (patch.compactedAt !== undefined) {
        next.compactedAt =
          prev.compactedAt !== undefined
            ? Math.max(prev.compactedAt, patch.compactedAt)
            : patch.compactedAt
      }
      if (patch.requestedForAssistantID !== undefined) {
        next.requestedForAssistantID = patch.requestedForAssistantID
      }
      localState.set(sessionID, next)

      const jsonPayload: Record<string, number | string> = {}
      if (next.compactedAt !== undefined) jsonPayload.compactedAt = next.compactedAt
      if (next.requestedForAssistantID !== undefined) {
        jsonPayload.requestedForAssistantID = next.requestedForAssistantID
      }

      try {
        await ctx.storage.set(storageKey(sessionID), jsonPayload)
      } catch (error) {
        logError(sessionID, "storage-set", error)
      }
    }

    // Track completed compactions (manual, auto, or plugin-triggered) so we never compact twice
    // without new assistant activity in between.
    void (async () => {
      try {
        const events = ctx.event.subscribe({
          types: ["session.compaction.ended"],
          signal: abortController.signal,
        })
        for await (const event of events) {
          if (abortController.signal.aborted) break
          if (event.type === "session.compaction.ended") {
            await writeState(event.data.sessionID, { compactedAt: event.created })
          }
        }
      } catch (error) {
        if (!abortController.signal.aborted) {
          logError("global", "event-subscribe", error)
        }
      }
    })()

    try {
      const registration = await ctx.session.hook("prompt", async (event) => {
        const sessionID = event?.sessionID
        if (!sessionID) {
          logDecision("unknown", {
            action: "skip",
            reason: "missing-session",
            idleMinutes: null,
            inputTokens: null,
          })
          return
        }

        try {
          const now = Date.now()
          const session = await ctx.session.get({ sessionID })

          // Fast path for subagent sessions: skip without fetching full context.
          if (session?.parentID) {
            const result = decide({ session, now, options })
            logDecision(sessionID, result)
            return
          }

          const [messages, state] = await Promise.all([
            ctx.session.context({ sessionID }),
            readState(sessionID),
          ])
          const metrics = extractContextMetrics(messages)

          const compactedAfterLastActivity =
            metrics.hasCompactionAfterLastActivity ||
            (state.compactedAt !== undefined &&
              metrics.lastActivityAt !== undefined &&
              state.compactedAt >= metrics.lastActivityAt) ||
            (state.requestedForAssistantID !== undefined &&
              metrics.lastAssistantID !== undefined &&
              state.requestedForAssistantID === metrics.lastAssistantID)

          const result = decide({
            session,
            lastActivityAt: metrics.lastActivityAt,
            inputTokens: metrics.inputTokens,
            compactedAfterLastActivity,
            now,
            options,
          })

          if (result.action !== "compact") {
            logDecision(sessionID, result)
            return
          }

          // Optimistically guard against concurrent returning prompts for the same assistant turn.
          const prevLocal = localState.get(sessionID)
          if (metrics.lastAssistantID) {
            localState.set(sessionID, {
              ...prevLocal,
              requestedForAssistantID: metrics.lastAssistantID,
            })
          }

          try {
            await ctx.session.compact({ sessionID, delivery: "steer" })
          } catch (error) {
            if (prevLocal === undefined) {
              localState.delete(sessionID)
            } else {
              localState.set(sessionID, prevLocal)
            }
            logError(sessionID, "compact", error)
            return
          }

          if (metrics.lastAssistantID) {
            await writeState(sessionID, {
              requestedForAssistantID: metrics.lastAssistantID,
            })
          }

          logDecision(sessionID, result)
        } catch (error) {
          logError(sessionID, "prompt-hook", error)
        }
      })

      return async () => {
        abortController.abort()
        try {
          await registration.dispose()
        } catch {
          // Ignore dispose failures during server shutdown or hot reload
        }
      }
    } catch (error) {
      abortController.abort()
      logError("global", "setup", error)
      return
    }
  },
})
