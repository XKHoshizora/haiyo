// @vitest-environment jsdom
// The real Mermaid (the pinned version), where jsdom can run it: its API as ui/mermaidRender.js uses it, and its own parse of the
// diagrams that would make it fetch a picture while drawing (`fetchesWhileDrawing`). jsdom has no layout, so nothing here draws.
import { describe, expect, it } from "vitest";
import mermaid from "mermaid";
import { fetchesWhileDrawing, mermaidConfig } from "../src/ui/mermaidRender.js";

describe("Mermaid as the client uses it", () => {
  it("has the calls the client makes", () => {
    expect(typeof mermaid.initialize).toBe("function");
    expect(typeof mermaid.render).toBe("function");
    expect(typeof mermaid.mermaidAPI.getDiagramFromText).toBe("function");
  });

  it("a flowchart node's picture and a sequence actor's icon are seen in Mermaid's own parse; plain diagrams are not refused", async () => {
    mermaid.initialize(mermaidConfig("light"));
    const parse = (text) => mermaid.mermaidAPI.getDiagramFromText(text);
    expect(fetchesWhileDrawing(await parse('flowchart TD\n  A@{ img: "/api/auth/sign-out", label: "x" }\n  A --> B'))).toBe(true);
    expect(fetchesWhileDrawing(await parse('---\ntitle: 标题\n---\nflowchart LR\n  A@{ "img": "data:image/png;base64,AA" }'))).toBe(true);
    expect(fetchesWhileDrawing(await parse('sequenceDiagram\n  participant Alice\n  properties Alice: {"icon": "/api/me"}\n  Alice->>Bob: hi'))).toBe(true);
    expect(fetchesWhileDrawing(await parse("flowchart TD\n  A[开始] --> B{判断}\n  B -->|是| C[结束]"))).toBe(false);
    expect(fetchesWhileDrawing(await parse("sequenceDiagram\n  Alice->>Bob: 你好"))).toBe(false);
  });

  it("a diagram's own %%{init}%% cannot loosen the level or turn HTML labels back on", async () => {
    mermaid.initialize(mermaidConfig("light"));
    await mermaid.mermaidAPI.getDiagramFromText('%%{init: {"securityLevel": "loose", "htmlLabels": true, "maxEdges": 100000}}%%\nflowchart TD\n  A --> B');
    const config = mermaid.mermaidAPI.getConfig();
    expect(config.securityLevel).toBe("strict");
    expect(config.htmlLabels).toBe(false);
    expect(config.maxEdges).toBe(mermaidConfig("light").maxEdges);
  });
});
