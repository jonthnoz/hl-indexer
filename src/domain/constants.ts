/** Domain constants for the HyperCore→HyperEVM bridge. */

/** Token name of the native gas token (special-cased everywhere). */
export const HYPE_NAME = 'HYPE';

/**
 * Native-HYPE system address on HyperCore. Note it does NOT follow the
 * `0x20 + index` scheme used by every other (ERC20-linked) token.
 */
export const HYPE_SYSTEM_ADDRESS = '0x2222222222222222222222222222222222222222';

/** HyperEVM mainnet chain id (verified via eth_chainId). Used in the EIP-155 `v`. */
export const HYPEREVM_CHAIN_ID = 999;

/** ERC20 `transfer(address,uint256)` selector — the calldata of an ERC20 bridge system tx. */
export const ERC20_TRANSFER_SELECTOR = '0xa9059cbb';
