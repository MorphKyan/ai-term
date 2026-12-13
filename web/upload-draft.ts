// Each upload uses only the basename, even when files come from different folders.
export function duplicateUploadName(files: readonly Pick<File, 'name'>[]) {
  const seen = new Set<string>();
  for (const { name } of files) {
    if (seen.has(name)) return name;
    seen.add(name);
  }
}
