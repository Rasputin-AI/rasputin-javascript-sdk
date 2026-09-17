import { describe, expect, test } from 'bun:test';
import { addSegment, GenMapping, toEncodedMap } from '@jridgewell/gen-mapping';
import { createSourceMapLocationMapper } from '../src/source-map-location';

const mapWithSource = (source: string) => {
	const map = new GenMapping({ file: 'create-recipient-form.svelte' });
	addSegment(map, 27, 24, source, 19, 23);
	return toEncodedMap(map);
};

describe('createSourceMapLocationMapper', () => {
	test('does not glue a Windows source-map path onto a relative Vite id', () => {
		const generatedPath = 'src/lib/pages/recipients/ui/create-recipient-form.svelte';
		const mapper = createSourceMapLocationMapper(
			generatedPath,
			mapWithSource(
				'C:/dev/repos/sc-payout-platform/apps/web/src/lib/pages/recipients/ui/create-recipient-form.svelte',
			),
		);
		expect(mapper?.({ filePath: generatedPath, line: 28, column: 25 })).toEqual({
			filePath: generatedPath,
			line: 20,
			column: 24,
		});
	});

	test('recovers when the map source is already a relative path plus a Windows absolute', () => {
		const generatedPath = 'src/lib/pages/recipients/ui/create-recipient-form.svelte';
		const mapper = createSourceMapLocationMapper(
			generatedPath,
			mapWithSource(
				'src/lib/pages/recipients/ui/C:/dev/repos/sc-payout-platform/apps/web/src/lib/pages/recipients/ui/create-recipient-form.svelte',
			),
		);
		expect(mapper?.({ filePath: generatedPath, line: 28, column: 25 })?.filePath).toBe(
			generatedPath,
		);
	});
});
