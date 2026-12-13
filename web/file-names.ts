// Make collapsed whitespace and invisible direction changes visible in labels only.
export function fileLabel(name: string) {
  const invisible = /[\p{Bidi_Control}\u200b\ufeff]/gu;
  if (!/^"|^\s|\s$| {2}|[\t\r\n]/.test(name) && !invisible.test(name)) return name;
  return JSON.stringify(name)
    .replace(invisible, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
    .replaceAll('␣', '\\u2423')
    .replaceAll(' ', '␣');
}
export function pathLabel(path: string) {
  return path.split('/').map(fileLabel).join('/');
}
export function entryPath(directory: string, name: string) {
  return directory === '/' ? '/' + name : directory + '/' + name;
}

export function isBasename(name: unknown): name is string {
  return (
    typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[/\0]/.test(name)
  );
}

// Like directory rows, each selected file must address exactly one distinct child.
export function prepareUpload(selection: File[], destination: string) {
  const seen = new Set<string>();
  let warning: string | undefined;
  const files = selection.map((file) => {
    const { name } = file;
    const label = fileLabel(name);
    if (!isBasename(name)) warning ??= '文件名无效，请重新选择文件。';
    else if (seen.has(name))
      warning ??= '文件名重复：' + label + '。请重新选择文件，避免上传到同一路径。';
    seen.add(name);
    return { file, label, path: entryPath(destination, name) };
  });
  const names = files.map(({ label }) => label).join('、');
  const summary =
    (files.length === 1 ? names : files.length + ' 个文件') + ' → ' + pathLabel(destination);
  return { files, destination, warning, summary, names };
}
