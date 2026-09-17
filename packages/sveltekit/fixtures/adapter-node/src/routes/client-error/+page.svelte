<script lang="ts">
const explode = () => {
	throw new Error('client-component-boom');
};
</script>

<button type="button" onclick={() => explode()}>explode</button>
