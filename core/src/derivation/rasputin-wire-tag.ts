/**
 * Unknown and truncated derivation data must not look like ordinary application objects.
 * A tagged tuple whose first element is a Private Use Area brand cannot collide with JSON
 * that customer code would reasonably produce.
 * PostgreSQL jsonb cannot store U+0000 (SQLSTATE 22P05), so this is not a NUL prefix.
 * Keep in sync with `packages/~core/lib/runtime-derivation/rasputin-wire-tag.ts`.
 * ⚠️ DERIVATION LOCKSTEP — tagged holes must decode the same way on the server.
 */
export const RASPUTIN_WIRE_TAG = '\uE000rasputin' as const;

/** A captured value Rasputin could not read (for example a getter that threw). */
export type RasputinTaggedUnknown = readonly [typeof RASPUTIN_WIRE_TAG, 'unknown'];
/** A value dropped to stay under a size or memory limit. The string is a short reason. */
export type RasputinTaggedUnavailable = readonly [typeof RASPUTIN_WIRE_TAG, 'unavailable', string];
/** A nested field skipped because it can be reconstructed later. */
export type RasputinTaggedOmitted = readonly [typeof RASPUTIN_WIRE_TAG, 'omitted'];
/** A field hidden because its name matched a redaction rule. */
export type RasputinTaggedRedacted = readonly [typeof RASPUTIN_WIRE_TAG, 'redacted'];
/** A value that was cut short (too deep, too many keys, or too large). */
export type RasputinTaggedTruncated = readonly [
	typeof RASPUTIN_WIRE_TAG,
	'truncated',
	{
		/** Why capture stopped, such as `max_depth` or `max_string_length`. */
		reason: string;
		/** Length or size before truncation, when that is known. */
		originalLength?: number;
		/** How many items or keys were kept. */
		capturedCount?: number;
		/** How many items or keys were skipped. */
		omittedCount?: number;
		/** The partial value, when one was kept. */
		value?: unknown;
	},
];

/** Marker Rasputin stores instead of a real value when capture is incomplete. */
export type RasputinTaggedValue =
	| RasputinTaggedUnknown
	| RasputinTaggedUnavailable
	| RasputinTaggedOmitted
	| RasputinTaggedRedacted
	| RasputinTaggedTruncated;

export const rasputinUnknown = (): RasputinTaggedUnknown => [RASPUTIN_WIRE_TAG, 'unknown'];

export const rasputinUnavailable = (reason: string): RasputinTaggedUnavailable => [
	RASPUTIN_WIRE_TAG,
	'unavailable',
	reason,
];

export const rasputinOmitted = (): RasputinTaggedOmitted => [RASPUTIN_WIRE_TAG, 'omitted'];

export const rasputinRedacted = (): RasputinTaggedRedacted => [RASPUTIN_WIRE_TAG, 'redacted'];

export const rasputinTruncated = (payload: RasputinTaggedTruncated[2]): RasputinTaggedTruncated => [
	RASPUTIN_WIRE_TAG,
	'truncated',
	payload,
];

export const isRasputinTaggedValue = (value: unknown): value is RasputinTaggedValue => {
	if (!Array.isArray(value) || value.length < 2 || value[0] !== RASPUTIN_WIRE_TAG) return false;
	const kind = value[1];
	return (
		kind === 'unknown' ||
		kind === 'unavailable' ||
		kind === 'omitted' ||
		kind === 'redacted' ||
		kind === 'truncated'
	);
};

export const rasputinTagKind = (value: unknown): RasputinTaggedValue[1] | undefined =>
	isRasputinTaggedValue(value) ? value[1] : undefined;
