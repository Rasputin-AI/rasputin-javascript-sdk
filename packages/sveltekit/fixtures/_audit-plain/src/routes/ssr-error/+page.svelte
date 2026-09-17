<script lang="ts">
const explode = () => {
	throw new Error('ssr-component-boom');
};
const label = explode();
</script>

<p>{label}</p>
