---
name: session-handoff
description: Use when the user wants to end, hand off, clear or restart a session, or to continue earlier work from a handoff or status file; also "bàn giao", "kết thúc session", "tiếp tục", "wrap up", "resume".
---

# Session handoff

Save what the next session needs, so the user can start fresh without losing work. The next session sees only what is written down, not this conversation.

Ending a session: follow "Handing off". Starting from an earlier handoff: follow "Resuming".

## Handing off

1. **Check the real state.** In a git repository, run `git status --short`, `git branch --show-current` and `git log --oneline -5`. Do not rely on memory of the conversation. List any worker or background job that is still running.
2. **Write the handoff** with the template below.
3. **Save it in the right place:**
   - The repository has a status or handoff file (named in its agent instructions, or an obvious one such as `PROJECT_STATUS.md`): update that file in its own format and language. If the repository's rules require approval before edits, do not edit yet: print the handoff in the chat, ready to paste, and offer to save it once approved. The user can then switch at once without losing anything.
   - No such file, or no file access: print the handoff in the chat. Do not create a new file unless the user asks.
4. **Give the opening prompt** for the next session.
5. **Tell the user how to switch.** Claude Code: `/rename <short-task-name>`, then `/clear`. Other agents: their new-session command. Chat: open a new chat and paste. These commands are for the user to type.

This skill does not commit, push, or stop running work. If something is uncommitted or still running, say so before the user switches.

## Template

Keep every heading; write "None" when it is empty. Aim for one screen. Point to files and commits instead of copying their content.

```text
Goal: what the task is meant to achieve
Done: results, with file paths and commit IDs
Decisions: what was decided and why; mark anything the user has not confirmed
State: branch, uncommitted files, running workers or jobs
Verification: commands run and their results; what was not verified
Next steps: ordered, the first one ready to start
Open questions: what needs the user
Avoid: approaches that failed, and why
```

Never include secrets, tokens or credential values. Name where they are stored instead.

## Opening prompt

Write it in the language the user chats in, between marker lines so it is easy to copy. If the handoff was printed instead of saved, put the whole handoff inside the markers as well.

--- BẮT ĐẦU ---
Tiếp tục: <task>. Đọc <status file> trước, kiểm tra lại trạng thái git, rồi bắt đầu từ: <first next step>.
--- KẾT THÚC ---

## Resuming

1. Read the handoff, then compare it with the real git state (same commands as above).
2. Report any mismatch before doing work, for example another branch, newer commits, or a next step that is already done.
3. Treat decisions marked unconfirmed as open questions.
4. Restate the first next step that is still valid in one or two lines, then continue under the usual approval rules.
