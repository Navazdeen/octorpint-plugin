"""Edit options in printer.cfg text.

Pure functions only (no OctoPrint, no I/O). Klipper owns the SAVE_CONFIG block
(lines starting #*#), so it is never scanned for edits or changed.
"""

import difflib
import re

_SECTION = re.compile(r"^\[([^\]]+)\]")
_OPTION = re.compile(r"^([A-Za-z0-9_]+)(\s*[:=]\s*)")
_AUTO_OPTION = re.compile(r"^#\*#\s*([A-Za-z0-9_]+)\s*[:=]")
_AUTO_SECTION = re.compile(r"^#\*#\s*\[([^\]]+)\]")
_SAVE_MARK = "#*#"


def _is_continuation(line):
    """An indented line that carries on a multi-line value (not blank, not a comment)."""
    return line[:1] in (" ", "\t") and line.strip() != "" and not line.lstrip().startswith(("#", ";"))


def _split(text):
    """(editable lines, SAVE_CONFIG lines), both keeping their line endings."""
    lines = text.splitlines(True)
    for i, line in enumerate(lines):
        if line.startswith(_SAVE_MARK):
            return lines[:i], lines[i:]
    return lines, []


def _saved_options(block):
    """{(section, option)} that Klipper keeps in the SAVE_CONFIG block."""
    out, section = set(), None
    for line in block:
        m = _AUTO_SECTION.match(line)
        if m:
            section = m.group(1).strip()
            continue
        m = _AUTO_OPTION.match(line)
        if m and section:
            out.add((section, m.group(1)))
    return out


def _replace_value(line, sep, value):
    """The option line with its value swapped; a trailing '  # comment' stays."""
    ending = line[len(line.rstrip("\r\n")):]
    body = line.rstrip("\r\n")
    start = len(body) - len(body.split(sep, 1)[1]) if sep in body else len(body)
    rest = body[start:]
    m = re.search(r"\s+[#;].*$", rest)
    return body[:start] + value + (m.group(0) if m else "") + ending


def set_options(text, changes):
    """text with each {section: {option: value}} set; raises ValueError when it can't be done safely."""
    lines, block = _split(text)
    saved = _saved_options(block)
    nl = "\r\n" if "\r\n" in text else "\n"
    for section, options in changes.items():
        for option, value in options.items():
            value = str(value)
            if "\n" in value or "\r" in value:
                raise ValueError("%s: %s: the value must be on one line" % (section, option))
            start = None   # line after the [section] header
            for i, line in enumerate(lines):
                m = _SECTION.match(line)
                if m and m.group(1).strip() == section:
                    start = i + 1
                    break
            if start is None:
                raise ValueError("[%s] isn't in printer.cfg" % section)
            end = len(lines)   # first line of the next section
            for i in range(start, len(lines)):
                if _SECTION.match(lines[i]):
                    end = i
                    break
            found, last = None, None   # last: index of the section's last option/continuation line
            for i in range(start, end):
                line = lines[i]
                m = _OPTION.match(line)
                if m:
                    last = i
                    if m.group(1) == option:
                        found = i
                elif _is_continuation(line) and last is not None:
                    last = i
            if found is not None:
                m = _OPTION.match(lines[found])
                lines[found] = _replace_value(lines[found], m.group(2), value)
                # drop continuation lines of the old value
                j = found + 1
                while j < end and _is_continuation(lines[j]):
                    del lines[j]
                    end -= 1
            elif (section, option) in saved:
                raise ValueError("[%s] %s is set in the SAVE_CONFIG block, which Klipper owns; "
                                 "change it with a Klipper command instead" % (section, option))
            else:
                new = "%s: %s%s" % (option, value, nl)
                if last is None:
                    lines.insert(start, new)
                else:
                    if not lines[last].endswith("\n"):
                        lines[last] += nl
                    lines.insert(last + 1, new)
    return "".join(lines + block)


def unified_diff(old, new, name="printer.cfg"):
    return "".join(difflib.unified_diff(old.splitlines(True), new.splitlines(True), fromfile=name, tofile=name, n=2))
