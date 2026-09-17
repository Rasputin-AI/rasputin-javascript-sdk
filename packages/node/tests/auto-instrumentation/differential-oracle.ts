export type ExpectedCall = {
	name: string;
	parent: string | null;
	args?: unknown[];
	returned?: unknown;
	threw?: { name?: string; message?: string };
	ignoreReturn?: boolean;
};

export type RecordedCall = {
	name: string;
	parent: string | null;
	args: unknown;
	returned?: unknown;
	threw?: unknown;
};

const stableValue = (value: unknown): string =>
	JSON.stringify(value, (_key, current) => {
		if (current === undefined) return { u: true };
		if (current && typeof current === 'object' && !Array.isArray(current)) {
			const tagged = current as { __rasputin_type?: string };
			if (tagged.__rasputin_type === 'undefined') return { u: true };
			if (tagged.__rasputin_type === 'function') return { fn: true };
		}
		return current;
	});

const nameMatches = (actual: string, expected: string): boolean => {
	if (expected.endsWith('*')) return actual.startsWith(expected.slice(0, -1));
	return actual === expected;
};

const errorFields = (value: unknown): { name?: string; message?: string } => {
	if (!value || typeof value !== 'object') return {};
	const record = value as { name?: unknown; message?: unknown };
	return {
		name: typeof record.name === 'string' ? record.name : undefined,
		message: typeof record.message === 'string' ? record.message : undefined,
	};
};

export const recordedTrace = (
	state:
		| {
				functions: Array<{ functionId: string; name: string }>;
				events: Array<Record<string, unknown>>;
		  }
		| undefined,
): RecordedCall[] => {
	if (!state) return [];
	const names = new Map(state.functions.map((fn) => [fn.functionId, fn.name]));
	const byCall = new Map<number, RecordedCall>();
	const order: RecordedCall[] = [];
	for (const event of state.events) {
		if (event.type === 'function_enter') {
			const callId = event.callId as number;
			const parentCallId = event.parentCallId as number | undefined;
			const parent =
				parentCallId === undefined || parentCallId === 0
					? null
					: (byCall.get(parentCallId)?.name ?? '?');
			const row: RecordedCall = {
				name: names.get(event.functionId as string) ?? '?',
				parent,
				args: event.args,
			};
			byCall.set(callId, row);
			order.push(row);
		} else if (event.type === 'function_exit') {
			const row = byCall.get(event.callId as number);
			if (row) row.returned = event.returnValue;
		} else if (event.type === 'function_throw') {
			const row = byCall.get(event.callId as number);
			if (row) row.threw = event.error;
		}
	}
	return order;
};

export const tracesMatch = (
	actual: RecordedCall[],
	expected: ExpectedCall[],
): string | undefined => {
	if (actual.length !== expected.length) {
		return `trace length ${actual.length} !== ${expected.length} actual=${JSON.stringify(actual.map((row) => row.name))}`;
	}
	for (let index = 0; index < expected.length; index++) {
		const want = expected[index];
		const got = actual[index];
		if (!want || !got) return `missing row ${index}`;
		if (!nameMatches(got.name, want.name)) {
			return `row ${index} name ${got.name} !== ${want.name}`;
		}
		if (got.parent !== want.parent) {
			return `row ${index} ${got.name} parent ${got.parent} !== ${want.parent}`;
		}
		if (want.args !== undefined && stableValue(got.args) !== stableValue(want.args)) {
			return `row ${index} ${got.name} args ${stableValue(got.args)} !== ${stableValue(want.args)}`;
		}
		if (want.threw) {
			if (got.threw === undefined) return `row ${index} ${got.name} missing throw`;
			const fields = errorFields(got.threw);
			if (want.threw.name && fields.name !== want.threw.name) {
				return `row ${index} ${got.name} throw name ${fields.name} !== ${want.threw.name}`;
			}
			if (want.threw.message && fields.message !== want.threw.message) {
				return `row ${index} ${got.name} throw message ${fields.message} !== ${want.threw.message}`;
			}
			continue;
		}
		if (want.ignoreReturn) continue;
		if (want.returned !== undefined && stableValue(got.returned) !== stableValue(want.returned)) {
			return `row ${index} ${got.name} returned ${stableValue(got.returned)} !== ${stableValue(want.returned)}`;
		}
	}
	return undefined;
};
