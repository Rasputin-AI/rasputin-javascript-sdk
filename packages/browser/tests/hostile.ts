export type HostileCounts = {
	get: number;
	set: number;
	has: number;
	ownKeys: number;
	getOwnPropertyDescriptor: number;
	thenReads: number;
	valueOf: number;
	toString: number;
};

export const createHostileObject = () => {
	const counts: HostileCounts = {
		get: 0,
		set: 0,
		has: 0,
		ownKeys: 0,
		getOwnPropertyDescriptor: 0,
		thenReads: 0,
		valueOf: 0,
		toString: 0,
	};
	const target = { marker: 1 };
	const proxy = new Proxy(target, {
		get(inner, property, receiver) {
			counts.get += 1;
			if (property === 'then') counts.thenReads += 1;
			if (property === 'valueOf') counts.valueOf += 1;
			if (property === 'toString') counts.toString += 1;
			return Reflect.get(inner, property, receiver);
		},
		set(inner, property, value, receiver) {
			counts.set += 1;
			return Reflect.set(inner, property, value, receiver);
		},
		has(inner, property) {
			counts.has += 1;
			return Reflect.has(inner, property);
		},
		ownKeys(inner) {
			counts.ownKeys += 1;
			return Reflect.ownKeys(inner);
		},
		getOwnPropertyDescriptor(inner, property) {
			counts.getOwnPropertyDescriptor += 1;
			return Reflect.getOwnPropertyDescriptor(inner, property);
		},
	});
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
