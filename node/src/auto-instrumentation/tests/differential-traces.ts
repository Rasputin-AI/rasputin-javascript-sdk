import type { ExpectedCall } from './differential-oracle';

export const HISTORICAL_TRACES: Record<string, ExpectedCall[]> = {
	'hist-returned-concise-arrow': [
		{ name: 'run', parent: null, args: [], returned: 1 },
		{ name: 'f', parent: 'run', args: [], ignoreReturn: true },
		{ name: 'anonymous*', parent: 'run', args: [], returned: 1 },
	],
	'hist-curried-arrows': [
		{ name: 'run', parent: null, args: [], returned: 6 },
		{ name: 'add', parent: 'run', args: [2], ignoreReturn: true },
		{ name: 'anonymous*', parent: 'run', args: [4], returned: 6 },
	],
	'hist-curried-throw-args': [
		{ name: 'run', parent: null, args: [], returned: { m: 'boom' } },
		{ name: 'make', parent: 'run', args: ['O'], ignoreReturn: true },
		{ name: 'anonymous*', parent: 'run', args: ['boom'], threw: { message: 'boom' } },
	],
	'hist-bare-return-else': [
		{ name: 'run', parent: null, args: [], returned: [undefined, 2] },
		{ name: 'f', parent: 'run', args: [1] },
		{ name: 'f', parent: 'run', args: [0], returned: 2 },
	],
	'hist-bare-return-comment-else': [
		{ name: 'run', parent: null, args: [], returned: [undefined, 2] },
		{ name: 'f', parent: 'run', args: [1] },
		{ name: 'f', parent: 'run', args: [0], returned: 2 },
	],
	'hist-do-return-while': [
		{ name: 'run', parent: null, args: [], returned: undefined },
		{ name: 'f', parent: 'run', args: [1] },
	],
	'hist-if-return-else-if': [
		{ name: 'run', parent: null, args: [], returned: [undefined, 2, 3] },
		{ name: 'f', parent: 'run', args: [1] },
		{ name: 'f', parent: 'run', args: [2], returned: 2 },
		{ name: 'f', parent: 'run', args: [3], returned: 3 },
	],
	'hist-asi-return-paren': [
		{ name: 'run', parent: null, args: [], returned: 1 },
		{ name: 'f', parent: 'run', args: [null] },
		{ name: 'f', parent: 'run', args: [{ n: 1 }] },
	],
	'hist-sequence-return': [
		{ name: 'run', parent: null, args: [], returned: 2 },
		{ name: 'f', parent: 'run', args: [], returned: 2 },
	],
	'sync-minified-return-bang': [
		{ name: 'run', parent: null, args: [], returned: [true, false] },
		{ name: 'f', parent: 'run', args: [0], returned: true },
		{ name: 'f', parent: 'run', args: [1], returned: false },
	],
	'sync-minified-return-object': [
		{ name: 'run', parent: null, args: [], returned: { a: 1 } },
		{ name: 'f', parent: 'run', args: [], returned: { a: 1 } },
	],
	'sync-unbraced-if-else-return': [
		{ name: 'run', parent: null, args: [], returned: [1, 2] },
		{ name: 'f', parent: 'run', args: [1], returned: 1 },
		{ name: 'f', parent: 'run', args: [0], returned: 2 },
	],
	'sync-try-finally-return': [
		{ name: 'run', parent: null, args: [], returned: 2 },
		{ name: 'f', parent: 'run', args: [], returned: 2 },
	],
	'sync-throw-in-finally': [
		{ name: 'run', parent: null, args: [], returned: 'fin' },
		{ name: 'f', parent: 'run', args: [], threw: { message: 'fin' } },
	],
	'sync-var-redeclare-param': [
		{ name: 'run', parent: null, args: [], ignoreReturn: true },
		{ name: 'f', parent: 'run', ignoreReturn: true },
		{ name: 'f', parent: 'run', ignoreReturn: true },
	],
	'sync-destructure-arrow-var': [
		{ name: 'run', parent: null, args: [], returned: undefined },
		{ name: 'read', parent: 'run' },
	],
	'sync-this-arguments-newtarget': [
		{ name: 'run', parent: null, args: [], ignoreReturn: true },
		{ name: 'read', parent: 'run', args: ['x'], returned: 'svc1' },
		{ name: 'Ctor', parent: 'run', args: [], returned: true },
		{ name: 'Ctor', parent: 'run', args: [], returned: false },
	],
	'sync-super-method': [
		{ name: 'run', parent: null, args: [], returned: 'o+base' },
		{ name: 'tag', parent: 'run', args: [], returned: 'o+base' },
		{ name: 'tag', parent: 'tag', args: [], returned: 'base' },
	],
	// Default expressions run before enter(), so a/b are siblings of c, not children.
	'sync-default-params': [
		{ name: 'run', parent: null, args: [], ignoreReturn: true },
		{ name: 'a', parent: 'run', args: [], returned: 1 },
		{ name: 'a', parent: 'run', args: [], returned: 1 },
		{ name: 'b', parent: 'run', returned: 1 },
		{ name: 'c', parent: 'run', returned: 2 },
		{ name: 'a', parent: 'run', args: [], returned: 1 },
		{ name: 'b', parent: 'run', returned: 1 },
		{ name: 'c', parent: 'run', returned: 5 },
	],
	'async-await-success': [
		{ name: 'run', parent: null, args: [], returned: 7 },
		{ name: 'later', parent: 'run', args: [7], returned: 7 },
	],
	'async-await-reject': [
		{ name: 'run', parent: null, args: [], returned: 'nope' },
		{ name: 'boom', parent: 'run', args: [], threw: { message: 'nope' } },
	],
	'async-for-await-unbraced': [{ name: 'run', parent: null, args: [], returned: 3 }],
	'async-for-await-label': [{ name: 'run', parent: null, args: [], returned: 4 }],
	'async-try-catch-finally': [
		{ name: 'run', parent: null, args: [], returned: 111 },
		{ name: 'work', parent: 'run', args: [], returned: 111 },
	],
	'async-parentage-siblings': [
		{ name: 'run', parent: null, args: [], returned: ['end', 'c2'] },
		{ name: 'parent', parent: 'run', args: [], returned: ['end', 'c2'] },
		{ name: 'sibling', parent: 'parent', args: ['before'], returned: 'before' },
		{ name: 'child', parent: 'parent', args: ['c1'], returned: 'c1' },
		{ name: 'sibling', parent: 'parent', args: ['after'], returned: 'after' },
		{ name: 'sibling', parent: 'parent', args: ['end'], returned: 'end' },
		{ name: 'child', parent: 'parent', args: ['c2'], returned: 'c2' },
	],
	'async-concise-arrow': [
		{ name: 'run', parent: null, args: [], returned: 4 },
		{ name: 'f', parent: 'run', args: [3], returned: 4 },
	],
	'async-function-expression': [
		{ name: 'run', parent: null, args: [], returned: 4 },
		{ name: 'f', parent: 'run', args: [3], returned: 4 },
	],
	'async-curried-arrow': [
		{ name: 'run', parent: null, args: [], returned: 7 },
		{ name: 'f', parent: 'run', args: [2], ignoreReturn: true },
		{ name: 'anonymous*', parent: 'run', args: [5], returned: 7 },
	],
	'async-returned-arrow': [
		{ name: 'run', parent: null, args: [], returned: 11 },
		{ name: 'f', parent: 'run', args: [], ignoreReturn: true },
		{ name: 'anonymous*', parent: 'run', args: [], returned: 11 },
	],
	'async-method-this': [
		{ name: 'run', parent: null, args: [], returned: 5 },
		{ name: 'read', parent: 'run', args: [1], returned: 5 },
	],
	'strict-arguments': [
		{ name: 'run', parent: null, args: [], returned: { a: 'z', len: 2, first: 'z' } },
		{ name: 'collect', parent: 'run', args: ['z', 2], returned: { a: 'z', len: 2, first: 'z' } },
	],
	'label-unbraced-for': [
		{ name: 'run', parent: null, args: [], returned: 4 },
		{ name: 'f', parent: 'run', args: [], returned: 4 },
	],
	'rest-default-destructure': [
		{ name: 'run', parent: null, args: [], returned: { f: [1, 2, 2], g: 4 } },
		{ name: 'f', parent: 'run', args: [{ a: 1 }, undefined, 9, 8], returned: [1, 2, 2] },
		{ name: 'g', parent: 'run', args: [3, 1], returned: 4 },
	],
	'empty-and-directive': [
		{ name: 'run', parent: null, args: [], returned: [undefined, 2] },
		{ name: 'empty', parent: 'run', args: [] },
		{ name: 'directed', parent: 'run', args: [], returned: 2 },
	],
	'minified-async-arrow': [
		{ name: 'run', parent: null, args: [], returned: 9 },
		{ name: 'f', parent: 'run', ignoreReturn: true, returned: 9 },
	],
	'stack-run-throw-before-await': [
		{ name: 'run', parent: null, args: [], threw: { message: 'sync-throw' } },
	],
	'stack-inner-from-run': [
		{ name: 'run', parent: null, args: [], threw: {} },
		{ name: 'inner', parent: 'run', args: [], threw: { message: 'from-inner' } },
	],
	'stack-run-throw-after-await': [
		{ name: 'run', parent: null, args: [], threw: { message: 'after-await' } },
	],
	'stack-object-run': [
		{ name: 'start', parent: null, args: [], ignoreReturn: true },
		{ name: 'run', parent: 'start', args: [], threw: { message: 'object-run' } },
	],
	'async-await-using': [
		{ name: 'run', parent: null, args: [], returned: ['body', 'dispose'] },
		{ name: 'dispose', parent: 'run', args: [] },
	],
	'async-await-using-dispose-throw': [
		{ name: 'run', parent: null, args: [], returned: 'dispose' },
		{ name: 'boom', parent: 'run', args: [], threw: { message: 'dispose' } },
	],
	'sync-using': [
		{ name: 'run', parent: null, args: [], returned: ['body', 'dispose'] },
		{ name: 'work', parent: 'run', args: [], returned: ['body', 'dispose'] },
		{ name: 'dispose', parent: 'work', args: [] },
	],
};
