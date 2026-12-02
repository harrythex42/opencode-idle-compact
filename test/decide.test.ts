import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  DEFAULT_IDLE_MINUTES,
  DEFAULT_MIN_TOKENS,
  decide,
  extractContextMetrics,
  resolveOptions,
} from "../src/decide.ts"

const MIN = 60_000
const NOW = 1_700_000_000_000

describe("decide", () => {
  it("子会话跳过（parentID 存在）", () => {
    const result = decide({
      session: { id: "child-1", parentID: "parent-1" },
      lastActivityAt: NOW - 60 * MIN,
      inputTokens: 120_000,
      compactedAfterLastActivity: false,
      now: NOW,
    })

    assert.equal(result.action, "skip")
    assert.equal(result.reason, "subagent-session")
    assert.equal(result.idleMinutes, 60)
    assert.equal(result.inputTokens, 120_000)
  })

  it("空闲不够跳过（小于或等于 idleMinutes 阈值）", () => {
    const under = decide({
      session: { id: "top-1" },
      lastActivityAt: NOW - 20 * MIN,
      inputTokens: 150_000,
      compactedAfterLastActivity: false,
      now: NOW,
    })
    assert.equal(under.action, "skip")
    assert.equal(under.reason, "idle-below-threshold")
    assert.equal(under.idleMinutes, 20)

    const exactBoundary = decide({
      session: { id: "top-1" },
      lastActivityAt: NOW - DEFAULT_IDLE_MINUTES * MIN,
      inputTokens: 150_000,
      compactedAfterLastActivity: false,
      now: NOW,
    })
    assert.equal(exactBoundary.action, "skip")
    assert.equal(exactBoundary.reason, "idle-below-threshold")
    assert.equal(exactBoundary.idleMinutes, DEFAULT_IDLE_MINUTES)
  })

  it("token 不够跳过（小于 minTokens）", () => {
    const result = decide({
      session: { id: "top-2" },
      lastActivityAt: NOW - 45 * MIN,
      inputTokens: DEFAULT_MIN_TOKENS - 1,
      compactedAfterLastActivity: false,
      now: NOW,
    })

    assert.equal(result.action, "skip")
    assert.equal(result.reason, "tokens-below-threshold")
    assert.equal(result.idleMinutes, 45)
    assert.equal(result.inputTokens, DEFAULT_MIN_TOKENS - 1)
  })

  it("已压缩过跳过", () => {
    const result = decide({
      session: { id: "top-3" },
      lastActivityAt: NOW - 90 * MIN,
      inputTokens: 200_000,
      compactedAfterLastActivity: true,
      now: NOW,
    })

    assert.equal(result.action, "skip")
    assert.equal(result.reason, "already-compacted")
    assert.equal(result.idleMinutes, 90)
    assert.equal(result.inputTokens, 200_000)
  })

  it("全部满足才压缩（含 minTokens 边界和自定义选项）", () => {
    const defaultMatch = decide({
      session: { id: "top-4" },
      lastActivityAt: NOW - (DEFAULT_IDLE_MINUTES + 0.5) * MIN,
      inputTokens: DEFAULT_MIN_TOKENS,
      compactedAfterLastActivity: false,
      now: NOW,
    })

    assert.equal(defaultMatch.action, "compact")
    assert.equal(defaultMatch.reason, "idle-and-large-context")
    assert.equal(defaultMatch.idleMinutes, 31.5)
    assert.equal(defaultMatch.inputTokens, 60_000)

    const customMatch = decide({
      session: { id: "top-5" },
      lastActivityAt: NOW - 11 * MIN,
      inputTokens: 25_000,
      compactedAfterLastActivity: false,
      now: NOW,
      options: { idleMinutes: 10, minTokens: 20_000 },
    })

    assert.equal(customMatch.action, "compact")
    assert.equal(customMatch.reason, "idle-and-large-context")
  })

  it("缺字段时跳过不报错", () => {
    const noSession = decide({
      session: undefined,
      lastActivityAt: NOW - 60 * MIN,
      inputTokens: 100_000,
      now: NOW,
    })
    assert.equal(noSession.action, "skip")
    assert.equal(noSession.reason, "missing-session")

    const noActivityTime = decide({
      session: { id: "top-6" },
      lastActivityAt: undefined,
      inputTokens: 100_000,
      now: NOW,
    })
    assert.equal(noActivityTime.action, "skip")
    assert.equal(noActivityTime.reason, "missing-activity-time")
    assert.equal(noActivityTime.idleMinutes, null)

    const noTokens = decide({
      session: { id: "top-7" },
      lastActivityAt: NOW - 60 * MIN,
      inputTokens: undefined,
      now: NOW,
    })
    assert.equal(noTokens.action, "skip")
    assert.equal(noTokens.reason, "missing-tokens")
    assert.equal(noTokens.inputTokens, null)

    const invalidNumbers = decide({
      session: { id: "top-8" },
      lastActivityAt: Number.NaN,
      inputTokens: Number.POSITIVE_INFINITY,
      now: NOW,
    })
    assert.equal(invalidNumbers.action, "skip")
    assert.equal(invalidNumbers.reason, "missing-activity-time")
    assert.equal(invalidNumbers.idleMinutes, null)
    assert.equal(invalidNumbers.inputTokens, null)
  })
})

describe("extractContextMetrics & resolveOptions", () => {
  it("正确汇总输入 token（input + cache.read + cache.write）并优先取 completed 时间", () => {
    const metrics = extractContextMetrics([
      {
        id: "comp-old",
        type: "compaction",
        status: "completed",
        time: { created: NOW - 120 * MIN },
      },
      {
        id: "ast-1",
        type: "assistant",
        time: {
          created: NOW - 41 * MIN,
          streamed: NOW - 40.5 * MIN,
          completed: NOW - 40 * MIN,
        },
        tokens: {
          input: 1_500,
          cache: { read: 180_000, write: 3_500 },
        },
      },
    ])

    assert.equal(metrics.lastAssistantID, "ast-1")
    assert.equal(metrics.lastActivityAt, NOW - 40 * MIN)
    assert.equal(metrics.inputTokens, 185_000)
    assert.equal(metrics.hasCompactionAfterLastActivity, false)
  })

  it("识别最后活动之后已发生压缩（包括尾部保留消息或压缩消息在后）且忽略失败压缩", () => {
    const afterAssistant = extractContextMetrics([
      {
        id: "ast-1",
        type: "assistant",
        time: { created: NOW - 50 * MIN, completed: NOW - 50 * MIN },
        tokens: { input: 5_000, cache: { read: 90_000, write: 5_000 } },
      },
      {
        id: "comp-1",
        type: "compaction",
        status: "completed",
        time: { created: NOW - 10 * MIN },
      },
    ])
    assert.equal(afterAssistant.hasCompactionAfterLastActivity, true)

    const replayedKeptMessages = extractContextMetrics([
      {
        id: "comp-2",
        type: "compaction",
        status: "completed",
        time: { created: NOW - 10 * MIN },
      },
      {
        id: "ast-kept",
        type: "assistant",
        time: { created: NOW - 50 * MIN, completed: NOW - 50 * MIN },
        tokens: { input: 5_000, cache: { read: 90_000, write: 5_000 } },
      },
    ])
    assert.equal(replayedKeptMessages.hasCompactionAfterLastActivity, true)

    const failedCompaction = extractContextMetrics([
      {
        id: "ast-1",
        type: "assistant",
        time: { created: NOW - 50 * MIN, completed: NOW - 50 * MIN },
        tokens: { input: 5_000, cache: { read: 90_000, write: 5_000 } },
      },
      {
        id: "comp-fail",
        type: "compaction",
        status: "failed",
        time: { created: NOW - 10 * MIN },
      },
    ])
    assert.equal(failedCompaction.hasCompactionAfterLastActivity, false)
  })

  it("消息缺字段或无效配置时不报错并回退默认值", () => {
    const metrics = extractContextMetrics([
      {
        id: "ast-broken",
        type: "assistant",
        time: {},
        tokens: { input: 1000, cache: null },
      },
    ])
    assert.equal(metrics.lastActivityAt, undefined)
    assert.equal(metrics.inputTokens, undefined)
    assert.equal(metrics.hasCompactionAfterLastActivity, false)

    assert.deepEqual(resolveOptions(undefined), {
      idleMinutes: DEFAULT_IDLE_MINUTES,
      minTokens: DEFAULT_MIN_TOKENS,
    })
    assert.deepEqual(resolveOptions({ idleMinutes: -5, minTokens: "bad" }), {
      idleMinutes: DEFAULT_IDLE_MINUTES,
      minTokens: DEFAULT_MIN_TOKENS,
    })
  })
})
