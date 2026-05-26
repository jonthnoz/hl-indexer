import { describe, expect, it } from 'vitest';
import { DEFAULT_FROM_TIME_MS, loadConfig, SEED_WALLETS } from '../../src/config/env.js';

const base = {
  MONGODB_URI: 'mongodb://localhost:27017/hl',
};

const ADDR_A = '0x30d83d444e230f652e2c62cb5697c8dad503987b';
const ADDR_B = '0x4f0a01badaa24f762cee620883f16c4460c06be0';

describe('loadConfig', () => {
  it('parses a minimal env and applies defaults', () => {
    const cfg = loadConfig(base);
    expect(cfg.mongodbUri).toBe('mongodb://localhost:27017/hl');
    expect(cfg.hyperevmChainId).toBe(999);
    expect(cfg.port).toBe(3000);
    expect(cfg.fromTimeDefault).toBe(DEFAULT_FROM_TIME_MS);
    expect(cfg.wallets).toEqual(SEED_WALLETS);
    expect(cfg.hyperevmFallbackRpcUrl).toBeUndefined();
    expect(cfg.resolveBatchSize).toBe(25);
  });

  it('uses an explicit FROM_TIME_DEFAULT (0 = genesis) and rejects a malformed one', () => {
    expect(loadConfig({ ...base, FROM_TIME_DEFAULT: '0' }).fromTimeDefault).toBe(0);
    expect(loadConfig({ ...base, FROM_TIME_DEFAULT: '1700000000000' }).fromTimeDefault).toBe(
      1700000000000,
    );
    expect(() => loadConfig({ ...base, FROM_TIME_DEFAULT: 'abc' })).toThrow();
    expect(() => loadConfig({ ...base, FROM_TIME_DEFAULT: '-5' })).toThrow();
    expect(() => loadConfig({ ...base, FROM_TIME_DEFAULT: '1.5' })).toThrow();
  });

  it('throws when MONGODB_URI is missing', () => {
    expect(() => loadConfig({})).toThrow();
  });

  it('coerces numeric envs and throws on a non-numeric one', () => {
    expect(loadConfig({ ...base, PORT: '8080' }).port).toBe(8080);
    expect(() => loadConfig({ ...base, PORT: 'abc' })).toThrow();
  });

  it('parses WALLETS as a lowercased, trimmed list', () => {
    const cfg = loadConfig({
      ...base,
      WALLETS: ` ${ADDR_A.toUpperCase().replace('0X', '0x')} , ${ADDR_B} `,
    });
    expect(cfg.wallets).toEqual([ADDR_A, ADDR_B]);
  });

  it('rejects a malformed wallet address', () => {
    expect(() => loadConfig({ ...base, WALLETS: '0xAbC' })).toThrow();
    expect(() => loadConfig({ ...base, WALLETS: `${ADDR_A},notanaddress` })).toThrow();
  });

  it('rejects duplicate wallets', () => {
    expect(() =>
      loadConfig({ ...base, WALLETS: `${ADDR_A},${ADDR_A.toUpperCase().replace('0X', '0x')}` }),
    ).toThrow();
  });

  it('parses FROM_TIME_OVERRIDES into a lowercased map', () => {
    const cfg = loadConfig({
      ...base,
      FROM_TIME_OVERRIDES: `${ADDR_A.toUpperCase().replace('0X', '0x')}=1700;${ADDR_B}=200`,
    });
    expect(cfg.fromTimeOverrides).toEqual({ [ADDR_A]: 1700, [ADDR_B]: 200 });
  });

  it('rejects a malformed FROM_TIME_OVERRIDES entry or invalid address key', () => {
    expect(() => loadConfig({ ...base, FROM_TIME_OVERRIDES: '0xbad=1700' })).toThrow();
    expect(() => loadConfig({ ...base, FROM_TIME_OVERRIDES: `${ADDR_A}` })).toThrow(); // missing =ms
  });

  it('rejects negative or fractional FROM_TIME_OVERRIDES values', () => {
    expect(() => loadConfig({ ...base, FROM_TIME_OVERRIDES: `${ADDR_A}=-1` })).toThrow();
    expect(() => loadConfig({ ...base, FROM_TIME_OVERRIDES: `${ADDR_A}=1.5` })).toThrow();
  });

  it('keeps the fallback RPC url when provided', () => {
    const cfg = loadConfig({ ...base, HYPEREVM_FALLBACK_RPC_URL: 'https://archive.example' });
    expect(cfg.hyperevmFallbackRpcUrl).toBe('https://archive.example');
  });

  it('rejects zero / negative values for positive-only fields', () => {
    expect(() => loadConfig({ ...base, INGEST_POLL_MS: '0' })).toThrow();
    expect(() => loadConfig({ ...base, RESOLVE_POLL_MS: '0' })).toThrow();
    expect(() => loadConfig({ ...base, HTTP_TIMEOUT_MS: '0' })).toThrow();
    expect(() => loadConfig({ ...base, RESOLVE_MAX_ATTEMPTS: '0' })).toThrow();
    expect(() => loadConfig({ ...base, RESOLVE_BATCH_SIZE: '0' })).toThrow();
    expect(() => loadConfig({ ...base, HYPEREVM_CHAIN_ID: '0' })).toThrow();
    expect(() => loadConfig({ ...base, INGEST_POLL_MS: '-1' })).toThrow();
  });

  it('rejects PORT outside 1..65535 but accepts the bounds', () => {
    expect(() => loadConfig({ ...base, PORT: '0' })).toThrow();
    expect(() => loadConfig({ ...base, PORT: '65536' })).toThrow();
    expect(loadConfig({ ...base, PORT: '1' }).port).toBe(1);
    expect(loadConfig({ ...base, PORT: '65535' }).port).toBe(65535);
  });

  it('accepts zero where it is legitimate', () => {
    expect(loadConfig({ ...base, FROM_TIME_DEFAULT: '0' }).fromTimeDefault).toBe(0);
    expect(loadConfig({ ...base, HTTP_MAX_RETRIES: '0' }).httpMaxRetries).toBe(0);
    expect(loadConfig({ ...base, HTTP_BACKOFF_BASE_MS: '0' }).httpBackoffBaseMs).toBe(0);
  });

  it('applies rate-limit defaults and accepts 0 (disabled)', () => {
    const cfg = loadConfig(base);
    expect(cfg.hyperevmRpcMaxRpm).toBe(90);
    expect(cfg.hyperevmFallbackRpcMaxRpm).toBe(0);
    expect(cfg.hlInfoMaxWeightPerMin).toBe(1000);
    expect(loadConfig({ ...base, HYPEREVM_RPC_MAX_RPM: '0' }).hyperevmRpcMaxRpm).toBe(0);
  });

  it('rejects negative rate-limit values', () => {
    expect(() => loadConfig({ ...base, HYPEREVM_RPC_MAX_RPM: '-1' })).toThrow();
    expect(() => loadConfig({ ...base, HL_INFO_MAX_WEIGHT_PER_MIN: '-5' })).toThrow();
  });
});
