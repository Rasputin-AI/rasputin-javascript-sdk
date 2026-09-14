export const client: {
	post: (
		path: string,
		body?: unknown,
	) => Promise<{ data: { payload: Record<string, unknown> }; error: null }>;
};
