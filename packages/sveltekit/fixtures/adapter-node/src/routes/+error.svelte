<script lang="ts">
import { page } from '$app/state';
</script>

<h1 data-error={page.status}>{page.status}</h1>
<p data-error-message={page.error?.message}>{page.error?.message}</p>
