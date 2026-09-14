export const createRecipientForm = `<script lang="ts">
	let name = $state('');
	let type = $state('person');
	let walletAddress = $state('');
	let country = $state('');

	const submitCreateRecipientForm = async (
		name: string,
		type: string,
		walletAddress: string,
		country: string,
		onCreated: () => void,
	) => {
		throw new Error('Critical: Function blocked');
	};

	const handleSubmit = async (event: SubmitEvent) => {
		event.preventDefault();
		const onCreated = () => {};
		const result = await submitCreateRecipientForm(
			name,
			type,
			walletAddress,
			country,
			onCreated,
		);
		return result;
	};
</script>

<style>
	:global(html) {
		zoom: 0.875;
	}
	form {
		display: flex;
	}
</style>

<form class="flex w-full min-w-0 items-center rounded-md border bg-background" onsubmit={handleSubmit}>
	<input class="w-full min-w-0 rounded-md border px-2 py-1" bind:value={name} />
	<button type="submit" class="inline-flex items-center justify-center rounded-md">Save</button>
</form>
`;

export const dynamicClassForm = `<script lang="ts">
	const cn = (...parts: Array<string | false | undefined>) => parts.filter(Boolean).join(' ');
	let name = $state('');
	let open = $state(true);
	const classes = $derived(
		cn('flex w-full min-w-0 items-center rounded-md border bg-background', open && 'gap-2'),
	);
	const submitCreateRecipientForm = async (value: string) => value;
	const handleSubmit = async () => {
		const result = await submitCreateRecipientForm(name);
		return result;
	};
</script>

<style>
	:global(html) {
		zoom: 0.875;
	}
</style>

<form class={classes} onsubmit={handleSubmit}>
	<input class={cn('w-full min-w-0 rounded-md border', name && 'ring-1')} bind:value={name} />
	<button
		class={['inline-flex items-center justify-center rounded-md', open && 'opacity-100']
			.filter(Boolean)
			.join(' ')}>Save</button>
</form>
`;

export const loadingSpinnerSvg = `<script lang="ts">
	interface Props {
		class?: string;
		strokeDashoffset?: number;
		strokeDasharray?: number;
		spin?: boolean;
	}

	let { class: className = '', strokeDashoffset, strokeDasharray, spin = true }: Props = $props();
</script>

<svg
	class="spinner {className}"
	class:spin
	viewBox="0 0 28 28"
	fill="none"
	stroke="currentColor"
	height="1.1em"
	width="1.1em"
>
	<circle cx="14" cy="14" r="11.5" stroke-opacity="0.3" stroke-width="5" />
	<circle
		cx="14"
		cy="14"
		r="11.5"
		stroke-width="5"
		style:stroke-dashoffset={strokeDashoffset}
		style:stroke-dasharray={strokeDasharray}
	/>
</svg>

<style>
	.spinner > circle:nth-child(2) {
		stroke-dasharray: 54px;
		stroke-dashoffset: 54px;
	}

	@keyframes spin {
		from {
			transform: rotate(0);
		}
		to {
			transform: rotate(360deg);
		}
	}

	.spin {
		animation: spin 1s linear infinite;
	}
</style>
`;

export const formWithSpinner = `<script lang="ts">
	import LoadingSpinnerSvg from './loading-spinner-svg.svelte';

	let { busy = true }: { busy?: boolean } = $props();

	const handleSubmit = (event: SubmitEvent) => {
		event.preventDefault();
	};
</script>

<form onsubmit={handleSubmit}>
	{#if busy}
		<LoadingSpinnerSvg class="ml-1" spin={true} />
	{/if}
	<button type="submit">Save</button>
</form>
`;
