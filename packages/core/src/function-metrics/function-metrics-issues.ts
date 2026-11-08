const FUNCTION_METRICS_ISSUE_LIMIT = 32;

const FUNCTION_METRICS_ISSUE_CODES = [
	'missing_field',
	'unknown_field',
	'invalid_type',
	'invalid_schema_version',
	'invalid_measurement_format',
	'invalid_uuid',
	'invalid_environment',
	'invalid_source_revision',
	'decoded_payload_too_large',
	'too_many_functions',
	'too_many_execution_types',
	'too_many_rows',
	'too_many_buckets',
	'too_many_scopes',
	'invalid_execution_key',
	'duplicate_execution_type',
	'duplicate_runtime_id',
	'duplicate_stable_identity',
	'identity_key_mismatch',
	'identity_conflict',
	'declaration_id_mismatch',
	'identity_kind_mismatch',
	'invalid_identity_version',
	'invalid_identity_kind',
	'invalid_source_basis',
	'invalid_path',
	'invalid_package_name',
	'package_basis_mismatch',
	'invalid_binding_name',
	'invalid_declaration_kind',
	'invalid_static',
	'invalid_scope',
	'invalid_logical_key',
	'invalid_runtime_id',
	'invalid_source_range',
	'invalid_fingerprint',
	'invalid_dictionary_index',
	'invalid_bucket_start',
	'bucket_outside_window',
	'invalid_count',
	'invalid_duration',
	'failed_exceeds_completed',
	'full_timing_sample_mismatch',
	'histogram_invalid',
	'histogram_count_mismatch',
	'min_max_invalid',
	'coverage_bucket_missing',
	'coverage_invalid',
	'integer_overflow',
	'invalid_observed_at',
] as const;

export type FunctionMetricsIssueCode = (typeof FUNCTION_METRICS_ISSUE_CODES)[number];

export type FunctionMetricsIssue = {
	code: FunctionMetricsIssueCode;
	path: string;
};

export type FunctionMetricsIssues = {
	readonly items: FunctionMetricsIssue[];
	add: (code: FunctionMetricsIssueCode, path: string) => void;
};

export const createFunctionMetricsIssues = (): FunctionMetricsIssues => {
	const items: FunctionMetricsIssue[] = [];
	return {
		items,
		add: (code, path) => {
			if (items.length < FUNCTION_METRICS_ISSUE_LIMIT) items.push({ code, path });
		},
	};
};
