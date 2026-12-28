"""Bilingual release notes for the installed version and pending upgrades."""
from __future__ import annotations

from functools import cache
import json
from pathlib import Path
import re
import sys

from . import VERSION

NOTES_FILE = "recent_releases.json"
RELEASE_LANGUAGE_HEADING = re.compile(r"^#{1,6}[ \t]+(简体中文|中文|English)[ \t]*#*[ \t]*$", re.I | re.M)


def localized_release_notes(release):
    notes = {"version": str(release["tag_name"]).removeprefix("v")}
    body = release.get("body")
    if not isinstance(body, str):
        return notes
    body = body.replace("\r\n", "\n").replace("\r", "\n")
    headings = list(RELEASE_LANGUAGE_HEADING.finditer(body))
    for index, heading in enumerate(headings):
        end = headings[index + 1].start() if index + 1 < len(headings) else len(body)
        content = body[heading.end():end].strip()
        if content:
            language = "en" if heading.group(1).lower() == "english" else "zh"
            notes[language] = content
    return notes


@cache
def recent_releases():
    if getattr(sys, "frozen", False):
        return Path(__file__).with_name(NOTES_FILE).read_bytes()

    # An unpackaged source checkout has no generated bundle yet.
    from scripts.build_source import release_note_sources
    root = Path(__file__).resolve().parents[1]
    releases = release_note_sources(root, root, "HEAD", VERSION)
    return json.dumps([localized_release_notes(item) for item in releases], ensure_ascii=False).encode("utf8")


def with_release_notes(page):
    marker = b'<script id="recent-release-notes" type="application/json">'
    if marker not in page:
        return page
    try:
        notes = recent_releases()
    except (OSError, ValueError):
        return page
    # Keep Markdown containing HTML (including a closing script tag) inert.
    return page.replace(marker + b"[]", marker + notes.replace(b"<", b"\\u003c"), 1)
