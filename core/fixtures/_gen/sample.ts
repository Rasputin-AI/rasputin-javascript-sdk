import { fromLib } from './node_modules/fake-lib/index.js';

export async function asyncThrow() {
	await Promise.resolve();
	throw new Error('async-boom');
}

export function namedThrow() {
	throw new Error('named-boom');
}

export const anonThrow = () => {
	throw new Error('anon-boom');
};

export function throwFromLib() {
	fromLib();
}
