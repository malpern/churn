"""Exercise the hosted verification step offline with isolated event data."""
import base64
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

STEP = textwrap.dedent((Path(__file__).parents[1] / "workflows/ai-review.yml").read_text().split("        run: |\n")[1])
HEAD = "a" * 40
BODY = (f"No problems found.\n<!-- churn-review:v2 provider=codex pr=3 head={HEAD} run=7 attempt=2 -->"
        "\n\nCodex reviewed aaaaaaaaaa\n\n    Checked the new code.")


class Verification(unittest.TestCase):
    def verify(self, bodies, login="malpern", fork=False, author="malpern", base="deploy/linux-v0.4.5",
               repository="malpern/churn", kind="User", failures=0, missing=False, expected=None):
        repo = repository
        pr = dict(number=3, user=dict(login=author), base=dict(ref=base),
                  head=dict(sha=HEAD, repo=dict(full_name="other/fork" if fork else repo)))
        with tempfile.TemporaryDirectory() as tmp:
            event = Path(tmp) / "event.json"
            event.write_text(json.dumps(dict(pull_request=pr)))
            signing = Path(tmp) / "signing"
            subprocess.run(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", signing], check=True)
            public = " ".join(signing.with_suffix(".pub").read_text().split()[:2])
            step = STEP.replace("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJtfhXsBiuR48ra+hS/Pk/ffb9+Et1ew99TSSiUekaGn", public)

            def sign(body):
                if body.endswith("unsigned"):
                    return body
                result = subprocess.run(["/usr/bin/ssh-keygen", "-Y", "sign", "-n", "churn-review", "-f", signing],
                                        input=body.replace("tampered", "original").encode(), capture_output=True, check=True)
                return body + "\n\n<!-- signature " + base64.b64encode(result.stdout).decode() + " -->"

            comments = [dict(user=dict(login=login, type=kind), body=sign(b)) for b in bodies]
            if missing:
                comments.insert(0, dict(user=None, body="old comment"))
            fake = ("import subprocess, time\n"
                    f"failures = {failures}\n"
                    "elapsed = 0\n"
                    "def wait(seconds):\n"
                    "    global elapsed\n"
                    "    elapsed += seconds\n"
                    "time.monotonic = lambda: elapsed\n"
                    "def fetch(*a, **kw):\n"
                    "    assert elapsed < 1200\n"
                    "    assert a == (['gh','api','--paginate','--slurp','repos/malpern/churn/issues/3/comments?per_page=100'],) and kw == {'timeout':30}\n"
                    "    global failures\n"
                    "    if failures:\n"
                    "        wait(30)\n"
                    "        failures -= 1\n"
                    "        raise subprocess.TimeoutExpired('gh', 30)\n"
                    f"    return {json.dumps([[], comments])!r}\n"
                    "subprocess.check_output = fetch\n"
                    "time.sleep = wait\n")
            result = subprocess.run([sys.executable, "-I", "-c", fake + step], cwd=tmp, capture_output=True,
                                  env=dict(GITHUB_EVENT_PATH=str(event), GITHUB_REPOSITORY=repo,
                                           GITHUB_RUN_ID="7", GITHUB_RUN_ATTEMPT="2"), text=True)
            self.assertEqual(result.returncode, int(bool(expected)), result.stderr)
            if expected:
                self.assertEqual(result.stderr.strip(), expected)

    def test_transient_failure_and_deleted_account(self):
        self.verify([BODY], failures=1)
        self.verify([BODY], missing=True)
        self.verify([BODY], failures=100, expected="No independent review arrived.")

    def test_older_head_cannot_cancel_current_review(self):
        workflow = (Path(__file__).parents[1] / "workflows/ai-review.yml").read_text()
        group = next(line for line in workflow.splitlines() if line.startswith("  group:"))
        self.assertIn("${{ github.event.pull_request.head.sha }}", group)
        self.assertIn("${{ github.event.pull_request.number }}", group)
        self.assertIn("${{ github.event.pull_request.base.ref }}", group)

    def test_retargeting_requests_another_review(self):
        workflow = (Path(__file__).parents[1] / "workflows/ai-review.yml").read_text()
        self.assertRegex(workflow, r"types: \[[^\]]*\bedited\b")
        self.verify([BODY], base="other", expected="A trusted branch is required.")
        self.verify([BODY.replace("run=7", "run=6")], expected="No independent review arrived.")
        self.verify([BODY])

    def test_accepts_both_reviewers(self):
        self.verify([BODY.replace("No problems found.", "1 problems: 0 important.") +
                     "\n\n    minor · file:1 — Missing edge case. Fix: Add a test."])
        for provider in ("codex", "claude"):
            self.verify([BODY.replace("codex", provider).replace("Codex", provider.title())])

    def test_requires_one_complete_current_report(self):
        for bodies in ([], [BODY.replace(HEAD, "b"*40)], [BODY.replace("run=7", "run=8")],
                       [BODY.replace("pr=3", "pr=5")], [BODY.replace("attempt=2", "attempt=1")]):
            self.verify(bodies, expected="No independent review arrived.")
        for bodies in ([BODY + "unsigned"], [BODY + "tampered"], [BODY, BODY],
                       [BODY.replace("No problems found.", "1 problems: 1 important.")], [BODY.split("\n\n")[0]]):
            self.verify(bodies, expected="Review blocked. Read the findings on this pull request.")

    def test_incomplete_or_inconsistent_findings(self):
        one = BODY.replace("No problems found.", "1 problems: 0 important.")
        detail = "\n\n    minor · file:1 — Missing case. Fix: Add a test."
        for body in [one, one + detail.split(" Fix:")[0], one + detail.split(" —")[0], BODY + detail, one + detail * 2,
                     one + detail.replace("minor", "important"), one + detail + "\ntrailing"]:
            self.verify([body], expected="Review blocked. Read the findings on this pull request.")

    def test_rejects_forks_and_other_authors(self):
        for change in [dict(fork=True), dict(author="other"), dict(base="other"), dict(repository="other/repo")]:
            self.verify([BODY], expected="A trusted branch is required.", **change)
        for change in [dict(login="other"), dict(kind="Bot")]:
            self.verify([BODY], expected="No independent review arrived.", **change)


if __name__ == "__main__":
    unittest.main()
