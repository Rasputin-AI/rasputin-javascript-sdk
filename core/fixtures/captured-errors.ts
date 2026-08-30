import type { RawFrame } from '../src/parse-stack/raw-frame';

/** Curated stacks (v1: Node + Chrome/V8). Expectations use our RawFrame shape. */
export const capturedErrors = {
	NODE_12: {
		stack:
			'Error: Just an Exception\n' +
			'    at promiseMe (/home/xyz/hack/asyncnode.js:11:9)\n' +
			'    at async main (/home/xyz/hack/asyncnode.js:15:13)',
		frames: [
			{ file: '/home/xyz/hack/asyncnode.js', function: 'promiseMe', line: 11, column: 9 },
			{ file: '/home/xyz/hack/asyncnode.js', function: 'main', line: 15, column: 13 },
		],
	},

	NODE_SPACE: {
		stack: `Error
    at Spect.get (C:\\project files\\spect\\src\\index.js:161:26)
    at Object.get (C:\\project files\\spect\\src\\index.js:43:36)
    at <anonymous>
    at (anonymous function).then (C:\\project files\\spect\\src\\index.js:165:33)
    at process.runNextTicks [as _tickCallback] (internal/process/task_queues.js:52:5)
    at C:\\project files\\spect\\node_modules\\esm\\esm.js:1:34535
    at C:\\project files\\spect\\node_modules\\esm\\esm.js:1:34176
    at process.<anonymous> (C:\\project files\\spect\\node_modules\\esm\\esm.js:1:34506)
    at Function.<anonymous> (C:\\project files\\spect\\node_modules\\esm\\esm.js:1:296856)
    at Function.<anonymous> (C:\\project files\\spect\\node_modules\\esm\\esm.js:1:296555)`,
		frames: [
			{
				file: 'C:\\project files\\spect\\src\\index.js',
				function: 'Spect.get',
				line: 161,
				column: 26,
			},
			{
				file: 'C:\\project files\\spect\\src\\index.js',
				function: 'Object.get',
				line: 43,
				column: 36,
			},
			{
				file: 'C:\\project files\\spect\\src\\index.js',
				function: '(anonymous function).then',
				line: 165,
				column: 33,
			},
			{
				file: 'internal/process/task_queues.js',
				function: 'process.runNextTicks [as _tickCallback]',
				line: 52,
				column: 5,
			},
			{ file: 'C:\\project files\\spect\\node_modules\\esm\\esm.js', line: 1, column: 34535 },
			{ file: 'C:\\project files\\spect\\node_modules\\esm\\esm.js', line: 1, column: 34176 },
			{
				file: 'C:\\project files\\spect\\node_modules\\esm\\esm.js',
				function: 'process.<anonymous>',
				line: 1,
				column: 34506,
			},
			{
				file: 'C:\\project files\\spect\\node_modules\\esm\\esm.js',
				function: 'Function.<anonymous>',
				line: 1,
				column: 296856,
			},
			{
				file: 'C:\\project files\\spect\\node_modules\\esm\\esm.js',
				function: 'Function.<anonymous>',
				line: 1,
				column: 296555,
			},
		],
	},

	NODE_ANONYM: {
		stack: `Error
    at Spect.get (C:\\projects\\spect\\src\\index.js:161:26)
    at Object.get (C:\\projects\\spect\\src\\index.js:43:36)
    at <anonymous>
    at (anonymous function).then (C:\\projects\\spect\\src\\index.js:165:33)
    at process.runNextTicks [as _tickCallback] (internal/process/task_queues.js:52:5)
    at C:\\projects\\spect\\node_modules\\esm\\esm.js:1:34535
    at C:\\projects\\spect\\node_modules\\esm\\esm.js:1:34176
    at process.<anonymous> (C:\\projects\\spect\\node_modules\\esm\\esm.js:1:34506)
    at Function.<anonymous> (C:\\projects\\spect\\node_modules\\esm\\esm.js:1:296856)
    at Function.<anonymous> (C:\\projects\\spect\\node_modules\\esm\\esm.js:1:296555)`,
		frames: [
			{ file: 'C:\\projects\\spect\\src\\index.js', function: 'Spect.get', line: 161, column: 26 },
			{ file: 'C:\\projects\\spect\\src\\index.js', function: 'Object.get', line: 43, column: 36 },
			{
				file: 'C:\\projects\\spect\\src\\index.js',
				function: '(anonymous function).then',
				line: 165,
				column: 33,
			},
			{
				file: 'internal/process/task_queues.js',
				function: 'process.runNextTicks [as _tickCallback]',
				line: 52,
				column: 5,
			},
			{ file: 'C:\\projects\\spect\\node_modules\\esm\\esm.js', line: 1, column: 34535 },
			{ file: 'C:\\projects\\spect\\node_modules\\esm\\esm.js', line: 1, column: 34176 },
			{
				file: 'C:\\projects\\spect\\node_modules\\esm\\esm.js',
				function: 'process.<anonymous>',
				line: 1,
				column: 34506,
			},
			{
				file: 'C:\\projects\\spect\\node_modules\\esm\\esm.js',
				function: 'Function.<anonymous>',
				line: 1,
				column: 296856,
			},
			{
				file: 'C:\\projects\\spect\\node_modules\\esm\\esm.js',
				function: 'Function.<anonymous>',
				line: 1,
				column: 296555,
			},
		],
	},

	CHROME_15: {
		stack:
			"TypeError: Object #<Object> has no method 'undef'\n" +
			'    at bar (http://path/to/file.js:13:17)\n' +
			'    at bar (http://path/to/file.js:16:5)\n' +
			'    at foo (http://path/to/file.js:20:5)\n' +
			'    at http://path/to/file.js:24:4',
		frames: [
			{ file: 'http://path/to/file.js', function: 'bar', line: 13, column: 17 },
			{ file: 'http://path/to/file.js', function: 'bar', line: 16, column: 5 },
			{ file: 'http://path/to/file.js', function: 'foo', line: 20, column: 5 },
			{ file: 'http://path/to/file.js', line: 24, column: 4 },
		],
	},

	CHROME_36: {
		stack:
			'Error: Default error\n' +
			'    at dumpExceptionError (http://localhost:8080/file.js:41:27)\n' +
			'    at HTMLButtonElement.onclick (http://localhost:8080/file.js:107:146)\n' +
			'    at I.e.fn.(anonymous function) [as index] (http://localhost:8080/file.js:10:3651)',
		frames: [
			{
				file: 'http://localhost:8080/file.js',
				function: 'dumpExceptionError',
				line: 41,
				column: 27,
			},
			{
				file: 'http://localhost:8080/file.js',
				function: 'HTMLButtonElement.onclick',
				line: 107,
				column: 146,
			},
			{
				file: 'http://localhost:8080/file.js',
				function: 'I.e.fn.(anonymous function) [as index]',
				line: 10,
				column: 3651,
			},
		],
	},

	CHROME_76: {
		stack:
			'Error: BEEP BEEP\n' +
			'    at bar (<anonymous>:8:9)\n' +
			'    at async foo (<anonymous>:2:3)',
		frames: [
			{ file: '<anonymous>', function: 'bar', line: 8, column: 9 },
			{ file: '<anonymous>', function: 'foo', line: 2, column: 3 },
		],
	},

	CHROME_XX_WEBPACK: {
		stack:
			"TypeError: Cannot read property 'error' of undefined\n" +
			'   at TESTTESTTEST.eval(webpack:///./src/components/test/test.jsx?:295:108)\n' +
			'   at TESTTESTTEST.render(webpack:///./src/components/test/test.jsx?:272:32)\n' +
			'   at TESTTESTTEST.tryRender(webpack:///./~/react-transform-catch-errors/lib/index.js?:34:31)\n' +
			'   at TESTTESTTEST.proxiedMethod(webpack:///./~/react-proxy/modules/createPrototypeProxy.js?:44:30)\n' +
			'   at Module../pages/index.js (C:\\root\\server\\development\\pages\\index.js:182:7)',
		frames: [
			{
				file: 'webpack:///./src/components/test/test.jsx?',
				function: 'TESTTESTTEST.eval',
				line: 295,
				column: 108,
			},
			{
				file: 'webpack:///./src/components/test/test.jsx?',
				function: 'TESTTESTTEST.render',
				line: 272,
				column: 32,
			},
			{
				file: 'webpack:///./~/react-transform-catch-errors/lib/index.js?',
				function: 'TESTTESTTEST.tryRender',
				line: 34,
				column: 31,
			},
			{
				file: 'webpack:///./~/react-proxy/modules/createPrototypeProxy.js?',
				function: 'TESTTESTTEST.proxiedMethod',
				line: 44,
				column: 30,
			},
			{
				file: 'C:\\root\\server\\development\\pages\\index.js',
				function: 'Module../pages/index.js',
				line: 182,
				column: 7,
			},
		],
	},

	CHROME_48_EVAL: {
		stack:
			'Error: message string\n' +
			'at baz (eval at foo (eval at speak (http://localhost:8080/file.js:21:17)), <anonymous>:1:30)\n' +
			'at foo (eval at speak (http://localhost:8080/file.js:21:17), <anonymous>:2:96)\n' +
			'at eval (eval at speak (http://localhost:8080/file.js:21:17), <anonymous>:4:18)\n' +
			'at Object.speak (http://localhost:8080/file.js:21:17)\n' +
			'at http://localhost:8080/file.js:31:13\n',
		frames: [
			{ file: 'http://localhost:8080/file.js', function: 'baz', line: 21, column: 17 },
			{ file: 'http://localhost:8080/file.js', function: 'foo', line: 21, column: 17 },
			{ file: 'http://localhost:8080/file.js', function: 'eval', line: 21, column: 17 },
			{ file: 'http://localhost:8080/file.js', function: 'Object.speak', line: 21, column: 17 },
			{ file: 'http://localhost:8080/file.js', line: 31, column: 13 },
		],
	},

	IOS_REACT_NATIVE_1: {
		stack: `
      _exampleFunction@/home/test/project/App.js:125:13
      _depRunCallbacks@/home/test/project/node_modules/dep/index.js:77:45
      tryCallTwo@/home/test/project/node_modules/react-native/node_modules/promise/lib/core.js:45:5
      doResolve@/home/test/project/node_modules/react-native/node_modules/promise/lib/core.js:200:13
    `,
		frames: [
			{ file: '/home/test/project/App.js', function: '_exampleFunction', line: 125, column: 13 },
			{
				file: '/home/test/project/node_modules/dep/index.js',
				function: '_depRunCallbacks',
				line: 77,
				column: 45,
			},
			{
				file: '/home/test/project/node_modules/react-native/node_modules/promise/lib/core.js',
				function: 'tryCallTwo',
				line: 45,
				column: 5,
			},
			{
				file: '/home/test/project/node_modules/react-native/node_modules/promise/lib/core.js',
				function: 'doResolve',
				line: 200,
				column: 13,
			},
		],
	},
} as const satisfies Record<string, { stack: string; frames: readonly RawFrame[] }>;
