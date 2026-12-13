"use client";

import { memo, useLayoutEffect } from "react";

import { useArtifactPublisher } from "@/hooks/useArtifactPublisher";
import { selectHasStreamingContent, selectStreamingMessage, useStreamingSelector } from "@/hooks/useStreamingSelector";
import type { StreamingStore } from "@/lib/streaming-message";
import type { AgentMessage, ToolResultMessage } from "@/lib/types";
import { MessageView } from "./MessageView";

interface Props {
  streamingStore: StreamingStore;
  toolResults: Map<string, ToolResultMessage>;
  runningToolCallIds: ReadonlySet<string>;
  cwd: string | undefined;
  onOpenFile?: (path: string) => void;
  onOpenSession?: (sessionId: string) => void;
  /** The session whose artifact list the streamed reply feeds. */
  artifactSessionId: string | null | undefined;
  artifactMessages: readonly { role?: unknown; content?: unknown }[];
  onArtifactSend: (text: string) => void;
  onArtifactInsert?: (text: string) => void;
  /** The chat's prompt-anchor measurement, re-taken while the reply grows. */
  streamLayoutRef: React.MutableRefObject<(() => void) | null>;
}

/**
 * The streamed reply, subscribed to the streaming store outside the chat page.
 *
 * The store is the documented contract (docs/agents/sessions.md): a chunk updates
 * this component and the artifact publisher — it re-renders no ChatWindow, no
 * composer, no transcript row. Everything that must follow the reply token by
 * token lives here and nowhere else; ChatWindow keeps only the booleans (streaming
 * on/off, content present), which flip at the run's edges.
 */
export const StreamingReply = memo(function StreamingReply({
  streamingStore,
  toolResults,
  runningToolCallIds,
  cwd,
  onOpenFile,
  onOpenSession,
  artifactSessionId,
  artifactMessages,
  onArtifactSend,
  onArtifactInsert,
  streamLayoutRef,
}: Props) {
  const streamingMessage = useStreamingSelector(streamingStore, selectStreamingMessage);
  const hasStreamingContent = useStreamingSelector(streamingStore, selectHasStreamingContent);

  // The prompt-anchor spacer tracks the content above it, and the streamed reply is
  // exactly that content growing - the chat page measures it, so this is where the
  // measurement is asked for as the reply grows.
  useLayoutEffect(() => {
    streamLayoutRef.current?.();
  }, [streamingMessage, streamLayoutRef]);

  useArtifactPublisher(
    artifactSessionId,
    artifactMessages,
    streamingMessage ?? null,
    onArtifactSend,
    onArtifactInsert,
  );

  if (!hasStreamingContent || !streamingMessage) return null;
  return (
    <MessageView
      message={streamingMessage as AgentMessage}
      toolResults={toolResults}
      isStreaming
      runningToolCallIds={runningToolCallIds}
      cwd={cwd}
      onOpenFile={onOpenFile}
      onOpenSession={onOpenSession}
      expandLatestThinking
    />
  );
});
