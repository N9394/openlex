# CLI exit codes

Cron monitors, the install scripts and the desktop shell branch on the exit code of
`openlex`, so the code is a contract, not a side effect.

| code | meaning |
|---|---|
| `0` | success (including `help`, `--help`, and the usage printed with no arguments) |
| `1` | the command ran but failed (engine not running, a source test failed, a write failed, a partial batch) |
| `2` | usage error: an unknown command, a missing or invalid argument |
| `130` | interrupted (Ctrl-C) |

Two rules that are easy to get wrong:

- Printing the usage is not an error when the user asked for it (`openlex help`,
  `openlex --help`, no arguments in a pipe) - that is `0`. It is `2` only when the
  usage came from a bad invocation.
- A failure that is not the user's argument is `1`, never `2`: a monitor must be able
  to tell "you typed it wrong" from "it did not work".

## Enforced table

`sidecar/test/cli_exit_codes.test.js` spawns the real CLI for each row, against an empty
temporary data dir (so "engine not running" is deterministic).

| command | situation | exit |
|---|---|---|
| `openlex help` | - | 0 |
| `openlex --help` | - | 0 |
| `openlex` | no terminal (piped) | 0 |
| `openlex frobnicate` | unknown command | 2 |
| `openlex key` | no provider | 2 |
| `openlex use` | no provider | 2 |
| `openlex matters show` | no id | 2 |
| `openlex translate doc.txt` | no `--to` | 2 |
| `openlex ask` | no question | 2 |
| `openlex matters list` | engine not running | 1 |

Add a row here and in the test whenever a command gains a new failure class.
