export const semanticsThis = {
	value: 7,
	add(n: number) {
		return this.value + n;
	},
};

export const keepPromise = (value: Promise<number>) => value;

export const asyncKeep = async (value: Promise<number>) => value;

export const raceSameTick = async () => 'inst';

export const rejectedAwaitOrder = async () => {
	const order: string[] = [];
	try {
		await Promise.reject(new Error('nope'));
		order.push('then');
	} catch (error) {
		order.push('catch', error instanceof Error ? error.message : 'unknown');
	} finally {
		order.push('finally');
	}
	return order;
};

export const throwIdentity = (error: Error) => {
	throw error;
};

export const microtaskOrder = async () => {
	const order: string[] = [];
	order.push('sync');
	queueMicrotask(() => order.push('q'));
	await Promise.resolve();
	order.push('after-await');
	return order;
};
