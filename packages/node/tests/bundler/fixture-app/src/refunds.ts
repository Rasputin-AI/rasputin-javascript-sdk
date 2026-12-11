function validate(amount: number) {
	if (amount <= 0) throw new Error('refund amount must be positive');

	return amount;
}

export const refundOrder = (amount: number) => validate(amount);
