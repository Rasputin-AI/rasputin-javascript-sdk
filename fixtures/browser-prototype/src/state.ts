export type Discount = { code: string } | null;

export const state = {
	seeded: false,
	note: '',
	cartId: '',
	orderId: '',
	discount: null as Discount,
};
