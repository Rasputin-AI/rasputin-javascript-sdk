/** Deliberate marker used by source-map resolution tests. */
export function processOrder(orderId: string): string {
	if (!orderId) {
		throw new Error('missing order id');
	}
	return `ok:${orderId}`;
}
