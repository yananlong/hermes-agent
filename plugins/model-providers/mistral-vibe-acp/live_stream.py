"""Thread-backed OpenAI stream adapter with ownership of the ACP child process."""

from __future__ import annotations

from contextlib import suppress
from contextvars import copy_context
from queue import Queue
from threading import Lock, Thread
from typing import Any

from agent.acp_openai_bridge import completion_to_stream_chunks

_END = object()


class LiveStream:
    def __init__(self, run, model: str, *, include_usage: bool = True) -> None:
        self._queue: Queue[Any] = Queue()
        self._lock = Lock()
        self._closed = False
        self._cancel = None
        self._model = model
        self._include_usage = include_usage
        self._text: list[str] = []
        self._reasoning: list[str] = []
        context = copy_context()
        Thread(target=context.run, args=(self._produce, run), name="vibe-acp-stream", daemon=True).start()

    def _send(self, item: Any) -> None:
        with self._lock:
            if not self._closed:
                self._queue.put(item)

    def _produce(self, run) -> None:
        try:
            completion = run(self)
            chunks = completion_to_stream_chunks(completion)
            delta = chunks[0].choices[0].delta
            final_text = delta.content or ""
            sent_text = "".join(self._text)
            if not final_text.startswith(sent_text):
                raise RuntimeError("Vibe ACP final text did not match streamed text")
            delta.content = final_text[len(sent_text):] or None

            final_reasoning = getattr(delta, "reasoning_content", None) or getattr(delta, "reasoning", None) or ""
            sent_reasoning = "".join(self._reasoning)
            if not final_reasoning.startswith(sent_reasoning):
                raise RuntimeError("Vibe ACP final reasoning did not match streamed reasoning")
            if hasattr(delta, "reasoning_content"):
                delta.reasoning_content = final_reasoning[len(sent_reasoning):] or None
            if hasattr(delta, "reasoning"):
                delta.reasoning = final_reasoning[len(sent_reasoning):] or None
            for chunk in chunks:
                if not chunk.choices and not self._include_usage:
                    continue
                self._send(chunk)
        except Exception as exc:  # health: allow BLE001 -- the producer boundary forwards every failure to the stream consumer
            self._send(exc)
        finally:
            with self._lock:
                self._cancel = None
            self._send(_END)

    def text(self, value: str) -> None:
        if not value:
            return
        self._text.append(value)
        self._send(self._content_chunk(value))

    def reasoning(self, value: str) -> None:
        if not value:
            return
        self._reasoning.append(value)
        self._send(self._reasoning_chunk(value))

    def _content_chunk(self, value: str) -> Any:
        from types import SimpleNamespace as NS

        return NS(model=self._model, usage=None, choices=[NS(index=0, delta=NS(content=value), finish_reason=None)])

    def _reasoning_chunk(self, value: str) -> Any:
        from types import SimpleNamespace as NS

        return NS(model=self._model, usage=None, choices=[NS(index=0, delta=NS(reasoning_content=value), finish_reason=None)])

    def attach(self, cancel) -> None:
        with self._lock:
            if not self._closed:
                self._cancel = cancel
                return
        self._abort(cancel)

    def detach(self) -> bool:
        with self._lock:
            self._cancel = None
            return not self._closed

    @staticmethod
    def _abort(cancel) -> None:
        if cancel is not None:
            with suppress(OSError, ProcessLookupError):
                cancel()

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            cancel, self._cancel = self._cancel, None
            self._queue.put(_END)
        self._abort(cancel)

    def __iter__(self):
        return self

    def __next__(self):
        with self._lock:
            if self._closed:
                raise StopIteration
        item = self._queue.get()
        with self._lock:
            if self._closed:
                raise StopIteration
        if item is _END:
            self.close()
            raise StopIteration
        if isinstance(item, Exception):
            self.close()
            raise item
        return item
