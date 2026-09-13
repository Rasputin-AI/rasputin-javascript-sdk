export const createHostileObject = () => {
	const counts = { get: 0, thenReads: 0, ownKeys: 0 };
	const proxy = new Proxy(
		{ marker: 1 },
		{
			get(target, property, receiver) {
				counts.get += 1;
				if (property === 'then') counts.thenReads += 1;
				return Reflect.get(target, property, receiver);
			},
			ownKeys(target) {
				counts.ownKeys += 1;
				return Reflect.ownKeys(target);
			},
		},
	);
	return { proxy, counts };
};

export const createGetterObject = () => {
	let reads = 0;
	const object = {
		get danger() {
			reads += 1;
			return 1;
		},
	};
	return {
		object,
		reads: () => reads,
	};
};

export const createThenable = () => {
	let reads = 0;
	const thenable = {
		// biome-ignore lint/suspicious/noThenProperty: hostile thenable probe
		get then() {
			reads += 1;
			return (resolve: (value: unknown) => void) => {
				resolve('thenable');
			};
		},
	};
	return { thenable, reads: () => reads };
};

export const createCoercible = () => {
	let valueOfReads = 0;
	let toStringReads = 0;
	const object = {
		valueOf() {
			valueOfReads += 1;
			return 1;
		},
		toString() {
			toStringReads += 1;
			return '1';
		},
	};
	return {
		object,
		counts: () => ({ valueOf: valueOfReads, toString: toStringReads }),
	};
};
