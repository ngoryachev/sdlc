/**
 * Logins to offer for what is typed: those containing it, the ones starting with it first, otherwise in the order of the
 * lists (one per repository). Case never matters, as in the rule itself: not for matching, not for duplicates between
 * repositories, not for leaving out the logins already chosen.
 */
export function suggestLogins(lists: string[][], typed: string, chosen: string[]): string[] {
  const needle = typed.trim().toLowerCase();
  const seen = new Set(chosen.map((x) => x.toLowerCase()));
  const starts: string[] = [];
  const contains: string[] = [];
  for (const login of lists.flat()) {
    const key = login.toLowerCase();
    if (seen.has(key) || !key.includes(needle)) continue;
    seen.add(key);
    (key.startsWith(needle) ? starts : contains).push(login);
  }
  return [...starts, ...contains];
}
