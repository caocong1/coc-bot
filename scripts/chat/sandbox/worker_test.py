"""No model/network calls: Linux path and DNS-pinning boundary regression tests."""
import importlib.util
import pathlib
import socket
import tempfile
import unittest
from unittest.mock import patch, MagicMock

spec = importlib.util.spec_from_file_location("coc_worker", pathlib.Path(__file__).with_name("worker.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class EgressTests(unittest.TestCase):
    def answers(self, *addresses):
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in addresses]

    def test_deny_private_reserved_multicast_and_mixed_dns_before_connect(self):
        for address in ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "::1", "::ffff:8.8.8.8"]:
            with self.subTest(address=address), patch.object(socket, "getaddrinfo", return_value=self.answers(address)), patch.object(socket, "socket") as connect:
                with self.assertRaises(ValueError):
                    worker.public_socket("example.test", 443)
                connect.assert_not_called()
        with patch.object(socket, "getaddrinfo", return_value=self.answers("8.8.8.8", "127.0.0.1")), patch.object(socket, "socket") as connect:
            with self.assertRaises(ValueError):
                worker.public_socket("example.test", 443)
            connect.assert_not_called()

    def test_connects_pinned_numeric_public_address(self):
        stream = MagicMock()
        with patch.object(socket, "getaddrinfo", return_value=self.answers("8.8.8.8")) as resolve, patch.object(socket, "socket", return_value=stream):
            self.assertIs(worker.public_socket("example.test", 443), stream)
            resolve.assert_called_once()
            stream.connect.assert_called_once_with(("8.8.8.8", 443))

    def test_non_web_port_denied_before_dns(self):
        with patch.object(socket, "getaddrinfo") as resolve:
            with self.assertRaises(ValueError):
                worker.public_socket("8.8.8.8", 22)
            resolve.assert_not_called()


class ArtifactTests(unittest.TestCase):
    def test_only_regular_bounded_output_files(self):
        with tempfile.TemporaryDirectory(prefix="coc-worker-test-") as directory:
            work = pathlib.Path(directory)
            output = work / "output"
            output.mkdir()
            (output / "ok.txt").write_text("verified", encoding="utf-8")
            fd = worker.open_artifact(work, "output/ok.txt")
            try:
                self.assertEqual(worker.os.read(fd, 100), b"verified")
            finally:
                worker.os.close(fd)
            (work / "private.txt").write_text("private", encoding="utf-8")
            (output / "link.txt").symlink_to(work / "private.txt")
            (output / "dirlink").symlink_to(work, target_is_directory=True)
            worker.os.link(work / "private.txt", output / "hardlink.txt")
            worker.os.mkfifo(output / "fifo")
            for path in ["private.txt", "../private.txt", "/etc/passwd", "output/../private.txt", "output/link.txt", "output/dirlink/private.txt", "output/hardlink.txt", "output/fifo"]:
                with self.subTest(path=path), self.assertRaises((ValueError, OSError)):
                    fd = worker.open_artifact(work, path)
                    worker.os.close(fd)


if __name__ == "__main__":
    unittest.main()
