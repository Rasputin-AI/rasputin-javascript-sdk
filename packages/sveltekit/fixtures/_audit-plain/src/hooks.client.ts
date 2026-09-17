export const init = async () => {
	globalThis.__rasputinClientInit = (globalThis.__rasputinClientInit ?? 0) + 1;
};
export const handleError = ({ message }) => ({ message: `user:${message}` });
