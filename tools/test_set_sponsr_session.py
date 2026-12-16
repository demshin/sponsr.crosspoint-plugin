import io
from email.message import Message
from pathlib import Path
from runpy import run_path
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError


SESSION = run_path(str(Path(__file__).with_name("set-sponsr-session.py")))
SCRIPT = "set-sponsr-session.py"


class SessionTests(unittest.TestCase):
    def test_validation_uses_the_rotated_cookie_and_checks_subscriptions(self):
        refresh = io.BytesIO(b'{"data":{"access_token":"test-access"}}')
        refresh.headers = Message()
        refresh.headers.add_header("Set-Cookie", "SESS=deleted; Max-Age=0")
        refresh.headers.add_header("Set-Cookie", "SESS=test-rotated; HttpOnly; Secure")
        opener = Mock()
        opener.open.side_effect = [refresh, io.BytesIO(b'{"list":[]}')]

        self.assertEqual(SESSION["validate_session"](opener, "test-original"), "test-rotated")
        first, second = opener.open.call_args_list
        self.assertEqual(first.args[0].get_header("Cookie"), "SESS=test-original")
        self.assertEqual(second.args[0].get_header("Authorization"), "Bearer test-access")
        self.assertIsNone(second.args[0].get_header("Cookie"))

    def test_local_rejection_never_updates_worker(self):
        error = HTTPError(SESSION["API"], 403, "Forbidden", None, None)
        with (
            patch("sys.argv", [SCRIPT, "--name", "my-bridge"]),
            patch("getpass.getpass", return_value="test-rejected"),
            patch.dict(SESSION["main"].__globals__, {"validate_session": Mock(side_effect=error)}),
            patch("subprocess.run") as deploy,
            patch("sys.stderr", new_callable=io.StringIO) as stderr,
        ):
            self.assertEqual(SESSION["main"](), 1)
        deploy.assert_not_called()
        self.assertIn("403", stderr.getvalue())
        self.assertNotIn("test-rejected", stderr.getvalue())

    def test_worker_receives_validated_session_only_on_stdin(self):
        with (
            patch("sys.argv", [SCRIPT, "--name", "my-bridge"]),
            patch("getpass.getpass", return_value="test-original"),
            patch.dict(SESSION["main"].__globals__, {"validate_session": Mock(return_value="test-rotated")}),
            patch("subprocess.run", return_value=Mock(returncode=0)) as deploy,
            patch("sys.stdout", new_callable=io.StringIO) as stdout,
        ):
            self.assertEqual(SESSION["main"](), 0)
        command = deploy.call_args.args[0]
        self.assertEqual(command[-5:], ["secret", "put", "SPONSR_SESSION", "--name", "my-bridge"])
        self.assertEqual(deploy.call_args.kwargs["input"], "test-rotated\n")
        self.assertNotIn("test-rotated", command)
        self.assertNotIn("test-rotated", stdout.getvalue())
        self.assertIn("my-bridge", stdout.getvalue())

    def assert_rejected_before_prompt(self, argv):
        validate = Mock()
        with (
            patch("sys.argv", argv),
            patch("getpass.getpass") as prompt,
            patch.dict(SESSION["main"].__globals__, {"validate_session": validate}),
            patch("subprocess.run") as deploy,
            patch("sys.stderr", new_callable=io.StringIO) as stderr,
        ):
            self.assertEqual(SESSION["main"](), 2)
        prompt.assert_not_called()
        validate.assert_not_called()
        deploy.assert_not_called()
        return stderr.getvalue()

    def test_missing_worker_name_is_rejected_before_asking_for_session(self):
        self.assertIn("--name", self.assert_rejected_before_prompt([SCRIPT]))

    def test_unsafe_worker_names_are_rejected_before_asking_for_session(self):
        unsafe = [
            "", "--env", "-x", "Sponsr", "my bridge", "bridge;rm", "bridge-", "a" * 64,
            "bridge/../other", "bridge\n", "мост",
        ]
        for name in unsafe:
            with self.subTest(name=name):
                self.assert_rejected_before_prompt([SCRIPT, "--name=" + name])
        with self.subTest(mode="check-only"):
            self.assert_rejected_before_prompt([SCRIPT, "--check-only", "--name=--env"])

    def test_safe_worker_names_are_accepted(self):
        for name in ["sponsr-crosspoint", "my-bridge-2", "a", "0" * 63]:
            with self.subTest(name=name):
                self.assertIsNotNone(SESSION["WORKER_NAME"].fullmatch(name))

    def test_check_only_works_without_worker_name_and_never_writes(self):
        with (
            patch("sys.argv", [SCRIPT, "--check-only"]),
            patch("getpass.getpass", return_value="test-original"),
            patch.dict(SESSION["main"].__globals__, {"validate_session": Mock(return_value="test-rotated")}),
            patch("subprocess.run") as deploy,
            patch("sys.stdout", new_callable=io.StringIO),
        ):
            self.assertEqual(SESSION["main"](), 0)
        deploy.assert_not_called()


if __name__ == "__main__":
    unittest.main()
