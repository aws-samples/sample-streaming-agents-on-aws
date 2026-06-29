"""Smoke test — verifies the test runner is wired correctly."""

from app import __doc__ as app_doc


def test_app_package_importable() -> None:
    """The app package imports cleanly."""
    assert app_doc is not None


def test_smoke_arithmetic() -> None:
    """Basic arithmetic works (proves pytest is running)."""
    assert 1 + 1 == 2
