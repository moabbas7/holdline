# Snapshots and rollback

## What a snapshot covers

Snapshots include tracked files (with uncommitted edits), untracked files, deletions, file modes and symlinks, plus what was staged. They are plain git commits built through a temporary index, so taking one never touches your branch, index or stash list, and they work in linked worktrees too. Each worktree has its own namespace under `refs/holdline/`. Everything else holdline stores lives in `.holdline/` in your project, which `holdline init` adds to `.gitignore`.

**Git-ignored files are not covered** (`node_modules/`, an ignored `.env`, build output). Rollback leaves them alone.

**Large untracked files.** Before snapshotting, holdline warns when untracked, non-ignored files add up to more than 100 MB (`largeUntrackedWarnMB` in the config) and lists the biggest ones. Those are usually build artefacts or data that belong in `.gitignore`.

**Build output that isn't git-ignored.** `before` takes its snapshot first and then runs your checks, so files a build writes (an `out/` folder, generated types) appear after the snapshot. holdline records every file its own checks created or changed during `before`. In `after`, a file whose content still matches is not counted as an agent change. If the agent edited it since, it is counted, and its `why` line says so. `before` and `after` suggest the `.gitignore` lines to add.

## How changes are detected

Like git itself, holdline normally decides whether a file changed from its size, timestamps and inode, and reads only files that look changed. A file written in the same timestamp tick as git's index is always read, because its timestamps can't tell an edit apart (git's "racy git" check). Snapshots go through a temporary copy of your index that keeps the original's timestamp so this check still works.

holdline reads every file's content on every snapshot instead when timestamps can't be relied on:

- on Windows, where a file's ctime is its creation time and there are no inode numbers;
- when git is configured to look at less of that data: `core.trustctime=false`, `core.checkStat=minimal` or `core.ignoreStat=true`;
- when `snapshots.alwaysHashContent` is `true` in `.holdline/config.json`.

**What can still go unnoticed.** Outside those cases, an edit that keeps the file's size *and* has its mtime and ctime put back to their earlier values is invisible to the timestamp check, as it is to `git status`. Ordinary tools can't set ctime, so this takes a deliberate effort, but if you want no reliance on timestamps at all, turn `snapshots.alwaysHashContent` on.

**What it costs.** Reading every file means opening every file. Measured on a Mac where each file open costs about 0.2 ms (that cost dominates and parallel reads don't help):

| Snapshot of | Default | `alwaysHashContent` |
| --- | --- | --- |
| 3,000 files (32 MB) | 0.56 s | 1.48 s |
| 20,000 files (215 MB) | 0.59 s | 5.31 s |

Machines with cheaper file opens pay much less. Tracked files that go through a clean filter (Git LFS, for example) also run through it on every snapshot when content is always read.

## Rollback

`holdline rollback` restores the working tree and the staging area to the "before" snapshot. It shows what it will restore and asks first (`--yes` skips the question).

- **It can be undone.** The current state is snapshotted first, and `holdline undo-rollback` brings it back.
- **It doesn't move branches.** If the agent committed or switched branches, rollback still restores your files and staging area exactly, and prints the `git reset --soft` command if you want to move the branch too.
- **It doesn't delete ignored files.** If an ignored file or directory sits exactly where a restored file must go, it is moved to `.holdline/displaced/` rather than deleted.
- **It doesn't restore a database.** When the live database schema changed during the task, rollback (and the `after` report) lists those changes and says the database is **not** rolled back, so you can re-run your migrations or restore it.

## Housekeeping

- The newest 20 snapshots are kept automatically after each `before`. `holdline prune --keep <n> [--dry-run]` deletes older history by hand. Snapshots still in use (the session, `after`, `pre-rollback`, `pre-undo`) are never pruned.
- Commands take `.holdline/lock` so only one runs at a time. A lock left by a dead process is cleared automatically; `holdline unlock` is only needed for a lock left by another machine (for example on a shared folder).
