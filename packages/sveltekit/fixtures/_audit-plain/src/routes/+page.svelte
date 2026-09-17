<script lang="ts">
import { formatName } from '$lib/format';

let { data } = $props();
let count = $state(0);
const label = $derived(formatName(data.page));
</script>

<h1 data-page={data.page}>{label}</h1>
<p data-secret-length={data.secretLength}>{data.secretLength}</p>
<button type="button" onclick={() => (count += 1)}>count {count}</button>
