import os
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import discover


class DatabaseDiscoveryTests(unittest.TestCase):
    def test_miniflare_bookkeeping_is_excluded_without_hiding_application_databases(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            d1 = root / ".wrangler/state/v3/d1/miniflare-D1DatabaseObject"
            d1.mkdir(parents=True)
            paths = [d1 / "metadata.sqlite", d1 / ("a" * 64 + ".sqlite"), root / "metadata.sqlite"]
            for path in paths:
                connection = sqlite3.connect(path)
                connection.execute("CREATE TABLE example (id INTEGER)")
                connection.close()
            with patch.object(discover, "SCAN_ROOTS", [root]), patch.object(discover, "EVIDENCE", root / "absent.json"):
                databases, coverage = discover.database_inventory([])
            self.assertTrue(coverage["complete"])
            self.assertEqual({row["path"] for row in databases}, {str(path) for path in paths[1:]})
            self.assertTrue(all(path.exists() for path in paths))


class ServiceRepositoryTests(unittest.TestCase):
    def test_project_subfolders_worktrees_and_missing_or_unsafe_origins(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            project = root / "project"
            project.mkdir()
            def git(*args):
                return subprocess.run(["git", "-C", str(project), *args], check=True, capture_output=True, text=True).stdout
            git("init")
            git("config", "user.name", "Test")
            git("config", "user.email", "test@example.invalid")
            git("commit", "--allow-empty", "-m", "Fixture")
            child = project / "backend"
            child.mkdir()
            expected = {"name": "example/project", "url": "https://github.com/example/project"}
            with patch.object(discover, "ROOT", root):
                self.assertIsNone(discover.service_repository(str(child)))
                git("remote", "add", "origin", "git@github.com:example/project.git")
                self.assertEqual(discover.service_repository(str(child)), expected)
                worktree = root / "worktree"
                git("worktree", "add", "-b", "fixture", str(worktree))
                self.assertEqual(discover.service_repository(str(worktree)), expected)
                for remote in ["https://github.com/example/project.git", "ssh://git@github.com/example/project.git"]:
                    git("remote", "set-url", "origin", remote)
                    self.assertEqual(discover.service_repository(str(project)), expected)
                for remote in ["https://secret@github.com/example/project.git", "https://github.com.evil.invalid/example/project", "javascript:alert(1)"]:
                    git("remote", "set-url", "origin", remote)
                    self.assertIsNone(discover.service_repository(str(project)))
                self.assertIsNone(discover.service_repository(None))
                self.assertIsNone(discover.service_repository("/root"))
                git("init", str(root))
                git("-C", str(root), "remote", "add", "origin", "https://github.com/example/shared.git")
                unowned = root / "unowned"
                unowned.mkdir()
                self.assertIsNone(discover.service_repository(str(unowned)))


class ServiceCodeChangeTests(unittest.TestCase):
    def test_local_edits_git_date_and_ignored_runtime_files_are_distinct(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            project = root / "project"
            project.mkdir()
            def git(*args):
                return subprocess.run(["git", "-C", str(project), *args], check=True, capture_output=True, text=True).stdout
            git("init")
            git("config", "user.name", "Test")
            git("config", "user.email", "test@example.invalid")
            source = project / "app.py"
            source.write_text("pass")
            (project / ".gitignore").write_text("ignored/\n")
            git("add", ".")
            git("commit", "-m", "Fixture")
            committed = int(git("log", "-1", "--format=%ct"))
            os.utime(project / ".gitignore", (100, 100))
            os.utime(source, (200, 200))
            child = project / "backend"
            child.mkdir()
            (child / "new.py").write_text("pass")
            os.utime(child / "new.py", (300, 300))
            for folder in ["ignored", "_scratch", "node_modules", "logs"]:
                (project / folder).mkdir()
                (project / folder / "generated.py").write_text("pass")
            for name in [".env", "state.sqlite", "private.local.json"]:
                (project / name).write_text("private")
            outside = root / "outside.py"
            outside.write_text("pass")
            (project / "external.py").symlink_to(outside)
            with patch.object(discover, "ROOT", root):
                expected = {"codeLocalAt": 300.0, "codeGitAt": committed}
                self.assertEqual(discover.service_code_changes(str(child)), expected)
                source.write_text("print(1)")
                os.utime(source, (400, 400))
                self.assertEqual(discover.service_code_changes(str(child)), {"codeLocalAt": 400.0, "codeGitAt": committed})
                self.assertEqual(discover.service_code_changes(str(root)), {"codeLocalAt": None, "codeGitAt": None})
                self.assertEqual(discover.service_code_changes(None), {"codeLocalAt": None, "codeGitAt": None})
                self.assertEqual(discover.service_code_changes("/root"), {"codeLocalAt": None, "codeGitAt": None})
                git("init", str(root))
                unrelated = root / "unrelated"
                unrelated.mkdir()
                self.assertEqual(discover.service_code_changes(str(unrelated)), {"codeLocalAt": None, "codeGitAt": None})
