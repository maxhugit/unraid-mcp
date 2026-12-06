import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET


SCRIPT = Path(__file__).resolve().parents[1] / "prepare-ovh-dns.sh"


@unittest.skipUnless(os.geteuid() == 0, "preparation requires root, exercised under sudo in CI")
class PrepareOvhDnsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="ovh-dns-prepare-")
        self.directory = Path(self.tmp.name)
        self.env = self.directory / "backend.env"
        self.env.write_text("UNRAID_API_KEY=existing-test-value\nMCP_HOST=127.0.0.1\n")
        self.template = self.directory / "template.xml"
        self.template.write_text('<Container version="2">\n<Name>unraid-mcp</Name>\n</Container>\n')
        self.secret = self.directory / "ovh_client_secret"

    def tearDown(self):
        self.tmp.cleanup()

    def prepare(self):
        return subprocess.run(["bash", str(SCRIPT), str(self.directory), str(self.template)],
                              capture_output=True, text=True)

    def test_prepares_disabled_configuration_and_private_backups(self):
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        text = self.env.read_text()
        self.assertIn("UNRAID_API_KEY=existing-test-value\n", text)
        self.assertIn("OVH_DNS_ENABLED=false\n", text)
        self.assertIn("OVH_DNS_ALLOW_WRITES=false\n", text)
        self.assertIn("OVH_CLIENT_ID=\n", text)
        self.assertEqual(self.secret.read_bytes(), b"")
        self.assertEqual(self.secret.stat().st_mode & 0o777, 0o400)
        self.assertEqual(self.secret.stat().st_uid, 65532)
        self.assertEqual(self.env.stat().st_mode & 0o777, 0o600)
        backup = next(self.directory.glob("backend.env.bak.*"))
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        entry = ET.parse(self.template).getroot().find("Config")
        self.assertEqual(entry.get("Target"), "/run/secrets/ovh_client_secret")
        self.assertEqual(entry.get("Mode"), "ro")
        self.assertEqual(entry.text, str(self.secret))
        self.assertNotIn("existing-test-value", result.stdout + result.stderr)

    def test_rerun_preserves_secret_and_explicit_configuration(self):
        self.assertEqual(self.prepare().returncode, 0)
        self.secret.write_text("existing-secret-test-value")
        self.env.write_text(self.env.read_text().replace("OVH_CLIENT_ID=", "OVH_CLIENT_ID=EU.test")
                            .replace("OVH_DNS_ENABLED=false", "OVH_DNS_ENABLED=true"))
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.secret.read_text(), "existing-secret-test-value")
        self.assertIn("OVH_CLIENT_ID=EU.test\n", self.env.read_text())
        self.assertIn("OVH_DNS_ENABLED=true\n", self.env.read_text())
        self.assertEqual(len(ET.parse(self.template).getroot().findall("Config")), 1)
        self.assertNotIn("existing-secret-test-value", result.stdout + result.stderr)

    def test_rejects_secret_symlink_without_changing_configuration(self):
        original_env = self.env.read_bytes()
        original_template = self.template.read_bytes()
        self.secret.symlink_to(self.env)
        self.assertNotEqual(self.prepare().returncode, 0)
        self.assertEqual(self.env.read_bytes(), original_env)
        self.assertEqual(self.template.read_bytes(), original_template)

    def test_rejects_malformed_template_before_mutations(self):
        self.template.write_text("<invalid/>")
        original_env = self.env.read_bytes()
        self.assertNotEqual(self.prepare().returncode, 0)
        self.assertEqual(self.env.read_bytes(), original_env)
        self.assertFalse(self.secret.exists())


if __name__ == "__main__":
    unittest.main()
