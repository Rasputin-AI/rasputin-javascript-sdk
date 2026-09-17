export const privateFixtureSecret = (): string =>
	process.env.PRIVATE_FIXTURE_SECRET ?? 'missing-private-secret';
