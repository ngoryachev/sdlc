/** Text of a pull request reference: `PR #42 (@alice)`, or `PR #42` while the author is unknown. */
export function prLabel(number: number | null, author: string | null | undefined): string {
  return `PR #${number ?? '?'}${author ? ` (@${author})` : ''}`;
}

/**
 * A task's pull request link with its author's GitHub login on the same line, so the owner sees whose PR it is.
 * The login sits outside the link: it is not part of the PR's address.
 */
export function PrLink({ url, number, author, className }: { url: string; number: number | null; author: string | null | undefined; className?: string }) {
  return <><a className={className} href={url} target="_blank" rel="noreferrer">PR #{number ?? '?'}</a>{author ? <span className={className} title="pull request author on GitHub"> (@{author})</span> : null}</>;
}
