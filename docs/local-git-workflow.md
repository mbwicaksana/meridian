# Local Git Workflow

This repository now runs as local-only git (no remote required).

## Daily Flow

1. Check status

```bash
npm run wf:status
```

2. See what changed

```bash
npm run wf:changes
```

3. Validate JS syntax

```bash
npm run wf:verify
```

4. Create a local checkpoint commit

```bash
npm run wf:checkpoint -- "short message"
```

If no message is provided, a timestamped checkpoint message is used.

5. Review commit history

```bash
npm run wf:history
```

## Rollback Quick Reference

Inspect recent commits:

```bash
git log --oneline -20
```

Restore one file from an older commit:

```bash
git checkout <commit> -- path/to/file
```

Undo last commit but keep code changes staged:

```bash
git reset --soft HEAD~1
```

Undo last commit and keep code changes unstaged:

```bash
git reset HEAD~1
```

Revert a specific commit safely (creates a new commit):

```bash
git revert <commit>
```

## Notes

- This workflow is fully local and does not depend on GitHub.
- Commit often with small messages so rollback is easy.
- Prefer `git revert` for safe undo instead of destructive history rewrite.
