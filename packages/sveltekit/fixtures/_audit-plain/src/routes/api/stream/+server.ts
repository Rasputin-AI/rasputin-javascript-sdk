export const prerender = false;

export const GET = () => {
	const encoder = new TextEncoder();
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(encoder.encode('chunk-1'));
			controller.enqueue(encoder.encode('chunk-2'));
			controller.close();
		},
	});
	return new Response(stream, {
		headers: { 'content-type': 'text/plain; charset=utf-8' },
	});
};
