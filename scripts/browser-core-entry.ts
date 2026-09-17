/**
 * Browser runtime esbuild can only pull a small core surface. The package
 * alias cannot point at core/src/index.ts without shipping Node ingest code.
 */
export { isLocalDsnPublicKey, parseDsn } from '../packages/core/src/create-client/parse-dsn';
export { propertyNameIsSensitive } from '../packages/core/src/derivation/sensitive-property-name';
export { createSuppression } from '../packages/core/src/suppression/create-suppression';
