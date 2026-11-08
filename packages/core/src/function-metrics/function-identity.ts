import { canonicalJson } from '../derivation/canonical-json';
import { isRecord } from '../generic/is-record';
import { sha256Hex } from '../generic/sha256-hex';
import { fieldNames, valuesOf } from '../type-values';
import {
	createFunctionMetricsIssues,
	type FunctionMetricsIssue,
	type FunctionMetricsIssues,
} from './function-metrics-issues';
import {
	FUNCTION_IDENTITY_VERSION,
	FUNCTION_METRICS_MAX_BINDING_LENGTH,
	FUNCTION_METRICS_MAX_PACKAGE_NAME_LENGTH,
	FUNCTION_METRICS_MAX_PATH_LENGTH,
	FUNCTION_METRICS_MAX_RUNTIME_ID_LENGTH,
	FUNCTION_METRICS_MAX_SCOPES,
} from './function-metrics-limits';
import { exactKeys, isMember } from './function-metrics-parse';

/**
 * `runtimeFunctionId` includes line and column, so it changes when a function
 * moves. Stable keys leave out coordinates, body text, and build ids.
 * Release-scoped keys use the recorder declaration id and must only be matched
 * within one release. A package path is not the repository path of the same file.
 */
export type FunctionIdentityScopeKind = 'namespace' | 'function' | 'class' | 'object' | 'property';

export type FunctionIdentityDeclarationKind =
	| 'function'
	| 'arrow'
	| 'method'
	| 'getter'
	| 'setter'
	| 'constructor';

type FunctionIdentitySourceBasis = 'repository' | 'package';

export type FunctionIdentityScope = {
	kind: FunctionIdentityScopeKind;
	name: string;
};

export type StableFunctionIdentityDescriptor = {
	identity_version: typeof FUNCTION_IDENTITY_VERSION;
	identity_kind: 'stable';
	source_basis: FunctionIdentitySourceBasis;
	package_name: string | null;
	path: string;
	scopes: FunctionIdentityScope[];
	declaration_kind: FunctionIdentityDeclarationKind;
	binding_name: string;
	is_static: boolean;
};

export type ReleaseScopedFunctionIdentityDescriptor = {
	identity_version: typeof FUNCTION_IDENTITY_VERSION;
	identity_kind: 'release_scoped';
	declaration_id: string;
};

export type FunctionIdentityDescriptor =
	| StableFunctionIdentityDescriptor
	| ReleaseScopedFunctionIdentityDescriptor;

const FUNCTION_IDENTITY_SCOPE_KINDS = valuesOf<FunctionIdentityScopeKind>()([
	'namespace',
	'function',
	'class',
	'object',
	'property',
]);

const FUNCTION_IDENTITY_DECLARATION_KINDS = valuesOf<FunctionIdentityDeclarationKind>()([
	'function',
	'arrow',
	'method',
	'getter',
	'setter',
	'constructor',
]);

const FUNCTION_IDENTITY_SOURCE_BASES = valuesOf<FunctionIdentitySourceBasis>()([
	'repository',
	'package',
]);

const SCOPE_FIELDS = fieldNames<FunctionIdentityScope>({
	kind: true,
	name: true,
});

const STABLE_IDENTITY_FIELDS = fieldNames<StableFunctionIdentityDescriptor>({
	identity_version: true,
	identity_kind: true,
	source_basis: true,
	package_name: true,
	path: true,
	scopes: true,
	declaration_kind: true,
	binding_name: true,
	is_static: true,
});

const RELEASE_SCOPED_IDENTITY_FIELDS = fieldNames<ReleaseScopedFunctionIdentityDescriptor>({
	identity_version: true,
	identity_kind: true,
	declaration_id: true,
});

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const RECORDER_PLACEHOLDER = /^\(anonymous\)$|^anonymous@\d+:\d+$/;
const RUNTIME_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

/** Producer helper. The wire path must already equal this result. */
export const canonicalizeFunctionIdentityPath = (input: string): string | undefined => {
	let value = input.replaceAll('\\', '/').trim();
	if (!value || value.length > FUNCTION_METRICS_MAX_PATH_LENGTH) return undefined;
	if (/^[A-Za-z]:/.test(value) || value.startsWith('/')) return undefined;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return undefined;
	if (value.includes('?') || value.includes('#') || value.includes('\0')) return undefined;

	while (value.startsWith('./')) value = value.slice(2);
	value = value.replaceAll(/\/{2,}/g, '/');
	if (!value || value.endsWith('/') || value.length > FUNCTION_METRICS_MAX_PATH_LENGTH) {
		return undefined;
	}

	const segments = value.split('/');
	if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
		return undefined;
	}

	return value;
};

const isBindingName = (value: string): boolean => {
	if (value.length === 0 || value.length > FUNCTION_METRICS_MAX_BINDING_LENGTH) return false;
	if (value.trim() !== value) return false;
	if (value.includes('\0') || value.includes('\n') || value.includes('\r')) return false;
	if (RECORDER_PLACEHOLDER.test(value)) return false;
	return true;
};

const isRuntimeDeclarationId = (value: string): boolean =>
	value.length <= FUNCTION_METRICS_MAX_RUNTIME_ID_LENGTH && RUNTIME_ID_PATTERN.test(value);

const canonicalIdentity = (descriptor: FunctionIdentityDescriptor): FunctionIdentityDescriptor => {
	if (descriptor.identity_kind === 'release_scoped') {
		return {
			identity_version: FUNCTION_IDENTITY_VERSION,
			identity_kind: 'release_scoped',
			declaration_id: descriptor.declaration_id,
		};
	}

	return {
		identity_version: FUNCTION_IDENTITY_VERSION,
		identity_kind: 'stable',
		source_basis: descriptor.source_basis,
		package_name: descriptor.package_name,
		path: descriptor.path,
		scopes: descriptor.scopes.map((scope) => ({ kind: scope.kind, name: scope.name })),
		declaration_kind: descriptor.declaration_kind,
		binding_name: descriptor.binding_name,
		is_static: descriptor.is_static,
	};
};

export const functionIdentityCanonicalJson = (descriptor: FunctionIdentityDescriptor): string =>
	canonicalJson(canonicalIdentity(descriptor));

export const functionIdentityKey = (descriptor: FunctionIdentityDescriptor): string =>
	sha256Hex(functionIdentityCanonicalJson(descriptor));

const readScope = (
	value: unknown,
	path: string,
	issues: FunctionMetricsIssues,
): FunctionIdentityScope | undefined => {
	if (!isRecord(value)) {
		issues.add('invalid_scope', path);
		return undefined;
	}
	if (!exactKeys(value, SCOPE_FIELDS, path, issues)) return undefined;
	if (!isMember(FUNCTION_IDENTITY_SCOPE_KINDS, value.kind)) {
		issues.add('invalid_scope', `${path}.kind`);
		return undefined;
	}
	if (typeof value.name !== 'string' || !isBindingName(value.name)) {
		issues.add('invalid_scope', `${path}.name`);
		return undefined;
	}

	return { kind: value.kind, name: value.name };
};

const readStableDescriptor = (
	value: Record<string, unknown>,
	path: string,
	issues: FunctionMetricsIssues,
): StableFunctionIdentityDescriptor | undefined => {
	if (!exactKeys(value, STABLE_IDENTITY_FIELDS, path, issues)) return undefined;
	if (value.identity_version !== FUNCTION_IDENTITY_VERSION) {
		issues.add('invalid_identity_version', `${path}.identity_version`);
		return undefined;
	}
	if (!isMember(FUNCTION_IDENTITY_SOURCE_BASES, value.source_basis)) {
		issues.add('invalid_source_basis', `${path}.source_basis`);
		return undefined;
	}
	if (
		typeof value.path !== 'string' ||
		canonicalizeFunctionIdentityPath(value.path) !== value.path
	) {
		issues.add('invalid_path', `${path}.path`);
		return undefined;
	}

	let packageName: string | null;
	if (value.source_basis === 'repository') {
		if (value.package_name !== null) {
			issues.add('package_basis_mismatch', `${path}.package_name`);
			return undefined;
		}
		packageName = null;
	} else if (
		typeof value.package_name !== 'string' ||
		value.package_name.length > FUNCTION_METRICS_MAX_PACKAGE_NAME_LENGTH ||
		!PACKAGE_NAME_PATTERN.test(value.package_name)
	) {
		issues.add(
			value.package_name === null ? 'package_basis_mismatch' : 'invalid_package_name',
			`${path}.package_name`,
		);
		return undefined;
	} else {
		packageName = value.package_name;
	}

	if (!Array.isArray(value.scopes)) {
		issues.add('invalid_scope', `${path}.scopes`);
		return undefined;
	}
	if (value.scopes.length > FUNCTION_METRICS_MAX_SCOPES) {
		issues.add('too_many_scopes', `${path}.scopes`);
		return undefined;
	}

	const scopes: FunctionIdentityScope[] = [];
	for (let index = 0; index < value.scopes.length; index++) {
		const scope = readScope(value.scopes[index], `${path}.scopes[${index}]`, issues);
		if (!scope) return undefined;
		scopes.push(scope);
	}

	if (!isMember(FUNCTION_IDENTITY_DECLARATION_KINDS, value.declaration_kind)) {
		issues.add('invalid_declaration_kind', `${path}.declaration_kind`);
		return undefined;
	}
	if (typeof value.binding_name !== 'string' || !isBindingName(value.binding_name)) {
		issues.add('invalid_binding_name', `${path}.binding_name`);
		return undefined;
	}
	if (typeof value.is_static !== 'boolean') {
		issues.add('invalid_static', `${path}.is_static`);
		return undefined;
	}
	if (value.declaration_kind === 'constructor' && value.is_static) {
		issues.add('invalid_static', `${path}.is_static`);
		return undefined;
	}

	return {
		identity_version: FUNCTION_IDENTITY_VERSION,
		identity_kind: 'stable',
		source_basis: value.source_basis,
		package_name: packageName,
		path: value.path,
		scopes,
		declaration_kind: value.declaration_kind,
		binding_name: value.binding_name,
		is_static: value.is_static,
	};
};

const readReleaseScopedDescriptor = (
	value: Record<string, unknown>,
	path: string,
	issues: FunctionMetricsIssues,
): ReleaseScopedFunctionIdentityDescriptor | undefined => {
	if (!exactKeys(value, RELEASE_SCOPED_IDENTITY_FIELDS, path, issues)) return undefined;

	if (value.identity_version !== FUNCTION_IDENTITY_VERSION) {
		issues.add('invalid_identity_version', `${path}.identity_version`);
		return undefined;
	}

	if (typeof value.declaration_id !== 'string' || !isRuntimeDeclarationId(value.declaration_id)) {
		issues.add('invalid_runtime_id', `${path}.declaration_id`);
		return undefined;
	}

	return {
		identity_version: FUNCTION_IDENTITY_VERSION,
		identity_kind: 'release_scoped',
		declaration_id: value.declaration_id,
	};
};

export const parseFunctionIdentityDescriptor = (
	value: unknown,
	issues: FunctionMetricsIssues,
	path: string,
): FunctionIdentityDescriptor | undefined => {
	if (!isRecord(value)) {
		issues.add('invalid_type', path);
		return undefined;
	}

	if (value.identity_kind === 'stable') return readStableDescriptor(value, path, issues);

	if (value.identity_kind === 'release_scoped') {
		return readReleaseScopedDescriptor(value, path, issues);
	}

	if (!('identity_kind' in value)) {
		issues.add('missing_field', `${path}.identity_kind`);
		return undefined;
	}

	issues.add('invalid_identity_kind', `${path}.identity_kind`);
	return undefined;
};

export const validateFunctionIdentityDescriptor = (
	value: unknown,
):
	| { ok: true; descriptor: FunctionIdentityDescriptor }
	| { ok: false; issues: FunctionMetricsIssue[] } => {
	const issues = createFunctionMetricsIssues();
	const descriptor = parseFunctionIdentityDescriptor(value, issues, '$');
	if (!descriptor || issues.items.length > 0) return { ok: false, issues: issues.items };
	return { ok: true, descriptor };
};
