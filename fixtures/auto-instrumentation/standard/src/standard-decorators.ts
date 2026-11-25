import { RasputinInit } from '@rasputin-ai/node';

let initializerCalls = 0;
let forwardingDecoratorCalls = 0;
let originalMethodCalls = 0;

const forwardMethod = <This, Arguments extends unknown[], Return>(
	original: (this: This, ...args: Arguments) => Return,
	context: ClassMethodDecoratorContext<This, (this: This, ...args: Arguments) => Return>,
) => {
	context.addInitializer(function initialize() {
		initializerCalls++;
	});
	return function forwarded(this: This, ...args: Arguments) {
		forwardingDecoratorCalls++;
		return original.apply(this, args);
	};
};

const replaceMethod = <This>(
	_original: (this: This, value: number) => number,
	_context: ClassMethodDecoratorContext<This, (this: This, value: number) => number>,
) => {
	return function replacement(this: This, value: number) {
		return value * 4;
	};
};

class Calculator {
	constructor(private readonly offset: number) {}

	@forwardMethod
	async add(left: number, right: number) {
		originalMethodCalls++;
		await Promise.resolve();
		return this.offset + left + right;
	}

	@replaceMethod
	replaced(_value: number): number {
		throw new Error('The standard decorator failed to replace the original method');
	}
}

const verifyStandardDecorators = async () => {
	const calculator = new Calculator(20);
	const sum = await calculator.add(2, 3);
	const replacement = calculator.replaced(4);
	const behavior = {
		sum,
		replacement,
		initializerCalls,
		forwardingDecoratorCalls,
		originalMethodCalls,
	};
	console.info(`RASPUTIN_STANDARD_DECORATOR_RESULT:${JSON.stringify(behavior)}`);
	if (
		sum !== 25 ||
		replacement !== 16 ||
		initializerCalls !== 1 ||
		forwardingDecoratorCalls !== 1 ||
		originalMethodCalls !== 1
	) {
		throw new Error(`STANDARD_DECORATOR_BEHAVIOR_CHANGED:${JSON.stringify(behavior)}`);
	}
	throw new Error('AUTO_STANDARD_DECORATOR_PROBE');
};

const client = RasputinInit({
	dsn: 'http://rdn_local@localhost/local',
	projectApiKey: 'rp_test',
	environment: 'local',
	release: 'aaaaaaaa',
	apiUrl: process.env.RASPUTIN_API_URL,
	repoRoot: process.env.FIXTURE_REPO_ROOT,
	moduleUrl: import.meta.url,
	enabled: true,
	executionRecorder: { alwaysCaptureValues: true },
});

const scope = client.execution.createScope({
	kind: 'custom',
	name: 'standard-decorator-compatibility',
});
try {
	await scope.run(() => verifyStandardDecorators());
} catch (error) {
	const observation = scope.observeError(error);
	client.captureException(error, { observation });
} finally {
	scope.finish();
}

await client.flush(5_000);
process.exit(0);
