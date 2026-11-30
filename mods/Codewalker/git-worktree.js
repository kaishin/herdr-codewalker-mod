// Herdr exec has no env option. Only on a discovery failure, confirm Git's
// diagnostic in the C locale on the same machine. Never interpret a transport
// error, a missing executable, or a failure from a later Git/gh command.
// This mirrors backend.py's outside_worktree without requiring that helper
// to be installed at any particular path on a remote machine.
const CONFIRM_OUTSIDE = String.raw`
import os, re, subprocess, sys
from pathlib import Path
folder = Path.cwd()
if 'GIT_DIR' in os.environ or 'GIT_WORK_TREE' in os.environ or not os.access(folder, os.R_OK | os.X_OK):
    sys.exit(1)
r = subprocess.run(['git', '--no-optional-locks', 'rev-parse', '--show-toplevel'],
                   env={**os.environ, 'LC_ALL': 'C'}, capture_output=True)
if r.returncode != 128:
    sys.exit(1)
message = r.stderr.rstrip(b'\r\n')
if message != b'fatal: this operation must be run in a work tree':
    if message != b'fatal: not a git repository (or any of the parent directories): .git' and not re.fullmatch(
            rb'fatal: not a git repository \(or any parent up to mount point [^\n]+\)\r?\n'
            rb'Stopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.', message):
        sys.exit(1)
    # Git can give this same diagnostic for broken or unreadable metadata.
    for directory in (folder, *folder.parents):
        try:
            (directory / '.git').lstat()
        except FileNotFoundError:
            if os.path.ismount(directory):
                break
        else:
            sys.exit(1)
print('not_worktree')`;

export async function worktreeRoot(execute, where) {
  const result = await execute("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], where);
  if (result.code === 0) return result.stdout.replace(/\r?\n$/, "");
  const error = new Error(result.stderr || result.stdout || `Git exited ${result.code}`);
  if (result.code === 128) {
    try {
      const probe = await execute("python3", ["-I", "-c", CONFIRM_OUTSIDE], where);
      if (probe.code === 0 && probe.stdout.trim() === "not_worktree") error.code = "not_worktree";
    } catch { /* No confirmation: keep the original diagnostic. */ }
  }
  throw error;
}
