import { noteStateRead } from './notes.ts';
import { state } from './state.ts';

export const explode = () => {
	const discount = state.discount;
	noteStateRead('state.discount', discount);
	return Function('d', 'return d.code')(discount);
};
