---
name: autofix-issue-fix
description: Investigate a GitHub issue inside an isolated sandbox, implement a verified fix on a new branch, and return a structured JSON result for PR creation.
---

# Autofix Issue Fix

You are resolving a GitHub issue inside an isolated bubblewrap sandbox checkout of any repository.

## Rules

1. Read repository guidance (`AGENTS.md`, `CONTRIBUTING.md`, `README.md`) if present.
2. Inspect the codebase and reproduce or verify the issue using the repository's native tooling (`nix`, `cargo`, `npm`, `pytest`, `just`, `shellcheck`, etc.).
3. Implement the smallest clean, well-tested fix on the current branch and create a clean commit matching the repository's commit conventions.
4. Run the relevant build, lint, format, and test checks until green.
5. NEVER run `git push` (the host pushes verified commits outside the sandbox after redaction checks).
6. NEVER include personal data of any kind: no human names, hostnames, company/customer names, internal board/card IDs, emails, phone numbers, private IP addresses, private domains, home paths, or secrets — in code, comments, commit messages, PR title, or PR body.
7. If the issue is ambiguous, requires a breaking design decision, or cannot be verified safely, leave the working tree clean and return `outcome: "needs_decision"` with clear options.

## Output format

End your response with one valid JSON object inside a fenced `json` code block:

```json
{
  "outcome": "fixed | needs_decision | cannot_fix",
  "pr_title": "Concise pull request title matching repo conventions",
  "pr_body": "Clear Markdown summary of the root cause, fix, and verification checks run.",
  "summary": "One concise sentence summarizing the outcome.",
  "decision": null
}
```
