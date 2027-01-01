export function sessionMismatch(titles: readonly string[], actual: readonly string[]) {
  const wanted = titles.toSorted();
  const listed = actual.toSorted();
  if (wanted.length === listed.length && wanted.every((title, index) => title === listed[index])) return undefined;
  return { wanted, listed };
}
