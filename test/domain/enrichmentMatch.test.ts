import { describe, expect, it } from "vitest";

import { findMatch, type MatchEvent, type PeerRow } from "../../src/domain/enrichmentMatch.js";
import { HYPE_SYSTEM_ADDR } from "../../src/domain/systemAddress.js";
import type { HlLedgerRecord } from "../../src/domain/types.js";

const WALLET = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";

function makeEvent(overrides: Partial<MatchEvent> = {}): MatchEvent {
  return {
    evmBlockNumber: 1000,
    evmTransactionIndex: 0,
    receiverWallet: WALLET,
    tokenSystemAddress: HYPE_SYSTEM_ADDR,
    tokenName: "HYPE",
    amountWei: 10n ** 18n,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<HlLedgerRecord> = {}): HlLedgerRecord {
  return {
    hash: "0xhl1",
    time: 1_700_000_000_000,
    delta: {
      type: "send",
      user: WALLET,
      destination: HYPE_SYSTEM_ADDR,
      token: "HYPE",
      amount: "1.0",
      ...overrides.delta,
    },
    ...overrides,
  } as HlLedgerRecord;
}

const noClaimed: ReadonlySet<string> = new Set();

describe("findMatch — happy path", () => {
  it("matches a single event to a single candidate by position", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [makeCandidate({})];
    const result = findMatch({
      event,
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") {
      expect(result.hlRecord.hash).toBe("0xhl1");
      expect(result.senderWallet).toBe(WALLET);
    }
  });

  it("accepts legacy delta.type=spotTransfer", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ delta: { ...makeCandidate({}).delta, type: "spotTransfer" } }),
    ];
    const result = findMatch({
      event,
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
  });
});

describe("findMatch — eligibility filtering", () => {
  it("rejects unknown delta.type", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ delta: { ...makeCandidate({}).delta, type: "deposit" } }),
    ];
    const result = findMatch({
      event,
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("partial_hl");
  });

  it("tolerates a co-occurring non-transfer delta with missing fields and still matches the bridge", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    // A real window mixes shapes: a deposit-style delta carries only `type`
    // (no user/destination/token/amount). It must be ignored, not crash the match.
    const nonTransfer = { hash: "0xdep", time: 1_699_999_999_000, delta: { type: "deposit" } } as unknown as HlLedgerRecord;
    const bridge = makeCandidate({ hash: "0xhlA", time: 1_700_000_000_000 });
    const result = findMatch({
      event,
      peers,
      candidates: [nonTransfer, bridge],
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") expect(result.hlRecord.hash).toBe("0xhlA");
  });

  it("rejects a co-occurring accountClassTransfer (a real non-bridge ledger neighbor)", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ delta: { ...makeCandidate({}).delta, type: "accountClassTransfer" } }),
    ];
    // Not in ACCEPTED_DELTA_TYPES — must stay excluded so widening that set regresses loudly.
    expect(
      findMatch({ event, peers, candidates, claimedHashes: noClaimed, evmDecimals: 18 }).kind,
    ).toBe("partial_hl");
  });

  it("rejects candidates whose destination ≠ event.tokenSystemAddress", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({
        delta: { ...makeCandidate({}).delta, destination: "0x2000000000000000000000000000000000000099" },
      }),
    ];
    expect(
      findMatch({ event, peers, candidates, claimedHashes: noClaimed, evmDecimals: 18 }).kind,
    ).toBe("partial_hl");
  });

  it("rejects candidates whose token ≠ event.tokenName", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ delta: { ...makeCandidate({}).delta, token: "PURR" } }),
    ];
    expect(
      findMatch({ event, peers, candidates, claimedHashes: noClaimed, evmDecimals: 18 }).kind,
    ).toBe("partial_hl");
  });

  it("rejects candidates whose amount doesn't match at protocol scale", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ delta: { ...makeCandidate({}).delta, amount: "2.0" } }),
    ];
    expect(
      findMatch({ event, peers, candidates, claimedHashes: noClaimed, evmDecimals: 18 }).kind,
    ).toBe("partial_hl");
  });

  it("excludes candidates whose hash is in claimedHashes", () => {
    const event = makeEvent({});
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [makeCandidate({})];
    const claimed: ReadonlySet<string> = new Set(["0xhl1"]);
    expect(
      findMatch({ event, peers, candidates, claimedHashes: claimed, evmDecimals: 18 }).kind,
    ).toBe("partial_hl");
  });
});

describe("findMatch — collision groups", () => {
  it("pairs three peers to three candidates in chronological order", () => {
    const peers: PeerRow[] = [
      { evmBlockNumber: 1000, evmTransactionIndex: 0 },
      { evmBlockNumber: 1001, evmTransactionIndex: 0 },
      { evmBlockNumber: 1002, evmTransactionIndex: 0 },
    ];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ hash: "0xhlA", time: 100 }),
      makeCandidate({ hash: "0xhlB", time: 200 }),
      makeCandidate({ hash: "0xhlC", time: 300 }),
    ];
    // The middle peer should match the middle candidate (chronological by `time`).
    const middleEvent = makeEvent({ evmBlockNumber: 1001 });
    const result = findMatch({
      event: middleEvent,
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") expect(result.hlRecord.hash).toBe("0xhlB");
  });

  it("respects an enrich_failed peer's chronological slot — later peer doesn't claim its candidate", () => {
    // Two peers at blocks 1000 (older, status enrich_failed in DB) and 1001 (this event, pending_hl).
    // Two HL candidates. The position-pairing means peer-1001 claims candidate[1], NOT candidate[0]
    // — the enrich_failed peer at 1000 holds slot 0.
    const peers: PeerRow[] = [
      { evmBlockNumber: 1000, evmTransactionIndex: 0 }, // enrich_failed (passed in by caller)
      { evmBlockNumber: 1001, evmTransactionIndex: 0 }, // this event
    ];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ hash: "0xhlA", time: 100 }),
      makeCandidate({ hash: "0xhlB", time: 200 }),
    ];
    const result = findMatch({
      event: makeEvent({ evmBlockNumber: 1001 }),
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") expect(result.hlRecord.hash).toBe("0xhlB");
  });

  it("sorts candidates by time, not insertion order", () => {
    const peers: PeerRow[] = [
      { evmBlockNumber: 1000, evmTransactionIndex: 0 },
      { evmBlockNumber: 1001, evmTransactionIndex: 0 },
      { evmBlockNumber: 1002, evmTransactionIndex: 0 },
    ];
    // Candidate insertion order is C, A, B — sorted output should be A, B, C, so
    // the earliest peer (block 1000) maps to the earliest-by-time candidate.
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ hash: "0xhlC", time: 300 }),
      makeCandidate({ hash: "0xhlA", time: 100 }),
      makeCandidate({ hash: "0xhlB", time: 200 }),
    ];
    const result = findMatch({
      event: makeEvent({ evmBlockNumber: 1000 }),
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") expect(result.hlRecord.hash).toBe("0xhlA");
  });
});

describe("findMatch — defer & defensive paths", () => {
  it("returns partial_hl when peers outnumber eligible candidates", () => {
    const peers: PeerRow[] = [
      { evmBlockNumber: 1000, evmTransactionIndex: 0 },
      { evmBlockNumber: 1001, evmTransactionIndex: 0 },
    ];
    const candidates: HlLedgerRecord[] = [makeCandidate({ hash: "0xhlA" })];
    const result = findMatch({
      event: makeEvent({ evmBlockNumber: 1001 }),
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("partial_hl");
  });

  it("defers (peer_shortfall) when an un-indexed candidate outnumbers the peers, rather than mis-attributing", () => {
    // Boundary collision: a same-key bridge exists on the HL side (0xOLD, earlier
    // time) whose EVM tx is NOT a peer — a pre-START_BLOCK bridge, or a later one
    // still ahead of the scan cursor. The lone indexed peer must NOT collapse onto
    // eligible[0] (0xOLD); ordinal pairing isn't trustworthy, so defer.
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ hash: "0xOLD", time: 100 }),
      makeCandidate({ hash: "0xNEW", time: 200 }),
    ];
    const result = findMatch({
      event: makeEvent({ evmBlockNumber: 1000 }),
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("partial_hl");
    if (result.kind === "partial_hl") expect(result.reason).toBe("peer_shortfall");
  });

  it("returns unexpected_peer_state when the event isn't in peers", () => {
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [makeCandidate({})];
    const result = findMatch({
      event: makeEvent({ evmBlockNumber: 999 }),
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("unexpected_peer_state");
  });

  it("matches a time tie deterministically by hash (the records are content-identical)", () => {
    const peers: PeerRow[] = [
      { evmBlockNumber: 1000, evmTransactionIndex: 0 },
      { evmBlockNumber: 1001, evmTransactionIndex: 0 },
    ];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ hash: "0xhlA", time: 200 }),
      makeCandidate({ hash: "0xhlB", time: 200 }),
    ];
    // (time, hash) sort → [A, B]; this event is peer index 1 → eligible[1] = B.
    const result = findMatch({
      event: makeEvent({ evmBlockNumber: 1001 }),
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") expect(result.hlRecord.hash).toBe("0xhlB");
  });

  it("flags an eligible candidate whose delta.user != the queried receiver (out-of-scope HL row)", () => {
    // We query the ledger BY receiverWallet, so a bridge row here always has
    // delta.user == receiverWallet. A mismatch means HL returned an out-of-scope
    // row — an invariant breach, not a benign 'divergence' to accept.
    const base = makeCandidate({}).delta;
    const peers: PeerRow[] = [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }];
    const candidates: HlLedgerRecord[] = [
      makeCandidate({ delta: { ...base, user: "0x1111111111111111111111111111111111111111" } }),
    ];
    const result = findMatch({
      event: makeEvent({}),
      peers,
      candidates,
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("unexpected_peer_state");
    if (result.kind === "unexpected_peer_state") expect(result.reason).toContain("delta.user");
  });

  it("matches a self-bridge with senderWallet == receiverWallet", () => {
    const result = findMatch({
      event: makeEvent({}),
      peers: [{ evmBlockNumber: 1000, evmTransactionIndex: 0 }],
      candidates: [makeCandidate({})],
      claimedHashes: noClaimed,
      evmDecimals: 18,
    });
    expect(result.kind).toBe("matched");
    if (result.kind === "matched") expect(result.senderWallet).toBe(WALLET);
  });
});
