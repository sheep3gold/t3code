import os
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory


SCRIPT = Path(__file__).with_name("install-host.sh")


class InstallHostLauncherTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        home = Path(directory.name)
        self.versions = home / "runtime/versions"
        self.bin = home / "bin"
        self.bin.mkdir()

    def version(self, name):
        entry = self.versions / name / "t3"
        entry.parent.mkdir(parents=True)
        entry.write_text("#!/bin/sh\n")
        entry.chmod(0o755)

    def path_link(self, target):
        link = self.bin / "t3"
        link.symlink_to(target)
        return link

    def run_launcher(self):
        env = {**os.environ, "T3_RUNTIME_ROOT": str(self.versions), "T3_USER_BIN_DIR": str(self.bin)}
        result = subprocess.run(["bash", str(SCRIPT), "launcher"], env=env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def test_repoints_a_dangling_path_link_to_the_newest_version(self):
        for name in ("0.1.9", "0.1.10"):
            self.version(name)
        link = self.path_link(self.versions / "0.0.42" / "t3")

        self.run_launcher()

        newest = self.versions / "0.1.10" / "t3"
        self.assertEqual(os.readlink(link), str(newest))
        self.assertEqual(newest.read_text(), SCRIPT.with_name("t3-launcher.sh").read_text())

    def test_leaves_a_working_path_link_on_its_version(self):
        for name in ("0.1.9", "0.1.10"):
            self.version(name)
        link = self.path_link(self.versions / "0.1.9" / "t3")

        self.run_launcher()

        self.assertEqual(os.readlink(link), str(self.versions / "0.1.9" / "t3"))

    def test_touches_only_a_dangling_link(self):
        for name in ("0.1.9", "0.1.10"):
            self.version(name)
        wrapper = self.bin / "t3"
        wrapper.write_text("#!/bin/sh\necho wrapper\n")
        wrapper.chmod(0o755)

        self.run_launcher()

        self.assertEqual(wrapper.read_text(), "#!/bin/sh\necho wrapper\n")
        self.assertFalse(wrapper.is_symlink())
        wrapper.unlink()

        self.run_launcher()

        self.assertFalse((self.bin / "t3").is_symlink())
        link = self.path_link(self.versions / "0.0.42" / "t3")
        for name in ("0.1.9", "0.1.10"):
            (self.versions / name / "t3").unlink()

        self.run_launcher()

        self.assertEqual(os.readlink(link), str(self.versions / "0.0.42" / "t3"))


if __name__ == "__main__":
    unittest.main()
