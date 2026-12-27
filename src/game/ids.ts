/**
 * Entity id allocation — the single source of `genId()` (AGENTS §3).
 *
 * Deliberate hidden-state exemption (refactor.trae.md §4.3): the counter is
 * module-level and survives World resets so restored snapshots in the SAME
 * process never reissue ids that are still live in replay/undo history.
 * Rationale recorded at types.ts (WorldSnapshot id field doc) — this does NOT
 * contradict the "no hidden state" banner in World.ts, which is about gameplay
 * state.
 *
 * `reserveNextId` closes the other half of that invariant: a snapshot may come
 * from ANOTHER process (replay playback in a fresh session, replay→corpus
 * rebuild, imported saves). There the local counter can be far below the ids
 * stored in the snapshot, so newly spawned entities would eventually reissue an
 * id that is already live. Two live entities sharing an id silently break every
 * identity check (`ownerId === tank.id`, guard-AI map, `activeCommanderId`) and
 * tickHash's first-occurrence canonicalisation — observed 2026-11-17 as a rare
 * worker-history-dependent tickHash mismatch in replay→shard write pools.
 */

let nextId = 1

/** Allocate the next process-unique entity id. */
export function genId(): number {
  return nextId++
}

/**
 * Read the counter WITHOUT consuming an id.
 *
 * Intake for cross-session identity continuity: InputRecorder stamps the value
 * at recording start into ReplayMetadata.idCounterAtStart, so playback can
 * re-base the allocator and reproduce the recorded session's entity ids (see
 * reserveNextId). Pure observation — never mutates the sequence.
 */
export function peekNextId(): number {
  return nextId
}

/**
 * Hard-set the allocator (`nextId = value`).
 *
 * ONLY for fully ISOLATED simulation sessions — today: REPLAY PLAYBACK
 * (PlaybackController.start / _restoreToFrame). There the replayed World is
 * the only live entity owner and every competing consumer (live game,
 * recovery history, attract) has been torn down first, so lowering the
 * counter cannot reissue an id that is still referenced elsewhere.
 *
 * This is what makes each viewing a PURE playback: without it, genId only
 * ever rises (reserveNextId), so watching replays in one long-lived session
 * accumulates offsets and the same file shows different entity ids on every
 * viewing (#47 → #2503 → …). Never call this on paths that hand replay
 * entities back to live play (e.g. takeover) — adopted ids must stay
 * reserved.
 */
export function resetIdCounter(value: number): void {
  nextId = Math.max(1, Math.floor(value))
}

/**
 * Guarantee that every future `genId()` is greater than `maxId` — call after
 * restoring a snapshot whose ids were issued by another process/allocator.
 * Monotonic: never lowers the counter.
 */
export function reserveNextId(maxId: number): void {
  if (Number.isFinite(maxId) && maxId >= nextId) nextId = Math.floor(maxId) + 1
}

/**
 * Diagnostic-only: run `fn`, then restore the allocator to its entry value.
 *
 * Why: ids are intentionally process-global and monotonic, so two otherwise
 * identical counterfactual branches get different id sequences when run in
 * sequence (and behaviour that tie-breaks on id diverges). Offline branch
 * comparisons wrap each branch in this to give every branch the SAME id
 * sequence. Safe only when the entities allocated inside `fn` are discarded
 * (diagnostic clones) and no live World keeps a reference to them.
 */
export function withFrozenIdCounterForDiagnostics<T>(fn: () => T): T {
  const prev = nextId
  try {
    return fn()
  } finally {
    nextId = prev
  }
}
