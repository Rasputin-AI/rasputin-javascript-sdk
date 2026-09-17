<script lang="ts">
let { form } = $props();
</script>

<form method="POST">
	<input name="name" value="ada" />
	<button type="submit">save</button>
</form>
{#if form?.saved}
	<p data-saved={form.saved}>{form.saved}</p>
{/if}
