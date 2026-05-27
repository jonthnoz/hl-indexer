import { describe, expect, it } from "vitest";

import {
  archiveSentinelOk,
  classify,
  decodeErc20Transfer,
  detectSystemTx,
  isSystemTx,
  type TokenLookup,
} from "../../src/domain/classifier.js";
import { HYPE_SYSTEM_ADDR, deriveSystemAddress } from "../../src/domain/systemAddress.js";
import type { RawEvmTx, TokenMeta } from "../../src/domain/types.js";

const PURR_ADDR = deriveSystemAddress(1);
const RECIPIENT = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";

const purrMeta: TokenMeta = {
  index: 1,
  name: "PURR",
  systemAddress: PURR_ADDR,
  evmContract: "0x9b49c4d0e8b3c4f5c9e0e7e8c5b4a3d2e1f0a1b2",
  evmDecimals: 18,
};

const hypeMeta: TokenMeta = {
  index: 150,
  name: "HYPE",
  systemAddress: HYPE_SYSTEM_ADDR,
  evmContract: null,
  evmDecimals: 18,
};

function makeTokenLookup(metas: ReadonlyArray<TokenMeta>): TokenLookup {
  const map = new Map(metas.map((m) => [m.systemAddress.toLowerCase(), m] as const));
  return {
    get: (addr) => map.get(addr.toLowerCase()),
    has: (addr) => map.has(addr.toLowerCase()),
  };
}

function makeTx(overrides: Partial<RawEvmTx>): RawEvmTx {
  return {
    hash: "0xabc",
    type: "0x0",
    from: PURR_ADDR,
    to: purrMeta.evmContract,
    value: "0x0",
    gasPrice: "0x0",
    gas: "0x186a0",
    nonce: "0x0",
    input: `0xa9059cbb${RECIPIENT.slice(2).padStart(64, "0")}${(1000n).toString(16).padStart(64, "0")}`,
    r: "0x1",
    s: PURR_ADDR,
    v: "0x7d2",
    transactionIndex: "0x0",
    ...overrides,
  };
}

describe("isSystemTx", () => {
  const known = new Set([PURR_ADDR, HYPE_SYSTEM_ADDR]);

  it("accepts a well-formed system tx with a known from", () => {
    expect(isSystemTx(makeTx({}), known)).toBe(true);
  });

  it("rejects type !== 0x0", () => {
    expect(isSystemTx(makeTx({ type: "0x2" }), known)).toBe(false);
  });

  it("rejects gasPrice !== 0x0", () => {
    expect(isSystemTx(makeTx({ gasPrice: "0x1" }), known)).toBe(false);
  });

  it("rejects unknown from addresses", () => {
    expect(isSystemTx(makeTx({ from: deriveSystemAddress(999) }), known)).toBe(false);
  });

  it("rejects regular user txs", () => {
    const userTx = makeTx({
      type: "0x2",
      from: "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01",
      gasPrice: "0x3b9aca00",
    });
    expect(isSystemTx(userTx, known)).toBe(false);
  });

  it("does NOT consider r=0x1 — that's a verifier-side sentinel, not detection", () => {
    const officialConventionTx = makeTx({ r: "0x0", s: "0x0", v: "0x7d1" });
    expect(isSystemTx(officialConventionTx, known)).toBe(true);
  });
});

describe("detectSystemTx", () => {
  const known = new Set([PURR_ADDR, HYPE_SYSTEM_ADDR]);

  it("returns known_system for a known system address", () => {
    expect(detectSystemTx(makeTx({}), known)).toBe("known_system");
    expect(detectSystemTx(makeTx({ from: HYPE_SYSTEM_ADDR }), known)).toBe("known_system");
  });

  it("returns structural_unknown for a derived address not in the known set", () => {
    expect(detectSystemTx(makeTx({ from: deriveSystemAddress(999) }), known)).toBe(
      "structural_unknown",
    );
  });

  it("returns structural_unknown for the HYPE shape against an empty set", () => {
    expect(detectSystemTx(makeTx({ from: HYPE_SYSTEM_ADDR }), new Set())).toBe(
      "structural_unknown",
    );
  });

  it("returns ignore for a regular user address with valid gates", () => {
    expect(detectSystemTx(makeTx({ from: "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01" }), known)).toBe(
      "ignore",
    );
  });

  it("returns ignore when the type/gasPrice gates fail, even for a known from", () => {
    expect(detectSystemTx(makeTx({ type: "0x2" }), known)).toBe("ignore");
    expect(detectSystemTx(makeTx({ gasPrice: "0x1" }), known)).toBe("ignore");
  });

  it("returns ignore for a structurally-invalid from prefix even with valid gates", () => {
    // Not system addresses: the structural regex requires a 0x20-prefix or the
    // exact 0x2222…2222 HYPE literal. A 0x21… or near-miss 0x2222…2221 must NOT
    // enter the cache-miss/refresh path — loosening the regex would spam spotMeta
    // refreshes on arbitrary traffic.
    expect(detectSystemTx(makeTx({ from: "0x2100000000000000000000000000000000000001" }), known)).toBe("ignore");
    expect(detectSystemTx(makeTx({ from: "0x2222222222222222222222222222222222222221" }), known)).toBe("ignore");
  });

  it("agrees with isSystemTx on the known case", () => {
    const tx = makeTx({});
    expect(isSystemTx(tx, known)).toBe(detectSystemTx(tx, known) === "known_system");
  });
});

describe("archiveSentinelOk", () => {
  it("is true for archive convention", () => {
    expect(archiveSentinelOk(makeTx({ r: "0x1" }))).toBe(true);
  });

  it("is false for official convention", () => {
    expect(archiveSentinelOk(makeTx({ r: "0x0" }))).toBe(false);
  });
});

describe("decodeErc20Transfer", () => {
  it("decodes a well-formed transfer call", () => {
    const tx = makeTx({});
    const result = decodeErc20Transfer(tx.input);
    expect(result).toEqual({ to: RECIPIENT, amount: 1000n });
  });

  it("returns null for missing selector", () => {
    expect(decodeErc20Transfer("0x12345678" + "0".repeat(128))).toBeNull();
    expect(decodeErc20Transfer("0x")).toBeNull();
  });

  it("returns null for selector-only / truncated payload", () => {
    expect(decodeErc20Transfer("0xa9059cbb")).toBeNull();
    expect(decodeErc20Transfer("0xa9059cbb" + "0".repeat(100))).toBeNull();
  });

  it("returns null for a non-hex amount (malformed → unclassified, not a throw)", () => {
    const input = `0xa9059cbb${RECIPIENT.slice(2).padStart(64, "0")}${"z".repeat(64)}`;
    expect(decodeErc20Transfer(input)).toBeNull();
  });

  it("decodes a full-width 32-byte amount without truncation", () => {
    const amount = 0x423ea81d9107580000n;
    const input = `0xa9059cbb${RECIPIENT.slice(2).padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
    expect(decodeErc20Transfer(input)).toEqual({ to: RECIPIENT, amount });
  });
});

describe("classify — HYPE branch", () => {
  const tokens = makeTokenLookup([hypeMeta]);

  it("classifies a HYPE transfer as pending_hl", () => {
    const tx = makeTx({
      from: HYPE_SYSTEM_ADDR,
      to: RECIPIENT,
      value: "0xde0b6b3a7640000", // 1 HYPE (1e18)
      input: "0x",
    });
    const result = classify(tx, tokens);
    expect(result).toEqual({
      kind: "pending_hl",
      receiverWallet: RECIPIENT,
      amountWei: 10n ** 18n,
      tokenName: "HYPE",
      tokenSystemAddress: HYPE_SYSTEM_ADDR,
      tokenEvmContract: null,
      tokenContractMismatch: false,
      evmDecimals: 18,
    });
  });

  it("classifies a HYPE tx with null `to` as unknown_selector (no recipient to credit)", () => {
    const tx = makeTx({ from: HYPE_SYSTEM_ADDR, to: null, value: "0xde0b6b3a7640000", input: "0x" });
    expect(classify(tx, tokens)).toMatchObject({
      kind: "unclassified",
      reason: "unknown_selector",
      tokenSystemAddress: HYPE_SYSTEM_ADDR,
      rawInput: "0x",
    });
  });
});

describe("classify — ERC20 branch", () => {
  const tokens = makeTokenLookup([purrMeta]);

  it("classifies a matching ERC20 transfer as pending_hl, no mismatch", () => {
    const tx = makeTx({});
    const result = classify(tx, tokens);
    expect(result).toMatchObject({
      kind: "pending_hl",
      receiverWallet: RECIPIENT,
      amountWei: 1000n,
      tokenName: "PURR",
      tokenSystemAddress: PURR_ADDR,
      tokenEvmContract: purrMeta.evmContract!.toLowerCase(),
      tokenContractMismatch: false,
      evmDecimals: 18,
    });
  });

  it("flags tokenContractMismatch when tx.to ≠ tokenMeta.evmContract", () => {
    const otherContract = "0x1111111111111111111111111111111111111111";
    const tx = makeTx({ to: otherContract });
    const result = classify(tx, tokens);
    expect(result).toMatchObject({
      kind: "pending_hl",
      tokenContractMismatch: true,
      tokenEvmContract: otherContract,
    });
  });

  it("classifies as unknown_selector when input is not 0xa9059cbb", () => {
    const tx = makeTx({ input: "0x12345678" + "0".repeat(128) });
    const result = classify(tx, tokens);
    expect(result).toMatchObject({
      kind: "unclassified",
      reason: "unknown_selector",
      tokenSystemAddress: PURR_ADDR,
    });
  });

  it("does NOT mint a bridge for a coreReceiveWithData (0x6ddde35e) system call", () => {
    // A known-token system tx carrying a non-transfer selector — here the real
    // HyperCore coreReceiveWithData — is NOT a Core→EVM bridge mint. It must stay
    // unknown_selector and never be force-decoded into receiverWallet/amountWei.
    // The bridge selector is EXACTLY 0xa9059cbb; widening it would fabricate
    // phantom bridges from system calls that merely look transfer-shaped.
    const input = `0x6ddde35e${RECIPIENT.slice(2).padStart(64, "0")}${(1n).toString(16).padStart(64, "0")}`;
    const result = classify(makeTx({ input }), tokens);
    expect(result).toMatchObject({ kind: "unclassified", reason: "unknown_selector", tokenSystemAddress: PURR_ADDR });
    expect("receiverWallet" in result).toBe(false);
    expect("amountWei" in result).toBe(false);
  });

  it("classifies a malformed (non-hex) amount as unclassified rather than throwing", () => {
    const input = `0xa9059cbb${RECIPIENT.slice(2).padStart(64, "0")}${"z".repeat(64)}`;
    expect(() => classify(makeTx({ input }), tokens)).not.toThrow();
    expect(classify(makeTx({ input }), tokens)).toMatchObject({ kind: "unclassified", reason: "unknown_selector" });
  });
});

describe("classify — cache-miss branch", () => {
  const emptyTokens = makeTokenLookup([]);

  it("classifies as unknown_system_address with decoded fields when input is ERC20-shaped", () => {
    const tx = makeTx({});
    const result = classify(tx, emptyTokens);
    expect(result).toMatchObject({
      kind: "unclassified",
      reason: "unknown_system_address",
      tokenSystemAddress: PURR_ADDR,
      receiverWallet: RECIPIENT,
      amountWei: 1000n,
    });
    // No tokenName / amountFormatted — token identity is unknown.
    expect("tokenName" in result).toBe(false);
  });

  it("classifies as unknown_system_address with rawInput when input is not ERC20-shaped", () => {
    const tx = makeTx({ input: "0xdeadbeef" });
    const result = classify(tx, emptyTokens);
    expect(result).toMatchObject({
      kind: "unclassified",
      reason: "unknown_system_address",
      tokenSystemAddress: PURR_ADDR,
      rawInput: "0xdeadbeef",
    });
  });

  it("keeps an unknown-system-address tx with empty input as unknown_system_address (never dropped)", () => {
    const tx = makeTx({ from: deriveSystemAddress(999), to: null, value: "0x0", input: "0x" });
    expect(classify(tx, emptyTokens)).toMatchObject({
      kind: "unclassified",
      reason: "unknown_system_address",
      tokenSystemAddress: deriveSystemAddress(999),
      rawInput: "0x",
    });
  });
});
