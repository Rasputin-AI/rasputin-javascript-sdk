/** `validate` is also declared in `refunds.ts`, so a bundler has to rename one of the two. */
function validate(id: string) {
	if (!id) throw new Error('order id is required');

	return id;
}

export function placeOrder(id: string) {
	return validate(id);
}

export class OrderService {
	find(id: string): never {
		throw new Error(`order ${id} does not exist`);
	}

	static open(): never {
		// Refers to its own class, which is when esbuild renames one even without minifying.
		throw new Error(`${OrderService.name} is closed`);
	}
}

export const reserveStock = async (sku: string, { quantity }: { quantity: number }) => {
	await null;

	throw new Error(`${sku} has fewer than ${quantity} left`);
};
