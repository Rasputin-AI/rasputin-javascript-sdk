export type RasputinEnvironment = 'local' | 'staging' | 'production';

export const isRasputinEnvironment = (value: unknown): value is RasputinEnvironment =>
	value === 'local' || value === 'staging' || value === 'production';
