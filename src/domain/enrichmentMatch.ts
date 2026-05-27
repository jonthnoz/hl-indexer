// Backward-only HL enrichment match. Pure: the caller supplies the fetched
// peers + candidates; pairing by persisted position means a match doesn't
// depend on the order events happen to be enriched in.
//
// The ledger is queried by the EVM receiver wallet, so an eligible bridge
// candidate (a send/spotTransfer to a token's system address) always has
// delta.user == receiverWallet — a self-bridge, enforced as an invariant below.
// Pairing assumes HL `time` order matches EVM (block, txIndex) order; a time
// tie can only be content-identical records, so it's broken on hash (any
// pairing is equivalent — just deterministic).

import { toWei } from "./decimals.js";
import type { HlLedgerRecord } from "./types.js";

export interface MatchEvent {
  readonly evmBlockNumber: number;
  readonly evmTransactionIndex: number;
  readonly receiverWallet: string;
  readonly tokenSystemAddress: string;
  readonly tokenName: string;
  readonly amountWei: bigint;
}

/**
 * Peers are other Transfer rows with the same `(receiverWallet,
 * tokenSystemAddress, amountWei)` inside the same lookback+lookahead window,
 * already sorted by `(evmBlockNumber, evmTransactionIndex)` ASC. The
 * caller's query includes both `pending_hl` and `enrich_failed` rows —
 * `enrich_failed` peers occupy real chronological slots even though
 * their enrichment gave up, so excluding them would let a later peer
 * collapse forward and claim the wrong HL record.
 */
export interface PeerRow {
  readonly evmBlockNumber: number;
  readonly evmTransactionIndex: number;
}

export type MatchOutcome =
  | {
      readonly kind: "matched";
      readonly hlRecord: HlLedgerRecord;
      readonly senderWallet: string;
    }
  | {
      readonly kind: "partial_hl";
      /**
       * The eligible set doesn't map 1:1 onto the pending peers, so ordinal
       * pairing can't be trusted — defer and retry.
       *   - `candidate_shortfall` (peers > eligible): an HL record is missing.
       *     The Core record always exists by the time the EVM block lands, so
       *     this is a transient /info read (truncated/blipped response), not lag.
       *   - `peer_shortfall` (eligible > peers): an EVM peer isn't indexed yet —
       *     either a later same-key bridge still ahead of the scan cursor (clears
       *     once it persists) or a pre-START_BLOCK bridge that never will (ages
       *     out to enrich_failed). Guessing an alignment would risk the wrong hash.
       */
      readonly reason: "candidate_shortfall" | "peer_shortfall";
    }
  | {
      readonly kind: "unexpected_peer_state";
      readonly reason: string;
    };

const ACCEPTED_DELTA_TYPES: ReadonlySet<string> = new Set(["send", "spotTransfer"]);

function isCandidateEligible(
  candidate: HlLedgerRecord,
  event: MatchEvent,
  evmDecimals: number,
  claimedHashes: ReadonlySet<string>,
): boolean {
  const { type, user, destination, token, amount } = candidate.delta;
  if (!ACCEPTED_DELTA_TYPES.has(type)) return false;
  // A bridge-shaped delta carries all four; non-transfer action types in the
  // window omit them — treat a missing field as ineligible (not a crash).
  if (user === undefined || destination === undefined || token === undefined || amount === undefined) return false;
  if (destination.toLowerCase() !== event.tokenSystemAddress) return false;
  if (token !== event.tokenName) return false;
  if (claimedHashes.has(candidate.hash)) return false;
  // bigint equality at protocol scale — the load-bearing comparison.
  return toWei(amount, evmDecimals) === event.amountWei;
}

/**
 * Run the backward-only HL match for a single event against fetched peers + candidates.
 *
 * Caller wires this up to:
 *   - the HL info ledger lookup (provides `candidates`)
 *   - the Mongo peer query (provides `peers`, pre-sorted)
 *   - the `claimedHashes` query against matched rows
 *   - the in-memory token map (provides `evmDecimals`)
 *
 * On `matched`, the caller upserts the row with `hlTxHash`, `hlTimestamp`,
 * `senderWallet`, and `status=matched`. On `partial_hl`, the caller leaves
 * `status=pending_hl` and increments enrichAttempts per the retry policy.
 * On `unexpected_peer_state`, the caller logs loudly and treats it as a
 * failed attempt — these are defensive guards, not normal control flow.
 */
export function findMatch(input: {
  readonly event: MatchEvent;
  readonly peers: ReadonlyArray<PeerRow>;
  readonly candidates: ReadonlyArray<HlLedgerRecord>;
  readonly claimedHashes: ReadonlySet<string>;
  readonly evmDecimals: number;
}): MatchOutcome {
  const { event, peers, candidates, claimedHashes, evmDecimals } = input;

  const eligible = candidates
    .filter((c) => isCandidateEligible(c, event, evmDecimals, claimedHashes))
    .slice()
    // (time, then hash): a time tie can only be records identical on every
    // matched field, so any pairing is equivalent — the hash tiebreak just
    // makes the assignment deterministic.
    .sort((a, b) => a.time - b.time || a.hash.localeCompare(b.hash));

  // The eligible candidates must map 1:1 onto the pending peers. A size mismatch
  // in either direction breaks ordinal pairing — most dangerously when there are
  // more candidates than peers (an un-indexed same-key bridge: a later one still
  // ahead of the cursor, or a pre-START_BLOCK one), where blindly pairing would
  // attach a neighbour's hash. Defer rather than guess.
  if (peers.length !== eligible.length) {
    return {
      kind: "partial_hl",
      reason: peers.length > eligible.length ? "candidate_shortfall" : "peer_shortfall",
    };
  }

  // Self-bridge invariant: delta.user must == receiverWallet (we query by
  // receiver) — a mismatch is an out-of-scope HL row.
  for (const c of eligible) {
    if (c.delta.user !== event.receiverWallet) {
      return { kind: "unexpected_peer_state", reason: "eligible candidate delta.user != queried receiver" };
    }
  }

  const thisKey = `${event.evmBlockNumber}:${event.evmTransactionIndex}`;
  const myPos = peers.findIndex(
    (p) => `${p.evmBlockNumber}:${p.evmTransactionIndex}` === thisKey,
  );

  if (myPos < 0) {
    return {
      kind: "unexpected_peer_state",
      reason: `event ${thisKey} not present in peer set`,
    };
  }
  if (myPos >= eligible.length) {
    return {
      kind: "unexpected_peer_state",
      reason: `myPos=${myPos} out of bounds for eligible.length=${eligible.length}`,
    };
  }

  const hlRecord = eligible[myPos];
  if (!hlRecord) {
    return {
      kind: "unexpected_peer_state",
      reason: `eligible[${myPos}] undefined after bounds check`,
    };
  }

  // delta.user === receiverWallet by the invariant above (a self-bridge).
  return { kind: "matched", hlRecord, senderWallet: event.receiverWallet };
}
