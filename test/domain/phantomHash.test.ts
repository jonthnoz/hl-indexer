import { describe, expect, it } from "vitest";

import { recomputeOfficialHash } from "../../src/domain/phantomHash.js";
import type { RawEvmTx } from "../../src/domain/types.js";

// Golden vector: real archive payload for block 35,658,750 tx 0
// (chainId 999), fetched from the HyperLend archive RPC. The official
// hash below is the same tx as returned by the official RPC's
// eth_getSystemTxsByBlockNumber. Pins the recompute formula against
// production data.
const CHAIN_ID = 999;
const archiveTx: RawEvmTx = {
  hash: "0x02865d7365f9e1e5487bc64c60482c8b31540a6fbf6f00214565df79a05ad3ce",
  type: "0x0",
  from: "0x2000000000000000000000000000000000000001",
  to: "0x9b498c3c8a0b8cd8ba1d9851d40d186f1872b44e",
  value: "0x0",
  gasPrice: "0x0",
  gas: "0x30d40",
  nonce: "0x1210c",
  input:
    "0xa9059cbb00000000000000000000000097e7d0c24d485aa07e8218528f8dfcd00ac63f750000000000000000000000000000000000000000000000423ea81d9107580000",
  r: "0x1",
  s: "0x2000000000000000000000000000000000000001",
  v: "0x7f2", // 999 * 2 + 36 = 2034 (archive convention)
  transactionIndex: "0x0",
};
const OFFICIAL_HASH = "0x38f5e4cb733d05fc612f280c9fd1aa22f5ca755209920f155ecd46d8e62f35ff";

describe("recomputeOfficialHash — golden vector", () => {
  it("reproduces the official-RPC hash from the archive payload", () => {
    expect(recomputeOfficialHash(archiveTx, CHAIN_ID)).toBe(OFFICIAL_HASH);
  });
});

describe("recomputeOfficialHash", () => {
  it("returns a deterministic 32-byte hex hash", () => {
    const h1 = recomputeOfficialHash(archiveTx, 999);
    const h2 = recomputeOfficialHash(archiveTx, 999);
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("ignores the archive convention's r/s/v fields", () => {
    // The hash should depend only on the legacy-tx payload + the
    // official-convention substitution. Changing r/s/v on the input
    // must NOT change the output.
    const withDifferentSig: RawEvmTx = {
      ...archiveTx,
      r: "0x0",
      s: "0x0",
      v: "0x7d1",
    };
    expect(recomputeOfficialHash(withDifferentSig, 999)).toBe(
      recomputeOfficialHash(archiveTx, 999),
    );
  });

  it("changes when the payload changes", () => {
    const original = recomputeOfficialHash(archiveTx, 999);

    const differentValue = recomputeOfficialHash({ ...archiveTx, value: "0x1" }, 999);
    expect(differentValue).not.toBe(original);

    const differentInput = recomputeOfficialHash(
      { ...archiveTx, input: "0xa9059cbb" + "0".repeat(128) },
      999,
    );
    expect(differentInput).not.toBe(original);

    const differentNonce = recomputeOfficialHash({ ...archiveTx, nonce: "0x1" }, 999);
    expect(differentNonce).not.toBe(original);
  });

  it("depends on chainId (via the substituted v)", () => {
    const onChain999 = recomputeOfficialHash(archiveTx, 999);
    const onChain1 = recomputeOfficialHash(archiveTx, 1);
    expect(onChain999).not.toBe(onChain1);
  });

  it("handles null `to` (contract creation shape, unusual for system txs)", () => {
    const noTo: RawEvmTx = { ...archiveTx, to: null };
    const h = recomputeOfficialHash(noTo, 999);
    expect(h).toMatch(/^0x[0-9a-f]{64}$/);
    expect(h).not.toBe(recomputeOfficialHash(archiveTx, 999));
  });

  it("rejects invalid chainIds", () => {
    expect(() => recomputeOfficialHash(archiveTx, 0)).toThrow(/invalid chainId/);
    expect(() => recomputeOfficialHash(archiveTx, -1)).toThrow(/invalid chainId/);
    expect(() => recomputeOfficialHash(archiveTx, 1.5)).toThrow(/invalid chainId/);
  });

  it("rejects malformed addresses", () => {
    expect(() => recomputeOfficialHash({ ...archiveTx, to: "0xnotanaddress" }, 999)).toThrow(
      /invalid address/,
    );
  });
});
