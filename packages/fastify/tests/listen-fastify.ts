import type { FastifyInstance } from 'fastify';

export const listenFastify = async (app: FastifyInstance): Promise<{ origin: string }> => {
	await app.listen({ host: '127.0.0.1', port: 0 });
	const address = app.server.address();
	if (!address || typeof address === 'string') {
		await app.close();
		throw new Error('Fastify test server did not bind a port');
	}
	return { origin: `http://127.0.0.1:${address.port}` };
};

export const closeFastify = async (app: FastifyInstance) => {
	app.server.closeAllConnections?.();
	await app.close();
};
