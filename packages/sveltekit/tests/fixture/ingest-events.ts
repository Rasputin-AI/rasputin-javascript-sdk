const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const readString = (value: unknown, key: string): string | undefined => {
	if (!isRecord(value)) return undefined;
	const field = value[key];
	return typeof field === 'string' ? field : undefined;
};

const readNumber = (value: unknown, key: string): number | undefined => {
	if (!isRecord(value)) return undefined;
	const field = value[key];
	return typeof field === 'number' ? field : undefined;
};

const readArray = (value: unknown, key: string): unknown[] => {
	if (!isRecord(value)) return [];
	const field = value[key];
	return Array.isArray(field) ? field : [];
};

const readRecord = (value: unknown, key: string): Record<string, unknown> | undefined => {
	if (!isRecord(value)) return undefined;
	const field = value[key];
	return isRecord(field) ? field : undefined;
};

export type IngestEvent = {
	message?: string;
	type?: string;
	executionId?: string;
	route?: string;
	method?: string;
	status?: number;
	resolution?: string;
	functionNames: string[];
	functionFiles: string[];
	stackFilenames: string[];
	parentLinks: number;
};

export const ingestEventsFrom = (items: Array<{ path: string; body: unknown }>): IngestEvent[] => {
	const events: IngestEvent[] = [];
	for (const item of items) {
		if (!item.path.includes('ingest')) continue;
		for (const event of readArray(item.body, 'events')) {
			const runtime = readRecord(event, 'runtime_state');
			const execution = readRecord(runtime, 'execution');
			const request = readRecord(execution, 'request');
			const functions = readArray(runtime, 'functions');
			const history = readArray(runtime, 'events');
			events.push({
				message: readString(event, 'message'),
				type: readString(event, 'type'),
				executionId: readString(runtime, 'executionId'),
				route: readString(request, 'route'),
				method: readString(request, 'method'),
				status: readNumber(request, 'status'),
				resolution: readString(event, 'resolution'),
				stackFilenames: readArray(event, 'stack_frames').flatMap((frame) => {
					const filename = readString(frame, 'filename');
					return filename ? [filename] : [];
				}),
				functionNames: functions.flatMap((fn) => {
					const name = readString(fn, 'name');
					return name ? [name] : [];
				}),
				functionFiles: functions.flatMap((fn) => {
					const source = readRecord(fn, 'source');
					const filePath =
						readString(source, 'packageRelativePath') ??
						readString(source, 'repositoryPath') ??
						readString(fn, 'filePath');
					return filePath ? [filePath] : [];
				}),
				parentLinks: history.filter((entry) => readNumber(entry, 'parentCallId') !== undefined)
					.length,
			});
		}
	}
	return events;
};
