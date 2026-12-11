import { totalPrice } from '../packages/pricing/src/price.ts';
import { OrderService, placeOrder, reserveStock } from './orders.ts';
import { refundOrder } from './refunds.ts';

const routes = {
	checkout() {
		return totalPrice('EUR');
	},
};

/** Every scenario ends in an error, so that each one is captured with its recording. */
export const scenarios: Record<string, () => unknown> = {
	functionDeclaration: () => placeOrder(''),
	duplicateName: () => refundOrder(0),
	classMethod: () => new OrderService().find('ord_1'),
	staticMethod: () => OrderService.open(),
	asyncFunction: () => reserveStock('sku_1', { quantity: 3 }),
	workspacePackage: () => routes.checkout(),
	// The callback has no name of its own, and must not be given that of the function it calls.
	anonymousCallback: () => [''].map((id) => placeOrder(id)),
};
