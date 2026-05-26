// Process-local enrichment state shared by the enrichment loop (writer) and
// the sweeper (reader). Not persisted — resets on restart, which is safe
// because pending_hl rows live in Mongo and are re-eligible after a restart.

export class EnrichmentState {
  /** epoch ms; while now < this, HL info is rate-limited and dequeues pause. */
  hlInfoNotBeforeAt = 0;
}
