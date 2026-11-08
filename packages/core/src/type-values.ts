/** Every key of `T` must appear, and extra keys are a type error. */
export const fieldNames = <T>(fields: { [K in keyof T]-?: true }): string[] => Object.keys(fields);

/** The list must contain every member of the union, and nothing else. */
export const valuesOf =
	<Union>() =>
	<const Values extends readonly Union[]>(
		values: [Union] extends [Values[number]] ? Values : never,
	): Values =>
		values;
