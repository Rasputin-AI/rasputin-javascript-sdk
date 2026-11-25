import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { rasputinOmitted } from '@rasputin-ai/core';
import { transformSource } from '@rasputin-ai/instrumentation';
import {
	installAutomaticExecutionRuntime,
	resetAutomaticExecutionRuntime,
} from '../../src/execution-recorder/automatic-runtime';
import { createExecutionRecorder } from '../../src/execution-recorder/index';
import { errorState } from '../error-state';
import { runScoped } from '../run-scoped';

afterEach(() => {
	resetAutomaticExecutionRuntime();
});

const transform = (source: string, fileName: string) => {
	const transformed = transformSource(source, {
		filePath: resolve('packages/node/tests/auto-instrumentation/fixtures', fileName),
	});
	if (!transformed) throw new Error('transform returned undefined');
	return transformed;
};

const recordThrow = (work: () => void) => {
	const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
	const uninstall = installAutomaticExecutionRuntime(execution);
	let thrown: unknown;
	try {
		runScoped(execution, { kind: 'custom' }, work);
	} catch (error) {
		thrown = error;
	}
	uninstall();
	return errorState(execution, thrown);
};

const enterArgs = (state: ReturnType<typeof recordThrow>, name: string) => {
	const definition = state?.functions.find((candidate) => candidate.name === name);
	const enter = state?.events.find(
		(event) => event.type === 'function_enter' && event.functionId === definition?.functionId,
	);
	return enter?.type === 'function_enter' ? enter.args : undefined;
};

const exitValue = (state: ReturnType<typeof recordThrow>, name: string) => {
	const definition = state?.functions.find((candidate) => candidate.name === name);
	const enter = state?.events.find(
		(event) => event.type === 'function_enter' && event.functionId === definition?.functionId,
	);
	if (enter?.type !== 'function_enter') return undefined;
	const exit = state?.events.find(
		(event) => event.type === 'function_exit' && event.callId === enter.callId,
	);
	return exit?.type === 'function_exit' ? exit.returnValue : undefined;
};

describe('arrow argument capture', () => {
	test('identifier arrows keep the bound names and do not omit the return', () => {
		const source = `
const add = (a, b) => a + b;
function work() {
  add(1, 2);
  throw new Error('id-args');
}
`;
		const { code } = transform(source, 'arrow-id-args.ts');
		expect(code).toMatch(/\.enter\(\d+,\[a,b\]\)/);
		expect(code).not.toMatch(/\.enter\(\d+,\[a,b\],true\)/);

		const work = new Function(`${code}; return work;`)() as () => void;
		const state = recordThrow(work);
		expect(enterArgs(state, 'add')).toEqual([1, 2]);
		expect(exitValue(state, 'add')).toBe(3);
	});

	test('static Elysia-style destructure captures the bound fields', async () => {
		const source = `
const handler = async ({ session, res, contextId }) => {
  const { activeOrganizationId } = session;
  throw new Error(activeOrganizationId + contextId + String(res.ok));
};
`;
		const { code } = transform(source, 'elysia-handler.ts');
		expect(code).toContain('.enter(0,[{session,res,contextId}])');
		expect(code).not.toMatch(/\.enter\(\d+,\[\{session,res,contextId\}\],true\)/);

		const handler = new Function(`${code}; return handler;`)() as (context: {
			session: { activeOrganizationId: string };
			res: { ok: boolean };
			contextId: string;
		}) => Promise<void>;
		const execution = createExecutionRecorder({ enabled: true, alwaysCaptureValues: true });
		const uninstall = installAutomaticExecutionRuntime(execution);
		let thrown: unknown;
		try {
			await runScoped(execution, { kind: 'custom' }, () =>
				handler({
					session: { activeOrganizationId: 'org_1' },
					res: { ok: true },
					contextId: 'ctx_1',
				}),
			);
		} catch (error) {
			thrown = error;
		}
		uninstall();

		expect(enterArgs(errorState(execution, thrown), 'handler')).toEqual([
			{ session: { activeOrganizationId: 'org_1' }, res: { ok: true }, contextId: 'ctx_1' },
		]);
	});

	test('static destructure does not omit the function return', () => {
		const source = `
const read = ({ x }) => x + 1;
function work() {
  read({ x: 8 });
  throw new Error('static-return');
}
`;
		const { code } = transform(source, 'static-return.ts');
		expect(code).toMatch(/\.enter\(\d+,\[\{x\}\]\)/);
		const work = new Function(`${code}; return work;`)() as () => void;
		const state = recordThrow(work);
		expect(enterArgs(state, 'read')).toEqual([{ x: 8 }]);
		expect(exitValue(state, 'read')).toBe(9);
	});

	test('renames, string keys, and rest reconstruct without copying default expressions', () => {
		const source = `
let defaults = 0;
const inner = () => {
  defaults += 1;
  return 7;
};
const read = ({ session: sess, "x": y, z = inner() }, [first, ...rest]) => ({
  sess,
  y,
  z,
  first,
  rest,
});
function work() {
  read({ session: { id: 1 }, x: 2, z: 7 }, [10, 20, 30]);
  throw new Error('static-shape');
}
`;
		const { code } = transform(source, 'static-shape.ts');
		expect(code).toMatch(/\.enter\(\d+,\[\{session:sess,"x":y,z\},\[first,\.\.\.rest\]\]\)/);
		expect(code).not.toMatch(/enter\([^)]*inner\(\)/);

		const loaded = new Function(`${code}; return { work, getDefaults: () => defaults };`)() as {
			work: () => void;
			getDefaults: () => number;
		};
		const state = recordThrow(loaded.work);
		expect(loaded.getDefaults()).toBe(0);
		expect(enterArgs(state, 'read')).toEqual([{ session: { id: 1 }, x: 2, z: 7 }, [10, 20, 30]]);
	});

	test('parameter defaults still run once when the reconstructed local is captured', () => {
		const source = `
let defaults = 0;
const inner = () => {
  defaults += 1;
  return 7;
};
const read = ({ x = inner() }) => x;
function work() {
  read({});
  throw new Error('default-once');
}
`;
		const loaded = new Function(
			`${transform(source, 'default-once.ts').code}; return { work, getDefaults: () => defaults };`,
		)() as {
			work: () => void;
			getDefaults: () => number;
		};
		const state = recordThrow(loaded.work);
		expect(loaded.getDefaults()).toBe(1);
		expect(enterArgs(state, 'read')).toEqual([{ x: 7 }]);
	});

	test('a computed key among otherwise static params omits every argument', () => {
		const source = `
let keys = 0;
const key = () => {
  keys += 1;
  return 'b';
};
const read = ({ a }, { [key()]: b }) => a + b;
function work() {
  read({ a: 1 }, { b: 2 });
  throw new Error('mixed-computed');
}
`;
		const { code } = transform(source, 'mixed-computed.ts');
		expect(code).toMatch(/\.enter\(\d+,\[void 0,void 0\],true\)/);

		const loaded = new Function(`${code}; return { work, getKeys: () => keys };`)() as {
			work: () => void;
			getKeys: () => number;
		};
		const state = recordThrow(loaded.work);
		expect(loaded.getKeys()).toBe(1);
		expect(enterArgs(state, 'read')).toEqual([rasputinOmitted(), rasputinOmitted()]);
	});

	test('function declarations still capture the original arguments object', () => {
		const source = `
function read({ x }) { return x; }
function work() {
  read({ x: 1, extra: 2 });
  throw new Error('fn-args');
}
`;
		const work = new Function(
			`${transform(source, 'fn-args.ts').code}; return work;`,
		)() as () => void;
		expect(enterArgs(recordThrow(work), 'read')).toEqual([{ x: 1, extra: 2 }]);
	});
});
