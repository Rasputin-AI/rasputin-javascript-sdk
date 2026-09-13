import { test as base } from '@playwright/test';
import { injectArtifactIdentities } from './helpers.ts';

export { expect } from '@playwright/test';

export const test = base.extend({
	page: async ({ page }, use) => {
		await injectArtifactIdentities(page);
		await use(page);
	},
});
