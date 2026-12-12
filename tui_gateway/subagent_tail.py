"""Presentation filtering for the bounded live subagent transcript tail."""


def hide_reasoning_rows(text: str, *, truncated: bool) -> str:
    """Drop live-log ``think`` rows and any truncated prefix that could be one.

    Tail RPCs read the last byte window, which can start inside a record after its
    timestamp and role have already fallen outside the window. When the caller
    hides reasoning, discard that first partial row before classifying complete
    records; subsequent rows retain their original bytes and order.
    """
    if truncated:
        _, separator, text = text.partition("\n")
        if not separator:
            return ""
    return "".join(line for line in text.splitlines(keepends=True) if not _is_reasoning_row(line))


def _is_reasoning_row(line: str) -> bool:
    prefix, separator, _ = line.partition("|")
    return bool(separator and len(prefix) >= 9 and prefix[9:].strip() == "think")
