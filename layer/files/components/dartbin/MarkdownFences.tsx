"use client";

import type { ReactNode } from "react";
import { ARTIFACT_FENCE_LANG, decodeArtifactFence } from "@/lib/artifacts";
import { htmlPreviewKind } from "@/lib/inline-html-preview";
import { isPlantUmlLang } from "@/lib/plantuml";
import { ArtifactCard } from "../ArtifactCard";
import { ChartBlock } from "../ChartBlock";
import { HtmlPreviewBlock } from "../HtmlPreviewBlock";

export interface DartBinFenceOptions {
  isStreaming: boolean | undefined;
  diagramStreaming: boolean | undefined;
  fixable: boolean;
}

/**
 * Render DartBin-specific fenced blocks (artifacts, charts, inline HTML/SVG/React
 * previews). Returns `null` when upstream `MarkdownBody` should handle the fence.
 */
export function renderDartBinFence(
  lang: string,
  code: string,
  options: DartBinFenceOptions,
): ReactNode | null {
  if (lang === ARTIFACT_FENCE_LANG) {
    const artifact = decodeArtifactFence(code);
    if (artifact) return <ArtifactCard block={artifact} isStreaming={options.isStreaming} />;
  }
  if (lang === "chart") {
    return <ChartBlock code={code} isStreaming={options.diagramStreaming} fixable={options.fixable} />;
  }
  // Keep upstream diagram renderers ahead of inline HTML/SVG preview fallback.
  if (lang === "mermaid" || lang === "svg" || isPlantUmlLang(lang)) {
    return null;
  }
  const previewKind = htmlPreviewKind(lang, code);
  if (previewKind) {
    return (
      <HtmlPreviewBlock
        code={code}
        lang={lang}
        kind={previewKind}
        isStreaming={options.diagramStreaming}
        defaultPreview={previewKind !== "react"}
      />
    );
  }
  return null;
}
