import type { RasputinClient, RasputinOptions } from './create-client-types';

/** `enabled: false` or blank API key → fully inert. */
export const isClientEnabled = (options: Pick<RasputinOptions, 'enabled'>): boolean =>
	options.enabled ?? true;

export const noopClient = (): RasputinClient => ({
	captureException: () => {},
	flush: async () => {},
	close: async () => {},
	getStats: () => ({
		transport: {
			queued: 0,
			enqueued: 0,
			droppedIncoming: 0,
			droppedQueued: 0,
			droppedTotal: 0,
		},
	}),
});
