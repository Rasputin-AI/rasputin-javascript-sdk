import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
	ArtifactIdentity,
	LocalArtifacts,
	ManifestFunction,
} from '../../../browser/src/vite/artifacts.ts';

const isFunction = (value: unknown): value is ManifestFunction => {
	if (!value || typeof value !== 'object') return false;
	return (
		'functionId' in value &&
		typeof value.functionId === 'string' &&
		'name' in value &&
		typeof value.name === 'string'
	);
};

export const readArtifacts = (root: string): LocalArtifacts => {
	const artifactsPath = join(root, '.rasputin', 'artifacts.json');
	if (!existsSync(artifactsPath)) {
		throw new Error('missing .rasputin/artifacts.json — run vite build first');
	}
	const value: unknown = JSON.parse(readFileSync(artifactsPath, 'utf8'));
	if (!value || typeof value !== 'object') throw new Error('artifacts.json is not an object');
	if (!('functions' in value) || !('debugImages' in value) || !('schemaVersion' in value)) {
		throw new Error('artifacts.json missing required fields');
	}
	if (!Array.isArray(value.functions) || !value.functions.every(isFunction)) {
		throw new Error('artifacts.json functions are invalid');
	}
	const identities: ArtifactIdentity[] =
		'identities' in value && Array.isArray(value.identities)
			? value.identities.flatMap((item) => {
					if (!item || typeof item !== 'object') return [];
					if (!('compactId' in item) || typeof item.compactId !== 'string') return [];
					if (!('functionId' in item) || typeof item.functionId !== 'string') return [];
					if (!('name' in item) || typeof item.name !== 'string') return [];
					if (!('moduleIndex' in item) || typeof item.moduleIndex !== 'number') return [];
					if (!('planIndex' in item) || typeof item.planIndex !== 'number') return [];
					const captureClass =
						'captureClass' in item &&
						(item.captureClass === 'full' ||
							item.captureClass === 'structure' ||
							item.captureClass === 'skip' ||
							item.captureClass === 'reactive-sparse')
							? item.captureClass
							: 'full';
					return [
						{
							compactId: item.compactId,
							functionId: item.functionId,
							name: item.name,
							captureClass,
							line: 'line' in item && typeof item.line === 'number' ? item.line : null,
							column: 'column' in item && typeof item.column === 'number' ? item.column : null,
							moduleIndex: item.moduleIndex,
							planIndex: item.planIndex,
							...('siteId' in item && typeof item.siteId === 'number'
								? { siteId: item.siteId }
								: {}),
						},
					];
				})
			: [];
	if (!Array.isArray(value.debugImages)) throw new Error('artifacts.json debugImages are invalid');
	const debugImages = value.debugImages.flatMap((image) => {
		if (!image || typeof image !== 'object') return [];
		if (!('debugId' in image) || typeof image.debugId !== 'string') return [];
		if (!('fileName' in image) || typeof image.fileName !== 'string') return [];
		return [
			{
				debugId: image.debugId,
				fileName: image.fileName,
				map: 'map' in image ? image.map : null,
			},
		];
	});
	return {
		schemaVersion: 1,
		buildId: 'buildId' in value && typeof value.buildId === 'string' ? value.buildId : 'unknown',
		release: 'release' in value && typeof value.release === 'string' ? value.release : 'unknown',
		functions: value.functions,
		identities,
		callSites: 'callSites' in value && Array.isArray(value.callSites) ? value.callSites : [],
		destructures:
			'destructures' in value && Array.isArray(value.destructures) ? value.destructures : [],
		expressionSites:
			'expressionSites' in value && Array.isArray(value.expressionSites)
				? value.expressionSites
				: [],
		classification:
			'classification' in value && value.classification && typeof value.classification === 'object'
				? {
						full:
							'full' in value.classification && typeof value.classification.full === 'number'
								? value.classification.full
								: 0,
						structure:
							'structure' in value.classification &&
							typeof value.classification.structure === 'number'
								? value.classification.structure
								: 0,
						skip:
							'skip' in value.classification && typeof value.classification.skip === 'number'
								? value.classification.skip
								: 0,
						expressionSites:
							'expressionSites' in value.classification &&
							typeof value.classification.expressionSites === 'number'
								? value.classification.expressionSites
								: 0,
						reactiveSparse:
							'reactiveSparse' in value.classification &&
							typeof value.classification.reactiveSparse === 'number'
								? value.classification.reactiveSparse
								: 0,
					}
				: {
						full: value.functions.length,
						structure: 0,
						skip: 0,
						expressionSites: 0,
						reactiveSparse: 0,
					},
		debugImages,
		verificationFailed:
			'verificationFailed' in value && Array.isArray(value.verificationFailed)
				? value.verificationFailed.filter((entry): entry is string => typeof entry === 'string')
				: [],
	};
};
