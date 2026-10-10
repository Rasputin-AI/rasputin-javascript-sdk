import type { SourceVerification } from '@rasputin-ai/core';

type ConfigurationReportInput = {
	release: string;
	runtime: string;
	modules: number;
	functions: number;
	skippedFunctions?: number;
	instrumentedAsync?: number;
	skippedByReason?: Partial<Record<string, number>>;
	attributionDegradations?: number;
	packageNames: string[];
	verification: SourceVerification;
	uploaded: boolean;
};

const RULE = '-'.repeat(64);

const BANNER = [
	RULE,
	' ____       _      ____    ____    _   _   _____   ___   _   _',
	'|  _ \\     / \\    / ___|  |  _ \\  | | | | |_   _| |_ _| | \\ | |',
	'| |_) |   / _ \\   \\___ \\  | |_) | | | | |   | |    | |  |  \\| |',
	'|  _ <   / ___ \\   ___) | |  __/  | |_| |   | |    | |  | |\\  |',
	'|_| \\_\\ /_/   \\_\\ |____/  |_|      \\___/    |_|   |___| |_| \\_|',
	'',
	'',
	'CONFIGURATION:',
];

const counted = (n: number, singular: string, plural: string): string =>
	`${n} ${n === 1 ? singular : plural}`;

const issueHeadline = (issue: SourceVerification['unresolved'][number]): string => {
	const target = issue.packageName ? `package ${issue.packageName}` : issue.packageRelativePath;
	if (issue.reason === 'ambiguous') return `Could not uniquely locate ${target}.`;
	if (issue.reason === 'not_found') return `Could not find ${target} in this Git release.`;
	if (issue.reason === 'invalid_mapping') {
		return `The configured package root for ${target} does not match this Git release.`;
	}
	if (issue.reason === 'commit_not_found') {
		return `GitHub does not have this release commit while locating ${target}.`;
	}
	return `GitHub could not be reached while locating ${target}.`;
};

const formatIssue = (issue: SourceVerification['unresolved'][number]): string[] => {
	const lines = [
		`! ${issueHeadline(issue)}`,
		'',
		'  Captured:',
		`    ${issue.packageRelativePath}`,
	];
	if (issue.candidates?.length) {
		lines.push('', '  Possible repository locations:');
		for (const candidate of issue.candidates) lines.push(`    ${candidate}`);
	}
	return lines;
};

export const formatConfigurationReport = (input: ConfigurationReportInput): string => {
	const packages = input.verification.packages ?? [];
	const unresolved = input.verification.unresolved;
	const mappingIssues = unresolved.filter(
		(issue) => issue.reason !== 'github_unavailable' && issue.reason !== 'commit_not_found',
	);
	const githubUnavailable =
		input.verification.status === 'unavailable' ||
		unresolved.some((issue) => issue.reason === 'github_unavailable');
	const commitNotFound = input.verification.status === 'commit_not_found';
	const verified = input.uploaded && input.verification.status === 'verified';

	const lines = [
		...BANNER,
		'',
		'Release',
		`✓ ${input.release}`,
		'',
		'Runtime',
		`✓ ${input.runtime}`,
		'',
		'Instrumentation',
		`✓ ${counted(input.modules, 'application module', 'application modules')} observed`,
		`✓ ${counted(input.functions, 'function', 'functions')} instrumented`,
		...(input.instrumentedAsync
			? [`✓ ${counted(input.instrumentedAsync, 'async function', 'async functions')} instrumented`]
			: []),
		...(input.skippedFunctions
			? [`! ${counted(input.skippedFunctions, 'function', 'functions')} skipped`]
			: []),
		...Object.entries(input.skippedByReason ?? {})
			.filter(([, count]) => (count ?? 0) > 0)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([reason, count]) => `  ${reason}: ${count}`),
		...(input.attributionDegradations
			? [
					`! ${counted(input.attributionDegradations, 'runtime attribution degradation', 'runtime attribution degradations')}`,
				]
			: []),
		`✓ ${counted(input.packageNames.length, 'workspace package', 'workspace packages')} detected`,
	];

	if (packages.length > 0 || mappingIssues.length > 0) {
		lines.push('', 'Package roots');
		for (const mapping of packages) {
			lines.push(
				mapping.packageName
					? `✓ ${mapping.packageName} → ${mapping.repositoryRoot}`
					: `✓ ${mapping.repositoryRoot}`,
			);
		}
		for (const [index, issue] of mappingIssues.entries()) {
			if (packages.length > 0 || index > 0) lines.push('');
			lines.push(...formatIssue(issue));
		}
	}

	lines.push('', 'Manifest');
	if (!input.uploaded) {
		lines.push('! upload failed');
	} else {
		lines.push('✓ uploaded');
		if (verified) {
			lines.push('✓ verified against GitHub');
		} else if (commitNotFound) {
			lines.push('! this Git commit was not found in the connected repository');
		} else {
			lines.push('! some source files could not be mapped to this Git release');
		}
	}

	lines.push('', 'GitHub');
	if (!input.uploaded) {
		lines.push('! not verified');
	} else if (commitNotFound) {
		lines.push('! push this commit to GitHub so Rasputin can map source');
	} else if (githubUnavailable) {
		lines.push('! repository is not connected, or this release could not be read');
	} else {
		lines.push('✓ repository connected');
	}

	if (input.uploaded && input.verification.status !== 'verified') {
		lines.push('', 'Runtime recording is unaffected.');
	}

	lines.push(RULE);
	return lines.join('\n');
};

export const runtimeLabel = (): string => {
	const bun = (globalThis as { Bun?: { version?: string } }).Bun;
	if (typeof bun?.version === 'string' && bun.version) return `Bun ${bun.version}`;
	return `Node ${process.versions.node}`;
};
