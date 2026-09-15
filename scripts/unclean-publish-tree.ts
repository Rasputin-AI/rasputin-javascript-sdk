/**
 * npm records gitHead from HEAD at publish time. A dirty tree would pack uncommitted files while
 * labeling the tarball with a commit that does not contain them.
 */
export const uncleanPublishTreeError = (gitPorcelain: string): string | undefined => {
	if (gitPorcelain.trim() === '') return undefined;
	return `Refusing to publish with a dirty working tree. npm records gitHead from HEAD, so uncommitted files would publish with a non-reproducible source identity.\n${gitPorcelain.replace(/\n$/, '')}`;
};
