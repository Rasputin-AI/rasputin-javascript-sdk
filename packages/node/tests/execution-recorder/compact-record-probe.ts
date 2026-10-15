import { createSafeSerializer } from '../../src/execution-recorder/safe-serialize';
import { createValueFreezer, isFrozenRecord } from '../../src/execution-recorder/value-freeze';

const source = Object.create(null) as Record<string, unknown>;
source['1'] = { id: 1 };
source.name = 'café';
Object.defineProperty(source, '__proto__', {
	value: { injected: true },
	enumerable: true,
	configurable: true,
	writable: true,
});
source.self = source;

const freezer = createValueFreezer();
const frozen = freezer.freeze(source);
const encoded = createSafeSerializer().encode(frozen.value);
process.stdout.write(
	'RASPUTIN_COMPACT' +
		JSON.stringify({
			encoded,
			visitedNodes: frozen.visitedNodes,
			estimatedBytes: frozen.estimatedBytes,
			isRecord: isFrozenRecord(frozen.value),
		}),
);
