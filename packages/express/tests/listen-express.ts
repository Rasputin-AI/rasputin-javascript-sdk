import { createServer, type Server } from 'node:http';
import type { Express } from 'express';

export const listenExpress = async (app: Express): Promise<{ server: Server; origin: string }> => {
	const server = createServer(app);
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === 'string') {
		server.close();
		throw new Error('Express test server did not bind a port');
	}
	return { server, origin: `http://127.0.0.1:${address.port}` };
};

export const closeServer = async (server: Server) => {
	await new Promise<void>((resolve, reject) => {
		server.close((error) => {
			if (error) reject(error);
			else resolve();
		});
		server.closeAllConnections?.();
	});
};
