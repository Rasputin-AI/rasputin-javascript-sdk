export const settlementIndex = async (run: () => unknown): Promise<number | 'sync'> => {
	const order: Array<string | number> = [];
	const pending = run();
	if (!pending || typeof (pending as Promise<unknown>).then !== 'function') return 'sync';
	const promise = pending as Promise<unknown>;
	promise.then(
		() => order.push('p'),
		() => order.push('p'),
	);
	let chain = Promise.resolve();
	for (let index = 0; index < 6; index++) {
		chain = chain.then(() => {
			order.push(index);
		});
	}
	await chain;
	if (!order.includes('p')) await new Promise((resolve) => setTimeout(resolve, 0));
	return order.indexOf('p');
};

export const thenOrder = async (run: () => unknown): Promise<string> => {
	const order: string[] = [];
	const pending = run();
	if (!pending || typeof (pending as Promise<unknown>).then !== 'function') return 'sync';
	(pending as Promise<unknown>).then(
		() => order.push('f'),
		() => order.push('f'),
	);
	Promise.resolve().then(() => order.push('t'));
	queueMicrotask(() => order.push('q'));
	await Promise.resolve();
	await Promise.resolve();
	if (order.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
	return order.join(',');
};
