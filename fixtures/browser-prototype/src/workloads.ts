export const hotTick = (n: number) => n + 1;

export const runCallHeavy = (iterations: number) => {
	let total = 0;
	const started = performance.now();
	for (let index = 0; index < iterations; index += 1) {
		total = hotTick(total);
	}
	return { total, elapsedMs: performance.now() - started, iterations };
};

export const runAnimation = (durationMs: number) =>
	new Promise<{ frames: number; elapsedMs: number; longGaps: number }>((resolve) => {
		let frames = 0;
		let longGaps = 0;
		let last = performance.now();
		const started = last;
		const step = (now: number) => {
			frames += 1;
			if (now - last > 20) longGaps += 1;
			last = now;
			if (now - started >= durationMs) {
				resolve({ frames, elapsedMs: now - started, longGaps });
				return;
			}
			requestAnimationFrame(step);
		};
		requestAnimationFrame(step);
	});
