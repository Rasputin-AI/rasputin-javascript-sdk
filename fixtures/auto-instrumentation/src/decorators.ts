import { RasputinInit } from '@rasputin-ai/node';

let forwardingDecoratorCalls = 0;
let originalMethodCalls = 0;

const forwardMethod = (_target: object, _name: string, descriptor: PropertyDescriptor) => {
	const original = descriptor.value as (...args: number[]) => Promise<number>;
	descriptor.value = async function forwarded(this: unknown, ...args: number[]) {
		forwardingDecoratorCalls++;
		return original.apply(this, args);
	};
};

const replaceMethod = (_target: object, _name: string, descriptor: PropertyDescriptor) => {
	descriptor.value = function replacement(value: number) {
		return value * 3;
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
		throw new Error('The replacing decorator failed to replace the original method');
	}
}

const verifyDecorators = async () => {
	const calculator = new Calculator(10);
	const sum = await calculator.add(2, 3);
	const replacement = calculator.replaced(4);
	const behavior = { sum, replacement, forwardingDecoratorCalls, originalMethodCalls };
	console.info(`RASPUTIN_DECORATOR_RESULT:${JSON.stringify(behavior)}`);
	if (
		sum !== 15 ||
		replacement !== 12 ||
		forwardingDecoratorCalls !== 1 ||
		originalMethodCalls !== 1
	) {
		throw new Error(`DECORATOR_BEHAVIOR_CHANGED:${JSON.stringify(behavior)}`);
	}
	throw new Error('AUTO_DECORATOR_PROBE');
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

const scope = client.execution.createScope({ kind: 'custom', name: 'decorator-compatibility' });
try {
	await scope.run(() => verifyDecorators());
} catch (error) {
	const observation = scope.observeError(error);
	client.captureException(error, { observation });
} finally {
	scope.finish();
}

await client.flush(5_000);
process.exit(0);
