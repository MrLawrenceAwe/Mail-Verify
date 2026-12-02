"""Filesystem paths shared by the installer and the installed companion."""

from pathlib import Path

INSTALL_DIR = Path.home() / "Library/Application Support/Yahoo Code Fill"
ACCOUNT_LOCK_FILENAME = "accounts.lock"
