export const totalPrice = (currency: string, ...amounts: number[]): number => {
	if (amounts.length === 0) throw new Error(`nothing to price in ${currency}`);

	return amounts.reduce((total, amount) => total + amount, 0);
};
