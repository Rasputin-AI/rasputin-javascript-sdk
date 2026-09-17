<script lang="ts">
let { children, data } = $props();
</script>

<nav>
	<a href="/">home</a>
	<a href="/about">about</a>
	<a href="/action">action</a>
</nav>
<p data-layout={data.layout}>{data.layout}</p>
{@render children()}
