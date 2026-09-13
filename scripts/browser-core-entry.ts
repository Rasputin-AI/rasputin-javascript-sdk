/**
 * Browser runtime esbuild can only pull a small core surface. The package
 * alias cannot point at core/src/index.ts without shipping Node ingest code.
 */
export { isLocalDsnPublicKey, parseDsn } from '../core/src/create-client/parse-dsn';
export { propertyNameIsSensitive } from '../core/src/derivation/sensitive-property-name';
export { createSuppression } from '../core/src/suppression/create-suppression';
