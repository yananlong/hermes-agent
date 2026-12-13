/**
 * One session's transcript, as the dashboard renders it outside the embedded
 * TUI (the Sessions page's expanded row).
 *
 * The route pages newest-first: the first read is the newest 500 rows and
 * `pagination.next_cursor` walks older history. That contract is shared with
 * linked native threads (a Codex pointer's page comes from the app-server, and
 * its cursor is bound to the owning physical session + native thread), so this
 * component pages every session the same way — a linked thread longer than one
 * page used to look complete while its oldest turns were simply missing.
 *
 * Rows carry the model's reasoning and tool calls on the row itself; both are
 * rendered here because this is the only browser surface that shows them.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { MessageReasoning } from "@/components/MessageReasoning";
import { StructuredReasoning } from "@/components/StructuredReasoning";
import { Markdown } from "@/components/Markdown";
import { api, type SessionMessage } from "@/lib/api";
import { errorMessage } from "@/lib/api-error";
import { shouldRenderStructuredReasoning } from "@/lib/reasoning-markup";
import { timeAgo } from "@/lib/utils";
import { useI18n } from "@/i18n";
import { Badge } from "@nous-research/ui/ui/components/badge";
import { Button } from "@nous-research/ui/ui/components/button";
import { ListItem } from "@nous-research/ui/ui/components/list-item";
import { Spinner } from "@nous-research/ui/ui/components/spinner";

function ToolCallBlock({
  toolCall,
}: {
  toolCall: { id: string; function: { name: string; arguments: string } };
}) {
  const [open, setOpen] = useState(false);
  const { t } = useI18n();

  let args = toolCall.function.arguments;
  try {
    args = JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    // keep as-is
  }

  return (
    <div className="mt-2 border border-warning/20 bg-warning/5">
      <ListItem
        onClick={() => setOpen(!open)}
        aria-label={`${open ? t.common.collapse : t.common.expand} tool call ${toolCall.function.name}`}
        aria-expanded={open}
        className="px-3 py-2 text-xs text-warning hover:bg-warning/10 hover:text-warning"
      >
        {open ? (
          <ChevronDown className="h-3 w-3" />
        ) : (
          <ChevronRight className="h-3 w-3" />
        )}
        <span className="font-mono-ui font-medium">
          {toolCall.function.name}
        </span>
        <span className="text-warning/50 ml-auto">{toolCall.id}</span>
      </ListItem>
      {open && (
        <pre className="border-t border-warning/20 px-3 py-2 text-xs text-warning/80 overflow-x-auto whitespace-pre-wrap font-mono">
          {args}
        </pre>
      )}
    </div>
  );
}

// Context-compaction handoff blocks are persisted as ``role="user"`` or
// ``role="assistant"`` with content starting with one of these prefixes —
// they're metadata inserted by ``agent/context_compressor.py``, NOT real
// turns the user typed or the model replied with. Rendering them with
// the same styling as regular messages confuses operators scrolling the
// session timeline (#29824 — "WebUI can show context compaction block
// instead of latest assistant response after compression"), so we
// detect them here and downgrade them to a muted, clearly-labelled
// "Context handoff" row.
//
// Keep these prefixes (and the END marker below) in sync with
// ``SUMMARY_PREFIX`` / ``LEGACY_SUMMARY_PREFIX`` and the
// merge-into-tail marker in ``agent/context_compressor.py``.
const COMPACTION_PREFIXES = [
  "[CONTEXT COMPACTION — REFERENCE ONLY]",
  "[CONTEXT COMPACTION - REFERENCE ONLY]",
  "[CONTEXT SUMMARY]:",
] as const;

// Marker the compressor inserts between a merged summary and the
// original tail message content. When the summary role would collide
// with both head and tail roles (e.g. head ends with ``user`` and tail
// starts with ``assistant``), the compressor merges the summary as a
// prefix on the first tail message instead of inserting a standalone
// row. We split on this marker so the WebUI still shows the original
// assistant reply as its own readable bubble — otherwise the merged
// row reads as a single opaque "Context compaction" block and the
// user can't see the reply (#29824).
const COMPACTION_END_MARKER =
  "--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---";

interface CompactionSplit {
  /** Summary text (header + body, without the end marker). */
  summary: string;
  /** Original message content that came after the end marker. */
  remainder: string;
}

function splitCompactionContent(content: string): CompactionSplit | null {
  const head = content.trimStart();
  if (!COMPACTION_PREFIXES.some((p) => head.startsWith(p))) return null;
  const markerIdx = content.indexOf(COMPACTION_END_MARKER);
  if (markerIdx < 0) {
    return { summary: content, remainder: "" };
  }
  return {
    summary: content.slice(0, markerIdx),
    remainder: content
      .slice(markerIdx + COMPACTION_END_MARKER.length)
      .replace(/^\s+/, ""),
  };
}

function MessageBubble({
  msg,
  highlight,
}: {
  msg: SessionMessage;
  highlight?: string;
}) {
  const { t } = useI18n();

  const ROLE_STYLES: Record<
    string,
    { bg: string; text: string; label: string }
  > = {
    user: {
      bg: "bg-primary/10",
      text: "text-primary",
      label: t.sessions.roles.user,
    },
    assistant: {
      bg: "bg-success/10",
      text: "text-success",
      label: t.sessions.roles.assistant,
    },
    system: {
      bg: "bg-muted",
      text: "text-muted-foreground",
      label: t.sessions.roles.system,
    },
    tool: {
      bg: "bg-warning/10",
      text: "text-warning",
      label: t.sessions.roles.tool,
    },
    // Compaction handoffs render as faded system-style metadata with a
    // distinctive label so they can't be mistaken for real assistant
    // replies during a scroll-back review (#29824).
    compaction: {
      bg: "bg-muted/50",
      text: "text-muted-foreground italic",
      label: "Context handoff",
    },
  };

  // When a compaction handoff is merged into the front of the first
  // tail message (the compressor's double-collision path —
  // ``_merge_summary_into_tail`` in ``agent/context_compressor.py``),
  // the message we received is ``[CONTEXT COMPACTION ...] + END_MARKER
  // + <original assistant reply>``. We split it back into two visual
  // rows here so the operator's actual answer survives as a readable
  // bubble next to the (clearly-labelled) handoff metadata (#29824).
  const compactionSplit =
    typeof msg.content === "string"
      ? splitCompactionContent(msg.content)
      : null;

  if (compactionSplit && compactionSplit.remainder) {
    return (
      <>
        <MessageBubble
          msg={{ ...msg, content: compactionSplit.summary }}
          highlight={highlight}
        />
        <MessageBubble
          msg={{
            ...msg,
            content: compactionSplit.remainder,
            // The remainder is the original assistant reply that the
            // compressor pre-pended the summary to — render with the
            // normal assistant styling, NOT the muted handoff style.
            // ``isCompactionMessage`` returns false on that stripped
            // content because it no longer starts with the prefix.
          }}
          highlight={highlight}
        />
      </>
    );
  }

  const isCompaction = compactionSplit !== null;
  const style = isCompaction
    ? ROLE_STYLES.compaction
    : ROLE_STYLES[msg.role] ?? ROLE_STYLES.system;
  const label = isCompaction
    ? ROLE_STYLES.compaction.label
    : msg.tool_name
      ? `${t.sessions.roles.tool}: ${msg.tool_name}`
      : style.label;

  // Check if any search term appears as a prefix of any word in content
  const isHit = (() => {
    if (!highlight || !msg.content) return false;
    const content = msg.content.toLowerCase();
    const terms = highlight.toLowerCase().split(/\s+/).filter(Boolean);
    return terms.some((term) => content.includes(term));
  })();

  // Split search query into terms for inline highlighting
  const highlightTerms =
    isHit && highlight ? highlight.split(/\s+/).filter(Boolean) : undefined;

  return (
    <div
      className={`${style.bg} p-3 ${isHit ? "ring-1 ring-warning/40" : ""}`}
      data-search-hit={isHit || undefined}
    >
      <div className="flex items-center gap-2 mb-1">
        <span className={`text-xs font-semibold ${style.text}`}>{label}</span>
        {isHit && (
          <Badge tone="warning" className="text-xs py-0 px-1.5">
            {t.common.match}
          </Badge>
        )}
        {msg.timestamp && (
          <span className="text-xs text-text-tertiary">
            {timeAgo(msg.timestamp)}
          </span>
        )}
      </div>
      <MessageReasoning msg={msg} highlightTerms={highlightTerms} />
      {msg.content &&
        (msg.role === "system" ? (
          <div className="text-sm text-foreground whitespace-pre-wrap leading-relaxed">
            {msg.content}
          </div>
        ) : shouldRenderStructuredReasoning(msg.role, msg.content) ? (
          <StructuredReasoning
            content={msg.content}
            highlightTerms={highlightTerms}
          />
        ) : (
          <Markdown content={msg.content} highlightTerms={highlightTerms} />
        ))}
      {msg.tool_calls && msg.tool_calls.length > 0 && (
        <div className="mt-1">
          {msg.tool_calls.map((tc) => (
            <ToolCallBlock key={tc.id} toolCall={tc} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Older rows first, and only what the page did not already hold.
 *
 * Linked Codex rows carry no `id`: their durable identity is
 * `codex_native_row_id`. Deduplicating by `id` treated every native row as
 * unseen, so an older page that overlapped the newest one (offset paging while
 * the thread grew) painted the same turn twice.
 */
function rowIdentity(msg: SessionMessage): string | undefined {
  return msg.codex_native_row_id ?? msg.id ?? undefined;
}

function prependOlder(older: SessionMessage[], current: SessionMessage[]): SessionMessage[] {
  const known = new Set(current.map(rowIdentity).filter((id): id is string => Boolean(id)));
  const unseen = older.filter((msg) => {
    const id = rowIdentity(msg);
    return !id || !known.has(id);
  });

  return unseen.length ? [...unseen, ...current] : current;
}

export interface SessionTranscriptPreviewProps {
  sessionId: string;
  /** Owning profile of the row being previewed. */
  profile?: string;
  /** Active search query, highlighted in place. */
  highlight?: string;
}

export function SessionTranscriptPreview({
  sessionId,
  profile,
  highlight,
}: SessionTranscriptPreviewProps) {
  const { t } = useI18n();
  const [messages, setMessages] = useState<SessionMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Optional i18n keys: a locale that has not translated them falls back to English.
  const loadOlderLabel = t.sessions.loadOlder ?? "Load older history";
  const olderFailedLabel = t.sessions.loadOlderFailed ?? "Could not load older history";
  // Prepending to a scrolled transcript moves the rows the reader is looking
  // at; the layout effect below restores their position after the commit.
  const anchorRef = useRef<{ pending: boolean; height: number }>({ pending: false, height: 0 });

  useEffect(() => {
    let cancelled = false;
    api
      .getSessionMessages(sessionId, profile)
      .then((resp) => {
        if (cancelled) return;
        setMessages(resp.messages);
        setCursor(resp.pagination?.has_more ? (resp.pagination.next_cursor ?? null) : null);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, profile]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !anchorRef.current.pending) return;
    anchorRef.current.pending = false;
    el.scrollTop += el.scrollHeight - anchorRef.current.height;
  }, [messages]);

  // Auto-scroll to the first search hit after a transcript lands.
  useEffect(() => {
    if (!highlight || !scrollRef.current) return;
    const timer = setTimeout(() => {
      const hit = scrollRef.current?.querySelector("[data-search-hit]");
      if (hit) {
        hit.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [messages, highlight]);

  const loadOlder = useCallback(async () => {
    if (!cursor || loadingOlder) return;
    setLoadingOlder(true);
    setOlderError(null);
    anchorRef.current = { pending: true, height: scrollRef.current?.scrollHeight ?? 0 };
    try {
      const resp = await api.getSessionMessages(sessionId, profile, { beforeCursor: cursor });
      setMessages((current) => prependOlder(resp.messages, current ?? []));
      setCursor(resp.pagination?.has_more ? (resp.pagination.next_cursor ?? null) : null);
    } catch (err) {
      anchorRef.current.pending = false;
      setOlderError(errorMessage(err));
    } finally {
      setLoadingOlder(false);
    }
  }, [cursor, loadingOlder, profile, sessionId]);

  if (messages === null && !error) {
    return (
      <div className="flex items-center justify-center py-8">
        <Spinner className="text-xl text-primary" />
      </div>
    );
  }

  if (error) {
    return <p className="text-sm text-destructive py-4 text-center">{error}</p>;
  }

  if (messages && messages.length === 0) {
    return (
      <p className="text-sm text-muted-foreground py-4 text-center">
        {t.sessions.noMessages}
      </p>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="flex flex-col gap-3 max-h-[600px] overflow-y-auto pr-2"
    >
      {cursor && (
        <div className="flex flex-col items-center gap-1">
          <Button
            size="sm"
            outlined
            disabled={loadingOlder}
            onClick={loadOlder}
            aria-label={loadOlderLabel}
          >
            {loadingOlder ? t.common.loading : loadOlderLabel}
          </Button>
          {olderError && (
            <span className="text-xs text-destructive">
              {olderFailedLabel}
            </span>
          )}
        </div>
      )}
      {(messages ?? []).map((msg, i) => (
        <MessageBubble key={rowIdentity(msg) ?? i} msg={msg} highlight={highlight} />
      ))}
    </div>
  );
}
