const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-(?:alpha|beta|rc)\.(\d+))?$/;

export const nextBetaVersion = (current: string, published: readonly string[] = []): string => {
	const match = current.match(SEMVER);
	if (!match) throw new Error(`invalid semver: ${current}`);

	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	const series =
		match[4] === undefined ? `${major}.${minor}.${patch + 1}` : `${major}.${minor}.${patch}`;
	const prefix = `${series}-beta.`;

	let highest = 0;
	for (const version of [current, ...published]) {
		if (!version.startsWith(prefix)) continue;
		const n = Number(version.slice(prefix.length));
		if (Number.isInteger(n) && n > highest) highest = n;
	}

	return `${prefix}${highest + 1}`;
};
