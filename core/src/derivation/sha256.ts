/**
 * SHA-256 for manifest fingerprints. The digest is SHA-256 of canonical JSON, not a custom algorithm.
 */
import { createHash } from 'node:crypto';

export const sha256Hex = (input: string): string =>
	createHash('sha256').update(input).digest('hex');
