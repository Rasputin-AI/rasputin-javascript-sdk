type NotesApi = {
	noteStateWrite?: (key: string, value: unknown) => void;
	noteStateRead?: (key: string, value: unknown) => void;
};

const notes = (): NotesApi | undefined => {
	const value = Reflect.get(globalThis, '__rasputinRuntime');
	if (!value || typeof value !== 'object') return undefined;
	return value;
};

export const noteStateWrite = (key: string, value: unknown) => {
	notes()?.noteStateWrite?.(key, value);
};

export const noteStateRead = (key: string, value: unknown) => {
	notes()?.noteStateRead?.(key, value);
};
