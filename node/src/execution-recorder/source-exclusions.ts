/**
 * Source exclusions remove known-noisy utility subtrees before values are serialized. Doing this at
 * capture time avoids both CPU work and accidental retention of redundant logger/framework state,
 * while compiling patterns once keeps the exclusion feature off the hot path.
 */
import type { RuntimeFunctionDefinition } from '@rasputin-ai/core';
import type { ExecutionSourceExclusion } from './execution-recorder-types';

const sourcePathFrom = (definition: RuntimeFunctionDefinition): string =>
	definition.source?.packageRelativePath.replaceAll('\\', '/') ?? definition.name;

const searchableIdentity = (definition: RuntimeFunctionDefinition): string => {
	const source = definition.source;
	return source
		? `${source.packageName ? `${source.packageName}:` : ''}${source.packageRelativePath}:${definition.name}@${source.line ?? ''}:${source.column ?? ''}`
		: definition.name;
};

const normalizePattern = (pattern: string): string =>
	pattern.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');

const globRegex = (pattern: string): RegExp => {
	let expression = '';
	for (let index = 0; index < pattern.length; index++) {
		const character = pattern[index];
		const next = pattern[index + 1];
		if (character === '*' && next === '*') {
			if (pattern[index + 2] === '/') {
				expression += '(?:.*/)?';
				index += 2;
			} else {
				expression += '.*';
				index++;
			}
			continue;
		}
		if (character === '*') {
			expression += '[^/]*';
			continue;
		}
		if (character === '?') {
			expression += '[^/]';
			continue;
		}
		expression += character?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') ?? '';
	}
	return new RegExp(`^${expression}$`);
};

/** Compile exclusions once so skipped calls avoid serialization and repeated pattern work. */
export const createSourceExclusionMatcher = (
	exclusions: ExecutionSourceExclusion[] | undefined,
): ((definition: RuntimeFunctionDefinition) => boolean) => {
	const matchers = (exclusions ?? []).flatMap<(definition: RuntimeFunctionDefinition) => boolean>(
		(exclusion) => {
			if (exclusion instanceof RegExp) {
				return [
					(definition) => {
						exclusion.lastIndex = 0;
						const matched = exclusion.test(searchableIdentity(definition));
						exclusion.lastIndex = 0;
						return matched;
					},
				];
			}

			const pattern = normalizePattern(exclusion);
			if (!pattern) return [];
			if (pattern.includes('*') || pattern.includes('?')) {
				const regex = globRegex(pattern);
				return [(definition) => regex.test(sourcePathFrom(definition))];
			}
			return [
				(definition) => {
					const sourcePath = sourcePathFrom(definition);
					return sourcePath === pattern || sourcePath.startsWith(`${pattern}/`);
				},
			];
		},
	);

	return matchers.length === 0
		? () => false
		: (definition) => matchers.some((matcher) => matcher(definition));
};
