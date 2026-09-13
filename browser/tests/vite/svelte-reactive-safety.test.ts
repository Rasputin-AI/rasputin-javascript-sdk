import { describe, expect, test } from 'bun:test';
import { instrumentBrowserSource } from '@rasputin-ai/instrumentation';
import {
	getBrowserErrorState,
	getBrowserRuntimeState,
	RasputinBrowserInit,
	resetBrowserRuntime,
} from '../../src/browser-runtime.ts';
import { rasputin } from '../../src/vite/plugin.ts';
import { callPluginHook } from './call-plugin-hook.ts';

const required = {
	release: 'a39498e31207580763ebac2c752a82fdb30b133b',
	environment: 'test',
};

import { svelteClient } from './svelte-client-runtime.ts';
import { compile } from './svelte-compiler.ts';

const source = `
function setup(project, onEffect, onPre) {
  let api = {};
  const destroy = $.effect_root(() => {
    const total = $.derived(() => project.amount * 2);
    const doubled = $.derived(() => $.get(total));
    $.user_pre_effect(() => {
      onPre(project.amount);
    });
    $.user_effect(() => {
      const settings = project.settings;
      onEffect(settings, $.get(doubled));
    });
    function submit() {
      const channel = project.settings;
      return channel;
    }
    async function save() {
      const result = await Promise.resolve(project.settings);
      return result;
    }
    api = { total, submit, save };
  });
  return { ...api, destroy };
}
`;

const countingProject = () => {
	const traps = { get: 0, set: 0 };
	const target = { settings: { channel: 'docs' }, amount: 3 };
	const project = new Proxy(target, {
		get(next, property, receiver) {
			traps.get += 1;
			return Reflect.get(next, property, receiver);
		},
		set(next, property, value, receiver) {
			traps.set += 1;
			return Reflect.set(next, property, value, receiver);
		},
	});
	return { project, traps, target };
};

const loadSetup = (code: string) => {
	const created = new Function('$', `${code}\nreturn setup;`)(svelteClient);
	if (typeof created !== 'function') throw new Error('expected setup');
	return created;
};

describe('svelte reactive safety', () => {
	test('instrumentation does not add reactive reads, effect runs, or cleanup work', async () => {
		resetBrowserRuntime();
		RasputinBrowserInit({ settlingMs: 20, holdMs: 2_000 });
		const instrumented = instrumentBrowserSource(source, 'Probe.svelte');
		expect(instrumented.code).toContain('__rasputinO');
		expect((instrumented.code.match(/__rasputinO\(\d+,project\.settings\)/g) ?? []).length).toBe(2);

		const plainSetup = loadSetup(source);
		const instrumentedSetup = loadSetup(instrumented.code);
		const plain = countingProject();
		const recorded = countingProject();
		const plainEffects: unknown[] = [];
		const recordedEffects: unknown[] = [];
		const plainPres: unknown[] = [];
		const recordedPres: unknown[] = [];

		const plainApi = plainSetup(
			plain.project,
			(settings: unknown, total: unknown) => {
				plainEffects.push([settings, total]);
			},
			(amount: unknown) => {
				plainPres.push(amount);
			},
		);
		const recordedApi = instrumentedSetup(
			recorded.project,
			(settings: unknown, total: unknown) => {
				recordedEffects.push([settings, total]);
			},
			(amount: unknown) => {
				recordedPres.push(amount);
			},
		);
		svelteClient.flush();

		expect(plainEffects).toEqual([[{ channel: 'docs' }, 6]]);
		expect(recordedEffects).toEqual(plainEffects);
		expect(recordedPres).toEqual(plainPres);
		expect(recorded.traps.get).toBe(plain.traps.get);
		expect(recorded.traps.set).toBe(plain.traps.set);
		expect(recordedApi.submit()).toEqual(plainApi.submit());
		expect(await recordedApi.save()).toEqual(await plainApi.save());

		plain.target.amount = 4;
		recorded.target.amount = 4;
		svelteClient.flush();
		expect(recordedEffects.length).toBe(plainEffects.length);
		expect(recordedPres.length).toBe(plainPres.length);
		expect(recorded.traps.get).toBe(plain.traps.get);

		plainApi.destroy();
		recordedApi.destroy();
		plain.target.amount = 5;
		recorded.target.amount = 5;
		svelteClient.flush();
		expect(recordedEffects.length).toBe(plainEffects.length);
		expect(recordedPres.length).toBe(plainPres.length);
	});

	test('compiled $state object reads stay single-evaluation after observe wrap', () => {
		const compiled = compile(
			`<script>
        let project = $state({ settings: undefined });
        $effect(() => {
          const settings = project.settings;
          console.log(settings);
        });
      </script>
      <p></p>`,
			{ filename: 'StateRead.svelte', css: 'injected' },
		).js.code;
		const instrumented = instrumentBrowserSource(compiled, 'StateRead.svelte');
		const reads = instrumented.code.match(/project\.settings/g) ?? [];
		const observed = instrumented.code.match(/__rasputinO\(\d+,project\.settings\)/g) ?? [];
		expect(observed.length).toBe(1);
		expect(reads.length).toBe(1);
		expect(instrumented.code).toContain('$.proxy');
		expect(instrumented.code).toContain('$.user_effect');
	});

	test('ssr and style modules stay uninstrumented', () => {
		const hook = rasputin(required)[1]?.transform;
		const transform =
			typeof hook === 'function'
				? hook
				: hook && typeof hook === 'object' && 'handler' in hook
					? hook.handler
					: undefined;
		if (typeof transform !== 'function') throw new Error('missing svelte transform');
		const compiled = compile(`<script>let n = $state(0);</script><p>{n}</p>`, {
			filename: 'Ssr.svelte',
			css: 'injected',
		}).js.code;
		expect(
			callPluginHook(transform, compiled, '/apps/web/src/Ssr.svelte', { ssr: true }),
		).toBeUndefined();
		expect(
			callPluginHook(transform, compiled, '/apps/web/src/Ssr.svelte?svelte&type=style&lang.css'),
		).toBeUndefined();
	});
});

describe('reactive-sparse svelte semantics', () => {
	test('hot successes then a derived throw keep values, counts, and error identity', () => {
		resetBrowserRuntime();
		RasputinBrowserInit({ settlingMs: 20, holdMs: 2_000 });
		const probe = `
function setup(cart, discount, onEffect, onCleanup) {
  let api = {};
  const destroy = $.effect_root(() => {
    const total = $.derived(() => cart.total + $.get(discount).amount);
    $.user_effect(() => {
      onEffect($.get(total));
      return () => onCleanup();
    });
    api = { total, discount };
  });
  return { ...api, destroy };
}
`;
		const instrumented = instrumentBrowserSource(probe, 'HotDerived.svelte');
		expect(instrumented.code).toContain('__rasputinR(');
		expect(
			instrumented.classifications.some((item) => item.captureClass === 'reactive-sparse'),
		).toBe(true);
		const plainSetup = loadSetup(probe);
		const recordedSetup = loadSetup(instrumented.code);
		const plainCart = { total: 10 };
		const recordedCart = { total: 10 };
		const plainDiscount = svelteClient.state({ amount: 1 });
		const recordedDiscount = svelteClient.state({ amount: 1 });
		const plainEffects: unknown[] = [];
		const recordedEffects: unknown[] = [];
		const plainCleanups: number[] = [];
		const recordedCleanups: number[] = [];
		const plainApi = plainSetup(
			plainCart,
			plainDiscount,
			(value: unknown) => plainEffects.push(value),
			() => {
				plainCleanups.push(1);
			},
		);
		const recordedApi = recordedSetup(
			recordedCart,
			recordedDiscount,
			(value: unknown) => recordedEffects.push(value),
			() => {
				recordedCleanups.push(1);
			},
		);
		svelteClient.flush();
		for (let index = 0; index < 80; index += 1) {
			plainCart.total = 10 + index;
			recordedCart.total = 10 + index;
			svelteClient.set(plainDiscount, { amount: 1 + (index % 3) });
			svelteClient.set(recordedDiscount, { amount: 1 + (index % 3) });
			svelteClient.flush();
		}
		expect(recordedEffects).toEqual(plainEffects);
		expect(recordedCleanups.length).toBe(plainCleanups.length);
		expect(svelteClient.get(recordedApi.total)).toBe(svelteClient.get(plainApi.total));

		const boom = new TypeError('invalid discount');
		const broken = {
			get amount() {
				throw boom;
			},
		};
		svelteClient.set(plainDiscount, broken);
		svelteClient.set(recordedDiscount, broken);
		let plainThrown: unknown;
		let recordedThrown: unknown;
		try {
			svelteClient.flush();
			svelteClient.get(plainApi.total);
		} catch (error) {
			plainThrown = error;
		}
		try {
			svelteClient.flush();
			svelteClient.get(recordedApi.total);
		} catch (error) {
			recordedThrown = error;
		}
		expect(recordedThrown).toBe(boom);
		expect(plainThrown).toBe(boom);
		const snapshot = getBrowserErrorState(recordedThrown);
		expect(snapshot?.functions.some((fn) => fn.captureClass === 'reactive-sparse')).toBe(true);
		expect(snapshot?.events.some((event) => event.type === 'function_throw')).toBe(true);
		expect(getBrowserRuntimeState().stats.reactiveSparseCounted).toBeGreaterThan(50);
		plainApi.destroy();
		recordedApi.destroy();
		expect(recordedCleanups.length).toBe(plainCleanups.length);
	});

	test('nested effects, conditional dependencies, and state writes stay aligned', () => {
		resetBrowserRuntime();
		RasputinBrowserInit({ settlingMs: 20, holdMs: 2_000 });
		const probe = `
function setup(state, log) {
  return $.effect_root(() => {
    $.user_effect(() => {
      log('outer', state.flag);
      if (state.flag) {
        $.user_effect(() => {
          log('inner', state.n);
        });
      }
    });
  });
}
`;
		const instrumented = instrumentBrowserSource(probe, 'Nested.svelte');
		const plainSetup = loadSetup(probe);
		const recordedSetup = loadSetup(instrumented.code);
		const plainLog: unknown[] = [];
		const recordedLog: unknown[] = [];
		const plainState = { flag: true, n: 1 };
		const recordedState = { flag: true, n: 1 };
		const plainDestroy = plainSetup(plainState, (name: string, value: unknown) => {
			plainLog.push([name, value]);
		});
		const recordedDestroy = recordedSetup(recordedState, (name: string, value: unknown) => {
			recordedLog.push([name, value]);
		});
		svelteClient.flush();
		plainState.n = 2;
		recordedState.n = 2;
		svelteClient.flush();
		plainState.flag = false;
		recordedState.flag = false;
		svelteClient.flush();
		plainState.n = 3;
		recordedState.n = 3;
		svelteClient.flush();
		expect(recordedLog).toEqual(plainLog);
		plainDestroy();
		recordedDestroy();
	});
});
