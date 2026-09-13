import { client } from '@rasputin-fixture/api-client';

const explode = (_value: unknown): never => {
	throw new Error('blocked');
};

export const submitRecipient = async () => {
	const { data } = await client.post('/recipients', { name: 'Ada' });
	return { recipient: data.payload, success: true };
};

export const explodeRecipient = async () => {
	const response = await submitRecipient();
	explode(response);
};
