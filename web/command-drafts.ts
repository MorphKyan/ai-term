export type CommandDraft = { command: string; cwd: string; subshell: boolean };

export function rememberDraft(
  drafts: Map<string, CommandDraft>,
  draftKey: string,
  next: CommandDraft,
) {
  drafts.delete(draftKey);
  if (!next.command && !next.cwd && !next.subshell) return;
  drafts.set(draftKey, next);
  if (drafts.size > 30) drafts.delete(drafts.keys().next().value!);
}
